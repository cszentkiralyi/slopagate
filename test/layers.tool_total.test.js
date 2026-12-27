const test = require('node:test');
const assert = require('node:assert');
const tool_total = require('../src/lib/layers/tool_total.js');
const Tool = require('../src/tools/tool.js');

const WINDOW = 65536;
const mkTool = (content, tokenCount) => ({ role: 'tool', content, ...(tokenCount ? { tokenCount } : {}) });

test('trims oldest tool responses when the token budget is exceeded', (t) => {
  const big = 'x'.repeat(4000); // ~1143 tok each
  const messages = [
    { role: 'user', content: 'u' },
    mkTool(big), mkTool(big), mkTool(big), mkTool(big),
  ];
  // 1/100 window = 655 tok budget; 4 x 1143 tok exceeds it.
  const result = tool_total({ messages, config: { max: 1 / 100 }, context_window: WINDOW });
  assert.strictEqual(result.messages[1].content, Tool.TRIM_MSG);
  assert.strictEqual(result.messages[4].content, Tool.TRIM_MSG);
  // newest message stays under the walk-break point (index 3 is the break
  // candidate; the last tool message is always kept when it alone is under
  // budget — here it isn't, so everything up to the break is trimmed).
});

test('partially-trimmed tool messages count their real size, not a stale tokenCount', (t) => {
  // tool_length produces head + TRIM_MSG + tail and leaves a tokenCount that
  // no longer matches the content. The old layer trusted tokenCount blindly,
  // undercounting the tool footprint. A partially-trimmed message must be
  // counted at its recomputed real size.
  const head = 'H'.repeat(3000), tail = 'T'.repeat(3000);
  const trimmed = head + Tool.TRIM_MSG + tail;
  const messages = [
    mkTool(trimmed, 10), // stale tokenCount from before the trim
    mkTool('y'.repeat(100)),
  ];
  // Budget just under the trimmed message's real size (~1714 tok): it must
  // trigger a trim. With the stale tokenCount (10) the old layer saw 10 tok
  // and trimmed nothing.
  const result = tool_total({
    messages,
    config: { max: 1 / 50 }, // 1310 tok budget
    context_window: WINDOW
  });
  assert.strictEqual(result.messages[0].content, Tool.TRIM_MSG);
  assert.strictEqual(result.messages[0].tokenCount, undefined, 'stale tokenCount must be cleared');
});

test('exact placeholder messages count as placeholders', (t) => {
  // A cleared result counts as its (tiny) placeholder size. One large real
  // message over a 1/100 budget trims that message; placeholders stay.
  const messages = [
    mkTool('z'.repeat(5000)), // ~1429 tok
    mkTool(Tool.TRIM_MSG),
    mkTool(Tool.TRIM_MSG),
  ];
  const result = tool_total({ messages, config: { max: 1 / 100 }, context_window: WINDOW });
  assert.strictEqual(result.messages[0].content, Tool.TRIM_MSG);
  assert.strictEqual(result.messages[1].content, Tool.TRIM_MSG); // untouched placeholder
});

test('under budget returns messages unchanged', (t) => {
  const messages = [ mkTool('small'), mkTool('also small') ];
  const result = tool_total({ messages, config: { max: 1 / 2 }, context_window: WINDOW });
  assert.strictEqual(result.messages, messages);
});

test('absolute budgets (max > 1) stay char counts', (t) => {
  const messages = [ mkTool('a'.repeat(50)), mkTool('b'.repeat(50)) ];
  const result = tool_total({ messages, config: { max: 60 }, context_window: WINDOW });
  assert.strictEqual(result.messages[0].content, Tool.TRIM_MSG);
  assert.ok(result.messages[1].content.startsWith('b'));
});