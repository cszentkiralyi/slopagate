const { Logger, louse, chatScoreCacheSymbol: SCORES } = require('../../util.js');

/**
 * Group messages into turns per PLAN.md step 1.
 * From oldest-to-newest: consecutive user messages start a turn; gather until
 * next user message and add to that turn. Next user message(s) begin the next turn.
 *
 * Each turn also carries a content fingerprint so scores can be frozen per
 * turn (see scoreTurnsStable).
 */
function groupIntoTurns(messages) {
  const turns = [];
  let currentTurn = null;
  const fingerprint = (m) => JSON.stringify(m.content ?? null);

  for (const msg of messages) {
    if (msg.role === 'user') {
      // A new user message after assistant responses starts a new turn;
      // otherwise it continues the current turn (consecutive users).
      if (!currentTurn || currentTurn.assistantMessages.length > 0) {
        currentTurn = { userMessages: [], assistantMessages: [], fingerprint: '' };
        turns.push(currentTurn);
      }
      currentTurn.userMessages.push(msg);
      currentTurn.fingerprint += `u:${fingerprint(msg)}|`;
    } else if (msg.role === 'assistant' || msg.role === 'tool') {
      if (!currentTurn) continue;
      currentTurn.assistantMessages.push(msg);
      currentTurn.fingerprint += `${msg.role[0]}:${fingerprint(msg)}|`;
    }
  }

  return turns;
}

/**
 * Score a turn using v1's formula: louse(recency) with decay for older turns.
 * All messages in a turn share the same position, so we compute one score per turn.
 */
function scoreTurn(turn, allTurns, globalIndex) {
  const normalizedPos = globalIndex / allTurns.length;
  const baseScore = louse(normalizedPos);

  // Penalize older turns (position <= 0.5) using the same decay as v1:
  //   g(x, t) = x > 0.5 ? f(x) : Math.max((1 - t/T) * f(x), 0)
  if (normalizedPos <= 0.5) {
    return Math.max(baseScore * (1 - normalizedPos), 0);
  }

  return baseScore;
}

// Turn importance scores are frozen once a turn is fully formed and only
// re-scored when its content changes (SCORES cache, carried across forks by
// context.js). Without this, every compaction pass re-scores the whole
// history against a new allTurns.length denominator, shuffling the selection
// order and rewriting the prefix even when nothing new has arrived — deep
// cache invalidation on every tool call.

// Score half-life in turns: an unchanged turn loses half its score every
// HALF_LIFE_TURNS new turns. Tuned for a 65K window (medium aggression,
// 0.6 target): the working set is roughly the last ~7-10 turns, so decay
// should bite around then. Decay is applied at READ time from the turn
// count recorded when the score was frozen, so it only advances when a
// genuinely new turn arrives — a no-op compaction pass (same turn set)
// reproduces identical scores and never rewrites the prefix.
const HALF_LIFE_TURNS = 7;

/**
 * Score turns with frozen, stable scores that decay with age: a turn keeps
 * its recorded score (and the turn count it was scored at) while its
 * fingerprint matches; the effective score decays by the number of turns
 * added since. Only turns whose content changed (or that are new) are
 * re-scored. Unchanged turns therefore never change selection order or
 * culling spuriously, but old turns still sink below the cull threshold
 * over time — chat_score stays a queue with bounded memory, not a list of
 * immortal max scores.
 */
function scoreTurnsStable(turns) {
  const store = turns[SCORES] || (turns[SCORES] = new Map());
  const n = turns.length;
  const scores = new Array(n);
  let firstChanged = n;

  for (let i = 0; i < n; i++) {
    const fp = turns[i].fingerprint;
    const entry = store.get(fp);
    if (entry) {
      const age = Math.max(0, n - entry.scoredAtTurns);
      scores[i] = entry.score * Math.pow(0.5, age / HALF_LIFE_TURNS);
      if (i < firstChanged) firstChanged = i;
    }
  }

  // Re-score changed/new turns (and anything after the first changed turn,
  // whose position among the rest may still shift the selection order).
  if (firstChanged < n) {
    for (let i = firstChanged; i < n; i++) {
      scores[i] = scoreTurn(turns[i], turns, i);
    }
  }

  // Prune to the current turn set so the cache can't grow unboundedly.
  const live = new Set();
  for (let i = 0; i < n; i++) {
    store.set(turns[i].fingerprint, { fingerprint: turns[i].fingerprint, score: scores[i], scoredAtTurns: n });
    live.add(turns[i].fingerprint);
  }
  for (const fp of store.keys()) if (!live.has(fp)) store.delete(fp);

  return scores;
}

/**
 * Collapse adjacent user messages into one synthetic message (PLAN.md step 5).
 */
function collapseUserMessages(turn) {
  if (turn.userMessages.length <= 1) return turn.userMessages[0];

  const collapsedContent = turn.userMessages.map(m => m.content).join('\n\n');
  const collapsedTokenCount = turn.userMessages.reduce((sum, m) => sum + (m.tokenCount || 0), 0);

  return {
    role: 'user',
    content: collapsedContent,
    tokenCount: collapsedTokenCount,
    _collapsed: true
  };
}

/**
 * chat_score compaction layer - v2.0 (per PLAN.md)
 */
const chat_score = ({ messages, config, context_window, budget }) => {
  if (!messages || !messages.length) return { messages: [] };

  const targetSaturation = budget.target_saturation || config.saturation || 0.55;

  // Step 1: Group into turns (oldest-to-newest)
  const turns = groupIntoTurns(messages);

  // Step 2: Score each turn (frozen/stable across passes); sort descending
  const scores = scoreTurnsStable(turns);
  const scoredTurns = turns.map((turn, index) => ({
    turn,
    score: scores[index]
  })).sort((a, b) => b.score - a.score);

  // Find trailing user-only turn (no assistant response) — preserve at end per PLAN.md
  let trailingUserTurn = null;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].assistantMessages.length === 0) {
      trailingUserTurn = turns[i];
      break;
    }
  }

  // Step 3: Select stubs greedily from highest-scoring turns.
  // Stub budget is 10% of the available layer budget; only user message tokens count against it.
  const stubBudget = budget.available * 0.1;
  const selectedStubs = [];
  let usedStubBudget = 0;

  for (const { turn } of scoredTurns) {
    if (turn === trailingUserTurn || turn.assistantMessages.length === 0) continue;
    const userTokenCost = turn.userMessages.reduce(
      (sum, m) => sum + (m.tokenCount || 0), 0
    );
    if (usedStubBudget + userTokenCost <= stubBudget) {
      selectedStubs.push({ turn, isStub: true });
      usedStubBudget += userTokenCost;
    } else {
      break;
    }
  }

  // Step 4: Iterate newest-to-oldest to assemble final list.
  // Budget B = available - usedStubBudget; remaining capacity after all stubs.
  const b = Math.max(0, budget.available - usedStubBudget);
  let budgetLeft = b;
  const resultMessages = [];

  // Process selected stubs newest-to-oldest (reverse of selection order since
  // scoredTurns was descending and we appended in that order)
  for (const { turn } of [...selectedStubs].reverse()) {
    const collapsedUserMsg = collapseUserMessages(turn);
    resultMessages.push(collapsedUserMsg);

    // Cost of the "rest" of the turn (non-user content) — PLAN.md step 4.ii
    const restCost = turn.assistantMessages.reduce(
      (sum, m) => sum + (m.tokenCount || 0), 0
    );

    if (restCost <= budgetLeft) {
      // Inflate: add full assistant/tool messages and subtract from B
      for (const am of turn.assistantMessages) {
        resultMessages.push(am);
      }
      budgetLeft -= restCost;
    }
  }

  // Append trailing user-only turn at the end if it exists
  if (trailingUserTurn) {
    const collapsedUserMsg = collapseUserMessages(trailingUserTurn);
    if (collapsedUserMsg) {
      resultMessages.push(collapsedUserMsg);
    }
  }

  Logger.log(`chat_score: threshold=${config.threshold}, ${messages.length} messages -> ${resultMessages.length}`);

  return { messages: resultMessages };
};

module.exports = chat_score;