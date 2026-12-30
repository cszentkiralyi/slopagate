const path = require('node:path');
const { Logger, truncate } = require('../util.js');

/* Everything a tool handler may touch for one call: the arguments, the live
 * config, the per-session temp dir, the UI message channel, and the harness.
 * Built once per tool:call by Toolbox. message is idempotent — tools emit
 * spin/done/error updates through it and the UI correlates them per call.
 * Plugin tools receive the same shape via PluginContext.tools.register(). */
class ToolContext {
  constructor({ temppath = null, config = null, message = null, harness = null, args = null } = {}) {
    this.temppath = temppath;
    this.config = config;
    // Progress/status channel for this call: tools emit {state, summary, body}
    // and the UI correlates them per call. Idempotent so callers never guard.
    this.message = message || (() => {});
    this.harness = harness;
    this.args = args || {};
  }

  /* Path relative to the project root, preferring whichever is shorter. Free
   * function on the context (not a Tool method) so plugin tools get it too. */
  simplifyPath(p) {
    const rel = path.relative('.', p);
    return (rel && rel.length) ? (!p || rel.length < p.length) ? rel : p : '.';
  }
}

class Tool {
  static TRIM_MSG = '[...trimmed tool output...]';
  static RAW_OUTPUT_MAX_LINES = 300;
  name;
  nounPlural = 'operations';
  nounSingular = 'operation';
  description;
  readonly = false;
  ttl = 5
  parameters;
  // Uncommenting this blocks any subclasses from defining a message()
  // method, which is absolute bullshit.
  // handler;
  // message; 
  
  get spec() {
    return {
      'type': 'function',
      'function': {
        'name': this.name,
        'description': this.description || this.name,
        'parameters': this.parameters,
      }
    };
  }
  get json() { return JSON.stringify(this.spec); }
  
  constructor(props = {}) {
    this.harness = props?.harness || null;
  }
  
  async run(args, context = {}) {
    const ctx = context instanceof ToolContext ? context : new ToolContext(context);
    ctx.args = args;
    // Back-compat: legacy subclasses that still call this.message() internally
    this.#context = ctx;
    return await this.handler(args, ctx);
  }

  #context = null;

  // TODO: clean up — this is a temporary hack to pass nounPlural through the event.
  // The aggregator should get nounPlural from a proper toolbox reference, not via the event.
  message({ state, summary, body } = {}) {
    const cb = this.#context?.message;
    if (cb) {
      cb({ state, summary, body, nounPlural: this.nounPlural, nounSingular: this.nounSingular });
    } else {
      /* No context means no event sinks, so the status update is dropped on the
       * floor. That only happens if a tool calls this outside run(), which is
       * what sets #context; say so in the log rather than swallowing it. */
      this.log(`message dropped, no context: ${summary ?? state ?? 'unknown'}`);
    }
  }

  /* Permission requirements for this call: an ARRAY of entries, each either
   * { message } — a denial, the call never runs — or { scope, parents } — a
   * promptable scope. Return null/[] for tools that need no approval. Both
   * callers read the array shape (harness.#classifyToolCall and program.js
   * hookToolCall), so a single object here silently disables approval. */
  permissions(args, context = {}) {
    const ctx = context instanceof ToolContext ? context : new ToolContext({ args });
    return this.permissionsFor(args, ctx);
  }

  // Override in subclasses; implementations should use args only.
  permissionsFor(args, context) {
    return null;
  }

  // Canonical fields for dedup — override in subclasses via normalizeFor.
  normalize(args, context) {
    return this.normalizeFor(args, context);
  }

  normalizeFor(args, context) {
    // Return canonical string for dedup — override in subclasses
    return JSON.stringify(args);
  }

  replaySummary(args = {}, context = {}) {
    const ctx = context instanceof ToolContext ? context : new ToolContext({ args });
    return this.replaySummaryFor(args, ctx);
  }

  /* One-line label reconstructed from arguments. The default is the first
   * string argument, which is right for most tools (path, command, pattern). */
  replaySummaryFor(args) {
    const first = Object.values(args).find(v => typeof v === 'string' && v.trim());
    if (!first) return '';
    return truncate(String(first).replaceAll('\\n', '\\\\n'), 50);
  }

  aggregate(n) {
    return `${this.name} ${n} ${this.nounPlural}`;
  }

  /* One-line label for this call, reconstructed from its arguments. Live calls
   * derive their own summary inside handler(), but nothing persists it: a
   * stored `role: 'tool'` result carries only { content, tool_call_id,
   * tool_name }, so the transcript/scroller replay had no summary to render and
   * showed `Bash()` instead of `Bash(cat file)`. Override to reproduce what the
   * live handler showed; the default is the first string argument, which is
   * right for most tools (path, command, pattern). */
  log(x) { Logger.log(`Tool:${this.name} ${x}`); }
}

// Human-readable label for a byte count (output-cap messages).
Tool.formatBytesLabel = (n) => n >= 1024 * 1024
  ? `${Math.round(n / (1024 * 1024))} MB`
  : `${Math.round(n / 1024)} KB`;

Tool.ToolContext = ToolContext;

module.exports = Tool;
