// Pure tool-call grouping: turns a stream of tool call events into
// render-ready groups, per configurable verbosity modes.
//
// Modes (least to most verbose):
//   'coalesce' — per-tool counts, adjacent groups merged onto one line
//   'summary'  — per-tool counts, one line per tool ("read 3 files")
//   'adaptive' — one group per contiguous run; 1 call shows description+
//                body, several show a count + description list
//   'list'     — like adaptive's grouped form, but even a single call
//                shows a count + one-item list
//   'barrier'  — never grouped; each call renders standalone; a barrier
//                call closes every open group first
//
// This module is UI-free so the live TUI, session replay, and the
// transcript scroller can all share it.

const ANSI = require('./ansi.js');
const { truncate, truncateBody } = require('../util.js');

const MAX_DISPLAY_LINES = 5;
const MAX_LINE_LEN = 60;
const BODY_GLYPH = '└ ';
const BODY_INDENT = ' '.repeat(ANSI.measure(BODY_GLYPH));
const TRUNC_PATTERN = /^\[\+\d+ more\]$/;

const MODES = ['coalesce', 'summary', 'adaptive', 'list', 'barrier'];

// Verb phrases for count-style modes, per tool group name.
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

// Noun pair for a tool, as { singular, plural }. Tools with their own noun
// metadata use it; anything else falls back to a generic "<tool> operation(s)",
// so a log naming a tool this harness doesn't have still reads sensibly.
function toolNouns(name, e = {}) {
  const label = String(name || 'unknown');
  const generic = `${label} operation`;
  const singular = e.nounSingular || generic;
  // Only the generic singular needs a derived plural; a supplied singular
  // normally arrives with its own plural.
  const plural = e.nounPlural
    || (singular === generic ? `${label} operations` : `${singular}s`);
  return { singular, plural };
}

// Counted noun phrase, e.g. "2 files" / "1 command" / "1 grep operation".
function nounPhrase(name, e = {}) {
  const { singular, plural } = toolNouns(name, e);
  return pluralize(e.count ?? 0, singular, plural);
}



// "searched 2 patterns, read 1 file" from a Map of name -> count entry.
// Unknown tools get no invented verb, just the counted noun phrase.
function formatCounts(counts) {
  const line = [...counts.entries()].map(([name, e]) => {
    const noun = nounPhrase(name, e);
    if (!(name in MINIMAL_VERBS)) return noun; // unknown tool: no invented verb
    return `${MINIMAL_VERBS[name]} ${noun}`;
  }).join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

// Minimal-verbosity summary of a list of tool calls,
// e.g. "searched 2 patterns, read 1 file". Each call needs a `name` plus
// optional `nounSingular`/`nounPlural` (from the Tool instance).
function summarizeToolCalls(calls) {
  const counts = new Map();
  for (const call of calls) {
    const name = call?.name;
    if (!name) continue;
    const entry = counts.get(name) || {
      count: 0,
      name,
      known: name in MINIMAL_VERBS,
      // Leave noun fields undefined when the call didn't supply them; the
      // generic "<tool> operation(s)" fallback in toolNouns handles it.
      nounSingular: call.nounSingular,
      nounPlural: call.nounPlural
    };
    entry.count += 1;
    counts.set(name, entry);
  }
  return formatCounts(counts);
}

function countLines(body) {
  if (!body) return { count: 0, truncated: false };
  const lines = body.split('\n');
  const lastLine = lines[lines.length - 1];
  // Check for standardized truncation indicator "[+N more]"
  const truncMatch = lastLine?.match(TRUNC_PATTERN);
  const count = truncMatch ? lines.length - 1 : lines.length;
  return { count, truncated: !!truncMatch };
}

// 'spin' -> 'spinning', 'error'/'done' pass through (tool state names differ
// from aggregator-internal state names).
function normState(state) {
  if (state === 'spin') return 'spinning';
  return state || null;
}

// Group state derived from member calls: blinking while anything is
// in-progress, otherwise the most recent call's outcome.
function groupState(calls) {
  const states = calls.map(c => normState(c.state));
  if (states.some(s => s === 'spinning')) return 'spinning';
  return states[states.length - 1] || null;
}

function standaloneDisplay(group) {
  const [call] = group.calls;
  const subject = `${group.name}(${call.summary || ''})`;
  const wasTruncated = ANSI.measure(subject) > MAX_LINE_LEN;
  const truncated = truncate(subject, MAX_LINE_LEN);
  const fixed = wasTruncated ? truncated + ')' : truncated;
  const truncResult = truncateBody(call.body, MAX_DISPLAY_LINES, MAX_LINE_LEN);
  const displayBody = truncResult.text;
  const bodyLines = displayBody ? displayBody.split('\n') : [];
  const prefixedBody = bodyLines.map((l, i) => i === 0 ? `${BODY_GLYPH}${l}` : `${BODY_INDENT}${l}`).join('\n');
  const suffix = truncResult.truncated ? `\n${BODY_INDENT}[+${truncResult.totalLines - MAX_DISPLAY_LINES} more]` : '';
  return {
    subject: fixed,
    body: prefixedBody ? ANSI.fg(prefixedBody + suffix, 248) : null,
    state: groupState(group.calls)
  };
}

function listDisplay(group) {
  const calls = group.calls;
  const summaries = calls.map(c => c.summary);
  const uniqueSummaries = [...new Set(summaries)];

  const shownSummaries = uniqueSummaries.slice(-MAX_DISPLAY_LINES);
  const extra = uniqueSummaries.length - shownSummaries.length;

  const bodyLines = shownSummaries.map((s, i, arr) => {
    const prefix = i < arr.length - 1 ? '├ ' : '└ ';
    const callForSummary = calls.find(c => c.summary === s);
    const lineCountInfo = countLines(callForSummary?.body);
    let lineTag = '';
    if (lineCountInfo.count > 0) {
      lineTag = lineCountInfo.truncated ? ` [${lineCountInfo.count}+ lines]` : ` [${lineCountInfo.count} lines]`;
    }
    const colored = ANSI.fg(truncate(s, MAX_LINE_LEN) + lineTag, 248);
    return `${prefix}${colored}`;
  });
  if (extra > 0) {
    bodyLines.unshift(`│ [+${extra} more]`);
  }
  const bodyText = bodyLines.join('\n');
  return {
    // "<Tool> <count> <noun>", e.g. "Read 2 files" / "Grep 1 grep operation".
    subject: (() => {
      const { singular, plural } = toolNouns(group.name, group);
      const n = calls.length;
      return `${group.name} ${n} ${n === 1 ? singular : plural}`;
    })(),
    body: bodyText ? ANSI.fg(bodyText, 248) : bodyText,
    state: groupState(calls)
  };
}

// Render a detail-style group ('adaptive'/'list'/'barrier') into
// { subject, body, state } for display.
function renderDetailGroup(group) {
  if (group.mode === 'list' || group.calls.length > 1) {
    return listDisplay(group);
  }
  return standaloneDisplay(group);
}

// Render a coalesce/summary group into count text ("read 3 files, ran 1 command").
function renderCountText(group) {
  const counts = new Map();
  for (const call of group.calls) {
    const entry = counts.get(call.name) || {
      count: 0,
      nounSingular: call.nounSingular || call.name.toLowerCase(),
      nounPlural: call.nounPlural || 'operations'
    };
    entry.count += 1;
    counts.set(call.name, entry);
  }
  return formatCounts(counts);
}

/**
 * Group tool call events for display.
 *
 * Feed it stored session messages ({ role: 'assistant', tool_calls },
 * { role: 'tool', ... }) or an explicit stream. Re-call after every change
 * and sync your UI with the returned items:
 *
 *   for (const item of result.items) { create-or-update UI for item }
 *   for (const key of result.removed) { remove stale UI for that key }
 *
 * `result.items` is always in first-appearance order and carries the
 * current shape of every open group; a group can shrink or split after a
 * barrier (e.g. an adaptive count-line becomes a standalone call), so the
 * sync must be able to re-shape existing items, not just append.
 *
 * Item kinds:
 *   { kind: 'detail', key, name, subject, body, state }
 *   { kind: 'count',  key, name, text }
 *
 * Options:
 *   mode      — default verbosity for all tools
 *   tools     — { ToolName | lowercase name: { mode } } overrides
 *   forceMode — render every group in this mode regardless of config
 *               (used by the transcript scroller)
 *
 * Group boundaries: a stretch of calls is broken by a visible model
 * message (`{ role: 'assistant'|'model', content: <non-empty> }`) or an
 * explicit `{ kind: 'break' }` item. Otherwise calls to the same tool join
 * the stretch's open group for that tool; a different tool opens a new
 * group. A 'barrier'-mode call closes every open group first (like a
 * break), then renders standalone.
 *
 * @returns {{ items: Array, removed: Set<string> }}
 */
function groupToolCalls(events, opts = {}) {
  const defaultMode = MODES.includes(opts.mode) ? opts.mode : 'adaptive';
  const toolModes = new Map();
  for (const [k, v] of Object.entries(opts.tools || {})) {
    if (v && v.mode && MODES.includes(v.mode)) toolModes.set(k.toLowerCase(), v.mode);
  }
  const forceMode = MODES.includes(opts.forceMode) ? opts.forceMode : null;

  // key -> group for currently open groups
  const open = new Map();
  // keys rendered earlier but no longer open (barrier splits); re-shown
  // until the caller removes them explicitly
  const frozen = new Map();
  // coalesce/summary groups merge onto one shared line item
  const countLine = { key: 'coalesce-line', kind: 'count', name: null, calls: [], mode: 'coalesce' };
  // first-appearance order of every group ever opened
  const order = [];

  const modeFor = (name) => {
    const key = String(name || '').toLowerCase();
    if (toolModes.has(key)) return toolModes.get(key);
    return forceMode || defaultMode;
  };

  const openGroup = (name, mode, call) => {
    const key = `group:${order.length}:${name || 'unnamed'}`;
    const group = {
      key,
      kind: (mode === 'coalesce' || mode === 'summary') ? 'count' : 'detail',
      name,
      nounSingular: call.nounSingular,
      nounPlural: call.nounPlural,
      calls: [call],
      mode
    };
    open.set(key, group);
    order.push(key);
    return group;
  };

  // Close every open group (barrier calls and break items both do this).
  // Closed groups are frozen, not dropped: they stay rendered (a closed
  // group's history remains on screen) and new calls always open fresh
  // groups. `removed` reports which frozen groups are stale so callers
  // can garbage-collect their UI.
  const closeAll = () => {
    for (const [key, group] of open) {
      if (group === countLine) continue;
      open.delete(key);
      frozen.set(key, group);
    }
  };

  // Attach a settled result (state !== 'pending') to the matching pending
  // call — first by callId, else the most recent pending call in the group.
  // Live tools emit multiple events per call (spin updates, then done);
  // those must update one member, not create new ones.
  const settle = (group, entry) => {
    if (!entry.state || entry.state === 'pending') return;
    let target = null;
    if (entry.callId) {
      target = group.calls.find(c => c.callId === entry.callId && c.state === 'pending') || null;
    }
    if (!target) {
      for (let i = group.calls.length - 1; i >= 0; i--) {
        if (group.calls[i].state === 'pending') { target = group.calls[i]; break; }
      }
    }
    if (!target) return;
    Object.assign(target, { state: entry.state });
    if (entry.summary !== undefined) target.summary = entry.summary;
    if (entry.body !== undefined) target.body = entry.body;
    // Noun metadata may arrive only on the settled event (pending calls carry
    // just name + callId), so adopt it when present. Adopt onto the group too:
    // listDisplay reads group.nounPlural, which was captured at openGroup time
    // from the noun-less pending call.
    if (entry.nounSingular !== undefined) {
      target.nounSingular = entry.nounSingular;
      if (group.nounSingular === undefined) group.nounSingular = entry.nounSingular;
    }
    if (entry.nounPlural !== undefined) {
      target.nounPlural = entry.nounPlural;
      if (group.nounPlural === undefined) group.nounPlural = entry.nounPlural;
    }
  };

  const feed = (entry) => {
    const name = entry.name;
    if (!name) return;
    const mode = modeFor(name);
    let target;
    if (mode === 'barrier') {
      closeAll();
      target = openGroup(name, mode, entry);
      settle(target, entry);
      return;
    }
    if (mode === 'coalesce' || mode === 'summary') {
      if (mode === 'coalesce') {
        // All coalesce calls merge onto the single shared count line;
        // per-call noun metadata lives on the members for renderCountText.
        if (!open.has(countLine.key)) {
          countLine.calls = [];
          open.set(countLine.key, countLine);
        }
        target = open.get(countLine.key);
        target.calls.push(entry);
      } else {
        // Summary: per-tool counts stay separate, one group per tool.
        target = null;
        for (const group of open.values()) {
          if (group !== countLine && group.kind === 'count' && group.name === name) {
            target = group;
            break;
          }
        }
        // openGroup already seeds the new group with `entry`; only push when
        // joining an existing group, or every fresh group double-counts.
        if (target) target.calls.push(entry);
        else target = openGroup(name, mode, entry);
      }
      settle(target, entry);
      return;
    }
    // Adaptive/list: a settled event for a known callId updates its pending
    // member; only a new (pending) event joins or opens a group.
    if (entry.state && entry.state !== 'pending') {
      // Prefer an exact callId match in a still-open group of the same tool.
      // A barrier call closes open groups *before* its own result event
      // arrives, so the id must also be checked against frozen groups —
      // otherwise the result falls through and opens a duplicate standalone.
      if (entry.callId) {
        for (const group of open.values()) {
          if (group === countLine || group.name !== name) continue;
          const member = group.calls.find(c => c.callId === entry.callId && c.state === 'pending');
          if (member) { settle(group, entry); return; }
        }
        for (const group of frozen.values()) {
          if (group === countLine || group.name !== name) continue;
          const member = group.calls.find(c => c.callId === entry.callId && c.state === 'pending');
          if (member) { settle(group, entry); return; }
        }
      }
      // No matching pending member: treat as a fresh call (replay without
      // tool results, or an event stream that skipped the pending event).
      // Join an open group of the same tool so results merge onto one group
      // (the old behavior fell back to `|| c.state === 'pending'`, which let
      // a settled event join another tool's group and lose noun metadata).
      target = null;
      for (const group of open.values()) {
        if (group !== countLine && group.kind === 'detail' && group.name === name) {
          target = group;
          break;
        }
      }
      if (!target) target = openGroup(name, mode, entry);
      else target.calls.push(entry);
      return;
    }
    // Pending event: join the stretch's open group for this tool, or open one
    target = null;
    for (const group of open.values()) {
      if (group !== countLine && group.kind === 'detail' && group.name === name) {
        target = group;
        break;
      }
    }
    if (!target) target = openGroup(name, mode, entry);
    else target.calls.push(entry);
  };

  for (const raw of events || []) {
    if (!raw) continue;

    // Explicit break (live: user message, turn end, command, barrier reset)
    if (raw.kind === 'break') { closeAll(); continue; }

    // Stored session messages
    if (raw.role === 'user') { closeAll(); continue; }
    if (raw.role === 'assistant' || raw.role === 'model') {
      if ((raw.content || '').trim()) closeAll();
      if (raw.tool_calls?.length) {
        for (const tc of raw.tool_calls) {
          feed({ name: tc.function?.name, callId: tc.id ?? tc.callId, state: 'pending' });
        }
      }
      continue;
    }
    if (raw.role === 'tool') {
      // Stored tool result: match by call_id to the pending call, or feed
      // as a fresh call if we can't match (e.g. name-only replay).
      feed({
        name: raw.tool_name || raw.name || null,
        callId: raw.tool_call_id ?? raw.callId,
        state: raw.state || 'done',
        summary: raw.summary,
        body: raw.content ?? raw.body,
        nounSingular: raw.nounSingular,
        nounPlural: raw.nounPlural
      });
      continue;
    }

    // Live tool:message event
    feed({
      name: raw.name || raw.group,
      callId: raw.callId,
      state: raw.state || 'pending',
      summary: raw.summary,
      body: raw.body,
      nounSingular: raw.nounSingular,
      nounPlural: raw.nounPlural
    });
  }

  // Build render items in first-appearance order: open groups and frozen
  // (closed) groups both stay rendered; the count line goes last.
  const items = [];
  const removed = new Set();
  const render = (group) => {
    if (group === countLine) return;
    if (group.kind === 'detail') {
      const { subject, body, state } = renderDetailGroup(group);
      items.push({ kind: 'detail', key: group.key, name: group.name, subject, body, state });
    } else {
      items.push({ kind: 'count', key: group.key, name: group.name, text: renderCountText(group) });
    }
  };
  const seen = new Set();
  for (const key of order) {
    const group = open.get(key) || frozen.get(key);
    if (!group || !group.calls.length || seen.has(key)) continue;
    seen.add(key);
    render(group);
  }
  for (const [key, group] of frozen) {
    if (!seen.has(key) && group.calls.length) {
      seen.add(key);
      render(group);
    }
  }
  const line = open.get(countLine.key);
  if (line && line.calls.length) {
    items.push({ kind: 'count', key: countLine.key, name: null, text: renderCountText(line) });
  }
  return { items, removed };
}

module.exports = {
  MODES,
  MINIMAL_VERBS,
  MAX_DISPLAY_LINES,
  MAX_LINE_LEN,
  pluralize,
  toolNouns,
  nounPhrase,
  formatCounts,
  summarizeToolCalls,
  countLines,
  groupToolCalls,
  renderDetailGroup,
  renderCountText,
};