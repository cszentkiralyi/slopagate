'use strict';

const SEPARATOR_PATTERN = /(&&|\|\||;|\|)/;

// Matches a heredoc operator (<< or <<-) followed by an optional delimiter
// quote. Captures the quote char (if any) and the delimiter word.
// Matches a heredoc operator (<< or <<-) and captures: group 1 = '-' if <<-
// (strip tabs), group 2 = full operator text, group 3 = optional quote char,
// group 4 = delimiter word.
const HEREDOC_OPERATOR_RE = /<<(-)?\s*(['"]?)([^\s'"\n<>]+)/;

// A heredoc terminator is valid when the delimiter word is followed by
// end-of-input, a newline, optional whitespace, or a compound-command
// separator (&&, ||, ;, |).
function isHeredocTerminatorEnd(str, after) {
  let j = after;
  if (j >= str.length) return true;
  while (j < str.length && /\s/.test(str[j])) j++;
  if (j >= str.length) return true;
  const ch = str[j];
  if (ch === '\n') return true;
  return ch === '&' || ch === '|' || ch === ';';
}

// Replace heredoc regions (the operator through its terminator line) with
// opaque placeholder tokens so that newlines and separators inside a heredoc
// body do not split the command. Returns the masked string plus a map of
// placeholder -> original heredoc text.
function protectHeredocs(raw) {
  const replacements = new Map();
  let result = '';
  let i = 0;

  while (i < raw.length) {
    const match = raw.slice(i).match(HEREDOC_OPERATOR_RE);
    if (!match) {
      result += raw.slice(i);
      break;
    }

    const operatorStart = i + match.index;
    const quoted = match[2] !== '';
    const delimiter = match[3];
    const stripTabs = match[1] === '-';
    const operatorLen = match[0].length;
    const delimLen = delimiter.length + (quoted ? 2 : 0);
    const delimEnd = operatorStart + operatorLen;

    // Find the terminator: the delimiter word at the start of a line
    // (optionally preceded by tabs when <<- is used), followed by a newline
    // or end of input.
    let scan = delimEnd;
    let terminatorEnd = -1;
    while (scan <= raw.length) {
      let lineScan = scan;
      if (stripTabs) {
        while (lineScan < raw.length && raw[lineScan] === '\t') lineScan++;
      }
      const isTerminator = raw.slice(lineScan, lineScan + delimLen) === delimiter;
      const after = lineScan + delimLen;
      if (isTerminator && isHeredocTerminatorEnd(raw, after)) {
        terminatorEnd = after;
        break;
      }
      const nl = raw.indexOf('\n', scan);
      if (nl === -1) break;
      scan = nl + 1;
    }

    const heredocText = terminatorEnd === -1
      ? raw.slice(operatorStart)
      : raw.slice(operatorStart, terminatorEnd);

    const placeholder = `\u0000H${replacements.size}\u0000`;
    replacements.set(placeholder, heredocText);
    result += raw.slice(i, operatorStart) + placeholder;
    i = terminatorEnd === -1 ? raw.length : terminatorEnd;
  }

  return { masked: result, replacements };
}

function restoreHeredocs(text, replacements) {
  if (replacements.size === 0) return text;
  return text.replace(/\u0000H(\d+)\u0000/g, (m, idx) => replacements.get(`\u0000H${idx}\u0000`) || m);
}

// Splits on compound separators (&&, ||, ;, |) while treating quoted
// regions as opaque: separators inside 'single' or "double" quotes (or
// after a backslash) belong to the argument and must not split the command.
// Without this, script bodies like node -e "for(i=0;i<3;i++) ..." get
// shredded at their ; and , punctuation, producing garbage sub-commands
// that the permission gate then rejects.
function splitCompound(raw) {
  const commands = [];
  let current = '';
  let quote = null;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];

    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        current += raw[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }

    if (ch === '\\') {
      // Escape: keep the escaped char (and the backslash, as tokenizer does)
      current += ch;
      if (i + 1 < raw.length) { current += raw[i + 1]; i += 2; continue; }
      i++;
      continue;
    }

    if (ch === '\'' || ch === '"') {
      quote = ch;
      current += ch;
      i++;
      continue;
    }

    if (ch === '&' || ch === '|' || ch === ';') {
      // A lone & is not a separator: it's redirect sugar (2>&1) or
      // backgrounding. &&, ||, ;, and | all split commands.
      const doubled = (ch === '&' || ch === '|') && raw[i + 1] === ch;
      if (ch === ';' || ch === '|' || doubled) {
        if (current.trim()) commands.push(current.trim());
        current = '';
        if (doubled) i++;
        i++;
        // skip whitespace after separator
        while (i < raw.length && /\s/.test(raw[i])) i++;
        continue;
      }
      current += ch;
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  if (current.trim()) commands.push(current.trim());
  return commands;
}

// True-ARGV tokenizer: produces one token per shell word.
//
// A word ends only at unquoted whitespace. Quoted runs (single, double),
// command substitutions ($(...) recursing over nested substitutions, and
// backticks), and heredoc operators+bodies are glued into the surrounding
// word, so `node -e "some script" --x` yields ['node', '-e', 'some script',
// '--x'] and `a$(b)c` stays one token. Double-quote escapes are resolved
// (\" -> ", \\ -> \); single quotes are literal. Redirect ops (>, >>, <)
// stand alone; dup-redirect sugar like 2>&1 stays one opaque token.
function tokenize(command) {
  const tokens = [];
  let current = '';
  let started = false; // current word has at least one character
  let i = 0;

  const flush = () => {
    if (started) tokens.push(current);
    current = '';
    started = false;
  };

  // Capture a balanced $() expression starting at the '$'. Quotes and
  // nested $() are respected inside (recursion over nested commands).
  const captureDollarParen = () => {
    let expr = '$(';
    i += 2; // skip '$('
    let depth = 1;
    let q = null;
    while (i < command.length && depth > 0) {
      const ch = command[i];
      if (q) {
        expr += ch;
        if (ch === '\\' && q === '"' && i + 1 < command.length) {
          expr += command[i + 1];
          i += 2;
          continue;
        }
        if (ch === q) q = null;
        i++;
        continue;
      }
      if (ch === '\'' || ch === '"') { q = ch; expr += ch; i++; continue; }
      if (ch === '\\' && i + 1 < command.length) {
        expr += ch + command[i + 1];
        i += 2;
        continue;
      }
      if (ch === '$' && command[i + 1] === '(') {
        depth++;
        expr += '$(';
        i += 2;
        continue;
      }
      if (ch === ')') {
        depth--;
        expr += ')';
        i++;
        continue;
      }
      expr += ch;
      i++;
    }
    return expr;
  };

  const captureBackticks = () => {
    let expr = '`';
    i++; // skip opening backtick
    while (i < command.length && command[i] !== '`') {
      if (command[i] === '\\' && i + 1 < command.length) {
        expr += command[i] + command[i + 1];
        i += 2;
        continue;
      }
      expr += command[i];
      i++;
    }
    if (i < command.length) { expr += '`'; i++; }
    return expr;
  };

  // Capture a heredoc operator + delimiter + body as one raw chunk.
  const captureHeredoc = () => {
    let j = i;
    let stripTabs = false;
    if (command[j + 2] === '-') {
      stripTabs = true;
      j += 3;
    } else {
      j += 2;
    }
    // Skip whitespace after the operator.
    while (j < command.length && /\s/.test(command[j])) j++;
    // Read the delimiter (optionally quoted).
    let quote = '';
    if (command[j] === "'" || command[j] === '"') {
      quote = command[j];
      j++;
    }
    let delimiter = '';
    while (j < command.length && command[j] !== quote && !/\s/.test(command[j])) {
      delimiter += command[j];
      j++;
    }
    if (quote) j++; // skip closing quote
    // Find the terminator line.
    let end = j;
    while (end < command.length) {
      let lineStart = end;
      if (stripTabs) {
        while (lineStart < command.length && command[lineStart] === '\t') lineStart++;
      }
      if (command.slice(lineStart, lineStart + delimiter.length) === delimiter) {
        const after = lineStart + delimiter.length;
        if (isHeredocTerminatorEnd(command, after)) {
          end = after;
          break;
        }
      }
      const nl = command.indexOf('\n', end);
      if (nl === -1) {
        end = command.length;
        break;
      }
      end = nl + 1;
    }
    const text = command.slice(i, end);
    i = end;
    return text;
  };

  while (i < command.length) {
    const ch = command[i];

    // Redirect operators stand alone as tokens. A '>' or '<' that directly
    // follows a digit is dup-redirect sugar (2>&1, <&-): glue it into the
    // current word so it stays one opaque token.
    if ((ch === '>' || ch === '<') && /[\d-]/.test(current)) {
      current += ch;
      i++;
      if (command[i] === ch) { current += command[i]; i++; }
      if (command[i] === '&') {
        current += '&';
        i++;
        while (i < command.length && /[\d-]/.test(command[i])) { current += command[i]; i++; }
      }
      started = true;
      continue;
    }

    // Redirect operators stand alone as tokens.
    if (ch === '>' || ch === '<') {
      if (command[i + 1] === '<') {
        // Heredoc: operator + delimiter + body is one token.
        flush();
        current = captureHeredoc();
        started = true;
        flush();
        continue;
      }
      flush();
      let op = ch;
      if (command[i + 1] === ch && command[i + 2] !== '>') { op += ch; i += 2; }
      else i += 1;
      // dup-redirect sugar: >&N, <&N, <&- stays one opaque token.
      if (command[i] === '&') {
        op += '&';
        i++;
        while (i < command.length && /[\d-]/.test(command[i])) { op += command[i]; i++; }
      }
      current = op;
      started = true;
      flush();
      continue;
    }

    // Whitespace ends a word.
    if (/\s/.test(ch)) {
      flush();
      i++;
      continue;
    }

    // $() command substitution (recurses over nested substitutions).
    if (ch === '$' && command[i + 1] === '(') {
      current += captureDollarParen();
      started = true;
      continue;
    }

    // Backtick interpolation.
    if (ch === '`') {
      current += captureBackticks();
      started = true;
      continue;
    }

    // Double quotes: resolve escapes, glue into the current word.
    if (ch === '"') {
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === '\\' && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) {
          current += command[i + 1];
          i += 2;
        } else {
          current += command[i];
          i++;
        }
      }
      if (i < command.length) i++; // skip closing "
      started = true;
      continue;
    }

    // Single quotes: literal, glue into the current word.
    if (ch === "'") {
      i++;
      while (i < command.length && command[i] !== "'") {
        current += command[i];
        i++;
      }
      if (i < command.length) i++; // skip closing '
      started = true;
      continue;
    }

    // Backslash escape outside quotes.
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i];
      current += command[i + 1];
      started = true;
      i += 2;
      continue;
    }

    current += ch;
    started = true;
    i++;
  }

  flush();
  return tokens;
}

// Heredoc replacements shared across a single parse() call so placeholder
// restoration inside parseCommand matches what protectHeredocs produced.
let _currentHeredocs = new Map();

// Canonical form used for permission gating: whitespace-normalized tokens
// joined by single spaces, heredoc bodies replaced by opaque placeholders.
// Quote-stripping means this differs from the shell's raw text, but token
// boundaries are preserved, so prefix patterns match on word boundaries
// instead of mid-token.
function gateForm(tokens) {
  return tokens.join(' ');
}

function parseCommand(input) {
  const raw = restoreHeredocs(input, _currentHeredocs);
  const tokens = tokenize(raw);
  if (tokens.length === 0) {
    return { input, raw, gate: raw.trim(), tokens: [], command: null, hasHeredoc: false };
  }

  return {
    input,
    raw,
    gate: gateForm(tokens),
    tokens,
    command: tokens[0],
    hasHeredoc: tokens.some(t => t.startsWith('<<')),
  };
}

// Input cap, applied before parsing: a command longer than this is cut and
// the final word gets an ellipsis so the truncation is visible rather than
// silently presenting a prefix of a huge argument as if it were complete.
// Everything downstream (tokens, scopes, display) sees only this bounded
// text, so nothing megabyte-long can reach the permission cache.
// -1 means unlimited.
const MAX_INPUT_CHARS = 512;

const ELLIPSIS = '…';

function clampInput(raw) {
  if (MAX_INPUT_CHARS === -1 || raw.length <= MAX_INPUT_CHARS) return raw;
  const cut = raw.slice(0, MAX_INPUT_CHARS);
  // End on a word boundary when one is available, so the ellipsis lands
  // after the last whole word instead of mid-word.
  const lastSpace = Math.max(
    cut.lastIndexOf(' '), cut.lastIndexOf('\n'), cut.lastIndexOf('\t'),
  );
  const head = lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
  return `${head.trimEnd()}${ELLIPSIS}`;
}

// Proposed permission scopes for a command's token list: the full ARGV
// word, then each natural full-word prefix truncated with ' *', longest
// first. Matching is always whole-word, so `node -e *` never matches
// `node -edit`.
function scopes(tokens) {
  const out = [];
  if (tokens.length === 0) return out;
  out.push(gateForm(tokens));
  for (let k = tokens.length - 1; k >= 1; k--) {
    out.push(tokens.slice(0, k).join(' ') + ' *');
  }
  return out;
}

// A redirect token is a standalone op (>, >>, <) or dup-redirect sugar
// (>&N, <&N, <&-). Heredoc tokens contain newlines and are NOT redirects.
function isRedirect(tok) {
  if (tok.indexOf('\n') !== -1) return false;
  return /^[<>]{1,2}$/.test(tok)
    || /^>[&>]/.test(tok)
    || /^<[&]/.test(tok);
}

const WRITE_REDIRECT_RE = new RegExp(String.raw`^>>?$`);

function hasWriteRedirects(parsed) {
  return parsed.tokens.some(t => WRITE_REDIRECT_RE.test(t));
}

function splitByNewlines(raw) {
  // Split on \n or literal \n only when outside quotes, preserving quoted
  // content as a single unit.
  const parts = [];
  let current = '';
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];

    // Handle double quotes
    if (ch === '"') {
      current += ch;
      i++;
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === '\\' && i + 1 < raw.length) {
          current += raw[i] + raw[i + 1];
          i += 2;
        } else {
          current += raw[i];
          i++;
        }
      }
      if (i < raw.length) { current += raw[i]; i++; } // closing "
      continue;
    }

    // Handle single quotes
    if (ch === "'") {
      current += ch;
      i++;
      while (i < raw.length && raw[i] !== "'") {
        current += raw[i];
        i++;
      }
      if (i < raw.length) { current += raw[i]; i++; } // closing '
      continue;
    }

    // Handle literal \n (escaped)
    if (ch === '\\' && raw[i + 1] === 'n') {
      if (current.trim()) parts.push(current.trim());
      current = '';
      i += 2;
      continue;
    }

    // Handle actual newline
    if (ch === '\n') {
      if (current.trim()) parts.push(current.trim());
      current = '';
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parse(input) {
  // Bound the input before anything else: tokens, scopes and the prompt
  // all derive from this, so nothing oversized can reach the cache.
  const raw = clampInput(input.trim());
  if (!raw) {
    return { raw: '', commands: [] };
  }

  _currentHeredocs = protectHeredocs(raw).replacements;
  const { masked, replacements } = protectHeredocs(raw);
  _currentHeredocs = replacements;
  const segments = splitByNewlines(masked);
  const compoundParts = [];
  for (const seg of segments) {
    compoundParts.push(...splitCompound(seg));
  }
  const commands = compoundParts
    .map(part => parseCommand(part))
    // Drop empty-argument-only commands (e.g. `''""` tokenizes to a single
    // empty string, yielding command: null). Real shells treat these as
    // no-ops; the permission gate must not see them as garbage commands.
    // Any word list that reduces to nothing runnable (e.g. `"" -e` where the
    // first word is an empty string) is a no-op, not a command to gate.
    .filter(cmd => cmd.tokens.length > 0 && cmd.command);

  return { raw, commands };
}

module.exports = Object.assign(parse, { hasWriteRedirects, scopes });
