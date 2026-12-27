const test = require('node:test');
const assert = require('node:assert');
const tool_age = require('../src/lib/layers/tool_age.js');

// Semantics (tool_age 2.1): global config.ttl, counted per tool name
// walking backwards from the newest message. The newest `ttl` results per
// tool are kept verbatim; older ones are replaced IN PLACE with a
// placeholder so message count and tool_call_id pairing are preserved.
// ttl: 0 / falsy disables the layer.

const PLACEHOLDER = 'Old tool result content cleared';

const mkTool = (name, content) => ({ role: 'tool', name, content });

test('culled tool results get a placeholder, newest ttl per tool kept', (t) => {
  const messages = [
    mkTool('fetchData', 'R0'),
    mkTool('fetchData', 'R1'),
    mkTool('fetchData', 'R2'),
    mkTool('fetchData', 'R3'),
  ];

  const result = tool_age({ messages: [...messages], config: { ttl: 2 } });

  assert.strictEqual(result.messages.length, 4);
  assert.strictEqual(result.messages[0].content, PLACEHOLDER);
  assert.strictEqual(result.messages[1].content, PLACEHOLDER);
  assert.strictEqual(result.messages[2].content, 'R2');
  assert.strictEqual(result.messages[3].content, 'R3');
});

test('counting is per tool name, not global', (t) => {
  const messages = [
    mkTool('a', 'A0'),
    mkTool('b', 'B0'),
    mkTool('a', 'A1'),
    mkTool('b', 'B1'),
    mkTool('a', 'A2'),
    mkTool('b', 'B2'),
  ];

  const result = tool_age({ messages: [...messages], config: { ttl: 1 } });

  // Walking backwards: for 'a', A2 kept, A1/A0 culled; same for 'b'.
  assert.deepStrictEqual(
    result.messages.map(m => m.content),
    [PLACEHOLDER, PLACEHOLDER, PLACEHOLDER, PLACEHOLDER, 'A2', 'B2']
  );
});

test('large ttl keeps everything', (t) => {
  const messages = [
    mkTool('fetchData', 'R0'),
    mkTool('fetchData', 'R1'),
    mkTool('fetchData', 'R2'),
  ];

  // Nothing culled => layer is a no-op (returns undefined)
  const result = tool_age({ messages: [...messages], config: { ttl: 100 } });

  assert.strictEqual(result, undefined);
  assert.strictEqual(messages[0].content, 'R0');
  assert.strictEqual(messages[1].content, 'R1');
  assert.strictEqual(messages[2].content, 'R2');
});

test('ttl 0 culls every tool result (maximum culling, not disabled)', (t) => {
  const messages = [
    mkTool('fetchData', 'R0'),
    mkTool('fetchData', 'R1'),
  ];

  const result = tool_age({ messages: [...messages], config: { ttl: 0 } });

  // ttl: 0 means "keep nothing old" — every result is placeholdered.
  assert.ok(result);
  assert.strictEqual(result.messages.length, 2);
  assert.strictEqual(result.messages[0].content, PLACEHOLDER);
  assert.strictEqual(result.messages[1].content, PLACEHOLDER);
  assert.strictEqual(messages[0].content, 'R0'); // inputs never mutated
});

test('missing or unset config is a no-op (ttl == null disables)', (t) => {
  const messages = [ mkTool('fetchData', 'R0') ];

  assert.strictEqual(tool_age({ messages: [...messages] }), undefined);
  assert.strictEqual(tool_age({ messages: [...messages], config: {} }), undefined);
});

test('non-tool messages pass through untouched and do not affect counts', (t) => {
  const messages = [
    mkTool('fetchData', 'R0'),
    { role: 'user', content: 'User message' },
    { role: 'assistant', content: 'Assistant message', tool_calls: [{ id: '1' }] },
    mkTool('fetchData', 'R1'),
    { role: 'user', content: 'Another user message' },
  ];

  const result = tool_age({ messages: [...messages], config: { ttl: 1 } });

  assert.strictEqual(result.messages.length, 5);
  assert.strictEqual(result.messages[0].content, PLACEHOLDER);
  assert.strictEqual(result.messages[1].content, 'User message');
  assert.strictEqual(result.messages[2].content, 'Assistant message');
  assert.deepStrictEqual(result.messages[2].tool_calls, [{ id: '1' }]);
  assert.strictEqual(result.messages[3].content, 'R1');
  assert.strictEqual(result.messages[4].content, 'Another user message');
});

test('input messages are never mutated', (t) => {
  const messages = [
    mkTool('fetchData', 'R0'),
    mkTool('fetchData', 'R1'),
  ];
  const before = JSON.stringify(messages);

  tool_age({ messages, config: { ttl: 1 } });

  assert.strictEqual(JSON.stringify(messages), before);
});

test('tool_call_id pairing preserved on culled messages', (t) => {
  const messages = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', name: 'fetchData' }] },
    mkTool('fetchData', 'R0'),
    mkTool('fetchData', 'R1'),
  ];

  const result = tool_age({ messages: [...messages], config: { ttl: 1 } });

  assert.strictEqual(result.messages[0].role, 'assistant');
  assert.deepStrictEqual(result.messages[0].tool_calls, [{ id: 'call_1', name: 'fetchData' }]);
  assert.strictEqual(result.messages[1].role, 'tool');
  assert.strictEqual(result.messages[1].name, 'fetchData');
  assert.strictEqual(result.messages[1].content, PLACEHOLDER);
});