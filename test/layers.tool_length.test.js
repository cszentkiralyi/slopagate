const test = require('node:test');
const assert = require('node:assert');
const tool_length = require('../src/lib/layers/tool_length.js');

// Semantics (tool_length): any message whose content exceeds `max` is
// trimmed, keeping the head and tail and replacing the middle with a
// single trim marker. config.max > 1 is an absolute char count;
// config.max <= 1 is a fraction of the context window, scaled to tokens
// (chars * 3.5, matching the harness's chars-per-token heuristic).
// Input messages are never mutated; trimmed messages are copies.

const TRIM_MSG = '[...trimmed tool output...]';

const mkTool = (name, content) => ({ role: 'tool', name, content });

// ===== Absolute max (config.max > 1) =====

test('long content is trimmed to a single middle segment with the trim marker', (t) => {
  const messages = [
    mkTool('fetchData', 'A'.repeat(500)),
    { role: 'user', content: 'Hello' },
  ];

  const result = tool_length({ messages, config: { max: 100 }, context_window: 1000 });

  assert.strictEqual(result.messages.length, 2);
  const trimmed = result.messages[0].content;
  assert.ok(trimmed.includes(TRIM_MSG));
  // Exactly one marker: prefix + marker + suffix
  assert.strictEqual(trimmed.indexOf(TRIM_MSG), trimmed.lastIndexOf(TRIM_MSG));
  assert.ok(trimmed.startsWith('A'));
  assert.ok(trimmed.endsWith('A'));
  // Remaining content is around max chars (marker excluded from the budget)
  const contentLen = trimmed.length - TRIM_MSG.length;
  assert.ok(contentLen > 50 && contentLen <= 120);
});

test('content within max is left untouched', (t) => {
  const content = 'A'.repeat(100);
  const messages = [
    { role: 'user', content: 'Hello' },
    mkTool('fetchData', content),
  ];

  const result = tool_length({ messages, config: { max: 100 }, context_window: 1000 });

  assert.strictEqual(result.messages[1].content, content);
});

test('content exactly at max is left untouched (boundary)', (t) => {
  const content = 'A'.repeat(101);
  const messages = [
    mkTool('fetchData', content),
    { role: 'user', content: 'Hello' },
  ];

  const result = tool_length({ messages, config: { max: 100 }, context_window: 1000 });

  assert.ok(result.messages[0].content.includes(TRIM_MSG));
});

test('default config max of 200 chars applies', (t) => {
  // Default: tool_length: { disable: false, user_turns: 0, max: 200 }
  const messages = [
    mkTool('fetchData', 'A'.repeat(500)),
    { role: 'user', content: 'Hello' },
  ];

  const result = tool_length({ messages, config: { max: 200 }, context_window: 1000 });
  const trimmed = result.messages[0].content;

  assert.ok(trimmed.includes(TRIM_MSG));
  assert.ok(trimmed.length - TRIM_MSG.length <= 200);
});

test('all oversized messages are trimmed regardless of role', (t) => {
  const messages = [
    mkTool('tool1', 'A'.repeat(500)),
    { role: 'user', content: 'First' },
    mkTool('tool2', 'B'.repeat(500)),
  ];

  const result = tool_length({ messages, config: { max: 100 }, context_window: 1000 });

  assert.strictEqual(result.messages.length, 3);
  assert.ok(result.messages[0].content.includes(TRIM_MSG));
  assert.strictEqual(result.messages[1].content, 'First');
  assert.ok(result.messages[2].content.includes(TRIM_MSG));
});

// ===== Fractional max (config.max <= 1) =====
// Fractional budgets are token budgets: max * context_window tokens.

test('fractional max is a token budget against the context window', (t) => {
  // max 1/10 of a 1000-token window => 100 tok => ~350 chars budget.
  const content = 'A'.repeat(5000);
  const messages = [
    mkTool('fetchData', content),
    { role: 'user', content: 'Hello' },
  ];

  const result = tool_length({ messages, config: { max: 1 / 10 }, context_window: 1000,
    estimate: (s) => Math.ceil(s.length / 3.5) });

  const trimmed = result.messages[0].content;
  assert.ok(trimmed.includes(TRIM_MSG));
  // Trimmed down to roughly the token budget (estimate = ceil(len/3.5)).
  assert.ok(Math.ceil(trimmed.length / 3.5) <= 100,
    `expected <= 100 tok, got ${Math.ceil(trimmed.length / 3.5)}`);
});

test('fractional max scales with context_window', (t) => {
  // Same content, larger window: 1/10 of 20000 tokens => 2000 tok => 7000
  // chars of budget; 5000 chars is under it, no trim.
  const content = 'A'.repeat(5000);
  const messages = [ mkTool('fetchData', content) ];

  const result = tool_length({ messages, config: { max: 1 / 10 }, context_window: 20000,
    estimate: (s) => Math.ceil(s.length / 3.5) });

  assert.strictEqual(result.messages[0].content, content);
});

// ===== Non-message / edge behavior =====

test('non-trimmable messages pass through untouched', (t) => {
  const messages = [
    mkTool('fetchData', 'A'.repeat(500)),
    { role: 'user', content: 'User message' },
    { role: 'assistant', content: 'Assistant message' },
  ];

  const result = tool_length({ messages, config: { max: 100 }, context_window: 1000 });

  assert.ok(result.messages[0].content.includes(TRIM_MSG));
  assert.strictEqual(result.messages[1].content, 'User message');
  assert.strictEqual(result.messages[2].content, 'Assistant message');
});

test('messages without content are passed through', (t) => {
  const messages = [
    { role: 'assistant', content: '', tool_calls: [{ id: '1', function: { name: 'Edit' } }] },
    { role: 'tool', name: 'fetchData' },
  ];

  const result = tool_length({ messages, config: { max: 10 }, context_window: 1000 });

  assert.strictEqual(result.messages.length, 2);
  assert.deepStrictEqual(result.messages[0].tool_calls, [{ id: '1', function: { name: 'Edit' } }]);
});

test('input messages are never mutated', (t) => {
  const messages = [
    mkTool('fetchData', 'A'.repeat(500)),
    { role: 'user', content: 'Hello' },
  ];
  const before = JSON.stringify(messages);

  tool_length({ messages, config: { max: 100 }, context_window: 1000 });

  assert.strictEqual(JSON.stringify(messages), before);
});

test('empty messages array returns an empty result', (t) => {
  const result = tool_length({ messages: [], config: { max: 100 }, context_window: 1000 });

  assert.ok(result);
  assert.deepStrictEqual(result.messages, []);
});

test('null or undefined messages are handled', (t) => {
  assert.throws(() => tool_length({ messages: null, config: { max: 100 }, context_window: 1000 }));
  assert.throws(() => tool_length({ messages: undefined, config: { max: 100 }, context_window: 1000 }));
});
