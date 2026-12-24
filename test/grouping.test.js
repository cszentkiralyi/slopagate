const test = require('node:test');
const assert = require('node:assert');
const { groupToolCalls, summarizeToolCalls } = require('../src/lib/grouping.js');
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

test('adaptive: spinning member makes group spin', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    live('Read', 'c2', 'spin', 'b.js'),
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].state, 'spinning');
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
  // Stored tool messages carry only role/content/tokenCount in practice, so
  // nouns must be supplied by the caller (as the live path gets them from the
  // Tool instance) or the count line falls back to the generic plural.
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