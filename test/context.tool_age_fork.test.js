const test = require('node:test');
const assert = require('node:assert');
const Context = require('../src/lib/context.js');
const Tool = require('../src/tools/tool.js');

test('Context.fork with tool_age layer culls old tool results', async (t) => {
  // tool_age counts tool occurrences (not turns). With ttl=1, only the 
  // first tool result seen (newest, since we iterate backwards) survives.
  const ctx = new Context({
    layer_config: { tool_age: { ttl: 1, disable: false } },
    messages: [
      { role: 'user', content: 'Start' },
      { role: 'assistant', content: 'ok' },
      { role: 'tool', content: 'Result A', name: 'fetchData' },
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'ok' },
      { role: 'tool', content: 'Result B', name: 'fetchData' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'ok' },
      { role: 'tool', content: 'Result C', name: 'fetchData' },
      { role: 'user', content: 'q3' },
      { role: 'assistant', content: 'ok' },
      { role: 'tool', content: 'Result D', name: 'fetchData' },
    ]
  });

  // Fork with ONLY the tool_age layer
  const forked = await ctx.fork({ layers: ['tool_age'] });

  // Message count should be the same (tool_age replaces in-place)
  assert.strictEqual(forked.messages.length, ctx.messages.length);

  const toolMsgs = forked.messages.filter(m => m.role === 'tool');
  assert.strictEqual(toolMsgs.length, 4);
  // Iterating backwards: D(count=1) kept, C(count=2) culled, B(count=3) culled, A(count=4) culled
  assert.strictEqual(toolMsgs[0].content.includes('Old tool result content cleared'), true,
    'Result A (count=4) should be culled');
  assert.strictEqual(toolMsgs[1].content.includes('Old tool result content cleared'), true,
    'Result B (count=3) should be culled');
  assert.strictEqual(toolMsgs[2].content.includes('Old tool result content cleared'), true,
    'Result C (count=2) should be culled');
  assert.strictEqual(toolMsgs[3].content, 'Result D',
    'Result D (count=1) should be preserved');
});

test('Context.fork with tool_age layer preserves non-tool messages', async (t) => {
  const ctx = new Context({
    tools: { fetchData: { ttl: 0 } },
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
      { role: 'tool', content: 'data', name: 'fetchData' },
      { role: 'user', content: 'bye' },
    ]
  });

  const forked = await ctx.fork({ layers: ['tool_age'] });

  assert.strictEqual(forked.messages.length, 4);
  assert.strictEqual(forked.messages[0].role, 'user');
  assert.strictEqual(forked.messages[1].role, 'assistant');
  assert.strictEqual(forked.messages[2].role, 'tool');
  assert.strictEqual(forked.messages[3].role, 'user');
});

test('resumed tool-heavy session compacts under the watermark with deterministic layers only', async (t) => {
  // Regression for the 133%-on-resume report: a large tool-heavy history
  // (the shape a long session has when resumed) must compact below the
  // medium profile's low watermark using only the deterministic layers —
  // no summarize() call may be needed. The old stack failed this: the
  // transcript-based estimate undercounted tool-call messages, tool_total
  // trusted stale tokenCounts on partially-trimmed messages, and the
  // budget-dependent culling left ~86-130% after a full pass.
  const WINDOW = 65536;
  const config = {
    get: (k) => (k === 'context_window' ? WINDOW : undefined),
    set: () => {}
  };
  const messages = [];
  // ~100 tool results averaging ~2k tokens each, spread across turns —
  // dominated by stale tool output, the case that broke resumes.
  for (let i = 0; i < 100; i++) {
    messages.push({ role: 'user', content: `question ${i}` });
    messages.push({
      role: 'assistant', content: 'working',
      tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'Bash', arguments: '{}' } }]
    });
    // tokenCount as a freshly-loaded session has it (the persisted estimate
    // of the FULL content — the trap tool_total must not trust on trimmed
    // messages, and which undercounts a resumed tool-heavy transcript).
    messages.push({
      role: 'tool', tool_call_id: `c${i}`, tool_name: 'Bash',
      content: 'x'.repeat(7000), tokenCount: 100
    });
  }
  const ctx = new Context({
    config,
    messages,
    system_prompt: 'x'.repeat(4000),
    appendOnly: true // master context: never culls, like session.context
  });
  assert.ok(ctx.estimates.saturation > 1, 'precondition: history must start over the window');

  let summarized = false;
  const forked = await ctx.fork({
    layers: ['chat_summary', 'ephemeral', 'tool_age', 'tool_error', 'tool_length', 'tool_total', 'chat_score', 'model_reasoning'],
    summarize: async () => { summarized = true; return 'SUMMARY'; }
  });

  // Medium profile watermarks (context.js CONTEXT_CONFIGS.medium): enter at
  // >= 85%, stop culling at <= 70%.
  const low = 0.7;
  assert.ok(!summarized, 'deterministic layers must not need summarize()');
  assert.ok(forked.estimates.saturation <= low,
    `expected <= ${Math.round(low * 100)}% after deterministic compaction, got ${Math.round(forked.estimates.saturation * 100)}%`);
});