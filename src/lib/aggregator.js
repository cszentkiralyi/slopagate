const ANSI = require('./ansi.js');
const { truncate, truncateBody } = require('../util.js');

const MAX_DISPLAY_LINES = 5;
const MAX_LINE_LEN = 60;
const BODY_GLYPH = '└ ';
const BODY_INDENT = ' '.repeat(ANSI.measure(BODY_GLYPH));
const TRUNC_PATTERN = /^\[\+\d+ more\]$/;

function countLines(body) {
  if (!body) return 0;
  const lines = body.split('\n');
  const lastLine = lines[lines.length - 1];
  // Check for standardized truncation indicator "[+N more]"
  const truncMatch = lastLine?.match(TRUNC_PATTERN);
  const count = truncMatch ? lines.length - 1 : lines.length;
  return { count, truncated: !!truncMatch };
}

// Verb phrases for minimal-verbosity mode, per tool group name.
// Unknown tools fall back to generic phrasing ("2 operations").
const MINIMAL_VERBS = {
  Search: 'searched',
  Read: 'read',
  Edit: 'edited',
  Glob: 'listed',
  Bash: 'ran',
  Todo: 'updated',
  Memory: 'updated',
  ActivateSkill: 'activated',
};

function pluralize(n, singular, plural) {
  return `${n} ${n === 1 ? singular : plural}`;
}

// Minimal-verbosity summary of a list of tool calls,
// e.g. "searched 2 patterns, read 1 file". Used live (per event) and
// on session resume, so both paths agree. Each call needs a `name` plus
// optional `nounSingular`/`nounPlural` (from the Tool instance).
function summarizeToolCalls(calls) {
  const counts = new Map();
  for (const call of calls) {
    const name = call?.name;
    if (!name) continue;
    const entry = counts.get(name) || {
      count: 0,
      known: name in MINIMAL_VERBS,
      nounSingular: call.nounSingular || name.toLowerCase(),
      nounPlural: call.nounPlural || 'operations'
    };
    entry.count += 1;
    counts.set(name, entry);
  }
  return formatCounts(counts);
}

// Format a Map of name -> { count, nounSingular, nounPlural } into a summary line.
function formatCounts(counts) {
  const line = [...counts.entries()].map(([name, e]) => {
    const noun = pluralize(e.count, e.nounSingular, e.nounPlural);
    if (!(name in MINIMAL_VERBS)) return noun; // unknown tool: no invented verb
    return `${MINIMAL_VERBS[name]} ${noun}`;
  }).join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

class MessageAggregator {
  constructor(ui, { verbosity = 'aggregated' } = {}) {
    this.interface = ui;
    this.verbosity = verbosity;
    this.#tools = ui?.harness?.toolbox;
    this.#messageInstances = new Map();
    this.#callData = new Map();
    this.#minimalMessageInst = null;
    this.#minimalCounts = new Map();
  }

  message(event) {
    if (this.verbosity === 'minimal') return this.#minimalMessage(event);

    let { callId, group, summary, body, state, nounPlural } = event;

    if (!this.#callData.has(group)) {
      this.#callData.set(group, new Map());
    }

    const callMap = this.#callData.get(group);
    callMap.set(callId, { summary, body, state });

    const states = [...callMap.values()].map(c => c.state);
    const isSpinning = states.some(s => s === 'spinning');
    const finalState = isSpinning ? 'spinning' : (states[states.length - 1] || null);

    const allCalls = [...callMap.values()];
    const summaries = allCalls.map(c => c.summary);
    const uniqueSummaries = [...new Set(summaries)];

    let display;
    if (summaries.length === 1 || uniqueSummaries.length === 1) {
      // Single call: show subject + truncated body
      const subject = `${group}(${summaries[0] || ''})`;
      const wasTruncated = ANSI.measure(subject) > MAX_LINE_LEN;
      const truncated = truncate(subject, MAX_LINE_LEN);
      const fixed = wasTruncated ? truncated + ')' : truncated;
      const truncResult = truncateBody(body, MAX_DISPLAY_LINES, MAX_LINE_LEN);
      const displayBody = truncResult.text;
      const bodyLines = displayBody ? displayBody.split('\n') : [];
      const prefixedBody = bodyLines.map((l, i) => i === 0 ? `${BODY_GLYPH}${l}` : `${BODY_INDENT}${l}`).join('\n');
      const suffix = truncResult.truncated ? `\n${BODY_INDENT}[+${truncResult.totalLines - MAX_DISPLAY_LINES} more]` : '';
      display = {
        subject: fixed,
        body: prefixedBody ? ANSI.fg(prefixedBody + suffix, 248) : null,
        state: finalState
      };
    } else {
      // Multiple calls: show subjects with line counts
      const shownSummaries = uniqueSummaries.slice(-MAX_DISPLAY_LINES);
      const extra = uniqueSummaries.length - shownSummaries.length;

      const bodyLines = shownSummaries.map((s, i, arr) => {
        const prefix = i < arr.length - 1 ? '├ ' : '└ ';
        const callForSummary = allCalls.find(c => c.summary === s);
        const lineCountInfo = countLines(callForSummary?.body);
        let lineTag = '';
        if (lineCountInfo.count > 0) {
          if (lineCountInfo.truncated) {
            lineTag = ` [${lineCountInfo.count}+ lines]`;
          } else {
            lineTag = ` [${lineCountInfo.count} lines]`;
          }
        }
        const colored = ANSI.fg(truncate(s, MAX_LINE_LEN) + lineTag, 248);
        return `${prefix}${colored}`;
      });
      if (extra > 0) {
        bodyLines.unshift(`│ [+${extra} more]`);
      }
      const bodyText = bodyLines.join('\n');
      display = {
        subject: `${group} ${summaries.length} ${nounPlural || 'operations'}`,
        body: bodyText ? ANSI.fg(bodyText, 248) : bodyText,
        state: finalState
      };
    }

    if (!this.#messageInstances.has(group)) {
      this.#messageInstances.set(group, this.interface.addMessage({
        role: 'tool',
        callId,
        ...display
      }));
    } else {
      Object.assign(this.#messageInstances.get(group), display);
    }

    this.interface.draw();
  }

  // Minimal verbosity: no details, just per-tool call counts on a single
  // self-updating line between messages (e.g. "searched 2 patterns, read 1 file").
  #minimalMessage(event) {
    const { group, nounPlural, nounSingular } = event;
    const entry = this.#minimalCounts.get(group) || {
      count: 0,
      nounSingular: nounSingular || group.toLowerCase(),
      nounPlural: nounPlural || 'operations'
    };
    entry.count += 1;
    this.#minimalCounts.set(group, entry);
    // Summarize directly from the raw event counts (the map already holds
    // per-group totals; summarizeToolCalls does its own counting, so pass
    // one pseudo-call per recorded call rather than the aggregated entries).
    const text = summarizeToolCalls(
      [...this.#minimalCounts].flatMap(([name, e]) =>
        Array.from({ length: e.count }, () => ({ name, nounSingular: e.nounSingular, nounPlural: e.nounPlural })))
    );

    if (!this.#minimalMessageInst) {
      this.#minimalMessageInst = this.interface.addMessage({ role: 'tool', content: ANSI.fg(text, 248) });
    } else {
      // StructuredMessage only re-renders via its subject/body setters —
      // assigning .content directly updates nothing visible.
      this.#minimalMessageInst.subject = ANSI.fg(text, 248);
    }
    this.interface.draw();
  }

  reset() {
    this.#messageInstances.clear();
    this.#callData.clear();
    this.#minimalMessageInst = null;
    this.#minimalCounts.clear();
  }

  #messageInstances;
  #callData;
  #minimalMessageInst;
  #minimalCounts;
  // Tool instances, for live noun metadata (set in constructor from the UI's harness).
  #tools;
}

module.exports = { MessageAggregator, summarizeToolCalls, MINIMAL_VERBS };
