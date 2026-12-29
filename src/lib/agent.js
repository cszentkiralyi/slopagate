const { Logger } = require('../util.js');
const Hooks = require('./hooks.js');  // global singleton
const { randomUUID } = require('node:crypto');

/**
 * Agent - Pure turn loop orchestrator.
 * 
 * Responsibilities:
 * - Manage active context (forked from session's master)
 * - Run the turn loop: send → parse → handle tools → repeat
 * - NO business logic, NO decision-making
 * 
 * @param {Object} props - { context, callbacks?, config }
 */
class Agent {
  constructor(props) {
    // Stable identity for hook payloads: listeners (e.g. the session
    // persistence handler) can tell main-agent traffic from subagent
    // traffic without holding a reference to the agent itself.
    this.id = props.id || randomUUID();
    this.callbacks = props.callbacks;
    this.config = props.config;
    this.context = props.context;
    this.compact = props.compact || null;
    this.tools = props.tools || [];  // Tool specs to send to model
    this.#abortController = props?.abortController ?? null;
    this.onTokens = props.onTokens || null;
    this.onContextChange = props.onContextChange || null;
    // No own hooks instance — uses global Hooks singleton
  }
  
  #abortController;
  #modelResponded = false;

  get modelResponded() { return this.#modelResponded; }

  /**
   * Start a model turn with the given user message.
   * @param {string} userMessage - User's input
   * @param {AbortController} abortController - Optional abort controller
   * @param {Object} context - Context to use for this turn (sets this.context)
   * @returns {Promise<Object>} Final result (model content or tool results)
   */
  async startTurn(userMessage, abortController, context) {
    this.context = context || this.context;

    // Reset per-turn
    this.#modelResponded = false;
    
    // Store abort controller so agent.abort() can fire it
    this.#abortController = abortController;
    const startTime = Date.now();
    
    // Fire 'before_agent_turn' hook at the start of each agent turn
    Hooks.emit('before_agent_turn');
    // Fire 'before_message_add' hook before adding to context. The payload
    // carries the emitting agent's id so listeners can tell main-agent
    // traffic from subagent traffic (summary/recap agents share the global
    // hook bus and must not persist into the session transcript).
    const userMsg = { role: 'user', content: userMessage };
    Hooks.emit('before_message_add', { message: userMsg, agentId: this.id });

    // Add user message to context
    this.context.add(userMsg);
    this.onContextChange?.();
    
    // Turn loop: send, parse, handle tools, repeat
    let response;
    let content = null;
    let toolResults = null;
    let hasError = false;
    
    let iteration = 0;
    // Consecutive malformed-call rejections. The model gets retries within the
    // turn (see below); the cap stops a degenerate loop model from burning
    // tokens forever. Reset by any iteration that produces a usable response.
    let rejectedStreak = 0;
    const MAX_REJECTIONS = 3;
    do {
      // Fire before_agent_iteration hook before each LLM call
      Hooks.emit('before_agent_iteration', { context: this.context, iteration });
      iteration++;

      // Overflow guard: if the context can't fit the next request, don't
      // send a doomed one. Notify the user and end the turn; compaction
      // stays manual (/compact) because it costs an LLM turn.
      const windowTokens = this.config.get('context_window');
      const overflow = this.config.get('context_overflow_limit')
        || (windowTokens ? 0.95 : null);
      if (overflow && windowTokens && this.context.estimates.total > windowTokens * overflow) {
        const pct = Math.round(100 * this.context.estimates.total / windowTokens);
        Logger.log(`Agent.startTurn: context overflow (${this.context.estimates.total}/${windowTokens} tok), skipping request`);
        this.callbacks?.onOverflow?.({ saturation: pct / 100 });
        break;
      }

      // Send context to model endpoint
      try {
        response = await this.sendToEndpoint(this.context, abortController);
        // Token counts handled by Harness.onModelResponse
      } catch (err) {
        hasError = true;
        Logger.log(`Agent.startTurn request error: ${err.message || JSON.stringify(err)}`);
        response = { error: err.message || 'Request failed', message: null };
      }
      
      // Parse response
      const { content: currentContent, toolCalls, retry } = this.handleResponse(response);

      // Malformed-call retry: every tool call this iteration had unparseable
      // arguments. Nothing was executed, so nothing needs a tool result; drop
      // the assistant message entirely (it would carry unpaired tool_calls)
      // and inject a hidden rejection so the model can retry within this turn.
      // Same shape as narration nudges: ephemeral user message — sent to the
      // model, never shown to the user, never persisted.
      if (retry) {
        rejectedStreak++;
        Logger.log(`Agent.startTurn: rejected ${retry.length} malformed tool call(s) (${retry.join(', ')})`);
        if (rejectedStreak >= MAX_REJECTIONS) {
          const notice = `Turn ended: ${MAX_REJECTIONS} consecutive tool calls with unparseable arguments (${retry.join(', ')}).`;
          Logger.log(`Agent.startTurn: ${notice}`);
          this.callbacks?.onModelContent?.(notice);
          break;
        }
        const rejection = {
          role: 'user',
          content: `<system-reminder>Tool call rejected: ${retry.join(', ')} had unparseable JSON arguments. No tool was executed. Retry the call with valid JSON arguments, or continue without it.</system-reminder>`,
          ephemeral: true
        };
        Hooks.emit('before_message_add', { message: rejection, agentId: this.id });
        this.context.add(rejection);
        this.onContextChange?.();
        continue;
      }
      rejectedStreak = 0;
      content = currentContent;

      // Add model's single message to context once
      this.callbacks?.onModelContent?.(content);
      const assistantMsg = { role: 'assistant', content, tool_calls: toolCalls };
      Hooks.emit('before_message_add', { message: assistantMsg, agentId: this.id });
      this.context.add(assistantMsg);
      this.onContextChange?.();
      
      // Mark that the model has responded — no longer safe to undo user message
      if (!this.#modelResponded) {
        this.#modelResponded = true;
      }

      // If tool calls, execute them and return results for next iteration
      if (toolCalls && toolCalls.length > 0) {
        toolResults = this.callbacks?.onToolCalls ? await this.callbacks.onToolCalls(toolCalls) : [];
        // Same payload shape as the other emits: the persistence handler
        // destructures { message, agentId }, so a legacy positional payload
        // would be dropped silently.
        const toolMsg = { role: 'tool', content: JSON.stringify(toolResults) };
        Hooks.emit('before_message_add', { message: toolMsg, agentId: this.id });
        this.context.add(toolMsg);
        this.onContextChange?.();
        
        // Compact after tool results to prevent context from filling up
        // with large tool responses before the next model call
        if (this.compact) {
          this.context = await this.compact(this.context);
        }
      }
      
      // Break on error, no more tool calls, or abort signal
      if (hasError || response.error || !toolCalls || toolCalls.length === 0) {
        break;
      }
      if (this.#abortController?.signal.aborted) {
        break;
      }
    } while (true);
    
    // Fire turn-end callback so UI can hide spinners and handle post-turn logic
    const aborted = !!this.#abortController?.signal.aborted;
    this.callbacks?.onTurnEnd?.(aborted);
    
    return { content, toolResults, aborted, duration: Date.now() - startTime };
  }

  /**
   * Send context to model endpoint.
   * @param {Object} context - Current context
   * @param {AbortSignal} signal - Optional abort signal
   * @returns {Promise<Object>} Model response
   */
  async sendToEndpoint(context, signal) {
    const provider = this.config.get('provider') || 'ollama';
    const connection = this.config.get('connection');
    const think = this.config.get('think') || false;
    const stream = this.config.get('stream') || false;
    const keep_alive = this.config.get('keep_alive') || '5m';
    const num_predict = this.config.get('num_predict') || 2 ** 14;
    const reasoning_budget = this.config.get('reasoning_budget') || 2 ** 18;
    const tools = (this.tools || []).map(t => t.spec);
    
    // Client-only messages (turn boundaries) exist for the UI and must never
    // reach the endpoint: the payload is a whitelist of API fields, so an
    // unknown role would go out as-is and the endpoint would reject it.
    // hidden means "not shown in the TUI" (e.g. compaction summaries) — those
    // still go to the model. Only clientOnly records are excluded from the wire.
    const toAgent = context.messages.filter(msg => !msg?.clientOnly);
    const API_MESSAGE_KEYS = new Set(['role', 'content', 'tool_calls', 'tool_name', 'reasoning_content', 'tool_call_id']);
    const filterMsg = (msg) => {
      const filtered = {};
      for (const key of API_MESSAGE_KEYS) {
        if (key in msg) filtered[key] = msg[key];
      }
      return filtered;
    };

    let payload = {
      think: think,
      stream: stream,
      keep_alive: keep_alive,
      num_predict: num_predict,
      messages: [
        { role: 'system', content: context.system_prompt },
        ...toAgent.map(filterMsg)
      ],
      tools: tools
    };
    
    if (think) {
      payload.thinking_budget_tokens = reasoning_budget;
    }
    
    if (provider === 'openai') {
      if ('think' in payload) {
        payload.chat_template_kwargs = `{"enable_thinking":${payload.think}}`;
      }
    }
    
    let responseObj;
    try {
      // Use provided signal or create new AbortController
      const controller = signal || new AbortController();
      responseObj = await fetch(connection, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      responseObj = JSON.parse(await responseObj.text());
    } catch (err) {
      const errorDetails = {
        message: err.message,
        stack: err.stack,
        provider: provider,
        connection: connection,
        errorType: err.constructor.name,
        isAbort: err.name === 'AbortError'
      };
      Logger.log(`Agent.sendToEndpoint error: ${JSON.stringify(errorDetails)}`);
      responseObj = { error: err.message || 'Request failed', message: null };
    }
    
    let normalized = this.normalizeResponse(responseObj);
    
    // Emit token counts to harness
    let tokensUp = normalized.prompt_eval_count
        ?? normalized.usage?.prompt_tokens
        ?? responseObj?.usage?.prompt_tokens
        ?? 0;
    let tokensDown = normalized.eval_count
        ?? normalized.usage?.completion_tokens
        ?? responseObj?.usage?.completion_tokens
        ?? 0;
    this.onTokens?.({ inputTokens: tokensUp, outputTokens: tokensDown });
    
    return normalized;
  }

  /**
   * Parse XML-like tool call tags from model output text.
   * Handles format: <function=toolName><parameter=arg>val</parameter></function>
   * Returns array of {id, type, function: {name, arguments}} objects.
   */
  #parseXmlToolCalls(text) {
    const results = [];
    if (typeof text !== 'string') return results;

    const tagRegex = /<function=(\w+)>([\s\S]*?)<\/function>/g;
    let match;

    while ((match = tagRegex.exec(text)) !== null) {
      const name = match[1];
      const inner = match[2].trim();

      if (!name) continue;

      const params = {};
      const paramRegex = /<parameter=(\w+)>([\s\S]*?)<\/parameter>/g;
      let pm;
      while ((pm = paramRegex.exec(inner)) !== null) {
        params[pm[1]] = pm[2].trim();
      }

      let argumentsObj = params;
      if (Object.keys(params).length === 1 && params.arguments) {
        try { argumentsObj = JSON.parse(params.arguments); } catch { /* keep as string */ }
      }

      results.push({
        id: crypto.randomUUID(),
        type: 'function',
        function: { name, arguments: argumentsObj }
      });
    }

    return results;
  }

  normalizeResponse(response) {
    const provider = this.config.get('provider') || 'ollama';
    //Logger.log(`Agent.normalizeResponse: ${JSON.stringify(response)}`);

    if (provider === 'openai') {
      const usage = (response && response.usage) || {};
      let message = response && response.choices && response.choices.length
        ? response.choices[0].message
        : null;
      if (message && message.tool_calls && message.tool_calls.length) {
        message.tool_calls.forEach(tc => {
          try { tc.function.arguments = JSON.parse(tc.function.arguments); }
          catch { /* keep raw string if parse fails */ }
        });
      }

      if (message?.reasoning_content?.length && !message?.content?.length) {
        const endThink = message.reasoning_content.indexOf('</think>');
        if (endThink > -1 && endThink < message.reasoning_content.length - 1 - 7) {
          message.content = message.reasoning_content.slice(endThink + 8);
          message.reasoning_content = message.reasoning_content.slice(0, endThink);
        }
      }

      // Sometimes the model embeds tool calls as XML in reasoning_content or content
      // instead of having the inference engine parse them into tool_calls. Extract and convert.
      if (message && !message.tool_calls) {
        for (const field of ['reasoning_content', 'content']) {
          if (message[field]) {
            const xmlCalls = this.#parseXmlToolCalls(message[field]);
            if (xmlCalls.length) {
              message.tool_calls = xmlCalls;
              // Remove the XML tool calls from the text content to avoid duplication
              message[field] = message[field].replace(/<function=\w+>[\s\S]*?<\/function>/g, '').trim();
              break;
            }
          }
        }
      }
      
      //Logger.log(`Session: final message ${JSON.stringify(message)}`);
      
      if (message) message.finish_reason = response.choices[0].finish_reason;

      return {
        error: (response && response.error) ? response.error.message : null,
        message: message,
        prompt_eval_count: usage.prompt_tokens,
        eval_count: usage.completion_tokens
      };
    }

    return response;
  }

  /**
   * Handle model response.
   * @param {Object} response - Raw model response
   * @returns {Object} { content, toolCalls }
   */
  handleResponse(response) {
    let message = response.message;
    
    let content = null;
    let toolCalls = [];
    
    if (message && message.content) {
      content = message.content;
    }
    if (message && message.tool_calls && message.tool_calls.length) {
      toolCalls = message.tool_calls
        .filter(tc => tc.function && tc.function.name)
        .map(tc => ({
          type: 'function',
          id: tc.id,
          function: {
            name: tc.function.name,
            arguments: tc.function.arguments
          }
        }));
      // Drop any call whose arguments aren't a valid JSON object rather than
      // executing it with empty args. If ALL calls are unusable, signal a
      // retry instead: a response carrying unexecutable tool_calls would
      // never get its (required) tool results paired back, poisoning the
      // transcript and making the session unrecoverable.
      const valid = [];
      const badNames = [];
      for (const tc of toolCalls) {
        const args = tc.function.arguments;
        let ok = false;
        if (typeof args === 'string') {
          try {
            const parsed = JSON.parse(args);
            ok = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
          } catch { ok = false; }
        } else {
          ok = !!args && typeof args === 'object' && !Array.isArray(args);
        }
        if (ok) valid.push(tc);
        else badNames.push(tc.function.name);
      }
      if (valid.length === 0 && toolCalls.length > 0) {
        // ALL calls are unusable. Don't execute anything and don't end the
        // turn either: signal a retry (startTurn injects a hidden rejection
        // message so the model can re-emit the call). The assistant message
        // carrying these calls is never added to the context, so no tool
        // result ever needs to pair with them.
        return { content, toolCalls: [], retry: badNames };
      }
      if (badNames.length > 0) {
        Logger.log(`Agent.handleResponse: dropped ${badNames.length} tool call(s) with unparseable arguments`);
        toolCalls = valid;
      }
    }
    
    return { content, toolCalls };
  }

 
  
  /**
   * Abort the current model turn.
   */
  abort() {
    this.#abortController?.abort();
  }
}

module.exports = Agent;
