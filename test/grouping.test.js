const test = require('node:test');
const assert = require('node:assert');
const { groupToolCalls, summarizeToolCalls, storedToolBlocks } = require('../src/lib/grouping.js');
const ANSI = require('../src/lib/ansi.js');

const NOUNS = {
  Read: ['file', 'files'],
  Bash: ['command', 'commands'],
};
const live = (name, callId, state, summary = '', body = undefined) => ({
  name, callId, state, summary, body,
  nounSingular: NOUNS[name]?.[0], nounPlural: NOUNS[name]?.[1]
});

const strip = (s) => s == null ? null : s.replaceAll(ANSI.stripANSIRegex(), '');

// --- summarizeToolCalls (ported behavior) ---

test('summarizeToolCalls: counts per tool with plurals', () => {
  const text = summarizeToolCalls([
    { name: 'Search', nounSingular: 'pattern', nounPlural: 'patterns' },
    { name: 'Search', nounSingular: 'pattern', nounPlural: 'patterns' },
    { name: 'Read', nounSingular: 'file', nounPlural: 'files' }
  ]);
  assert.equal(text, 'Searched 2 patterns, read 1 file');
});

test('summarizeToolCalls: unknown tools get no invented verb', () => {
  // No invented verb, but the tool name still names the thing counted.
  assert.equal(summarizeToolCalls([{ name: 'WeirdTool' }, { name: 'WeirdTool' }]),
    '2 WeirdTool operations');
});

// A session log may name tools this harness doesn't have (or a saved message
// may carry no noun metadata). Those must still read sensibly.
test('missing noun metadata falls back to generic operation phrasing', () => {
  assert.equal(summarizeToolCalls([{ name: 'Grep' }]), '1 Grep operation');
  assert.equal(summarizeToolCalls([{ name: 'Grep' }, { name: 'Grep' }]), '2 Grep operations');
  assert.equal(summarizeToolCalls([{ name: 'WeirdTool' }]), '1 WeirdTool operation');
  const { items } = groupToolCalls(
    [{ name: 'Grep', callId: 'c1', state: 'done', summary: 'x' }],
    { mode: 'list' }
  );
  assert.equal(items[0].subject, 'Grep 1 Grep operation');
});

// --- adaptive (default) ---

test('adaptive: single call shows standalone description + body', () => {
  const { items } = groupToolCalls([live('Read', 'c1', 'done', 'src/foo.js', 'line one\nline two')]);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'detail');
  assert.equal(items[0].subject, 'Read(src/foo.js)');
  assert.match(strip(items[0].body), /line one/);
  assert.equal(items[0].state, 'done');
});

test('adaptive: multiple calls in a stretch group with count + list', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    live('Bash', 'c2', 'done', 'ls'),
    live('Read', 'c3', 'done', 'b.js'),
  ]);
  // Per-tool grouping within one stretch: the two Reads merge into a single
  // group alongside Bash, so 2 items (not 3).
  assert.equal(items.length, 2);
  const reads = items.filter(i => i.name === 'Read');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].subject, 'Read 2 files');
  assert.match(strip(reads[0].body), /a\.js/);
  assert.match(strip(reads[0].body), /b\.js/);
});

test('live: settled events with no prior pending settle onto one member', () => {
  // Live tools emit only settled events ('spin'/'done') — no 'pending' ever
  // precedes them. Without a state on the group seed, settle() found no
  // pending member, dropped updates, and stranded later call details in the
  // body instead of promoting the group to a multi-call header.
  const { items } = groupToolCalls([
    live('Read', 'c1', 'spin', 'a.js'),
    live('Read', 'c1', 'done', 'a.js', 'contents of a.js'),
    live('Read', 'c2', 'spin', 'b.js'),
    live('Read', 'c2', 'done', 'b.js', 'contents of b.js'),
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].subject, 'Read 2 files');
  assert.equal(items[0].state, 'done');
  assert.match(strip(items[0].body), /├ .*a\.js/);
  assert.match(strip(items[0].body), /└ .*b\.js/);
});

test('adaptive: spinning member makes group spin', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    live('Read', 'c2', 'spin', 'b.js'),
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].state, 'spin');
});

test('adaptive: visible model text breaks the stretch', () => {
  const events = [
    live('Read', 'c1', 'done', 'a.js'),
    { role: 'assistant', content: 'Here is what I found', tool_calls: [] },
    live('Read', 'c2', 'done', 'b.js'),
  ];
  const { items } = groupToolCalls(events);
  // Model text closes the stretch, so the second Read is its own group;
  // both stay as items (closed groups remain rendered)
  assert.equal(items.length, 2);
  assert.equal(items[0].subject, 'Read(a.js)');
  assert.equal(items[1].subject, 'Read(b.js)');
});

// --- coalesce / summary ---

test('coalesce: all tools merge into one comma-separated line', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    live('Bash', 'c2', 'done', 'ls'),
    live('Read', 'c3', 'done', 'b.js'),
  ], { mode: 'coalesce' });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'count');
  // Nouns come from the live() fixture (Bash => command/commands).
  assert.equal(items[0].text, 'Read 2 files, ran 1 command');
});

test('summary: per-tool counts stay separate', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    live('Bash', 'c2', 'done', 'ls'),
  ], { mode: 'summary' });
  assert.equal(items.length, 2);
  assert.equal(items[0].text, 'Read 1 file');
  assert.equal(items[1].text, 'Ran 1 command');
});

// --- list ---

test('list: even a standalone call shows count + one-item list', () => {
  const { items } = groupToolCalls([live('Read', 'c1', 'done', 'a.js')], { mode: 'list' });
  assert.equal(items.length, 1);
  assert.equal(items[0].subject, 'Read 1 file');
  assert.match(strip(items[0].body), /└ a\.js/);
});

// --- barrier ---

test('barrier: resets other groups and renders standalone', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    live('Bash', 'c2', 'done', 'ls'),
    live('Bash', 'c3', 'done', 'pwd'),
  ], { tools: { Bash: { mode: 'barrier' } } });
  assert.equal(items.length, 3);
  assert.equal(items[0].subject, 'Read(a.js)');
  assert.equal(items[1].subject, 'Bash(ls)');
  assert.equal(items[2].subject, 'Bash(pwd)');
});

test('barrier: adjacent calls to same tool display separately', () => {
  const { items } = groupToolCalls([
    live('Bash', 'c1', 'done', 'ls'),
    live('Bash', 'c2', 'done', 'pwd'),
  ], { mode: 'barrier' });
  assert.equal(items.length, 2);
  assert.equal(items[0].subject, 'Bash(ls)');
  assert.equal(items[1].subject, 'Bash(pwd)');
});

// --- stored messages (replay/scroller path) ---

test('stored assistant tool_calls accumulate into groups', () => {
  // This exercises the *live* event shape (envelope carries tool_name /
  // tool_call_id), which is not what a resumed session replays — see
  // 'real stored shape' below. Nouns must be supplied by the caller either
  // way: they are never persisted.
  const { items } = groupToolCalls([
    { role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'Read' } },
      { id: 'c2', function: { name: 'Read' } },
    ] },
    { role: 'tool', tool_call_id: 'c1', tool_name: 'Read', content: 'a.js contents',
      nounSingular: 'file', nounPlural: 'files' },
    { role: 'tool', tool_call_id: 'c2', tool_name: 'Read', content: 'b.js contents',
      nounSingular: 'file', nounPlural: 'files' },
  ], { tools: { Read: { mode: 'list' } } });
  // list mode: count + one-item list even for the pair
  assert.equal(items.length, 1);
  assert.equal(items[0].subject, 'Read 2 files');
  assert.match(strip(items[0].body), /└ /);
});

// The real on-disk shape. agent.js persists a batch as ONE tool message whose
// content is a JSON-stringified array of { content, tool_call_id, tool_name }
// blocks; the envelope has no tool_name/tool_call_id, and the assistant
// message that carried the calls is never stored. Reading the envelope (as the
// first implementation did) yielded a nameless, unpairable call per result —
// which is why resumed turns showed no tool calls.
function storedMsg(blocks) {
  return { role: 'tool', content: JSON.stringify(blocks), tokenCount: 42 };
}

test('real stored shape: unwraps content blocks into named calls', () => {
  const { items } = groupToolCalls([
    { role: 'user', content: 'do the thing' },
    storedMsg([
      { content: 'a.js contents', tool_call_id: 'c1', tool_name: 'Read' },
      { content: 'b.js contents', tool_call_id: 'c2', tool_name: 'Read' },
      { content: 'ran ls', tool_call_id: 'c3', tool_name: 'Bash' },
    ]),
    { role: 'assistant', content: 'Done.' },
  ], { mode: 'summary' });
  assert.equal(items.length, 2);
  // Nouns are never persisted, so they come from grouping's built-in table for
  // known tools; an unknown tool would fall back to "<Tool> operation(s)".
  assert.equal(items[0].text, 'Read 2 files');
  assert.equal(items[1].text, 'Ran 1 command');
});

test('real stored shape: caller-supplied nouns improve the replayed line', () => {
  const { items } = groupToolCalls([
    { role: 'user', content: 'do the thing' },
    storedMsg([
      { content: 'a.js contents', tool_call_id: 'c1', tool_name: 'Read' },
      { content: 'b.js contents', tool_call_id: 'c2', tool_name: 'Read' },
    ]),
  ], { mode: 'summary', nouns: { Read: ['file', 'files'] } });
  assert.equal(items[0].text, 'Read 2 files');
});

test('nouns: a lowercase-keyed nouns table still resolves', () => {
  // The caller's table is conventionally keyed by tool id ('search'), not the
  // capitalized class name ('Search'). A miss silently degraded the line to
  // the tool's built-in nouns instead of the caller's refinement.
  const { items } = groupToolCalls([
    { role: 'user', content: 'go' },
    storedMsg([
      { content: 'x', tool_call_id: 's1', tool_name: 'Search' },
      { content: 'x', tool_call_id: 's2', tool_name: 'Search' },
      { content: 'x', tool_call_id: 's3', tool_name: 'Search' },
    ]),
  ], { mode: 'coalesce', nouns: { search: ['pattern', 'patterns'] } });
  // formatCounts capitalizes the first letter of the line.
  assert.equal(items[0].text, 'Searched 3 patterns');
});

test('nouns: builtin table is used when the caller supplies nothing', () => {
  const { items } = groupToolCalls([
    { role: 'user', content: 'go' },
    storedMsg([
      { content: 'x', tool_call_id: 's1', tool_name: 'Search' },
      { content: 'x', tool_call_id: 'g1', tool_name: 'Glob' },
    ]),
  ], { mode: 'coalesce' });
  assert.equal(items[0].text, 'Searched 1 pattern, listed 1 path');
});

test('real stored shape: replays the whole turn the user reported missing', () => {
  // Mirrors session 103cabaaeca26e17 turn 268+: an assistant turn whose only
  // persisted evidence is the tool result message.
  const { items } = groupToolCalls([
    { role: 'user', content: 'Next tweak, we should not set per-tool defaults' },
    { role: 'assistant', content: '' },
    storedMsg([
      { content: 'x', tool_call_id: 't1', tool_name: 'Bash' },
      { content: 'x', tool_call_id: 't2', tool_name: 'Search' },
      { content: 'x', tool_call_id: 't3', tool_name: 'Read' },
      { content: 'x', tool_call_id: 't4', tool_name: 'Bash' },
      { content: 'x', tool_call_id: 't5', tool_name: 'Todo' },
    ]),
  ], { mode: 'coalesce' });
  assert.equal(items.length, 1, 'one coalesce line for the stretch');
  const text = strip(items[0].text);
  assert.match(text, /Ran 2 commands/);
  assert.match(text, /searched 1/);
  assert.match(text, /read 1 file/);
  assert.match(text, /updated 1 todo/);
  // Every call in the turn is accounted for, which is the user-visible bug:
  // none of them rendered at all before the content blocks were unwrapped.
  assert.equal(text.match(/\d+/g).reduce((a, n) => a + Number(n), 0), 5);
});

test('real stored shape: text-free assistant message does not break the stretch', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    { role: 'assistant', content: '' },
    live('Read', 'c2', 'done', 'b.js'),
  ], { mode: 'summary' });
  assert.equal(items.length, 1);
  assert.equal(items[0].text, 'Read 2 files');
});

test('real stored shape: narration still breaks the stretch', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    { role: 'assistant', content: 'Let me look closer.' },
    live('Read', 'c2', 'done', 'b.js'),
  ], { mode: 'summary' });
  assert.equal(items.length, 2);
});

test('storedToolBlocks: only unwraps the stored batch shape', () => {
  assert.deepEqual(storedToolBlocks('[{"tool_name":"Read"}]'), [{ tool_name: 'Read' }]);
  assert.deepEqual(storedToolBlocks('plain text'), [], 'plain string is not a batch');
  assert.deepEqual(storedToolBlocks('{"tool_name":"Read"}'), [], 'an object is not a batch');
  assert.deepEqual(storedToolBlocks('[not json'), [], 'malformed JSON is not a batch');
  assert.deepEqual(storedToolBlocks(null), []);
  // An array of scalars isn't a batch of result blocks: reject it so the
  // caller falls back to treating the whole message as one result.
  assert.deepEqual(storedToolBlocks('["a","b"]'), [], 'scalar entries are not result blocks');
});

// Safety net: a group closed while a member is still pending would spin
// forever, since no result event can reach a frozen group's pending member.
test('closing a group clears pending members so no spinner is stranded', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'pending'),
    { kind: 'break' },
  ]);
  assert.equal(items.length, 1);
  assert.notEqual(items[0].state, 'pending', 'frozen group must not stay busy');

  // Same via a barrier, which closes all groups before its own event lands.
  const barrier = groupToolCalls([
    live('Read', 'c1', 'pending'),
    { name: 'Bash', callId: 'c2', state: 'pending', mode: 'barrier' },
  ], { mode: 'adaptive', tools: { bash: { mode: 'barrier' } } });
  for (const item of barrier.items) {
    if (item.name === 'Read') assert.notEqual(item.state, 'pending');
  }
});

test('break item closes open groups', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    { kind: 'break' },
    live('Bash', 'c2', 'done', 'ls'),
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].subject, 'Read(a.js)');
  assert.equal(items[1].subject, 'Bash(ls)');
});