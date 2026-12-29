const { Logger } = require('../util.js');
const ANSI = require ('./ansi.js');
const Layers = require('./layers/layers.js');
const { Config } = require('../core/config.js');

// Cache of frozen chat_score turn scores, stored as a property on the
// message array itself so it rides along with fork/clone (which spread the
// array but share the element objects' identity at the array level).
const chatScoreCacheSymbol = Symbol.for('slopagate.chat_score.scores');

const CONTEXT_CONFIGS = {
  low: {
    saturation: 0.7,
    max_context_window: null, // no upper limit — fallback
    tool_output_limit: 20,
    tool_line_limit: 256,
    budget: {
      injection: (1 / 8),
      reserved: (1 / 5)
    },
    layers: {
      chat_score: { threshold: 0.2 },
      tool_error: { disable: true },
      tool_age: { disable: true },
      tool_length: { user_turns: 3, max: (1 / 10) },
      tool_total: { disable: true },
      model_reasoning: { user_turns: 2, ttl: 8 }
    }
  },
  medium: {
    saturation: 0.6,
    max_context_window: 2 ** 16, // 65K
    tool_output_limit: 20,
    tool_line_limit: 256,
    budget: {
      injection: (1 / 8),
      reserved: (1 / 5)
    },
    // Hysteresis band: cull at >= 0.85 saturation, stop culling at <= 0.70.
    // A compaction that lands below the low watermark buys enough headroom
    // that the next tool call or two won't re-trigger it.
    high_saturation: 0.85,
    low_saturation: 0.7,
    layers: {
      chat_score: { threshold: 0.25, saturation: 0.7 },
      tool_error: { ttl: 0, hint_ttl: 3, user_turns: 0 }, // "hint"-type errors get more TTL
      // ttl: 0 culls everything but the current turn (see tool_age); the
      // layer is left at 0 here because medium has always relied on
      // tool_length/tool_total for trimming — enabling it would change
      // culling behavior for existing users, not just fix a bug.
      tool_age: { ttl: 0, user_turns: 0 },
      tool_length: { user_turns: 0, max: (1 / 10) },
      tool_total: { max: (1 / 2) },
      model_reasoning: { user_turns: 0, ttl: 0 }
    }
  },
  high: {
    saturation: 0.5,
    max_context_window: 2 ** 14, // 16K
    // Hysteresis band sized for a small window: enter the stack at >= 0.75,
    // stop culling at <= 0.55 so one pass buys several turns of headroom.
    high_saturation: 0.75,
    low_saturation: 0.55,
    tool_output_limit: 20,
    tool_line_limit: 256,
    budget: {
      injection: (1 / 16),
      reserved: (1 / 5)
    },
    layers: {
      chat_score: { threshold: 0.4 },
      tool_error: { ttl: 0, user_turns: 1 }, // Remove tool errors from previous turns
      tool_age: { ttl: 0, user_turns: 2 }, // Remove tool responses older than the previous turn; suggested ttl: 10 (calls per tool name to keep)
      tool_length: { user_turns: 1, max: (1 / 10) }, // Truncate tools from previous turns
      tool_total: { max: (1 / 3) },
      model_reasoning: { user_turns: 0, ttl: 8 }
    }
  },
  xhigh: {
    saturation: 0.4,
    max_context_window: 2 ** 13, // 8K
    // Hysteresis band sized for a tiny window: enter at >= 0.65, stop
    // culling at <= 0.45.
    high_saturation: 0.65,
    low_saturation: 0.45,
    tool_output_limit: 20,
    tool_line_limit: 256,
    budget: {
      injection: (ctx) => 200 + (50 * Math.floor(ctx / 2000)),
      reserved: (1 / 3)
    },
    layers: {
      chat_score: { threshold: 0.5 }, // Cull messages with importance scores < 0.6
      tool_error: { ttl: 3, user_turns: 0 }, // Remove tool errors more than 3 tool calls old this turn
      tool_age: { ttl: 0, user_turns: 1 }, // Remove all tool responses after this turn
      tool_length: { user_turns: 0, max: (3 / 10) }, // No tool response > 30% context length
      tool_total: { max: (1 / 2) },
      model_reasoning: { user_turns: 0, ttl: 4 }
    }
  }
};

class Context {
  static BASE_LAYER_CONFIG = {
    chat_score: { disable: false, user_turns: 3, min_messages: 20, threshold: 0 },
    tool_error: { disable: false, user_turns: 1, ttl: 0, hint_ttl: 0 },
    // tool_age ttl counts individual calls per tool name (newest kept, older
    // placeholdered), NOT turns.
    tool_age: { disable: false, user_turns: 3, ttl: 0 },
    tool_length: { disable: false, user_turns: 0, max: 200 },
    tool_total: { disable: false, user_turns: 0, max: 0.05 },
    model_reasoning: { disable: false, user_turns: 1, ttl: 0 },
    ephemeral: { disable: false, user_turns: 1, saturation: 0 }
  };
  
  config;
  aggression_level;
  system_prompt;
  messages;
  budget;
  layer_config;
  
  #messageEstimate = 0;
  #appendOnly = false;
  get estimates() {
    let ret = {
      context_window: this.config.get('context_window'),
      system_prompt: Context.estimate(this.system_prompt) + this.toolsEstimate,
      messages: Context.wireEstimate(this.messages),
      reserved: this.budget.reserved || 0
    };
    ret.total = ret.system_prompt + ret.messages + ret.reserved;
    // TODO: fix how we get this everywhere we're calculating it manually
    ret.saturation = ret.total / ret.context_window;
    return ret;
  }
  
  static hash(arr) {
    let h = 0;
    const s = JSON.stringify(arr);
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    }
    return h;
  }

  /**
   * A stable fingerprint of the message list, used to detect whether a
   * session actually changed since it was last saved. Strips fields that
   * are computed at load time (tokenCount) or irrelevant to persistence
   * (ephemeral, which saveSession filters out anyway) so an unchanged
   * session fingerprints identically.
   */
  fingerprint() {
    return JSON.stringify(this.messages.map(({ tokenCount, timestamp, ephemeral, ...rest }) => rest));
  }
  
  constructor(options = {}) {
    this.config = options.config || new Config();
    let aggression = options.aggression_level || this.config.get('aggression_level');
    if (!aggression) {
      aggression = Context.aggressionLevel(this.config.get('context_window'));
      this.config.set('aggression_level', aggression);
    }
    this.aggression_level = aggression;
    this.system_prompt = options.system_prompt || '';
    this.messages = options.messages ? [ ...options.messages ] : [];
    // Tool specs ship with every request (agent.js sends `tools`), so their
    // token cost belongs with the system prompt in saturation math.
    this.tools = options.tools || [];
    if (this.messages.length)
      this.#messageEstimate = Context.wireEstimate(this.messages);
    this.budget = this.getBudget(options.budget);
    this.layer_config = options.layer_config || {};
    this.#appendOnly = options.appendOnly ?? false;
  }

  get toolsEstimate() {
    return this.tools && this.tools.length
      ? Context.estimate(JSON.stringify(this.tools.map(t => t.spec || t)))
      : 0;
  }

  /**
   * Tokens below which a message is never truncated — mangling something
   * this small buys no headroom and costs fidelity.
   */
  static ADMISSION_FLOOR = 1024;

  /**
   * Headroom in tokens before the compaction watermark, looked up just-in-
   * time so mid-session config changes (window, aggression level) apply.
   * Returns Infinity for append-only (master) contexts, which never cull —
   * admission control belongs to the working (forked) context.
   */
  #headroom() {
    if (this.#appendOnly) return Infinity;
    const cfg = CONTEXT_CONFIGS[this.aggression_level] || {};
    const watermark = cfg.high_saturation ?? 1;
    const window = this.config.get('context_window');
    if (!window) return Infinity;
    return window * watermark - this.estimates.total;
  }

  /**
   * Trim a message's content so it fits the remaining headroom. Keeps the
   * front of the content (tool outputs front-load the signal) and appends a
   * marker. Returns the message unchanged when truncation isn't needed or
   * isn't allowed (verbatim/user messages, tiny messages, no headroom math).
   */
  #admit(msg) {
    if (msg.verbatim || typeof msg.content !== 'string') return msg;
    const headroom = this.#headroom();
    const size = Context.estimate(msg.content);
    if (size <= headroom || size <= Context.ADMISSION_FLOOR) return msg;
    const budget = headroom - Context.estimate('\n[truncated]');
    if (budget < Context.ADMISSION_FLOOR) return msg; // not worth mangling
    // Binary-search the longest prefix of chars that fits the budget.
    let lo = 0, hi = msg.content.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (Context.estimate(msg.content.slice(0, mid)) <= budget) lo = mid;
      else hi = mid - 1;
    }
    const omitted = size - Context.estimate(msg.content.slice(0, lo));
    Logger.log(`Context.add: truncating ${msg.role} message ${size} -> ~${size - omitted} tok (${omitted} omitted, headroom ${Math.round(headroom)} tok)`);
    return { ...msg, content: msg.content.slice(0, lo) + `\n[truncated: ~${omitted} tokens omitted]`, truncated: true };
  }

  add(...incoming) {
    const messages = incoming.map(m => this.#admit(m));
    for (const msg of messages) {
      if (!('tokenCount' in msg) && msg.content !== undefined) {
        msg.tokenCount = Context.estimate(msg.content);
      }
      // Stamp when the message entered the context; persists to the session
      // transcript. `timestamp` isn't a wire key (WIRE_KEYS), so it never
      // ships to the API.
      if (msg.timestamp === undefined) msg.timestamp = new Date().toISOString();
    }
    this.#messageEstimate += Context.wireEstimate(messages);
    this.messages.push(...messages);
  }
  
  async compact(opts) {
    if (this.#appendOnly) throw new Error('Cannot compact an append-only context');
    let layers = opts?.layers || [];
    if (!layers || !layers.length || !this.messages.length) return;
    let arg = {
      messages: [ ...(this.messages) ],
      system_prompt: this.system_prompt,
      context_window: this.config.get('context_window'),
      budget: this.budget,
      // TODO: request({ system_prompt, messages }) for one-off
      estimate: (s) => Context.estimate(s),
      transcript: (s) => Context.transcript(s),
      summarize: opts?.summarize ?? (async () => 'Summary')
    }, saturation = this.estimates.saturation,
      verbatim, n_layer, layer, i, u, m, r, s;
    const high_watermark = CONTEXT_CONFIGS[this.aggression_level].high_saturation
        ?? Infinity,
      low_watermark = CONTEXT_CONFIGS[this.aggression_level].low_saturation
        ?? this.budget.target_saturation ?? 0.7;
    // Hysteresis: when configured, the high watermark gates ENTRY into the
    // stack once, so we don't re-enter and rewrite the prefix on every tool
    // call. Mid-stack we only stop at the low watermark, so a deep overflow
    // still gets culled all the way through (and chat_score can drop ancient
    // messages). Unconfigured levels keep the pre-hysteresis behavior.
    const hysteresis = CONTEXT_CONFIGS[this.aggression_level].high_saturation != null;
    if (!hysteresis || this.estimates.saturation >= high_watermark) {
      for (n_layer of layers) {
        if (!(layer = Layers[n_layer])) continue;
        arg.config = this.getLayerConfig(n_layer);
        if (arg.config.disable) continue;
        // Recompute saturation after each layer so later layers see the
        // effect of earlier ones instead of a stale pre-compaction number.
        saturation = (Context.wireEstimate(arg.messages)
          + (this.budget.reserved || 0)) / this.config.get('context_window');
        if (hysteresis && saturation <= low_watermark) break; // enough — stop before further prefix rewrites
        if (saturation < (arg.config.saturation || 0)) continue;
        if (arg.messages.length < (arg.config.min_messages || 0)) continue;
        const beforeHash = Context.hash(arg.messages);
        verbatim = null, r = null;
      // tool_age replaces culled tool content IN PLACE (preserving count),
      // so it needs the full conversation; the user_turns split below is
      // skipped for it and the tail is never detached.
      if (arg.config.user_turns && n_layer !== 'tool_age') {
        if (arg.messages.length >= arg.config.user_turns) {
          u = 0, s = false;
          for (i = arg.messages.length - 1; i >= 0; i--) {
            if (!(m = arg.messages[i])) continue;
            if (m.role === 'user') {
              if (s) {
                u++;
                while (i && (m = arg.messages[i-1]) && m.role === 'user')
                  i--;
              }
            } else {
              s = true;
            }
            if (u >= arg.config.user_turns) break;
          }
          if (u >= arg.config.user_turns) {
            verbatim = arg.messages.slice(i);
            arg.messages = i ? arg.messages.slice(0, i) : [];
          }
        }
        if (verbatim == null) {
          verbatim = arg.messages;
          arg.messages = [];
        }
      }
      try {
        r = (arg.messages.length) ? await layer(arg) : null;
      } catch (ex) {
        Logger.log(`compact: layer ${n_layer} threw error ${ex?.stack || String(ex)}`);
        r = null;
      }
      if (r && r.messages && Context.hash(r.messages) !== beforeHash) {
        Logger.log(`compact: layer ${n_layer} sent ${arg.messages.length}, kept ${verbatim ? verbatim.length : 0} verbatim, got ${r.messages.length}`);
      }
      //Logger.log(`compact: layer ${n_layer} sent ${arg.messages.length}, kept ${verbatim ? verbatim.length : 0} verbatim, got ${r?.messages?.length ?? 0}`);
      if (verbatim) {
        if (!r) {
          r = { messages: verbatim }
        } else if (r.messages) {
          r.messages.push(...verbatim);
        }
      }
      Object.assign(arg, (r || undefined));
    }
    }
    this.messages = arg.messages;
    this.system_prompt = arg.system_prompt;
  }
  
  async fork(opts = {}) {
    let f = new Context({
      config: opts.config || this.config,
      system_prompt: opts.system_prompt || this.system_prompt,
      messages: [ ...(opts.messages || this.messages) ],
      tools: this.tools,
      budget: opts.budget || this.budget,
      layer_config: opts.layer_config || this.layer_config
    });
    // Carry the chat_score turn-score cache across the fork chain so
    // per-iteration compaction re-scores only new/changed turns (avoids
    // prefix rewrites and deep cache invalidation).
    if (this.messages[chatScoreCacheSymbol] && !f.messages[chatScoreCacheSymbol])
      f.messages[chatScoreCacheSymbol] = this.messages[chatScoreCacheSymbol];
    if (opts.layers) await f.compact(opts);
    return f;
  }
  
  clone() {
    return new Context({
      config: this.config,
      system_prompt: this.system_prompt,
      messages: [ ...(this.messages) ],
      tools: this.tools,
      budget: this.budget,
      layer_config: this.layer_config
    });
  }

  getBudget(overrides) {
    let budget = { ...overrides },
        ctx = this.config.get('context_window'),
        config = CONTEXT_CONFIGS[this.aggression_level],
        bname;
    
    // Calculate reserved tokens (system_prompt + tools schema + generation_buffer + verbatim_messages)
    const systemPromptTokens = Context.estimate(this.system_prompt) + this.toolsEstimate;
    const generationBuffer = this.aggression_level === 'medium' ? 256 : 
                           (this.aggression_level === 'high' || this.aggression_level === 'xhigh') ? 512 : 0;
    
    // Sum tokenCount for verbatim messages
    const verbatimTokens = Array.isArray(this.messages) 
      ? this.messages.reduce((sum, msg) => sum + (msg.verbatim && msg.tokenCount ? msg.tokenCount : 0), 0)
      : 0;
    
    const reserved = systemPromptTokens + generationBuffer + verbatimTokens;
    
    // Calculate target saturation percentage (55% for medium, lower for higher aggression)
    const targetSaturation = config.saturation || 0.55;
    
    // Budget is the available tokens after reserving space for non-compactable items
    budget.reserved = reserved;
    budget.target_saturation = targetSaturation;
    budget.available = Math.max(0, (ctx * targetSaturation) - reserved);
    
    // Keep existing budget fields for backward compatibility
    for (bname of Object.keys(config.budget)) {
      if (!(bname in budget)) {
        budget[bname] = ctx * this.resolveValue(config.budget[bname]);
      }
    }
    
    return budget;
  }
  
  getLayerConfig(layerName) {
    let config = CONTEXT_CONFIGS[this.aggression_level],
        layer_config = { saturation: config.saturation, ...(Context.BASE_LAYER_CONFIG[layerName]) };
    if (config.layers[layerName]) Object.assign(layer_config, config.layers[layerName]);
    if (this.layer_config && layerName in this.layer_config)
      Object.assign(layer_config, this.layer_config[layerName] || undefined);
    for (let opt in layer_config) {
      layer_config[opt] = this.resolveValue(layer_config[opt]);
    }
    return layer_config;
  }

  resolveValue(v) {
    if (typeof v !== 'function') return v;
    return v.call(this, this.config.get('context_window'));
  }
  
  static estimate(s) {
    return Math.ceil(ANSI.measure(s) / 3.5); // rough estimate: 3.5 char/tok
  }
  static transcript(ms) {
    if (!ms || !ms.length) return '';
    return ms.map(m => `${m.role}: ${m.content}`).join('\n');
  }
  // The fields that actually ship to the endpoint (kept in sync with
  // Agent's API_MESSAGE_KEYS whitelist). transcript() is a human-readable
  // join for summarization/export — it drops tool_calls and framing, so it
  // must never be used for token estimation.
  static WIRE_KEYS = ['role', 'content', 'tool_calls', 'tool_name', 'reasoning_content', 'tool_call_id'];
  static wireMessage(m) {
    const out = {};
    for (const key of Context.WIRE_KEYS) {
      if (m[key] !== undefined) out[key] = m[key];
    }
    return out;
  }
  // Token estimate of the actual API payload for these messages: the wire
  // projection (including tool_calls JSON and framing), which is what the
  // model's tokenizer sees.
  static wireEstimate(ms) {
    if (!ms || !ms.length) return 0;
    // Mirrors the Agent's payload drop: clientOnly and hidden messages never
    // ship, so they must not count toward the estimate either.
    return ms
      .filter(m => !m?.clientOnly && !m?.hidden)
      .reduce((sum, m) => sum + Context.estimate(JSON.stringify(Context.wireMessage(m))), 0);
  }
  static aggressionLevel(ctx_win) {
    const levels = Object.entries(CONTEXT_CONFIGS)
      .filter(([, cfg]) => cfg.max_context_window !== null)
      .sort((a, b) => a[1].max_context_window - b[1].max_context_window);

    for (let [level, cfg] of levels) {
      if (ctx_win <= cfg.max_context_window)
        return level;
    }
    // fall back to lowest aggression level (no limit)
    return 'low';
  }
}

module.exports = Context;