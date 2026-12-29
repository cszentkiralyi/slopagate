const test = require('node:test');
const assert = require('node:assert');
const { groupToolCalls, summarizeToolCalls, storedToolBlocks } = require('../src/lib/grouping.js');
const ANSI = require('../src/lib/ansi.js');
const Scroller = require('../src/lib/components/scroller.js');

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

// The reported bug: a call emits a spin event and then its settled result,
// both under one callId. Both modes pushed every event as a new member, and
// renderCountText counts one per member — so one read counted as two once its
// result arrived. The tests above only ever fed a single settled event, which
// is why they missed it.
test('coalesce: a spin then result for one callId still counts as one call', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'spin', 'a.js'),
    live('Read', 'c1', 'done', 'a.js'),
  ], { mode: 'coalesce' });
  assert.equal(items[0].text, 'Read 1 file');
});

test('summary: a spin then result for one callId still counts as one call', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'spin', 'a.js'),
    live('Read', 'c1', 'done', 'a.js'),
  ], { mode: 'summary' });
  assert.equal(items[0].text, 'Read 1 file');
});

test('coalesce: distinct calls sharing no id still each count', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'spin', 'a.js'),
    live('Read', 'c1', 'done', 'a.js'),
    live('Read', 'c2', 'done', 'b.js'),
  ], { mode: 'coalesce' });
  assert.equal(items[0].text, 'Read 2 files');
});

// Re-feeding the whole stretch is how the live path renders: every event
// re-runs grouping from scratch, so the count must be stable across renders
// rather than drifting upward as results land.
test('coalesce: count is stable as the stretch is re-fed event by event', () => {
  const events = [
    live('Read', 'c1', 'spin', 'a.js'),
    live('Read', 'c1', 'done', 'a.js'),
    live('Bash', 'c2', 'spin', 'ls'),
    live('Bash', 'c2', 'done', 'ls out'),
  ];
  const seen = [];
  for (let n = 1; n <= events.length; n++) {
    const { items } = groupToolCalls(events.slice(0, n), { mode: 'coalesce' });
    seen.push(items[0]?.text);
  }
  assert.deepEqual(seen, [
    'Read 1 file',
    'Read 1 file',        // result settles its member, not a second call
    'Read 1 file, ran 1 command',
    'Read 1 file, ran 1 command',
  ]);
});

// Model text is a grouping barrier: it must close the stretch so a later call
// opens a fresh line. closeAll used to skip the coalesce count line, so it
// stayed open across the break and absorbed the post-message call — "Read 1
// file" became "Read 2 files" spanning the narration.
test('coalesce: model text starts a new count line', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    { role: 'assistant', content: 'Let me check.' },
    live('Read', 'c2', 'done', 'b.js'),
  ], { mode: 'coalesce' });
  assert.equal(items.length, 2);
  assert.equal(items[0].text, 'Read 1 file');
  assert.equal(items[1].text, 'Read 1 file');
});

test('summary: model text starts a new count line', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    { role: 'assistant', content: 'Let me check.' },
    live('Read', 'c2', 'done', 'b.js'),
  ], { mode: 'summary' });
  assert.equal(items.length, 2);
});

// Calls inside one stretch still merge onto a single line.
test('coalesce: calls in one stretch merge onto one line', () => {
  const { items } = groupToolCalls([
    live('Read', 'c1', 'done', 'a.js'),
    live('Bash', 'c2', 'done', 'ls'),
  ], { mode: 'coalesce' });
  assert.equal(items.length, 1);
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

// The user-visible bug: a barrier tool's result landed after its group had
// been closed, fell through the pending-only match, and opened a duplicate
// group while the original kept spinning.
test('barrier: result settling a frozen group never opens a duplicate', () => {
  const { items } = groupToolCalls([
    live('Bash', 'c1', 'spin', 'ls'),
    { name: 'Read', callId: 'c2', state: 'spin', mode: 'barrier' }, // barrier: closes the Bash group
    live('Bash', 'c1', 'done', 'ls output'),                         // result lands late
  ], { mode: 'adaptive', tools: { bash: { mode: 'barrier' } } });
  const bashItems = items.filter(i => i.name === 'Bash');
  assert.equal(bashItems.length, 1, 'one Bash call must stay one item');
  assert.equal(bashItems[0].state, 'done', 'the late result settles in place');
  assert.equal(items.length, 2, 'the barrier call keeps its own item');
});

test('barrier: a barrier group stays frozen after its result settles', () => {
  const { items } = groupToolCalls([
    { name: 'Bash', callId: 'c1', state: 'spin' },
    { name: 'Bash', callId: 'c1', state: 'done' },
    { name: 'Bash', callId: 'c2', state: 'pending' }, // never settles
  ], { mode: 'adaptive', tools: { bash: { mode: 'barrier' } } });
  assert.equal(items.length, 2);
  assert.equal(items[0].state, 'done');
  assert.notEqual(items[1].state, 'pending', 'a frozen, never-settled call must not spin');
});

test('model text mid-call does not orphan the in-flight result', () => {
  // Live path after the program.js fix: text pushes { kind: 'break' }
  // instead of wiping the event log.
  const { items } = groupToolCalls([
    live('Read', 'c1', 'spin', 'a.js'),
    { role: 'assistant', content: 'let me check that' },
    { role: 'assistant', content: '' }, // empty text: not a boundary
    live('Read', 'c1', 'done', 'contents'),
  ]);
  const readItems = items.filter(i => i.name === 'Read');
  assert.equal(readItems.length, 1);
  assert.equal(readItems[0].state, 'done');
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

// --- transcript scroller ---

/* The scroller writes frames straight to fd 1 rather than going through
 * Terminal's diff loop (it owns the alternate buffer). Capture instead of
 * emitting to the test runner's own stdout. */
/* Array captureFrames writes into, so a test can inspect frames *while* it
 * runs instead of only after the callback returns. */
let liveFrames = [];

function captureFrames(fn) {
  const fs = require('node:fs');
  const real = fs.writeSync;
  const frames = liveFrames;
  // Match on process.stdout.fd, not a hardcoded 1: under the test runner the
  // child's stdout is a pipe on a different fd, and keying off 1 silently
  // drops every frame, making draw assertions pass or fail for the wrong
  // reason.
  const stdoutFd = process.stdout.fd;
  fs.writeSync = (fd, data) => {
    if (fd === stdoutFd || fd === 1 || fd === undefined) frames.push(String(data));
    return 0;
  };
  frames.length = 0;
  try {
    const result = fn();
    return { frames, result };
  } finally {
    fs.writeSync = real;
  }
}

test('scroller: entering the alt buffer and leaving restores it', () => {
  const { frames } = captureFrames(() => {
    const s = new Scroller({ lines: ['a', 'b', 'c'] });
    s.open();
    s.close();
  });
  const all = frames.join('');
  assert.ok(all.includes('\x1B[?1049h'), 'should enter the alternate buffer');
  assert.ok(all.includes('\x1B[?1049l'), 'should leave the alternate buffer');
  assert.ok(all.indexOf('\x1B[?1049h') < all.indexOf('\x1B[?1049l'), 'in that order');
});

test('scroller: open/close are idempotent', () => {
  const { frames } = captureFrames(() => {
    const s = new Scroller({ lines: ['a'] });
    s.open();
    s.open();      // no second smcup
    s.close();
    s.close();     // no second rmcup
  });
  const all = frames.join('');
  assert.equal(all.split('\x1B[?1049h').length - 1, 1);
  assert.equal(all.split('\x1B[?1049l').length - 1, 1);
});

test('scroller: a stray close while closed writes nothing', () => {
  const { frames } = captureFrames(() => {
    new Scroller({ lines: ['a'] }).close();
  });
  assert.equal(frames.length, 0);
});

test('scroller: opens at the end of the transcript, not the start', () => {
  const many = Array.from({ length: 200 }, (_, i) => `line ${i}`);
  const { frames } = captureFrames(() => {
    const s = new Scroller({ lines: many });
    s.open();
    s.close();
  });
  const all = frames.join('');
  // The most recent line should be drawn; the oldest should be scrolled off.
  assert.ok(all.includes('line 199'), 'newest line visible');
  assert.ok(!all.includes('line 0\n'), 'oldest line not visible');
});

test('scroller: scrolling up reveals older lines and clamps at both ends', () => {
  const many = Array.from({ length: 200 }, (_, i) => `line ${i}`);
  const { frames, result } = captureFrames(() => {
    const s = new Scroller({ lines: many });
    s.open();
    s.scrollTo(1000);
    assert.equal(s.active, true);
    const atTop = s.lines.join('').includes('line 0');
    s.scrollTo(-5);
    s.close();
    return { atTop };
  });
  assert.ok(result.atTop, 'scrolling far past the end clamps to the oldest line');
  // A redraw followed the clamp and included the top of the transcript.
  assert.ok(frames.join('').includes('line 0'));
});

test('scroller: ^O, Esc and q/Q all close it, and onExit fires once', () => {
  for (const chord of ['\x0F', '\x1B', 'q', 'Q']) {
    let exits = 0;
    const { frames } = captureFrames(() => {
      const s = new Scroller({ lines: ['a', 'b'], onExit: () => exits++ });
      s.open();
      s.key(chord);
      assert.equal(s.active, false, `${JSON.stringify(chord)} should close it`);
    });
    assert.equal(exits, 1, `${JSON.stringify(chord)} fires onExit once`);
    assert.ok(frames.join('').includes('\x1B[?1049l'));
  }
});

/* ^F/^B are emacs screenfuls. Assert the direction from the rows actually
 * drawn: forward must land on newer lines than it started, back on older. */
test('scroller: ^F moves a screen forward and ^B back', () => {
  const many = Array.from({ length: 200 }, (_, i) => `line ${i}`);
  const lastRow = (chords) => {
    const cap = captureFrames(() => {
      const s = new Scroller({ lines: many });
      s.open();
      for (const c of chords) s.key(c);
      s.close();
    });
    const frame = cap.frames.filter((f) => f.includes('\x1b[H')).pop();
    const rows = frame.split('\r\n').map((r) => r.replace('\x1b[K', '')).filter(Boolean);
    return rows[rows.length - 2];
  };
  const start = lastRow([]);
  assert.ok(start.includes('line 199'), `opens at newest, saw ${start}`);
  // ^F from the bottom clamps (already newest); from partway back it advances.
  const back = lastRow(['\x02', '\x02']);
  assert.notEqual(back, start, '^B left the newest row behind');
  // One screen forward undoes exactly one screen back. Not a return to line
  // 199: 200 logical lines fill more than the body height, so two ^B's don't
  // reach the top and ^F lands where the first ^B left off.
  const oneBack = lastRow(['\x02']);
  assert.notEqual(oneBack, start, 'one ^B moved a screen');
  assert.equal(lastRow(['\x02', '\x06']), start,
    '^F after ^B round-trips to the original window');
});

test('scroller: vi and arrow chords scroll', () => {
  const many = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const { frames } = captureFrames(() => {
    const s = new Scroller({ lines: many });
    s.open();
    s.key('k');       // up one
    s.key('\x1B[A');  // up one (arrow)
    s.key('j');       // down one
    s.key(' ');       // page down
    s.close();
  });
  // Four scroll chords should each have produced a redraw frame.
  assert.ok(frames.length >= 4, `expected several redraws, got ${frames.length}`);
});

/* The frame-count check above passes even with j/k swapped, so assert the
 * direction from the rows each frame actually draws. The window is anchored at
 * the newest row, so `k` shifts it toward older lines (the topmost row moves
 * up) and `j` shifts it back — measured off the rendered text, not the status
 * bar, since the bottom row is pinned either way. */
test('scroller: j moves toward the newest line, k toward the oldest', () => {
  const many = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const bodyHeight = Math.max(process.stdout.rows || 24, 2) - 1;

  /* Topmost body row drawn in the last frame. */
  const topRow = (chords) => {
    const cap = captureFrames(() => {
      const s = new Scroller({ lines: many });
      s.open();
      for (const c of chords) s.key(c);
      s.close();
    });
    const frame = cap.frames.filter((f) => f.includes('\x1b[H')).pop();
    const rows = frame.split('\r\n').map((r) => r.replace('\x1b[K', '')).filter(Boolean);
    return rows[0];
  };

  const atBottom = topRow([]);
  assert.ok(atBottom.includes(`line ${many.length - bodyHeight}`),
    `opens showing the oldest visible row, got ${atBottom}`);
  assert.ok(many.length > bodyHeight, 'transcript must be taller than the screen');

  const afterK = topRow(['k']);
  assert.ok(afterK !== atBottom, 'k must move the view');
  assert.ok(Number(afterK.match(/line (\d+)/)[1]) < Number(atBottom.match(/line (\d+)/)[1]),
    `k should scroll toward older lines, got ${afterK} from ${atBottom}`);
  assert.equal(topRow(['k', 'j']), atBottom, 'j walks back to where it started');
  assert.equal(topRow(['k', 'k', 'j', 'j']), atBottom, 'and stays clamped at the newest row');
});

/* The window is end-anchored: it ends at the newest row and `k` moves its
 * start toward older rows, so the newest row leaves the frame as soon as you
 * scroll. The guarantee is the reverse of "pinned" — scrolling up reveals
 * older rows, and `j`/down walks the window back so the newest row returns. */
test('scroller: the end-anchored window shifts one row per k and j restores it', () => {
  const many = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const newest = `line ${many.length - 1}`;
  const height = Math.max(process.stdout.rows || 24, 2);
  const bodyHeight = height - 1;

  const frameRows = (chords) => {
    const cap = captureFrames(() => {
      const s = new Scroller({ lines: many });
      s.open();
      for (const c of chords) s.key(c);
      s.close();
    });
    const frame = cap.frames.filter((f) => f.includes('\x1b[H')).pop();
    return frame.split('\r\n').map((r) => r.replace('\x1b[K', ''));
  };

  const bodyOf = (rows) => rows.slice(0, bodyHeight);

  // Opens pinned to the newest row: last body row is the newest.
  assert.ok(bodyOf(frameRows([]))[bodyHeight - 1].includes(newest),
    'starts pinned to the newest row');

  // One k shifts the window exactly one row: the newest row is replaced by
  // the row that was one above it at the bottom... i.e. the window ends one
  // row earlier.
  const afterOne = bodyOf(frameRows(['k']));
  assert.ok(!afterOne[bodyHeight - 1].includes(newest),
    'k shifts the window off the newest row');
  assert.ok(afterOne[bodyHeight - 1].includes(`line ${many.length - 2}`),
    'the window end moved up exactly one row');

  // k j returns to the start.
  const back = bodyOf(frameRows(['k', 'j']));
  assert.ok(back[bodyHeight - 1].includes(newest),
    'j walks the window back to the newest row');
});

/* Terminal hides the cursor once, in its constructor; the alt-buffer
 * teardown has to re-assert that or a block cursor is stranded on the main
 * TUI's status line after leaving the scroller. */
test('scroller: closing re-hides the cursor', () => {
  const { frames } = captureFrames(() => {
    const s = new Scroller({ lines: ['a', 'b'] });
    s.open();
    s.close();
  });
  const all = frames.join('');
  assert.ok(all.includes('\x1B[?25l'), 'should hide the cursor');
  assert.ok(!all.includes('\x1B[?25h'), 'leaving the scroller must not show the cursor');
});

test('scroller: setLines clamps the window when the transcript shrinks', () => {
  const { frames, result } = captureFrames(() => {
    const s = new Scroller({ lines: Array.from({ length: 100 }, (_, i) => `line ${i}`) });
    s.open();
    s.setLines(['only']);
    s.close();
    return s.lines;
  });
  assert.equal(result.length, 1);
  assert.ok(frames.join('').includes('only'));
});

test('scroller: a frame always fills the terminal height', () => {
  // A short transcript must not leave stale rows from a previous frame.
  const { frames } = captureFrames(() => {
    const s = new Scroller({ lines: ['a', 'b', 'c'] });
    s.open();
    s.close();
  });
  // open() writes smcup and the frame as separate writes, so select the frame
  // rather than assuming an index. Rows are newline-separated; the status bar
  // is the final row and carries no trailing newline.
  const frame = frames.find((f) => f.includes('\x1b[H'));
  const rows = frame.split('\r\n').filter(Boolean);
  assert.ok(rows.length >= (process.stdout.rows || 24), 'frame padded to full height');
  // And it must not overflow: a wrapped line that pushed rows past the bottom
  // would scroll the alternate buffer itself.
  assert.ok(rows.length <= (process.stdout.rows || 24), 'frame capped at screen height');
});

/* Text.fit word-wraps but does not split a word longer than the width, so a
 * raw 400-char tool result used to come back as one 400-cell row. The
 * terminal would wrap it, pushing the frame past the bottom and scrolling the
 * alternate buffer — the exact runaway the scroller exists to prevent. */
for (const [name, lines] of Object.entries({
  'a single over-long word': ['prompt', 'x'.repeat(400), 'reply'],
  'many medium words': [Array.from({ length: 400 }, () => 'word').join(' ')],
  'full-width CJK': ['你好世界'.repeat(120)],
  'emoji': ['\u{1F600}'.repeat(300)],
  'embedded ANSI colours': ['\x1b[31mred\x1b[0m '.repeat(200)]
})) {
  test(`scroller: frame stays within the screen with ${name}`, () => {
    const { frames } = captureFrames(() => {
      const s = new Scroller({ lines });
      s.open();
      s.close();
    });
    const frame = frames.find((f) => f.includes('\x1b[H'));
    const rows = frame.split('\r\n').filter(Boolean);
    // ANSI.measure is display width: escape sequences count as zero cells.
    const widths = rows.map((r) => ANSI.measure(r));
    assert.ok(
      rows.length <= (process.stdout.rows || 24),
      `${rows.length} rows must not exceed the screen`
    );
    assert.ok(
      Math.max(...widths) <= (process.stdout.columns || 80),
      `widest row is ${Math.max(...widths)} cells`
    );
  });
}

test('scroller: wrapToRows hard-splits words longer than the width', () => {
  const rows = Scroller.wrapToRows('x'.repeat(200), 20);
  assert.ok(rows.length > 1, 'a too-long word is split, not emitted as one row');
  for (const row of rows) {
    assert.ok(ANSI.measure(row) <= 20, `row of ${ANSI.measure(row)} cells`);
  }
  // No content is lost across the split.
  assert.equal(rows.join('').length, 200);
});

test('scroller: wrapping preserves every row of a short transcript', () => {
  // Padding to full height must not swallow rows that fit.
  const rows = Scroller.wrapToRows('a\nb\nc', 80);
  assert.deepEqual(rows, ['a', 'b', 'c']);
});

test('scroller: scrolling one row moves one row, not a wrapped run', () => {
  // Scrolling is done in physical rows now, so a step can't skip a block of
  // rows that happened to belong to one wrapped logical line.
  captureFrames(() => {
    const s = new Scroller({ lines: Array.from({ length: 300 }, (_, i) => `line ${i}`) });
    // liveFrames is the same array the helper writes into, so this can read
    // frames mid-run (the returned binding is still in TDZ here).
    const first = () => liveFrames.findLast((f) => f.includes('\x1b[H'))?.split('\r\n')[0] || '';
    s.open();
    assert.ok(first().includes('line 277'), 'opens at the bottom');
    s.scrollBy(290);
    assert.ok(first().includes('line 0'), 'reaches the top');
    s.scrollBy(290);
    assert.ok(first().includes('line 0'), 'stays clamped at the top');
    s.scrollBy(-290);
    assert.ok(first().includes('line 277'), 'clamps back at the bottom');
    s.close();
  });
});

test('scroller: SIGINT handler is installed while up and removed on close', () => {
  captureFrames(() => {
    const s = new Scroller({ lines: ['a'] });
    s.open();
    assert.ok(process.listenerCount('SIGINT') > 0, 'hook installed while in the alt buffer');
    s.close();
    assert.equal(process.listenerCount('SIGINT'), 0, 'hook removed on close');
  });
});

/* Terminal's constructor touches the real TTY: it calls setRawMode(true)
 * (which throws when stdin isn't a TTY, as under the test runner) and logs
 * to stdout. Stub both for the duration of fn, and drop the stdin listeners
 * it registers so they don't accumulate across tests.
 *
 * The resume()/pause() pair matters: merely attaching a 'data' listener (or
 * setEncoding) makes the stdin handle active, so the event loop never drains
 * and the process hangs after the tests finish — which under the test runner
 * looks like an infinite spinner. resume+pause starts the flow and then
 * releases it, leaving no active handle. */
function withFakeTerminal(fn) {
  const process = require('node:process');
  const realRaw = process.stdin.setRawMode;
  const realLog = console.log;
  const data = process.listenerCount('data'), resize = process.listenerCount('resize');
  process.stdin.setRawMode = () => {};
  console.log = () => {};
  try {
    return fn();
  } finally {
    process.stdin.setRawMode = realRaw;
    console.log = realLog;
    // Trim back to the listeners that existed before, whatever it took.
    for (const [ev, want] of [['data', data], ['resize', resize]]) {
      const all = process.listeners(ev);
      for (const l of all.slice(0, all.length - want)) process.removeListener(ev, l);
    }
    process.stdin.resume();
    process.stdin.pause();
  }
}

test('scroller: suspending the terminal stops its draws', () => {
  // The main TUI must not paint into the alternate buffer while the scroller
  // owns the screen, and must resume cleanly afterwards.
  const Terminal = require('../src/lib/components/terminal.js');
  withFakeTerminal(() => {
    const t = new Terminal({ gap: 1 });
    const resume = t.suspend();
    assert.equal(t.suspended, true);
    t.draw(); // must be a no-op, not throw or write
    resume();
    assert.equal(t.suspended, false);
  });
});

test('scroller: suspend/resume hands focus back to its component', () => {
  const Terminal = require('../src/lib/components/terminal.js');
  withFakeTerminal(() => {
    const t = new Terminal({ gap: 1 });
    const fake = { key: () => {} };
    t.giveFocus(fake);
    const resume = t.suspend();
    assert.equal(t.focused, null, 'focus is taken so the main TUI goes inert');
    resume();
    assert.equal(t.focused, fake, 'focus is restored on resume');
  });
});

// The turn keeps running while the user reads the detailed transcript, so a
// permission prompt can be raised during the scroller. suspend() has taken
// focus away, so the picker captures prevFocus === null and then takes focus
// itself. On resume the saved focus (the text input) is restored unconditionally,
// stealing focus from the live picker: it renders but ignores every key, so the
// user is stuck — the prompt can never be answered and the turn never proceeds.
test('scroller: resuming must not steal focus from a picker raised in the background', () => {
  const Terminal = require('../src/lib/components/terminal.js');
  withFakeTerminal(() => {
    const t = new Terminal({ gap: 1 });
    const input = { key: () => {} };
    t.giveFocus(input);

    const resume = t.suspend();      // user opens the scroller; focus -> null

    const picker = { key: () => {}, render: () => ({ lines: [], dirty: false }) };
    t.appendChild(picker); // prompt raised by the background turn
    t.giveFocus(picker);

    resume();
    assert.equal(t.focused, picker,
      'the live picker must keep focus, or its keys go nowhere');
  });
});

test('scroller: a second suspend is harmless and its resume is one-shot', () => {
  const Terminal = require('../src/lib/components/terminal.js');
  withFakeTerminal(() => {
    const t = new Terminal({ gap: 1 });
    const resume = t.suspend();
    const second = t.suspend();
    second();          // no-op: already suspended
    assert.equal(t.suspended, true);
    resume();
    assert.equal(t.suspended, false);
    resume();          // calling the same resume twice must not resurrect it
    assert.equal(t.suspended, false);
  });
});

/* The transcript walk and line mapping live in grouping.js as pure functions
 * (walkTranscript / transcriptLines) — the same code Program's scroller and
 * session-resume paths run — so they're tested here directly, against the
 * real Scroller, without booting a Program. */
const { transcriptLines, walkTranscript } = require('../src/lib/grouping.js');

/* Replayed subjects need a toolbox: tool nouns and summaries are never
 * persisted (the summary is built inside handler() and goes out over the event
 * bus), so both are re-supplied from the live Tool instances. */
const replayToolbox = (tools = {}) => ({ get: (name) => tools[name] });

const SESSION_MESSAGES = [
  { role: 'user', content: 'do the thing' },
  { role: 'assistant', content: '', tool_calls: [
    { id: 'c1', function: { name: 'Bash', arguments: '{}' } }
  ] },
  { role: 'tool', content: JSON.stringify([
    { content: 'line one\nline two', tool_call_id: 'c1', tool_name: 'Bash' }
  ]) },
  { role: 'assistant', content: 'done' }
];

test('transcript: barrier mode renders every tool call with its result body', () => {
  const text = transcriptLines({ messages: SESSION_MESSAGES }).join('\n');
  assert.ok(text.includes('do the thing'), 'user turn is shown');
  assert.ok(text.includes('Bash()'), 'the tool call renders at barrier verbosity');
  assert.ok(text.includes('line one'), 'the result body is visible');
  assert.ok(text.includes('done'), 'the closing message is shown');
});

test('transcript: hidden messages (todo snapshots) stay out of the transcript', () => {
  const text = transcriptLines({ messages: [
    { role: 'user', content: 'work' },
    { role: 'user', content: '[todo snapshot]', hidden: true },
    { role: 'assistant', content: 'ok' }
  ] }).join('\n');
  assert.ok(!text.includes('todo snapshot'), 'hidden messages are filtered');
  assert.ok(text.includes('work') && text.includes('ok'));
});

test('transcript: every tool call replays with a subject built from its arguments', () => {
  // The regression: nothing persists the summary a live handler emits, and the
  // walk dropped the assistant's arguments too, so *every* tool rendered as
  // `Name()` in the scroller and on resume — not any one tool in particular.
  const stub = { replaySummary: (args) => Object.values(args)[0] || '' };
  const toolbox = replayToolbox({
    Read: stub, Grep: stub, Edit: stub, LS: stub, Memory: stub, ActivateSkill: stub
  });
  const text = transcriptLines({
    toolbox,
    messages: [
      { role: 'user', content: 'look around' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'r1', function: { name: 'Read', arguments: '{"file_path":"src/core/grouping.js"}' } },
        { id: 'g1', function: { name: 'Grep', arguments: JSON.stringify({ pattern: 'walkTranscript', path: 'src' }) } },
        { id: 'l1', function: { name: 'LS', arguments: { pattern: 'src/core' } } }
      ] },
      { role: 'tool', content: JSON.stringify([
        { content: 'body', tool_call_id: 'r1', tool_name: 'Read' },
        { content: 'body', tool_call_id: 'g1', tool_name: 'Grep' },
        { content: 'body', tool_call_id: 'l1', tool_name: 'LS' }
      ]) }
    ]
  }).join('\n');
  assert.ok(text.includes('Read(src/core/grouping.js)'), `got:\n${text}`);
  assert.ok(text.includes('Grep(walkTranscript)'), 'pattern is the subject');
  assert.ok(text.includes('LS(src/core)'));
  assert.ok(!/Read\(\)|Grep\(\)|LS\(\)/.test(text), `no empty subjects:\n${text}`);
});

test('transcript: real tools replay the subject their live handler would have shown', () => {
  // Guards the per-tool replaySummary overrides against drifting from the
  // handlers they mirror (Read's line range, Grep's "pattern in path", ...).
  const core = ['bash', 'read', 'grep', 'ls', 'edit', 'activate-skill']
    .map(f => new (require('../src/tools/' + f + '.js'))());
  // Memory lives in a plugin now, so it has no Tool class to construct: load
  // its module and hand a stub PluginContext to activate() to collect the
  // tool it registers.
  const PluginTool = require('../src/tools/plugin-tool.js');
  let memoryTool;
  require('../assets/plugins/memory/index.js').activate({
    config: { get: () => true, keys: () => ['memory'] },
    settings: { get: (k, d) => (k === 'enabled' ? d : undefined), set: () => {} },
    storage: { get: () => undefined, set: () => {}, delete: () => {} },
    tools: { register: (spec) => { if (spec.name === 'Memory') memoryTool = new PluginTool(spec); } },
    commands: { register: () => {} }, hooks: { on: () => {} },
    nudge: () => {}, message: () => {}, ui: { message: () => {} },
    args: '', temppath: null, events: { on: () => {}, emit: () => {} }, harness: {}
  });
  const tools = [...core, memoryTool];
  const byName = new Map(tools.map(t => [t.name, t]));
  const calls = [
    ['Bash', { command: 'cat some_file' }, 'Bash(cat some_file)'],
    ['Read', { file_path: 'src/x.js', start_line: '3', end_line: '9' }, 'Read(src/x.js:3-9)'],
    // Tools render under their class-declared name, which differs from the id
    // the model calls them by (grep -> Search, ls -> Glob).
    ['Search', { pattern: 'foo', path: 'src/core' }, 'Search(foo in src/core)'],
    ['Glob', { glob: 'src/core' }, 'Glob(src/core)'],
    ['Memory', { action: 'read' }, 'Memory(read)'],
    ['ActivateSkill', { name: 'plan' }, 'ActivateSkill(plan)']
  ];
  const lines = transcriptLines({
    toolbox: { get: (n) => byName.get(n) },
    messages: [
      { role: 'assistant', content: '', tool_calls: calls.map(([n, a], i) => ({
        id: String(i), function: { name: n, arguments: JSON.stringify(a) } })) },
      { role: 'tool', content: JSON.stringify(calls.map(([n], i) => ({
        content: 'body', tool_call_id: String(i), tool_name: n }))) }
    ]
  });
  const text = lines.join('\n');
  for (const [, , subject] of calls) {
    assert.ok(text.includes(subject), `missing "${subject}" in:\n${text}`);
  }
});

test('transcript: a result-only turn still renders when arguments were never seen', () => {
  // Degraded storage (result blocks with no matching tool_calls): must not
  // throw, must not invent a subject out of the result body.
  const text = transcriptLines({
    toolbox: replayToolbox({ Grep: { replaySummary: () => '' } }),
    messages: [
      { role: 'tool', content: JSON.stringify([
        { content: 'result found', tool_call_id: 'c1', tool_name: 'Grep' }
      ]) }
    ]
  }).join('\n');
  assert.ok(text.includes('result found'));
});

test('transcript: a tool turn stored as result blocks alone still replays', () => {
  // The regression the extraction is guarding: the old resume code skipped
  // every role:'tool' message, so a turn whose calls were stored as result
  // blocks alone replayed as nothing at all.
  const text = transcriptLines({ messages: [
    { role: 'user', content: 'search' },
    { role: 'tool', content: JSON.stringify([
      { content: 'result found', tool_call_id: 'c1', tool_name: 'Grep' }
    ]) }
  ] }).join('\n');
  assert.ok(text.includes('result found'), 'result-only tool turns replay');
});

test('transcript: empty messages produce no lines (the UI shows its own fallback)', () => {
  assert.deepEqual(transcriptLines({ messages: [] }), []);
});

test('scroller: opens with the transcript lines and closes back to the main buffer', () => {
  const lines = transcriptLines({ messages: SESSION_MESSAGES });
  const { frames } = captureFrames(() => {
    const s = new Scroller({ lines });
    s.open();
    assert.equal(s.active, true);
    const text = s.lines.join('\n');
    assert.ok(text.includes('do the thing') && text.includes('Bash()'));
    s.close();
    assert.equal(s.active, false);
  });
  const all = frames.join('');
  assert.ok(all.includes('\x1B[?1049l'), 'closing restores the main buffer');
});

test('scroller: reopening rebuilds lines from the live context', () => {
  // The wiring guarantee: lines are rebuilt from the context on every open,
  // so messages added since the last open show up.
  const Session = require('../src/lib/session.js');
  const session = new Session({ messages: [{ role: 'user', content: 'first' }] });
  const context = session.context;
  const open = () => new Scroller({
    lines: transcriptLines({ messages: context.messages })
  });
  let s = open();
  assert.ok(s.lines.join('\n').includes('first'));
  // The agent adds a message while the scroller was up (or between turns);
  // reopening must re-read the context, not show a stale buffer.
  context.add({ role: 'user', content: 'second' });
  s = open();
  const text = s.lines.join('\n');
  assert.ok(text.includes('first') && text.includes('second'),
    'reopen picks up messages added since last open');
});

test('transcript: walkTranscript hands items to callbacks (the resume path)', () => {
  const messages = [];
  const items = [];
  walkTranscript({
    messages: SESSION_MESSAGES,
    onMessage: (m) => messages.push(m),
    onToolItem: (item) => items.push(item)
  });
  assert.ok(messages.some(m => m.role === 'user' && m.content.includes('do the thing')));
  assert.ok(items.length > 0, 'tool items are handed to the callback');
});

test('scroller: key interceptor claims keys only while active', () => {
  // Mirrors Program's interceptor: ^O toggles from either state, everything
  // else belongs to the scroller only while it's up.
  // Captured because the interceptor really does open the scroller, and the
  // smcup/rmcup pair must never reach the test runner's own stdout.
  const { frames } = captureFrames(() => {
    const s = new Scroller({ lines: ['a', 'b'] });
    const seen = [];
    const interceptor = (k) => {
      const active = s.active;
      if (k === '\x0F') { if (active) s.close(); else s.open(); return true; }
      if (!active) return false;
      seen.push(k);
      s.key(k);
      return true;
    };
    assert.equal(interceptor('j'), false, 'unclaimed while closed, so typing still works');
    assert.equal(interceptor('\x0F'), true, '^O opens');
    assert.equal(s.active, true);
    interceptor('j');
    assert.deepEqual(seen, ['j'], 'keys route to the scroller while up');
    assert.equal(interceptor('\x0F'), true, '^O closes');
    assert.equal(s.active, false);
    return { s, seen };
  });
  const all = frames.join('');
  assert.ok(all.includes('\x1B[?1049l'), 'closing from the interceptor restores the buffer');
});