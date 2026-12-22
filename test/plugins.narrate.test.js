const test = require('node:test');
const Hooks = require('../src/lib/hooks.js');
const NarrationPlugin = require('../src/lib/plugins/narrate.js');

function makeHarness() {
  const nudges = [];
  return { nudges, nudge: (m) => nudges.push(m) };
}

function toolResult(success) {
  Hooks.emit('after_tool_call', { success });
}

function iteration() {
  Hooks.emit('before_agent_iteration', { iteration: 1 });
}

function spoke(content = 'narrating now') {
  Hooks.emit('before_message_add', { role: 'assistant', content });
}

test('narrate: nudges after threshold silent tool calls', (t) => {
  const h = makeHarness();
  new NarrationPlugin({ nudge: h.nudge, threshold: 3 });
  for (let i = 0; i < 3; i++) { toolResult(true); iteration(); }
  t.assert.equal(h.nudges.length, 1);
  t.assert.ok(h.nudges[0].includes('3 successful tool calls'));
});

test('narrate: no nudge below threshold', (t) => {
  const h = makeHarness();
  new NarrationPlugin({ onNudge: h.onNudge, threshold: 3 });
  toolResult(true); toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 0);
});

test('narrate: spoken content resets the stretch', (t) => {
  const h = makeHarness();
  new NarrationPlugin({ onNudge: h.onNudge, threshold: 3 });
  toolResult(true); toolResult(true);
  spoke(); iteration();
  toolResult(true); toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 0);
});

test('narrate: failures do not count but do not reset', (t) => {
  const h = makeHarness();
  new NarrationPlugin({ nudge: h.nudge, threshold: 3 });
  toolResult(true); iteration();
  toolResult(false); iteration();
  toolResult(false); iteration();
  toolResult(true); iteration();
  toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 1);
  t.assert.ok(h.nudges[0].includes('3 successful tool calls'));
});

test('narrate: counter resets after nudging', (t) => {
  const h = makeHarness();
  new NarrationPlugin({ nudge: h.nudge, threshold: 2 });
  toolResult(true); toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 1);
  toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 1);
});

test('narrate: new turn resets counter', (t) => {
  const h = makeHarness();
  new NarrationPlugin({ nudge: h.nudge, threshold: 2 });
  toolResult(true);
  Hooks.emit('before_agent_turn');
  toolResult(true); toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 1);
});

test('narrate: empty assistant content does not count as speaking', (t) => {
  const h = makeHarness();
  new NarrationPlugin({ nudge: h.nudge, threshold: 2 });
  toolResult(true);
  spoke(null);
  spoke('   ');
  iteration();
  toolResult(true);
  iteration();
  t.assert.equal(h.nudges.length, 1);
});

test('narrate: works without nudge callback (no throw)', (t) => {
  new NarrationPlugin({ threshold: 1 });
  toolResult(true);
  t.assert.doesNotThrow(() => iteration());
});