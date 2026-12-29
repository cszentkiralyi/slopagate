const test = require('node:test');
const assert = require('node:assert');

const Events = require('../src/events.js');
const Harness = require('../src/lib/harness.js');
const { formatTurnEnd } = require('../src/util.js');

// The Harness constructor builds a real Session and registers global event
// handlers — more than a turn boundary needs, and it would touch disk. Take a
// real instance (private #turnStart state requires one) and replace only the
// two collaborators endTurn touches: the master context and saveSession.
const boundaryHarness = () => {
  const h = new Harness({
    config: new (require('../src/core/config.js').Config)({ memory: false }),
    session: {}
  });
  const messages = [];
  h.session = { context: { messages, add: (...m) => messages.push(...m) } };
  const saved = [];
  h.saveSession = () => { saved.push(messages.length); return Promise.resolve(); };
  return { h, messages, saved };
};

test('a normal turn end is recorded as a client-only turn_end marker', () => {
  const { h, messages, saved } = boundaryHarness();
  h.beginTurn();
  h.setTurnPhrase('Ran Bash');
  const end = h.endTurn();

  assert.equal(messages.length, 1);
  const marker = messages[0];
  assert.equal(marker.role, 'turn_end', 'its own role, not a fake user message');
  assert.equal(marker.clientOnly, true, 'never shown to the model');
  assert.equal(marker.turnEnd.interrupted, false);
  assert.equal(marker.turnEnd.phrase, 'Ran Bash', 'the UI supplies the wording');
  assert.ok(Number.isFinite(marker.turnEnd.at) && marker.turnEnd.at > 0);
  assert.ok(marker.turnEnd.elapsed >= 0);
  assert.equal(saved.length, 1, 'saved after recording, so the file ends with the boundary');
  assert.equal(end.phrase, 'Ran Bash');
});

test('an interrupted turn is recorded with its own timing', () => {
  const { h, messages } = boundaryHarness();
  h.beginTurn();
  const end = h.endTurn({ interrupted: true, start: Date.now() - 5000 });
  assert.equal(messages[0].turnEnd.interrupted, true);
  assert.ok(end.elapsed >= 4900, `elapsed spans the agent turn, got ${end.elapsed}`);
  assert.match(formatTurnEnd(end).msg, /^Interrupted after /);
});

test('the phrase is cleared between turns so a boundary never inherits one', () => {
  const { h, messages } = boundaryHarness();
  h.beginTurn();
  h.setTurnPhrase('Ran Bash');
  h.endTurn();
  h.beginTurn();
  h.endTurn();
  assert.equal(messages[0].turnEnd.phrase, 'Ran Bash');
  assert.equal(messages[1].turnEnd.phrase, null, 'second turn had no phrase of its own');
});

test('a turn end with no clock still records a boundary', () => {
  // Nothing may depend on markers existing — the reverse must hold too: a turn
  // that never started the clock must not throw or store NaN.
  const { h, messages } = boundaryHarness();
  const end = h.endTurn();
  assert.equal(messages.length, 1);
  assert.equal(end.elapsed, 0);
  assert.ok(Number.isFinite(end.elapsed));
});

test('turn:user carries the recorded timing for the UI to render', () => {
  const { h } = boundaryHarness();
  const seen = [];
  const listener = (e) => seen.push(e);
  Events.on('turn:user', listener);
  try {
    h.beginTurn();
    h.endTurn();
  } finally {
    Events.off('turn:user', listener);
  }
  assert.equal(seen.length, 1, 'turn:user is still emitted');
  assert.ok(Number.isFinite(seen[0].elapsed) && Number.isFinite(seen[0].at));
});

test('formatTurnEnd renders one line for both outcomes', () => {
  const at = new Date(2024, 0, 2, 14, 5).getTime();
  const normal = formatTurnEnd({ elapsed: 12000, at, phrase: 'Ran Bash' });
  assert.match(normal.msg, /^Ran Bash for 12s · /);
  assert.equal(normal.color, 248);
  const interrupted = formatTurnEnd({ elapsed: 5000, at, interrupted: true });
  assert.match(interrupted.msg, /^Interrupted after 5s · /);
  assert.equal(interrupted.color, 160);
});

test('every surface that formats a turn end imports the formatter', () => {
  // A missing import here is a runtime crash on the first turn end, long after
  // load: `require` only checks the module exists, not that the binding does.
  // Callers must import formatTurnEnd (or not call it at all).
  const fs = require('node:fs');
  const uses = ['../src/core/program.js', '../src/lib/harness.js'];
  for (const rel of uses) {
    const src = fs.readFileSync(require.resolve(rel), 'utf8');
    if (!/formatTurnEnd\(/.test(src)) continue;
    assert.ok(/formatTurnEnd\s*[,}]/.test(src), `${rel} imports formatTurnEnd`);
  }
});

test('a tool that finishes after its turn still emits its result untagged', async () => {
  // The live stretch is retired at the boundary; a late result must still
  // reach the UI. It used to carry a turn tag the UI compared against a
  // single stored id, which silently ate events from the turn still on
  // screen — the tag and the filter are gone (grouping's freezeGroup now
  // handles stragglers), so the event must simply keep flowing.
  const Events = require('../src/events.js');
  const Toolbox = require('../src/lib/toolbox.js');
  const { h, messages } = boundaryHarness();
  // A tool that reports progress, then outlives the turn that called it.
  const tb = new Toolbox(h, [{
    name: 'Slow', nounSingular: 'x', nounPlural: 'xs',
    run: async (args, { message }) => {
      message({ state: 'spin', summary: 'started' });
      await new Promise((r) => setTimeout(r, 60));
      message({ state: 'done', summary: 'finished' });
      return 'ok';
    }
  }]);

  h.beginTurn();
  const seen = [];
  const listener = (e) => seen.push(e);
  Events.on('tool:message', listener);
  Events.emit('tool:call', { id: 'c1', name: 'Slow', args: {} });
  await new Promise((r) => setTimeout(r, 20));
  h.endTurn();
  await new Promise((r) => setTimeout(r, 120));
  Events.off('tool:message', listener);

  const late = seen.at(-1);
  assert.ok(late && late.state === 'done', 'the late result was still emitted');
  assert.ok(!('turnId' in late), 'events carry no turn tag');
  assert.equal(messages[0].role, 'turn_end');
});

test('beginTurn is idempotent and endTurn resets the clock', () => {
  // beginTurn is called twice per user turn (submit, then agent start): it
  // must only ever move the clock, never mint a second identity. The turnId
  // it used to bump is gone — this test pins the replacement invariant.
  const { h } = boundaryHarness();
  h.beginTurn(1000);
  h.beginTurn(5000); // agent start: clock must NOT move
  assert.equal(h.endTurn().elapsed, Date.now() - 1000, 'measured from the first clock');
  h.beginTurn();
  h.endTurn();
  assert.ok(h.endTurn().elapsed === 0, 'endTurn clears the clock');
});

test('a session that carries both plugin state and a turn marker survives a round trip', () => {
  // #restorePluginStates() runs on every load and is meant to strip only the
  // plugin-state bookkeeping records. It once removed *every* clientOnly
  // message, so resuming a session silently deleted all turn_end markers —
  // and the next save wrote the shortened transcript back permanently.
  const { h, messages } = boundaryHarness();
  const marker = { role: 'turn_end', clientOnly: true, turnEnd: { elapsed: 12, at: 1, phrase: null } };
  const summary = { role: 'user', content: '<summary>compacted</summary>', hidden: true };
  const state = {
    role: 'user', content: '[plugin:todo] state', hidden: true, clientOnly: true,
    pluginName: 'todo', data: { todos: ['a'] }
  };
  messages.push(
    { role: 'user', content: 'hi' }, marker, summary, state,
    { role: 'assistant', content: 'hello' }
  );

  h.restorePluginStates();

  assert.ok(messages.includes(marker), 'the turn marker survives');
  assert.ok(messages.includes(summary), 'hidden model-facing messages survive');
  assert.ok(!messages.includes(state), 'the plugin-state record is removed');
  // The restored record is what a plugin's storage is seeded from on load.
  const PluginState = require('../src/lib/plugin-state.js');
  assert.ok(PluginState.isRecord(state), 'the fixture is a real plugin-state record');
  assert.equal(state.data.todos.join(), 'a');
});

test('the agent never sends a client-only message to the endpoint', () => {
  // Tripwire for the whitelist in sendToEndpoint: an unknown role would go out
  // verbatim (the filter keeps only API field names) and the endpoint would
  // reject the whole request. Asserted against the source because the payload
  // is built inside the request path, which needs a live connection.
  const src = require('node:fs').readFileSync(require.resolve('../src/lib/agent.js'), 'utf8');
  assert.match(src, /clientOnly/, 'agent filters client-only messages');
  assert.ok(!/context\.messages\.map\(filterMsg\)/.test(src),
    'payload must be built from the filtered list');
});

test('replaying a session redraws the turn end line from the marker', () => {
  // The live line is gone once the process exits; the scroller and resume must
  // rebuild it from the stored marker, using the shared formatter.
  const { transcriptLines } = require('../src/lib/grouping.js');
  const { h, messages } = boundaryHarness();
  h.beginTurn();
  h.setTurnPhrase('Ran Bash');
  const end = h.endTurn();

  const lines = transcriptLines({
    messages: [
      { role: 'user', content: 'do a thing' },
      { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
      ...messages,
      { role: 'user', content: 'next thing' }
    ]
  });
  const endLine = lines.find((l) => /Worked|Ran/.test(l) && / for /.test(l));
  assert.ok(endLine, 'a turn end line is in the replayed transcript');
  assert.ok(endLine.includes(formatTurnEnd(end).msg), 'same words the live line used');
});

test('a stored session with no turn markers still replays', () => {
  // Nothing may depend on a boundary existing: sessions written before the
  // marker must resume and scroll exactly as before.
  const { transcriptLines } = require('../src/lib/grouping.js');
  const lines = transcriptLines({
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' }
    ]
  });
  assert.deepEqual(lines, ['\u001b[38:5:117m❯ hi\u001b[0m', 'hello']);
});

test('tools registered after construction still reach the model', () => {
  // The agent captured its tool list once, in the constructor — before
  // loadPlugins() ran. Every plugin tool (todo, memory, narrate) was therefore
  // missing from the payload sent to the model, which is how the whole plugin
  // system looked like it worked while contributing nothing.
  const { h } = boundaryHarness();
  const Toolbox = require('../src/lib/toolbox.js');
  const Tool = require('../src/tools/tool.js');
  const stub = (name) => Object.assign(new Tool({ harness: h }), { name, parameters: {} });

  h.toolbox = new Toolbox(h, [stub('Read')]);
  h.agent = { tools: h.toolbox.all() };

  const sentNames = () => h.agent.tools.map((t) => t.spec.function.name);
  assert.deepEqual(sentNames(), ['Read'], 'starts with the core tools');

  // A plugin registers after the harness (and its agent) were built.
  h.toolbox.register(stub('Todo'), 'plugin:todo');
  assert.deepEqual(h.toolbox.names(), ['Read', 'Todo'], 'toolbox has it');

  h.syncAgentTools();
  assert.deepEqual(sentNames(), ['Read', 'Todo'], 'the agent sends it too');

  h.toolbox.unregister('Todo');
  h.syncAgentTools();
  assert.deepEqual(sentNames(), ['Read'], 'and unregisters take effect');
});

test('resume hands the marker to the interface with its role', () => {
  // The resume path feeds walkTranscript's messages straight into
  // addMessage, so the role has to survive the hop — otherwise the boundary
  // renders as an unknown role and silently disappears from a resumed turn.
  const { walkTranscript } = require('../src/lib/grouping.js');
  const { h, messages } = boundaryHarness();
  h.beginTurn();
  h.setTurnPhrase('Ran Bash');
  h.endTurn();

  const added = [];
  walkTranscript({ messages, onMessage: (m) => added.push(m) });
  assert.equal(added.length, 1);
  assert.equal(added[0].role, 'turn_end');
  assert.ok(added[0].content.includes(formatTurnEnd(messages[0].turnEnd).msg));

  // ...and the interface must know that role. Asserted on the source because a
  // real Interface takes over stdin.
  const src = require('node:fs').readFileSync(require.resolve('../src/core/interface.js'), 'utf8');
  assert.match(src, /role === 'turn_end'/, 'interface renders a turn_end role');
});
