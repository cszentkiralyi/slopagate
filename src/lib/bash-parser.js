'use strict';

const KNOWN_COMPOUNDS = new Set([
  'git', 'npm', 'docker', 'kubectl', 'yarn', 'pnpm', 'npx', 'bun', 'deno',
  'cargo', 'go', 'rustc', 'tsc', 'jest', 'mocha', 'vitest', 'eslint',
  'prettier', 'pip', 'pip3', 'poetry', 'uv', 'bundle', 'mix', 'gradle',
  'mvn', 'dotnet', 'flutter', 'dart', 'swift', 'xcodebuild', 'pod',
  'brew', 'apt', 'apt-get', 'yum', 'dnf', 'pacman', 'apk', 'zypper',
  'rsync', 'scp', 'ssh', 'make', 'cmake', 'meson', 'scons', 'ant',
  'vite', 'webpack', 'rollup', 'esbuild', 'tailwind', 'postcss',
  'prisma', 'drizzle', 'typeorm', 'sequelize', 'knex',
]);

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
      if (current.trim()) commands.push(current.trim());
      current = '';
      // consume a full separator (&&, ||)
      if ((ch === '&' || ch === '|') && raw[i + 1] === ch) i++;
      i++;
      // skip whitespace after separator
      while (i < raw.length && /\s/.test(raw[i])) i++;
      continue;
    }

    current += ch;
    i++;
  }

  if (current.trim()) commands.push(current.trim());
  return commands;
}

function tokenize(command) {
  const tokens = [];
  let current = '';
  let i = 0;
  let inDollarParen = 0;
  let inBacktick = false;

  while (i < command.length) {
    const ch = command[i];

    // Handle $() nesting
    if (ch === '$' && command[i + 1] === '(' && inDollarParen === 0 && !inBacktick) {
      // Save current token if any
      if (current) {
        tokens.push(current);
        current = '';
      }
      // Capture the whole $() expression
      let depth = 0;
      let expr = '$(';
      i += 2;
      depth = 1;
      while (i < command.length && depth > 0) {
        if (command[i] === '$' && command[i + 1] === '(') {
          expr += '$(';
          depth++;
          i += 2;
        } else if (command[i] === ')') {
          depth--;
          if (depth === 0) {
            expr += ')';
            i++;
          } else {
            expr += ')';
            i++;
          }
        } else {
          expr += command[i];
          i++;
        }
      }
      tokens.push(expr);
      continue;
    }

    // Handle backtick interpolation
    if (ch === '`' && !inDollarParen) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      let expr = '`';
      i++;
      while (i < command.length && command[i] !== '`') {
        expr += command[i];
        i++;
      }
      if (i < command.length) {
        expr += '`';
        i++;
      }
      tokens.push(expr);
      continue;
    }

    // Handle heredoc operators (<< and <<-) as a single opaque token so the
    // embedded newlines in the heredoc body do not split the token.
    if (ch === '<' && command[i + 1] === '<') {
      if (current) {
        tokens.push(current);
        current = '';
      }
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
      tokens.push(command.slice(i, end));
      i = end;
      continue;
    }

    // Handle double quotes
    if (ch === '"' && inDollarParen === 0 && !inBacktick) {
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === '\\' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === '\\')) {
          // Unescape: \" becomes ", \\ becomes \
          current += command[i + 1];
          i += 2;
        } else {
          current += command[i];
          i++;
        }
      }
      if (i < command.length) i++; // skip closing "
      continue;
    }

    // Handle single quotes
    if (ch === "'" && inDollarParen === 0 && !inBacktick) {
      i++;
      while (i < command.length && command[i] !== "'") {
        current += command[i];
        i++;
      }
      if (i < command.length) i++; // skip closing '
      continue;
    }

    // Handle backslash escapes
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i];
      current += command[i + 1];
      i += 2;
      continue;
    }

    // Handle whitespace (separator between tokens)
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  if (current) tokens.push(current);
  return tokens;
}

function classify(command, subcommand, flags, paths) {
  return { command, subcommand, flags, paths };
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
    return { input, raw, gate: raw.trim(), tokens: [], command: null, subcommand: null, flags: [], paths: [], redirects: [], hasHeredoc: false };
  }

  let command = tokens[0];
  let subcommand = null;
  const flags = [];
  const paths = [];
  const redirects = [];

  if (KNOWN_COMPOUNDS.has(command) && tokens.length > 1) {
    subcommand = tokens[1];
    for (let i = 2; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith('--') || tok.startsWith('-')) {
        flags.push(tok);
      } else if (isRedirect(tok)) {
        redirects.push(tok);
      } else {
        paths.push(tok);
      }
    }
  } else {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith('--') || tok.startsWith('-')) {
        flags.push(tok);
      } else if (isRedirect(tok)) {
        redirects.push(tok);
      } else {
        paths.push(tok);
      }
    }
  }

  return { input, raw, gate: gateForm(tokens), tokens, command, subcommand, flags, paths, redirects, hasHeredoc: tokens.some(t => t.startsWith('<<')) };
}

function isRedirect(tok) {
  // Heredoc tokens contain newlines (e.g. "EOF\n...") and are kept as paths,
  // so they are not treated as redirects.
  if (tok.indexOf('\n') !== -1) return false;
  return tok === '>' || tok === '>>' || tok === '<'
    || tok === '>&' || tok === '>>&' || tok === '<&' || tok === '<&-'
    || tok.startsWith('>&') || tok.startsWith('>>&')
    || tok.startsWith('<&') || tok.startsWith('<&-')
    || tok.startsWith('>') || tok.startsWith('>>')
    || tok.startsWith('<') || tok.startsWith('<<');
}

const WRITE_REDIRECT_RE = new RegExp(String.raw`^>>?$`);

function hasWriteRedirects(parsed) {
  return parsed.redirects.some(r => WRITE_REDIRECT_RE.test(r));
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
  const raw = input.trim();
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
    .filter(cmd => cmd.command !== null);

  return { raw, commands };
}

module.exports = Object.assign(parse, { hasWriteRedirects, subcommands: KNOWN_COMPOUNDS });
