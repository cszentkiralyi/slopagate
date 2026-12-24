const test = require('node:test');
const assert = require('node:assert');
const tool_error = require('../src/lib/layers/tool_error.js');

// Semantics (tool_error): a tool result whose content starts with "Error:" is
// culled once it is older than config.ttl (config.hint_ttl for the "use X
// tool instead" steering hints, which get more slack). The matching call is
// removed from the assistant message that requested it.
//
// Regression covered here: the layer used to key its "failed" set on `m.id` —
// a field tool messages do not have — while matching assistant calls on
// `call.function.name`, then spliced tool_calls while iterating them. The
// mismatch plus the mid-iteration splice could strip calls that had actually
// succeeded, so a saved transcript kept the tool *results* but lost the
// assistant's `tool_calls`. Replay then could never show those calls again,
// which is what made replayed turns look like they dropped tool calls.

// A tool-result message as the agent actually stores one: content is a
// JSON-stringified array whose entries link back to calls via tool_call_id.
const mkResults = (entries) => ({
  role: 'tool',
  content: JSON.stringify(entries.map(([tool_call_id, content]) => ({ tool_call_id, content })))
});

const mkCall = (id, name) => ({ type: 'function', id, function: { name, arguments: '{}' } });

const names = (msg) => (msg.tool_calls || []).map(c => c.function.name);

test('failed result is culled along with its call', (t) => {
  const messages = [
    { role: 'user', content: 'do work' },
    { role: 'assistant', content: 'x', tool_calls: [ mkCall('a1', 'Bash') ] },
    mkResults([['a1', 'Error: nope']]),
    mkResults([['c3', 'OK']]),
  ];

  const result = tool_error({ messages, config: { ttl: 0, hint_ttl: 0 } });

  assert.strictEqual(result.messages.length, 3);
  assert.ok(!result.messages.some(m => m.role === 'assistant' && m.tool_calls?.length));
});

test('successful calls survive next to a failed one', (t) => {
  const messages = [
    { role: 'user', content: 'do work' },
    { role: 'assistant', content: 'x', tool_calls: [
        mkCall('a1', 'Edit'),
        mkCall('b2', 'Bash'),
    ] },
    mkResults([
        ['a1', 'Error: command "wc *" not allowed.'],
        ['b2', 'OK'],
    ]),
    mkResults([['c3', 'OK']]),
  ];
  const before = JSON.stringify(messages);

  const result = tool_error({ messages, config: { ttl: 0, hint_ttl: 3 } });
  const assistant = result.messages.find(m => m.role === 'assistant');

  // The failed call is culled and the successful one is untouched — the
  // regression: both used to be at risk of being stripped.
  assert.deepStrictEqual(names(assistant), ['Bash']);
  assert.strictEqual(JSON.stringify(messages), before);
});

test('tool_calls is never left empty for a turn that made calls', (t) => {
  // Every call failed. The assistant record must survive with its calls
  // intact: an emptied tool_calls array is indistinguishable from a turn that
  // made no calls at all, which is precisely the corruption seen on disk.
  const messages = [
    { role: 'assistant', content: 'x', tool_calls: [
        mkCall('a1', 'Bash'),
        mkCall('b2', 'Bash'),
    ] },
    mkResults([
        ['a1', 'Error: nope'],
        ['b2', 'Error: nope too'],
    ]),
  ];

  const result = tool_error({ messages, config: { ttl: 0, hint_ttl: 0 } });
  const assistant = result.messages.find(m => m.role === 'assistant');

  assert.ok(assistant, 'assistant message should survive');
  assert.strictEqual(assistant.tool_calls.length, 2);
});

test('non-error results cull nothing', (t) => {
  const messages = [
    { role: 'assistant', content: 'x', tool_calls: [ mkCall('a1', 'Read') ] },
    mkResults([['a1', 'file contents here']]),
  ];

  const result = tool_error({ messages, config: { ttl: 0, hint_ttl: 0 } });

  assert.deepStrictEqual(names(result.messages.find(m => m.role === 'assistant')), ['Read']);
});

test('errors within ttl are kept', (t) => {
  const messages = [
    { role: 'assistant', content: 'x', tool_calls: [ mkCall('a1', 'Bash') ] },
    mkResults([['a1', 'Error: nope']]),
  ];

  // ttl 1: the newest error is still inside the window
  const result = tool_error({ messages, config: { ttl: 1, hint_ttl: 1 } });

  assert.strictEqual(result.messages.length, 2);
  assert.deepStrictEqual(names(result.messages.find(m => m.role === 'assistant')), ['Bash']);
});

test('hint errors respect hint_ttl separately from ttl', (t) => {
  // "use X tool instead" errors get the longer hint_ttl, so a plain ttl of 0
  // must not cull them while hint_ttl is still 3.
  const messages = [
    { role: 'assistant', content: 'x', tool_calls: [ mkCall('a1', 'Bash') ] },
    mkResults([['a1', 'Error: command "sed" not allowed, use "Edit" tool instead']]),
    mkResults([['c3', 'OK']]),
  ];

  // Three messages total. One newer result means time=1 at the error.
  const kept = tool_error({ messages, config: { ttl: 0, hint_ttl: 3 } });
  assert.strictEqual(kept.messages.length, 3); // 1 > 3 is false: kept

  const culled = tool_error({ messages, config: { ttl: 0, hint_ttl: 0 } });
  assert.strictEqual(culled.messages.length, 2); // 1 > 0: culled
});

test('unparseable result content does not throw', (t) => {
  const messages = [
    { role: 'assistant', content: 'x', tool_calls: [ mkCall('a1', 'Read') ] },
    { role: 'tool', content: 'not json at all' },
  ];

  const result = tool_error({ messages, config: { ttl: 0, hint_ttl: 0 } });

  assert.strictEqual(result.messages.length, 2);
});

test('input messages are never mutated', (t) => {
  const messages = [
    { role: 'assistant', content: 'x', tool_calls: [
        mkCall('a1', 'Edit'),
        mkCall('b2', 'Bash'),
    ] },
    mkResults([
        ['a1', 'Error: nope'],
        ['b2', 'OK'],
    ]),
  ];
  const before = JSON.stringify(messages);

  tool_error({ messages, config: { ttl: 0, hint_ttl: 0 } });

  assert.strictEqual(JSON.stringify(messages), before);
});

test('empty messages array returns an empty result', (t) => {
  const result = tool_error({ messages: [], config: { ttl: 0, hint_ttl: 0 } });
  assert.deepStrictEqual(result.messages, []);
});