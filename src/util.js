const fs = require('node:fs');
const crypto = require('node:crypto');
const ANSI = require('./lib/ansi.js');

/* Apply BODY_GLYPH + BODY_INDENT formatting to a body string.
 * First line gets '└ ', subsequent lines get indented to match. */
function formatBodyGlyph(text) {
  if (!text) return text;
  const BODY_GLYPH = '└ ';
  // Indent continuation lines with literal spaces (not a cursor forward
  // move, which the terminal may render narrower than the glyph) to the
  // full width of the glyph + trailing space, so wrapped lines align under
  // the leading text of the first line.
  const BODY_INDENT = ' '.repeat(ANSI.measure(BODY_GLYPH));
  const lines = text.split('\n');
  return lines.map((l, i) => i === 0 ? `${BODY_GLYPH}${l}` : `${BODY_INDENT}${l}`).join('\n');
}

const ID = () => crypto.randomBytes(8).toString('hex');

const lerp = (pct, min, max) => min + (pct * (max - min));

/* Like Gauss, cause Gaussian distribution, but lousy & shifted left-ish
 * ▇▇▅▃▂▁▂▃▄▅▆▇████
 * - 0.9 is amplitude A, we invert so (1 - A) is lowest score
 * - 0.5 is center
 * - 1.2x shrinks curve width by ~10%, maybe silly
 * - 0.25 is std dev (~68% +/- 1sd, 95% <= 2, 99% <= 3, etc)
 * 
 * f : [0, 1] -> (0.1, 1]
 */
const louse = (x) => Math.min(1, 1 - (0.9 * (Math.E ** (- ((x - 0.5) ** 2) / (2 * (0.25 ** 2))))));

const noop = () => {};

let _SeaLogger;
try {
  const { isSea } = require('node:sea');
  if (isSea()) {
    _SeaLogger = { log: noop, warn: noop };
  }
} catch {
  // node:sea not available (pre-20.6 or not in SEA build)
}

class SimpleLogger {
  #stream;
  constructor(path, flags) {
    this.#stream = fs.createWriteStream(path, { flags: flags || 'w' });
  }
  log(x) {
    let s; 
    if (typeof x === 'string') {
      s = x;
    } else {
      x = JSON.stringify(x);
    }
    this.#stream.write(x + '\n');
  }
  warn(x) {
    let s;
    if (typeof x === 'string') {
      s = x;
    } else {
      x = JSON.stringify(x);
    }
    this.#stream.write('[WARN] ' + s + '\n');
  }
};
const Logger = _SeaLogger || new SimpleLogger('debug.log');

/* Swap the log sink in place, so a caller can collect log lines without
 * touching the singleton's identity. Always restores the previous sink. */
function withLogCapture(fn) {
  const original = Logger.log;
  const lines = [];
  Logger.log = (x) => lines.push(typeof x === 'string' ? x : JSON.stringify(x));
  try {
    return fn(lines);
  } finally {
    Logger.log = original;
  }
}

function formatMs(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m > 0 && sec > 0) return `${m}m ${sec}s`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
}

/* Returns true if date is within the last 24 hours. */
function isRecent(dateStr) {
  const diff = Date.now() - new Date(dateStr).getTime();
  return diff < 24 * 60 * 60 * 1000;
}

/* Relative time string: "just now" (<5s), "5s ago", "3m ago", "2d ago", etc. */
function formatRelativeDate(dateStr) {
  const date = new Date(dateStr);
  const now = Date.now();
  const diff = now - date.getTime();
  const absDiff = Math.abs(diff);
  const suffix = diff >= 0 ? ' ago' : '';
  if (absDiff < 5000) return 'just now';
  // Convert to seconds first, then chain standard units
  const seconds = Math.floor(absDiff / 1000);
  const units = [
    [60, 's'],
    [60, 'm'],
    [24, 'h'],
    [7, 'd'],
    [4.345, 'w'],
    [12, 'mo'],
    [Infinity, 'y'],
  ];
  let value = seconds;
  let unitIdx = 0;
  for (let i = 0; i < units.length; i++) {
    const [divisor] = units[i];
    if (value / divisor < 1) {
      unitIdx = i;
      break;
    }
    value /= divisor;
    unitIdx = i + 1;
  }
  const [, label] = units[unitIdx];
  return `${Math.floor(value)}${label}${suffix}`;
}

/* Compact absolute date, e.g. "Jun 21, 2026". */
function formatDate(dateStr) {
  const date = new Date(dateStr);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mon = months[date.getMonth()];
  const day = date.getDate();
  const year = date.getFullYear();
  return `${mon} ${day}, ${year}`;
}

const truncate = (s, max, suffix = '…') => {
  if (!s) return s;
  
  const ANSI_RESET = ANSI.RESET_ESCAPE;
  const plainText = s.replaceAll(ANSI.stripANSIRegex(), '');
  
  if (plainText.length <= max) return s;
  
  // Calculate how much of the original string we need
  const targetLen = max - suffix.length;
  let visualLen = 0;
  let i = 0;
  
  // Walk through the string, counting visual characters
  while (i < s.length && visualLen < targetLen) {
    const char = s[i];
    if (char === '\x1B' && s[i + 1] === '[') {
      // Skip ANSI escape sequence
      let j = i + 2;
      while (j < s.length && /[0-9;:A-Za-z]/.test(s[j])) j++;
      i = j;
    } else {
      visualLen++;
      i++;
    }
  }
  
  return s.substring(0, i) + ANSI_RESET + suffix;
};

/* The one place a turn's end line is written. The live TUI, the scroller and
 * session resume must all show the same words and the same timestamp for the
 * same turn, so they share this formatter and the stored record — recomposing
 * the string per surface is how replayed lines drift out of sync with the ones
 * that were on screen when the turn ended.
 *
 * Takes the *data*, never prose: { elapsed, at, interrupted, phrase }.
 *   elapsed    ms the turn took
 *   at         epoch ms the turn ended
 *   interrupted true when the user aborted
 *   phrase     past-tense activity for a normal turn ("Ran Bash"); ignored
 *              when interrupted
 */
function formatTurnEnd({ elapsed, at, interrupted, phrase } = {}) {
  const elapsedStr = formatMs(elapsed || 0);
  const timeStr = at
    ? new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : '';
  const tail = timeStr ? ` · ${timeStr}` : '';
  const msg = interrupted
    ? `Interrupted after ${elapsedStr}${tail}`
    : `${phrase || 'Worked'} for ${elapsedStr}${tail}`;
  return { msg, color: interrupted ? 160 : 248 };
}

/* ANSI-aware body truncation: limits both line count and line width.
 * Returns text with at most `maxLines` lines, each no longer than `maxLineLen` visual chars.
 * Long lines are stripped of ANSI escapes, truncated, and appended with '…'.
 */
function truncateBody(text, maxLines = 5, maxLineLen = 72) {
  if (!text) return { text, truncated: false };
  const lines = text.split('\n');
  const truncated = lines.length > maxLines;
  return {
    text: lines.slice(0, maxLines).map(line => {
      if (ANSI.measure(line) <= maxLineLen) return line;
      const stripped = line.replaceAll(/\x1B\[[0-9;:]*[A-Za-z]/g, '');
      return truncate(stripped, maxLineLen);
    }).join('\n'),
    truncated,
    totalLines: lines.length,
  };
}

// Cache of frozen chat_score turn scores, stored as a property on the
// message array so it rides along with forks/clones. Lives here (a leaf
// module) to avoid a circular require between context.js and the layer.
const chatScoreCacheSymbol = Symbol.for('slopagate.chat_score.scores');

module.exports = { ID, lerp, louse, Logger, withLogCapture, formatMs, formatRelativeDate, formatDate, isRecent, truncate, truncateBody, formatBodyGlyph, formatTurnEnd, chatScoreCacheSymbol };