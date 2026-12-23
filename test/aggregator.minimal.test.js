const test = require('node:test');
const assert = require('node:assert');
const { MessageAggregator, summarizeToolCalls, MINIMAL_VERBS } = require('../src/lib/aggregator.js');

// Minimal fake UI capturing added/updated messages
function fakeUI() {
  const messages = [];
  return {
    messages,
    // Mimics the real Interface: the returned instance is what callers
    // mutate later, so track it alongside the initial props snapshot.
    addMessage(m) {
      const inst = { ...m, subject: m.subject ?? m.content };
      messages.push(inst);
      return inst;
    },
    draw() {}
  };
}

test('summarizeToolCalls: counts per tool with plurals', () => {
  const text = summarizeToolCalls([
    { name: 'Search', nounSingular: 'pattern', nounPlural: 'patterns' },
    { name: 'Search', nounSingular: 'pattern', nounPlural: 'patterns' },
    { name: 'Read', nounSingular: 'file', nounPlural: 'files' }
  ]);
  assert.equal(text, 'Searched 2 patterns, read 1 file');
});

test('summarizeToolCalls: unknown tools get no invented verb', () => {
  const text = summarizeToolCalls([{ name: 'WeirdTool' }, { name: 'WeirdTool' }]);
  assert.equal(text, '2 operations');
});

test('summarizeToolCalls: skips nameless calls', () => {
  assert.equal(summarizeToolCalls([{}, null]), '');
});

test('minimal mode: one self-updating line per turn', () => {
  const ui = fakeUI();
  const agg = new MessageAggregator(ui, { verbosity: 'minimal' });
  const ev = (name, nounSingular, nounPlural) => ({
    callId: 'c' + ui.messages.length, group: name, state: 'done',
    summary: 'x', body: 'y', nounSingular, nounPlural
  });
  agg.message(ev('Search', 'pattern', 'patterns'));
  assert.match(ui.messages[0].content, /[Ss]earched 1 pattern/);
  agg.message(ev('Search', 'pattern', 'patterns'));
  assert.match(ui.messages[0].subject, /[Ss]earched 2 patterns/);
  agg.message(ev('Read', 'file', 'files'));
  assert.equal(ui.messages.length, 1, 'only one message instance');
  // Updates must go through the `subject` setter — assigning .content
  // directly on a StructuredMessage renders nothing.
  assert.match(ui.messages[0].subject, /[Ss]earched 2 patterns, [Rr]ead 1 file/);
});

test('minimal mode: reset clears the line', () => {
  const ui = fakeUI();
  const agg = new MessageAggregator(ui, { verbosity: 'minimal' });
  agg.message({ callId: '1', group: 'Read', state: 'done', nounSingular: 'file', nounPlural: 'files' });
  agg.reset();
  agg.message({ callId: '2', group: 'Glob', state: 'done', nounSingular: 'glob', nounPlural: 'globs' });
  assert.equal(ui.messages.length, 2, 'reset starts a fresh line');
  assert.match(ui.messages[1].subject, /[Ll]isted 1 glob/);
});

test('aggregated mode ignores verbosity minimal flag default', () => {
  const ui = fakeUI();
  const agg = new MessageAggregator(ui);
  agg.message({ callId: '1', group: 'Read', state: 'done', summary: 'file.js', body: 'content', nounPlural: 'files' });
  // Aggregated path produces a subject-based message, not a bare summary line
  assert.equal(ui.messages.length, 1);
  assert.match(String(ui.messages[0].subject), /Read\(file\.js\)/);
});
