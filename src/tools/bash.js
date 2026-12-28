/* Runs shell commands with permission checking */
const { spawnStream } = require('../lib/shell-stream.js');

const parseBash = require('../lib/bash-parser.js');
const { Logger, truncate, truncateBody } = require('../util.js');

const Tool = require('./tool.js');

class BashTool extends Tool {
  name = 'Bash';
  nounPlural = 'commands';
  nounSingular = 'command';
  description = 'Execute a limited set of shell commands: ';
  readonly = false;
  #userScopes = new Map();
  #userPatterns = [];

  parameters = {
    type: 'object',
    properties: {
      command: { type: 'string' }
    },
    required: ['command']
  };

  static SAFE_BASH_CMDS = [
    //{ pattern: 'npm run test', readonly: false },
    { pattern: 'node *', readonly: false },
    { pattern: 'git log *', readonly: true },
    { pattern: 'git show *', readonly: true },
    { pattern: 'git status *', readonly: true },
    { pattern: 'git diff *', readonly: true },
    { pattern: 'git add *', readonly: false },
    { pattern: 'git reset *', readonly: false },
    { pattern: 'git commit *', readonly: false },
    { pattern: 'pwd', readonly: true },
    { pattern: 'sqlite3 *', readonly: false },
    { pattern: './*', readonly: false },
    { pattern: 'echo *', readonly: true },
    { pattern: 'wc *', readonly: true },
    //{ pattern: 'awk*', readonly: false }
  ];
  
  static TOOL_HINTS = [
    { pattern: 'cat <<* *', hint: 'Edit' },
    { pattern: 'sed *', hint: 'Edit' },
    { pattern: 'cat *', hint: 'Read' },
    { pattern: 'head *', hint: 'Read' },
    { pattern: 'tail *', hint: 'Read' },
    { pattern: 'ls *', hint: 'Glob' },
    { pattern: 'find *', hint: 'Glob' },
    { pattern: 'grep *', hint: 'Search' },
  ];

  // Write-redirected commands whose output is a literal body: the model is
  // writing text to a file, so steer it to Edit (exact-match edits, clean
  // per-path permission scope) instead of heredoc/echo redirection.
  static WRITE_HINT_CMDS = new Set(['cat', 'echo', 'printf']);

  constructor(props) {
    super(props || {});
    Object.assign(this, props);
    
    let base_cmds = new Set();
    BashTool.SAFE_BASH_CMDS.map(c => c.pattern.split(' ')[0]).forEach(c => base_cmds.add(c));
    this.description += Array.from(base_cmds.values()).sort().join(', ');
    
    // Merge user-scoped patterns into the permission check
    if (props?.userScopes && props.userScopes.size > 0) {
      this.#userPatterns = [...props.userScopes.keys()].map(pattern => ({
        pattern, readonly: true  // user-approved commands default to read-only safety
      }));
    } else {
      this.#userPatterns = [];
    }
  }

  // Pattern matching over a command's ARGV tokens. A pattern is split on
  // whitespace into words. A '*' word matches any token(s) — so 'node *'
  // covers 'node -e "x"', 'git log *' matches bare 'git log', and a bare
  // '*' matches anything ('echo*' covers every echo). Any other pattern
  // word must equal a token exactly, in order — whole-word equality, never
  // partial ('node -edit' does not match 'node -e').
  static #matchesTokens(pattern, tokens) {
    const parts = pattern.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    let i = 0;
    for (const part of parts) {
      if (part === '*') return i <= tokens.length;
      if (i >= tokens.length || tokens[i] !== part) return false;
      i++;
    }
    return i === tokens.length;
  }

  // Matches a stored pattern against a parsed command (or a raw gate
  // string for legacy callers/tests).
  static #matchesPattern(pattern, cmd) {
    const tokens = cmd && cmd.tokens;
    if (Array.isArray(tokens)) return BashTool.#matchesTokens(pattern, tokens);
    // String fallback: whitespace-normalized command text.
    const command = typeof cmd === 'string' ? cmd : String(cmd.gate || '');
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1).trimEnd();
      if (prefix === '') return true;
      if (!command.startsWith(prefix)) return false;
      return command.length === prefix.length || command[prefix.length] === ' ';
    }
    return command === pattern;
  }

  permissionGate(cmd) {
    const matches = ({ pattern, readonly }) =>
      !this.readonly || readonly
        ? BashTool.#matchesPattern(pattern, cmd)
        : false;

    // Check user-scoped patterns first (more permissive), then built-in
    if (this.#userPatterns.some(matches)) return true;
    return BashTool.SAFE_BASH_CMDS.some(matches);
  }

  // Hint selection is structural: a write redirect (> / >>) means the model
  // is writing a file. When the command's body is literal text (echo, printf,
  // heredoc cat — i.e. it's not in the computing-command list), hint Edit.
  // Compute-with-redirect (node script > out) falls through to normal hints.
  static COMPUTE_CMDS = new Set(['node', 'sqlite3', 'python', 'python3']);

  toolHint(cmd) {
    const hasWriteRedirect = parseBash.hasWriteRedirects(cmd);
    if (hasWriteRedirect && !BashTool.COMPUTE_CMDS.has(cmd.command)) {
      return { hint: 'Edit' };
    }
    return BashTool.TOOL_HINTS.find(({ pattern }) =>
      BashTool.#matchesPattern(pattern, cmd.gate));
  }

  // Human-readable, bounded name for error messages. Never echo long
  // command text (script bodies, commit messages) back at the model.
  static #describeCommand(cmd) {
    const name = (tok) => String(tok || '').trim().slice(0, 40);
    const base = name(cmd.command);
    // Non-compound commands: a flag-led second token (e.g. 'node --test')
    // is part of the meaningful name, not a subcommand to drop.
    const second = cmd.tokens[1];
    const group = cmd.subcommand || (second && second.startsWith('-') ? second : null);
    return group ? `${base} ${name(group)}` : base;
  }

  async handler(args, tool) {
    const { command } = args;
    const parsed = parseBash(command);
    if (parsed.commands.length === 0) return '';

    // Gate: reject if any sub-command fails (deduped messages)
    const errors = new Set();
    for (const cmd of parsed.commands) {
      if (!this.permissionGate(cmd.gate)) {
        errors.add(`Error: command "${BashTool.#describeCommand(cmd)}" not allowed.`);
      }
    }
    if (errors.size) return [...errors].join('\n');

    let summary = truncate(command.replaceAll('\n', '\\n'), 50);
    tool.message({ state: 'spin', summary });

    let maxLines = Tool.RAW_OUTPUT_MAX_LINES;

    let resolve;
    const promise = new Promise(r => { resolve = r; });
    
    const maxOutputBytes = tool.config?.get('max_output_bytes');
    spawnStream(command, {
      throttleMs: 33,
      maxOutputBytes,
      onStdout: (chunk) => {
        tool.message({ state: 'spin', summary, body: chunk.toString() });
      },
      onExit: (err, result) => {
        if (err) {
          tool.message({ state: 'error', summary, body: err.message });
          resolve(`Error: ${err.message}`);
          return;
        }
        let stdout = result.stdout.trim();
        let stderr = result.stderr.trim();
        // Prefer stderr when present (matches old exec semantics)
        let output = stderr.length ? stderr : stdout;
        let sliced = output.split('\n').slice(0, maxLines);
        let missing = output.split('\n').length - sliced.length;
        if (missing > 0) sliced.push(`[+${missing} more]`);
        if (result.truncated) sliced.push(`[output exceeded ${Tool.formatBytesLabel(maxOutputBytes)}, command killed]`);
        tool.message({ state: 'done', summary, body: sliced.join('\n') });
        resolve(sliced.join('\n'));
      }
    });
    
    return promise;
  }

  normalizeFor(args) {
    if (!args || !args.command) return null;
    return [args.command];
  }

  permissionsFor(args) {
    const { command } = args;
    const parsed = parseBash(command);
    if (parsed.commands.length === 0) return null;

    const results = [];
    const seen = new Set();
    for (const cmd of parsed.commands) {
      if (!this.permissionGate(cmd)) {
        const name = BashTool.#describeCommand(cmd);
        const hintMatch = this.toolHint(cmd);
        const message = hintMatch
          ? `Error: command "${name}" not allowed, use "${hintMatch.hint}" tool instead`
          : `Error: command "${name}" not allowed.`;
        if (!seen.has(message)) {
          seen.add(message);
          results.push({ message });
        }
        continue;
      }

      // Readonly commands skip permission prompts entirely, unless they have write redirects
      const isReadonly = BashTool.SAFE_BASH_CMDS.some(({ pattern, readonly }) =>
        readonly && BashTool.#matchesPattern(pattern, cmd));
      if (isReadonly && !parseBash.hasWriteRedirects(cmd)) continue;

      // Common-ancestor scopes over real ARGV words: the exact command is
      // the default scope; parents are its natural full-word prefixes,
      // longest first ('node -e "s1" x' -> 'node -e "s1" *' -> 'node -e *'
      // -> 'node *'). Matching is whole-word, so an approved 'node -e *'
      // covers later 'node -e "s2"' but never 'node -edit'.
      results.push({
        scope: cmd.gate,
        parents: parseBash.scopes(cmd.tokens).slice(1)
      });
    }

    if (results.length === 0) return null;
    return results;
  }
}

module.exports = BashTool;
