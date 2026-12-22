#!/usr/bin/env node
// analyze-session.js <session-id> [--window N] [--json]
//
// Replays a stored session against the real Context machinery
// (src/lib/context.js + src/lib/layers/*) and reports context-usage stats:
// saturation, how deep into history compaction destabilizes it at various
// percentiles of the way back, and how full/weary the context runs.
//
// Turn boundaries (user / assistant / tool) are inferred from the message
// sequence the way Agent.startTurn produces it. Summary messages are
// replayed as if already present in the master context from the start
// (they're appended mid-run in production; chat_summary is deterministic
// once the summary exists).

const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const Context = require(path.join(ROOT, 'src/lib/context.js'));
const { Config } = require(path.join(ROOT, 'src/core/config.js'));
const SessionManager = require(path.join(ROOT, 'src/lib/session-manager.js'));

const LAYERS = [
  'chat_summary',
  'ephemeral',
  'tool_age',
  'tool_error',
  'tool_length',
  'tool_total',
  'chat_score',
  'model_reasoning'
];

// Same default the Program seeds into config. Overridable with
// --window-ctx <tokens> (useful when analyzing sessions run against a
// different model window than the current default).
const DEFAULT_CONTEXT_WINDOW = 65536;
const PERCENTS = [0.5, 0.75, 0.9];

// The real Logger writes to ./debug.log; don't litter while analyzing.
require(path.join(ROOT, 'src/util.js')).Logger.log = () => {};

const msgTokens = (msgs) =>
  msgs.reduce((s, m) => s + (m.tokenCount || Context.estimate(m.content)), 0);

// Turn boundaries at user-role messages (chat_score.groupIntoTurns style).
function findTurnStarts(msgs) {
  const starts = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role === 'user') starts.push(i);
  }
  return starts;
}



// Longest common PREFIX between pre-turn master and post-compaction fork
// (compared on role + content), bounded by the pre-turn length: positions
// at/after the turn boundary are this turn's new messages and must not be
// compared. Returns the index where the two first diverge — the oldest
// pre-turn message that was changed. Everything before it survived
// compaction untouched.
function firstDivergentIndex(preTurn, forked) {
  const key = (m) => `${m.role}\u0000${JSON.stringify(m.content ?? null)}`;
  const n = Math.min(preTurn.length, forked.length);
  let i = 0;
  while (i < n && key(preTurn[i]) === key(forked[i])) i++;
  return i;
}

// Token-weighted fraction of the pre-turn SUFFIX (most recent messages,
// i.e. the most relevant) preserved by compaction, measured two ways:
//   - identical: fraction of suffix tokens still at the same position
//   - retained:  identical + fraction whose content survived even though its
//     position shifted (earlier messages were dropped above it)
// Only the PRE-TURN history counts; this turn's new messages are excluded,
// so appending ABCD on top of ABC is 100% preserved.
function suffixRetention(preTurn, forked, changedFrom) {
  // Suffix = the pre-turn message history only. This turn's new messages
  // (appended after the fork) are excluded by comparing against preTurn.
  const n = preTurn.length;
  const key = (m) => `${m.role}\u0000${JSON.stringify(m.content ?? null)}`;
  const forkedKeys = forked.map(key);
  let total = 0, identical = 0, retained = 0;
  for (let i = changedFrom; i < n; i++) {
    const m = preTurn[i];
    const tk = m.tokenCount || Context.estimate(m.content);
    total += tk;
    if (forkedKeys[i] === key(m)) {
      // Unchanged at the same position.
      identical += tk;
      continue;
    }
    // Shifted survivor (same role + content present somewhere in the fork):
    // compaction dropped earlier messages, so this one's position moved but
    // its content survived.
    const at = forkedKeys.indexOf(key(m));
    if (at !== -1 && forkedKeys.lastIndexOf(key(m)) === at) retained += tk;
    // else: dropped or content replaced (e.g. placeholdered) -> lost.
  }
  return { total, identical: total ? identical / total : 1,
    retained: total ? (retained + identical) / total : 1 };
}

const pct = (x) => `${(100 * x).toFixed(1)}%`;

function bar(frac, width = 30) {
  const filled = Math.max(0, Math.min(width, Math.round(frac * width)));
  return '\u2588'.repeat(filled) + '\u2591'.repeat(width - filled);
}

async function main() {
  const argv = process.argv.slice(2);
  const id = argv.find((a) => !a.startsWith('--'));
  const wantJson = argv.includes('--json');
  const windowIdx = argv.indexOf('--window');
  const onlyWindow = windowIdx !== -1 ? parseInt(argv[windowIdx + 1], 10) : null;
  const ctxIdx = argv.indexOf('--window-ctx');
  const ctxOverride = ctxIdx !== -1 ? parseInt(argv[ctxIdx + 1], 10) : null;

  if (!id) {
    process.stderr.write('usage: analyze-session.js <session-id> [--window N] [--window-ctx TOKENS] [--json]\n');
    process.exit(2);
  }

  const sm = new SessionManager();
  const stored = sm.readSession(id);
  if (!stored.length) {
    process.stderr.write(`no messages found for session ${id}\n`);
    process.exit(1);
  }

  const ctxWindow = ctxOverride
    || (process.env.SLOP_CONTEXT_WINDOW ? parseInt(process.env.SLOP_CONTEXT_WINDOW, 10) : null)
    || DEFAULT_CONTEXT_WINDOW;
  const config = new Config({ context_window: ctxWindow });

  // Strip persisted ephemeral messages the same way saveSession does.
  const messages = stored.filter((m) => !m.ephemeral).map((m) => ({ ...m }));
  if (!messages.length) {
    process.stderr.write('session has no non-ephemeral messages\n');
    process.exit(1);
  }

  const master = new Context({ config, messages, system_prompt: '' });

  const stats = {
    id,
    context_window: ctxWindow,
    aggression: master.aggression_level,
    messages: messages.length,
    summaries: messages.filter((m) => m.role === 'summary').length,
    final: null,
    windows: []
  };

  const est = master.estimates;
  stats.final = {
    message_count: master.messages.length,
    messages_tokens: est.messages,
    reserved_tokens: est.reserved,
    total_tokens: est.total,
    saturation: est.saturation
  };

  const turnStarts = findTurnStarts(messages);
  const replayTurns = onlyWindow !== null
    ? turnStarts.map((_, i) => i).filter((i) => i === onlyWindow)
    : turnStarts.map((_, i) => i);

  // Replay carries the previous turn's compacted context forward: in
  // production the master context IS the last fork, so a message already
  // rewritten in an earlier turn must not be re-counted as "changed" here.
  // Turn 0 compares against the raw stored history (nothing compacted yet).
  let prevForked = null;

  for (const t of replayTurns) {
    const from = turnStarts[t];
    const to = t + 1 < turnStarts.length ? turnStarts[t + 1] : messages.length;
    const slice = messages.slice(from, to);

    // Replay: fork the context as of before this turn, apply the same layer
    // stack the Harness uses per turn, then add this turn.
    const preCtx = prevForked
      || new Context({ config, messages: master.messages.slice(0, to), system_prompt: '' });
    const preEst = preCtx.estimates;
    const forked = await preCtx.fork({
      layers: LAYERS,
      summarize: async () => 'Summary' // not needed: replay treats summaries as pre-existing
    });
    // History as the model sees it after compaction but BEFORE this turn's
    // new messages are appended — the suffix we measure preservation against.
    const compacted = forked.messages;
    forked.add(...slice);
    const postEst = forked.estimates;

    // Oldest message compaction changed this turn. "Destabilized N% of the
    // way back" = start at the oldest message and walk N% forward in time
    // before the history stops matching. Comparison target is the previous
    // turn's forked context (what the model saw), not the raw history.
    // Token-weighted: fraction of pre-turn tokens up to the first divergent
    // message. A rewritten 5k-token tool result counts far more than a
    // dropped 20-token message, matching how compaction budget works.
    const preTurn = prevForked ? prevForked.messages : master.messages.slice(0, from);
    const changedFrom = firstDivergentIndex(preTurn, forked.messages);
    prevForked = forked;
    // Token-weighted prefix: fraction of pre-turn tokens that survived
    // identically before the first divergence. A rewritten 5k-token tool
    // result counts far more than a 20-token message, matching how
    // compaction budget works.
    const preTokens = msgTokens(preTurn);
    const survivedTokens = msgTokens(preTurn.slice(0, changedFrom));
    const destabilized = preTokens ? 1 - survivedTokens / preTokens : 0;
    const suffix = suffixRetention(preTurn, compacted, changedFrom);

    stats.windows.push({
      turn: t,
      from,
      to,
      added_messages: slice.length,
      added_tokens: msgTokens(slice),
      pre_saturation: preEst.saturation,
      post_saturation: postEst.saturation,
      pre_msg_tokens: preEst.messages,
      post_msg_tokens: postEst.messages,
      forked_count: forked.messages.length,
      changed_from: changedFrom,
      destabilized_pct: destabilized,
      suffix_identical_pct: suffix.identical,
      suffix_retained_pct: suffix.retained,
      reached: Object.fromEntries(PERCENTS.map((p) =>
        [`reaches_${Math.round(p * 100)}`, destabilized >= p]))
    });
  }

  if (wantJson) {
    process.stdout.write(JSON.stringify(stats, null, 2) + '\n');
    return;
  }

  // --- Report ---
  const out = [];
  const f = stats.final;
  out.push(`session ${id}`);
  out.push(`  window: ${stats.context_window} tok | aggression: ${stats.aggression} | turns: ${stats.windows.length ? stats.windows.length : turnStarts.length} | messages: ${stats.messages} | summaries: ${stats.summaries}`);
  out.push('');
  out.push('final context state');
  out.push(`  messages: ${f.message_count} msgs, ~${f.messages_tokens} tok (+${f.reserved_tokens} reserved)`);
  out.push(`  saturation: ${bar(f.saturation)} ${pct(f.saturation)} of window`);
  out.push('');

  if (stats.windows.length) {
    out.push('destabilization (per replayed turn: furthest-back pre-turn message changed, as % from the oldest)');
    for (const w of stats.windows) {
      const reach = PERCENTS.map((p) => {
        const k = `reaches_${Math.round(p * 100)}`;
        return `${Math.round(p * 100)}%:${w.reached[k] ? 'Y' : 'n'}`;
      }).join(' ');
      const sfx = w.suffix_identical_pct !== undefined
        ? `  sfx kept ${pct(w.suffix_retained_pct).padStart(6)} (ident ${pct(w.suffix_identical_pct).padStart(6)})`
        : '';
      out.push(`  turn ${String(w.turn).padStart(3)}  +${String(w.added_tokens).padStart(7)} tok  pre ${pct(w.pre_saturation).padStart(6)} -> post ${pct(w.post_saturation).padStart(6)}  unstable ${pct(w.destabilized_pct).padStart(6)}  ${reach}${sfx}`);
    }
    out.push('');
    for (const p of PERCENTS) {
      const k = `reaches_${Math.round(p * 100)}`;
      const rate = stats.windows.filter((w) => w.reached[k]).length / stats.windows.length;
      out.push(`  reaches ${Math.round(p * 100)}% back: ${pct(rate)} of turns`);
    }
    out.push('');

    const withSuffix = stats.windows.filter((w) => w.suffix_retained_pct !== undefined);
    if (withSuffix.length) {
      const avg = (k) => withSuffix.reduce((s, w) => s + w[k], 0) / withSuffix.length;
      out.push(`  avg suffix preserved: ${pct(avg('suffix_retained_pct'))} retained, ${pct(avg('suffix_identical_pct'))} byte-identical`);
    }

    const kept = stats.windows.filter((w) => w.pre_msg_tokens > 0);
    if (kept.length) {
      const avgPre = kept.reduce((s, w) => s + w.pre_saturation, 0) / kept.length;
      const avgPost = kept.reduce((s, w) => s + w.post_saturation, 0) / kept.length;
      out.push(`  avg context fullness: ${pct(avgPre)} before compaction -> ${pct(avgPost)} after`);
      const shed = kept.reduce((s, w) => s + Math.max(0, w.pre_msg_tokens - w.post_msg_tokens), 0);
      out.push(`  total message tokens shed by compaction: ~${shed}`);
      const worst = kept.reduce((a, b) => (b.post_saturation > a.post_saturation ? b : a));
      out.push(`  peak post-compaction saturation: ${pct(worst.post_saturation)} (turn ${worst.turn})`);
    }
  } else {
    out.push('no replayed windows (bad --window?)');
  }

  process.stdout.write(out.join('\n') + '\n');
}

main().catch((err) => {
  process.stderr.write(`analyze-session failed: ${err.stack || err}\n`);
  process.exit(1);
});