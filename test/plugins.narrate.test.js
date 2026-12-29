const test = require('node:test');
const Hooks = require('../src/lib/hooks.js');
const { activate } = require('../assets/plugins/narrate/index.js');

/* Minimal stand-in for PluginContext: records hooks so the test can strip
 * them between cases (Hooks is a global singleton). Threshold comes from
 * ctx.config like a real plugin. */
function makeHarness(options = {}) {
  const nudges = [];
  const messages = [];
  const registered = [];
  const ctx = {
    nudges,
    hooks: {
      on: (name, fn) => { Hooks.on(name, fn); registered.push({ name, fn }); },
      once: () => {},
      off: () => {}
    },
    config: { get: (key) => (key === 'narration_threshold' ? options.threshold : undefined) },
    nudge: (m) => nudges.push(m),
    message: (m) => messages.push(m)
  };
  activate(ctx);
  return { nudges, messages, ctx, cleanup: () => { for (const r of registered) Hooks.off(r.name, r.fn); } };
}

function toolResult(success) {
  Hooks.emit('after_tool_call', { success });
}

function iteration() {
  Hooks.emit('before_agent_iteration', { iteration: 1 });
}

function spoke(content = 'narrating now') {
  Hooks.emit('before_message_add', { message: { role: 'assistant', content } });
}

test('narrate: nudges after threshold silent tool calls', (t) => {
  const h = makeHarness({ threshold: 3 });
  for (let i = 0; i < 3; i++) { toolResult(true); iteration(); }
  t.assert.equal(h.nudges.length, 1);
  t.assert.ok(h.nudges[0].includes('3 successful tool calls'));
  h.cleanup();
});

test('narrate: no nudge below threshold', (t) => {
  const h = makeHarness({ threshold: 3 });
  toolResult(true); toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 0);
  h.cleanup();
});

test('narrate: spoken content resets the stretch', (t) => {
  const h = makeHarness({ threshold: 3 });
  toolResult(true); toolResult(true);
  spoke(); iteration();
  toolResult(true); toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 0);
  h.cleanup();
});

test('narrate: failures do not count but do not reset', (t) => {
  const h = makeHarness({ threshold: 3 });
  toolResult(true); iteration();
  toolResult(false); iteration();
  toolResult(false); iteration();
  toolResult(true); iteration();
  toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 1);
  t.assert.ok(h.nudges[0].includes('3 successful tool calls'));
  h.cleanup();
});

test('narrate: counter resets after nudging', (t) => {
  const h = makeHarness({ threshold: 2 });
  toolResult(true); toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 1);
  toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 1);
  h.cleanup();
});

test('narrate: new turn resets counter', (t) => {
  const h = makeHarness({ threshold: 2 });
  toolResult(true);
  Hooks.emit('before_agent_turn');
  toolResult(true); toolResult(true); iteration();
  t.assert.equal(h.nudges.length, 1);
  h.cleanup();
});

test('narrate: empty assistant content does not count as speaking', (t) => {
  const h = makeHarness({ threshold: 2 });
  toolResult(true);
  spoke(null);
  spoke('   ');
  iteration();
  toolResult(true);
  iteration();
  t.assert.equal(h.nudges.length, 1);
  h.cleanup();
});