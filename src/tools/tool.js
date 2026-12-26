const path = require('node:path');
const { Logger, truncate } = require('../util.js');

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
  
  #messageCallback = null;

  async run(args, { temppath, message, config } = {}) {
    this.#messageCallback = typeof message === 'function' ? message : null;
    let tool = {
      temppath,
      message: this.#messageCallback,
      config,
    };
    return await this.handler(args, tool);
  }

  // TODO: clean up — this is a temporary hack to pass nounPlural through the event.
  // The aggregator should get nounPlural from a proper toolbox reference, not via the event.
  message({ state, summary, body } = {}) {
    if (this.#messageCallback) {
      this.#messageCallback({ state, summary, body, nounPlural: this.nounPlural, nounSingular: this.nounSingular });
    }
  }
  
  permissions(args) {
    return null;
  }
  
  normalize(args) {
    // Return canonical string for dedup — override in subclasses
    return JSON.stringify(args);
  }
  
  simplifyPath(p) {
    let simplified = path.relative('.', p);
    return (simplified && simplified.length)
      ? (!p || simplified.length < p.length) ? simplified : p
      : '.';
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
  replaySummary(args = {}) {
    const first = Object.values(args).find(v => typeof v === 'string' && v.trim());
    if (!first) return '';
    return truncate(String(first).replaceAll('\n', '\\n'), 50);
  }
  log(x) { Logger.log(`Tool:${this.name} ${x}`); }
}

// Human-readable label for a byte count (output-cap messages).
Tool.formatBytesLabel = (n) => n >= 1024 * 1024
  ? `${Math.round(n / (1024 * 1024))} MB`
  : `${Math.round(n / 1024)} KB`;

module.exports = Tool;
