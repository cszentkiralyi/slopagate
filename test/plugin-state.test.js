const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PluginState = require('../src/lib/plugin-state.js');
const SessionManager = require('../src/lib/session-manager.js');

test('PluginState: basic KV round-trip through a record', (t) => {
  const s = new PluginState('demo');
  assert.ok(s.empty);
  s.set('a', 1).set('b', { x: [1, 2] });
  const rec = s.toRecord();
  assert.ok(rec.hidden && rec.clientOnly);
  assert.match(rec.content, /\[plugin:demo\]/);
  const back = PluginState.fromRecord(rec);
  assert.equal(back.get('a'), 1);
  assert.deepEqual(back.get('b'), { x: [1, 2] });
  assert.equal(PluginState.nameOf(rec), 'demo');
});

test('PluginState: empty stores produce no record', (t) => {
  const s = new PluginState('demo');
  assert.equal(s.toRecord(), null);
  assert.equal(s.serialize(), null);
});

test('PluginState: oversized state is refused, not saved', (t) => {
  const s = new PluginState('demo');
  s.set('blob', 'x'.repeat(PluginState.MAX_BYTES + 10));
  assert.equal(s.serialize(), null); // logged, null instead of throw
});

test('PluginState: circular references are refused', (t) => {
  const s = new PluginState('demo');
  const cyc = {}; cyc.self = cyc;
  s.set('cyc', cyc);
  assert.equal(s.serialize(), null);
});

test('SessionManager: plugin records persist and are read back', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pstate-'));
  SessionManager.HISTORY_DIR = path.join(tmp, 'history');
  SessionManager.HISTORY_INDEX = path.join(tmp, 'history.jsonl');
  fs.mkdirSync(SessionManager.HISTORY_DIR);
  const sm = new SessionManager();

  const state = new PluginState('demo');
  state.set('count', 7);
  const rec = { ...state.toRecord(), pluginName: 'demo' };
  const session = { id: 'x', context: { messages: [{ role: 'user', content: 'hi' }] } };
  sm.saveSession(session, [rec]);

  const lines = fs.readFileSync(path.join(SessionManager.HISTORY_DIR, 'x.jsonl'), 'utf-8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 2);
  assert.ok(PluginState.isRecord(lines[1]));
  assert.equal(lines[1].pluginName, 'demo');

  // Re-save with updated state: the old record must be replaced, not appended.
  state.set('count', 8);
  sm.saveSession(session, [{ ...state.toRecord(), pluginName: 'demo' }]);
  const lines2 = fs.readFileSync(path.join(SessionManager.HISTORY_DIR, 'x.jsonl'), 'utf-8').trim().split('\n').map(JSON.parse);
  assert.equal(lines2.length, 2);
  assert.equal(lines2[1].data.count, 8);
});