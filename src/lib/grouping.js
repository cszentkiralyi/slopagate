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
const Tool = require('../tools/tool.js');
const { truncate, truncateBody, formatTurnEnd } = require('../util.js');

const MAX_DISPLAY_LINES = 5;
const MAX_LINE_LEN = 60;
const BODY_GLYPH = '└ ';
const BODY_INDENT = ' '.repeat(ANSI.measure(BODY_GLYPH));
const TRUNC_PATTERN = /^\[\+\d+ more\]$/;

const MODES = ['coalesce', 'summary', 'adaptive', 'list', 'barrier'];

// Verb phrases for count-style modes, per tool group name.
// Unknown tools fall back to generic phrasing ("2 operations").
// Noun pairs for the built-in tools, matching what the Tool classes declare
// (src/tools/*.js nounSingular/nounPlural). Nouns are never persisted, so
// this is what lets a replayed call read "Ran 2 commands" instead of falling
// all the way through to the generic "<tool> operation(s)" fallback.
const TOOL_NOUNS = {
  Bash: ['command', 'commands'],
  Read: ['file', 'files'],
  Edit: ['file', 'files'],
  Search: ['pattern', 'patterns'],
  Glob: ['path', 'paths'],
  Todo: ['todo', 'todos'],
  Memory: ['memory', 'memories'],
  ActivateSkill: ['skill', 'skills'],
};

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
  // Only the generic singular needs a derived plural. A supplied singular
  // without its own plural gets 's' — callers that know better should pass
  // nounPlural too, since naive pluralization is wrong for 'box'/'bus'.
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
  // Emit the display state name ('spin'), which is what StructuredMessage
  // renders a spinner for.
  if (states.some(s => s === 'spinning')) return 'spin';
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

  // Caller-supplied noun pairs, keyed by tool name (case-insensitive). Nouns
  // are never persisted, so a replayed stretch has none; the caller re-supplies
  // them from the live Tool instances.
  const nounTable = new Map();
  for (const [name, pair] of Object.entries(opts.nouns || {})) {
    if (Array.isArray(pair)) nounTable.set(String(name).toLowerCase(), pair);
  }
  const lookupNouns = (name) => nounTable.get(String(name || '').toLowerCase());

  // key -> group for currently open groups
  const open = new Map();
  // keys rendered earlier but no longer open (barrier splits); re-shown
  // until the caller removes them explicitly
  const frozen = new Map();
  // first-appearance order of every group ever opened
  const order = [];

  // forceMode wins over everything, including an explicit per-tool mode:
  // a caller that forces a mode means *all* groups render in it, so a stale
  // per-tool setting must not win. (Per-tool modes still apply when no
  // forceMode is given, and forceMode was previously only a fallback — so a
  // tool with its own setting now differs under a forced mode.)
  const modeFor = (name) => {
    if (forceMode) return forceMode;
    const key = String(name || '').toLowerCase();
    if (toolModes.has(key)) return toolModes.get(key);
    return defaultMode;
  };

  const openGroup = (name, mode, call) => {
    const key = `group:${order.length}:${name || 'unnamed'}`;
    const group = {
      key,
      kind: (mode === 'coalesce' || mode === 'summary') ? 'count' : 'detail',
      name,
      nounSingular: call.nounSingular,
      nounPlural: call.nounPlural,
      // Members must carry a state; openGroup seeds groups from settled
      // events live, and a missing state breaks settle()'s pending match
      // (duplicate members, stuck spinner, details stranded in the body).
      // Seed the group with a pending member: live tools never emit
      // 'pending', so a settled first event needs something to settle onto
      // (settle() prefers state === 'pending'). Replay paths feed real
      // states and keep them.
      calls: [{ ...call, state: call.state || 'pending' }],
      mode
    };
    open.set(key, group);
    order.push(key);
    return group;
  };

  // Close every open group. Called by break items (user message, turn end,
  // barrier reset) and by a barrier call opening a *new* group — but not by a
  // barrier result settling an existing member (see the callId branch below),
  // which is why the pending-safety loop here is not merely belt-and-braces.
  // Closed groups are frozen, not dropped: they stay rendered (a closed
  // group's history remains on screen) and new calls always open fresh
  // groups. `removed` reports which frozen groups are stale so callers
  // can garbage-collect their UI.
  const closeAll = () => {
    for (const [key, group] of open) {
      freezeGroup(group);
    }
  };

  // Close one group, freezing members still 'pending' so a group that
  // never receives its result stops rendering as busy.
  const freezeGroup = (group) => {
    for (const call of group.calls) {
      if (call.state === 'pending') call.state = 'unknown';
    }
    open.delete(group.key);
    frozen.set(group.key, group);
  };

  // Find the member that a settled event should update: an exact callId
  // match first, else the most recent not-yet-settled member. Never matches
  // on `state === 'pending'` alone — a member frozen mid-call (or seeded
  // from a replayed result) must still be settleable, and requiring
  // 'pending' is what let results fall through and open duplicates.
  const findSettleTarget = (group, entry) => {
    if (entry.callId) {
      return group.calls.findLast(c => c.callId === entry.callId) || null;
    }
    for (let i = group.calls.length - 1; i >= 0; i--) {
      const c = group.calls[i];
      if (c.state !== 'done' && c.state !== 'error') return c;
    }
    return null;
  };

  // Attach a settled result (state !== 'pending') to the matching pending
  // call — first by callId, else the most recent pending call in the group.
  // Live tools emit multiple events per call (spin updates, then done);
  // those must update one member, not create new ones. When no pending
  // member matches, the latest member with the same callId gets the update:
  // live streams never emit 'pending', so a call's spin and done events
  // share one callId but the member is no longer pending after the first.
  const settle = (group, entry) => {
    if (!entry.state || entry.state === 'pending') return;
    const target = findSettleTarget(group, entry);
    if (!target) return;
    Object.assign(target, { state: entry.state });
    // Only adopt a summary the event actually carries. A replayed stretch
    // derives its subject from the call's arguments (withNouns), but the
    // stored result that settles it has no summary field at all — assigning
    // `undefined` here wiped the derived one and rendered `Bash()`.
    if (entry.summary) target.summary = entry.summary;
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
    let name = entry.name;
    if (!name) return;
    // Fill in nouns the event didn't carry: caller's table first, then the
    // built-in table for tools this harness knows. Without this a replayed
    // stretch of known tools read "Ran 1 bash".
    if (entry.nounSingular === undefined || entry.nounPlural === undefined) {
      // Tables may be keyed by class name ('Search') or by tool id ('search'),
      // so check both spellings; a miss silently degraded the line to
      // "searched 3 searches".
      const lower = String(name).toLowerCase();
      const fromCaller = lookupNouns(name) || lookupNouns(lower);
      const fromBuiltIn = TOOL_NOUNS[name] || TOOL_NOUNS[lower];
      const singular = entry.nounSingular ?? fromCaller?.[0] ?? fromBuiltIn?.[0];
      const plural = entry.nounPlural ?? fromCaller?.[1] ?? fromBuiltIn?.[1];
      if (singular !== undefined || plural !== undefined) {
        entry = { ...entry, nounSingular: singular, nounPlural: plural };
      }
    }
    const mode = modeFor(name);
    let target;
    if (mode === 'barrier') {
      // A barrier call is one call per group, but a *call* still emits
      // several events (spin updates, then the settled result) sharing a
      // callId. Treating every event as a new call rendered each call twice
      // and orphaned the first group's member: closeAll() runs before the
      // result arrives, so the group holding the 'spin' member was frozen
      // while the result opened a fresh group — leaving the frozen member
      // un-settleable and its spinner running forever.
      //
      // So: settle onto the matching member of this call's own group — which
      // is frozen (by a later barrier's closeAll) exactly as often as open.
      // The frozen group settles *in place* and stays frozen: re-opening it
      // into the live stretch let settled barrier groups mutate and
      // re-render, blanking the transcript. Only a callId we've never seen
      // opens a new group.
      if (entry.callId) {
        for (const group of [...open.values(), ...frozen.values()]) {
          if (group.name !== name) continue;
          if (group.calls.some(c => c.callId === entry.callId)) {
            settle(group, entry);
            return;
          }
        }
      }
      closeAll();
      target = openGroup(name, mode, entry);
      settle(target, entry);
      // A barrier group is terminal: close it immediately so the next
      // barrier call starts a fresh group, and a straggling result can't
      // re-open it. Its own result settles above, in place, by callId.
      freezeGroup(target);
      return;
    }
    if (mode === 'coalesce' || mode === 'summary') {
      if (mode === 'coalesce') {
        // All calls in the current stretch merge onto one count line; per-call
        // noun metadata lives on the members for renderCountText. Find the
        // open coalesce group (keyed by name null) instead of always opening a
        // fresh one — otherwise every call in a stretch is its own line.
        target = null;
        for (const group of open.values()) {
          if (group.kind === 'count' && group.name === null) {
            target = group;
            break;
          }
        }
        if (!target) target = openGroup(null, mode, entry);
      } else {
        // Summary: per-tool counts stay separate, one group per tool.
        target = null;
        for (const group of open.values()) {
          if (group.kind === 'count' && group.name === name) {
            target = group;
            break;
          }
        }
        if (!target) target = openGroup(name, mode, entry);
      }
      // One member per *call*, never per event: a call emits several events
      // (spin updates, then the settled result) sharing one callId, and
      // renderCountText counts one per member. Pushing every event made a
      // single read count as two — "Read 1 file", then "Read 2 files" when
      // its result landed.
      if (entry.callId && target.calls.some(c => c.callId === entry.callId)) {
        settle(target, entry);
        return;
      }
      target.calls.push(entry);
      settle(target, entry);
      return;
    }
    // Adaptive/list: a settled event for a known callId updates its pending
    // member; only a new (pending) event joins or opens a group.
    if (entry.state && entry.state !== 'pending') {
      // Prefer an exact callId match in a group of the same tool, open or
      // frozen — a barrier call closes open groups *before* its own result
      // event arrives, so the id must also be checked against frozen groups.
      // Match on the callId alone (no state requirement) and settle in place:
      // the frozen group stays frozen. Requiring 'pending', or re-opening
      // frozen groups, is what produced duplicate groups and stranded
      // spinners.
      if (entry.callId) {
        for (const group of [...open.values(), ...frozen.values()]) {
          if (group.name !== name) continue;
          if (group.calls.some(c => c.callId === entry.callId)) {
            settle(group, entry);
            return;
          }
        }
      }
      // No matching pending member: treat as a fresh call (replay without
      // tool results, or an event stream that skipped the pending event).
      // Join an open group of the same tool so results merge onto one group
      // (the old behavior fell back to `|| c.state === 'pending'`, which let
      // a settled event join another tool's group and lose noun metadata).
      target = null;
      for (const group of open.values()) {
        if (group.kind === 'detail' && group.name === name) {
          target = group;
          break;
        }
      }
      // A settled event with no pending member means this callId has already
      // contributed a member (live streams emit only settled events, so a
      // call's 'done' follows its 'spin'): update that member in place.
      // Pushing again double-counted the call ("Read 2 files" for one call).
      const settled = entry.callId && target
        && target.calls.findLast(c => c.callId === entry.callId);
      if (settled) { settle(target, entry); return; }
      if (!target) target = openGroup(name, mode, entry);
      else target.calls.push(entry);
      return;
    }
    // Pending event: join the stretch's open group for this tool, or open one
    target = null;
    for (const group of open.values()) {
      if (group.kind === 'detail' && group.name === name) {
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

    // Transcript narration. A stored assistant message with no text is just
    // the model deciding to call tools — that must not break the stretch, or
    // no stretch ever forms on replay. Text is a boundary (see below); an
    // explicit `kind: 'assistant'` event always is.
    if (raw.kind === 'assistant') closeAll();
    else if (raw.role === 'assistant' || raw.role === 'model') {
      if ((raw.content || '').trim()) closeAll();
    }

    // Stored session messages
    if (raw.role === 'user') { closeAll(); continue; }
    if (raw.role === 'assistant' || raw.role === 'model') {
      // Boundary already handled above.
      if (raw.tool_calls?.length) {
        for (const tc of raw.tool_calls) {
          feed({ name: tc.function?.name, callId: tc.id ?? tc.callId, state: 'pending' });
        }
      }
      continue;
    }
    if (raw.role === 'tool') {
      // A stored tool result carries its name and call id *inside* the
      // content, not on the envelope: agent.js persists
      // `JSON.stringify(toolResults)`, an array of
      // { content, tool_call_id, tool_name } blocks. Earlier versions read
      // raw.tool_name / raw.tool_call_id, which are always undefined on a
      // stored message, so every result replayed as a nameless call with no
      // way to pair it to its pending call. Unwrap the blocks first.
      const blocks = storedToolBlocks(raw.content);
      if (blocks.length === 0) {
        // Not a stored block (a hand-built or live message): keep the old
        // single-message behavior so nothing that worked regresses.
        feed({
          name: raw.tool_name || raw.name || null,
          callId: raw.tool_call_id ?? raw.callId,
          state: raw.state || 'done',
          summary: raw.summary,
          body: raw.content ?? raw.body,
          nounSingular: raw.nounSingular,
          nounPlural: raw.nounPlural
        });
      } else {
        for (const block of blocks) {
          // The envelope carries no summary, and neither do the persisted
          // blocks — reading raw.summary here always yielded undefined, so
          // replayed subjects came out as `Bash()`.
          const args = parseToolArgs(block.arguments ?? block.args ?? raw.arguments);
          feed({
            name: block.tool_name || raw.tool_name || null,
            callId: block.tool_call_id ?? raw.tool_call_id,
            state: raw.state || 'done',
            summary: raw.summary,
            args,
            body: block.content,
            nounSingular: raw.nounSingular,
            nounPlural: raw.nounPlural
          });
        }
      }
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
  // The coalesce line is an ordinary group now: it freezes like any other on a
  // break, and the generic passes above render it from `open` or `frozen`
  // accordingly. Reading it from `open` only is what made it vanish once a
  // break had frozen it.
  return { items, removed };
}

/**
 * Unwrap a stored tool message's content into result blocks.
 *
 * agent.js persists one message per batch as
 * `{ role: 'tool', content: JSON.stringify([{ content, tool_call_id, tool_name }]) }`,
 * so the identifying fields live on the inner blocks rather than the
 * envelope. Returns [] for content that isn't that shape (live messages,
 * display-only messages, plain strings) so callers can fall back.
 */
function storedToolBlocks(content) {
  if (typeof content !== 'string' || !content.trim().startsWith('[')) return [];
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(b => b && typeof b === 'object');
}

/* Walk stored session messages, turning them into display items and handing
 * them to `onMessage` / `onToolItem`. The shared transcript walk from
 * program.js: one grouping engine drives session resume (coalesced, into the
 * TUI) and the transcript scroller (barrier, into a line buffer), per
 * tool_call_refactor.md:69. Pure — callbacks only, no TUI, no Harness — so it
 * is directly testable.
 *
 * The stored-message handling here is load-bearing and easy to get wrong:
 * a user turn spans several assistant messages plus their tool results, and
 * the old resume code watched only assistant tool_calls and *skipped every
 * role:'tool' message*, so a turn whose calls were stored as result blocks
 * alone replayed as nothing at all.
 *
 * opts:
 *   messages  — stored session messages (master context)
 *   mode      — forced verbosity ('barrier' for the scroller)
 *   prompt    — glyph prefixed to user turns
 *   renderMd  — (text) => ansi, for assistant narration; identity by default
 *   toolbox   — { get(name) => tool } for re-supplying unpersisted nouns
 */
function walkTranscript({
  messages = [],
  mode = 'barrier',
  prompt = '❯ ',
  renderMd = (text) => text,
  toolbox = { get: () => undefined },
  onMessage = () => {},
  onToolItem = () => {}
} = {}) {
  // Tool nouns are never persisted, so re-supply them from the live Tool
  // instances — the same thing the live path gets for free.
  const withNouns = (call) => {
    const tool = toolbox.get(call.name);
    return {
      ...call,
      nounSingular: tool?.nounSingular,
      nounPlural: tool?.nounPlural,
      // Replay gets a bare ToolContext: no live call to correlate status
      // against, but handlers must not have to care about the difference.
      summary: call.summary || tool?.replaySummary?.(call.args, new Tool.ToolContext({ args: call.args })) || ''
    };
  };

  // Flush the stretch accumulated so far into display items.
  let stretch = [];
  const flush = () => {
    if (!stretch.length) return;
    // forceMode, not mode: a forced mode outranks the per-tool settings in
    // `toolOutput.tools`, so a caller that forces a mode (resume coalesces,
    // the scroller forces barrier) is honored even when the user gave a tool
    // its own mode. Passing `mode` alongside would only set the fallback that
    // per-tool settings already shadow.
    const { items } = groupToolCalls(stretch.map(withNouns), { forceMode: mode });
    for (const item of items) onToolItem(item);
    stretch = [];
  };

  for (const msg of messages) {
    if (isHiddenFromUser(msg)) continue;
    if (msg.role === 'user') {
      flush();
      // role 'user', not 'model': the interface styles a user turn
      // differently (prompt glyph, color). Mapping it to 'model' made
      // resumed input render as model output. Same prompt styling as
      // the live path, so replay matches what was originally shown.
      onMessage({ role: 'user', content: prompt + (msg.content || '') });
      continue;
    }
    if (msg.role === 'assistant' || msg.role === 'model') {
      // Visible text ends the current stretch (it's the boundary the
      // model draws between its work and its narration).
      const trimmed = (msg.content || '').trim();
      if (trimmed) {
        flush();
        onMessage({ role: 'model', content: renderMd(trimmed) });
      }
      if (msg.tool_calls?.length) {
        for (const tc of msg.tool_calls) {
          const name = tc.function?.name;
          if (!name) continue;
          // Arguments are the only surviving description of a call: nothing
          // persists the summary the live handler emitted (it goes out over
          // the event bus, not into the session), so keep them to replay a
          // subject with withNouns(). They may arrive as an object or as the
          // OpenAI-shaped JSON string.
          stretch.push({ name, callId: tc.id, state: 'done', args: parseToolArgs(tc.function?.arguments) });
        }
      }
      continue;
    }
    if (msg.role === 'tool') {
      // Stored results carry their name/call id inside the content, not
      // on the envelope; grouping.js unwraps that.
      stretch.push({ ...msg, role: 'tool' });
      continue;
    }
    if (msg.role === 'turn_end') {
      // The turn's own end line, replayed from the marker the harness stored
      // rather than recomposed from a clock. The line closes the stretch first
      // — same as visible model text — so a replayed turn never merges its
      // tools with the next one's.
      flush();
      const { msg: line, color } = formatTurnEnd(msg.turnEnd || {});
      onMessage({ role: 'turn_end', content: ANSI.fg(line, color) });
      continue;
    }
    onMessage({ role: msg.role, content: msg.content });
  }
  // Trailing calls after the last visible message still need their items.
  flush();
}

/* Tool-call arguments as stored: sometimes an object, sometimes the JSON string
 * an OpenAI-shaped response carries. Returns {} when absent or unparseable so
 * callers can pass it straight to replaySummary(). */
function parseToolArgs(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch {
    return {};
  }
}

function isHiddenFromUser(msg) {
  return !!msg.ephemeral
    || !!msg.hidden
    || (typeof msg.content === 'string' && msg.content.includes('<system-reminder>'));
}

/* Flatten stored session messages into display lines at a forced verbosity —
 * the scroller's buffer. Mirrors the live TUI's roles: user turns get the
 * prompt glyph (colored), model text passes through the caller's markdown
 * renderer, tool items render as their subject (dimmed) with the body's
 * pre-glyphed lines under it. Pure, so tests cover the scroller's actual
 * content without booting a Program. */
function transcriptLines({
  messages = [],
  mode = 'barrier',
  prompt = '❯ ',
  renderMd = (text) => text,
  toolbox = { get: () => undefined }
} = {}) {
  const lines = [];
  walkTranscript({
    messages,
    mode,
    prompt,
    renderMd,
    toolbox,
    // walkTranscript already prefixes the user glyph (the interface styles
    // user turns from the message content), so only color here.
    onMessage: (m) => {
      // The turn-end line already carries its own color; everything else that
      // isn't a user turn is plain.
      if (m.role === 'user') lines.push(ANSI.fg(m.content || '', 117));
      else lines.push(m.content || '');
    },
    onToolItem: (item) => {
      if (item.kind === 'count' || (!item.subject && !item.body)) {
        lines.push(item.text || '');
        return;
      }
      lines.push(ANSI.fg(item.subject, 248));
      // The body arrives pre-glyphed and indented from grouping.js
      // (standaloneDisplay prefixes "└ " / alignment spaces), so pass it
      // through as-is rather than indenting a second time.
      if (item.body) {
        for (const bodyLine of String(item.body).split('\n')) {
          lines.push(bodyLine);
        }
      }
    }
  });
  return lines;
}

module.exports = {
  storedToolBlocks,
  parseToolArgs,
  walkTranscript,
  transcriptLines,
  isHiddenFromUser,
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
