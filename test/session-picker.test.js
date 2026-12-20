const test = require('node:test');
const assert = require('node:assert');
const SessionPicker = require('../src/lib/components/session-picker.js');
const SessionManager = require('../src/lib/session-manager.js');

const fake = (n) => ({ id: `id${n}`, summary: `s${n}`, messageCount: n, modified: new Date().toISOString() });

test('windowFor centers active row', () => {
  const sessions = Array.from({ length: 25 }, (_, i) => fake(i));
  const { start, end, activeRow } = SessionPicker.windowFor(sessions, 12);
  assert.equal(end - start, SessionPicker.WINDOW);
  assert.equal(start, 7); // 12 - floor(10/2)
  assert.equal(activeRow, 5);
});

test('windowFor clamps at list end', () => {
  const sessions = Array.from({ length: 12 }, (_, i) => fake(i));
  const { start, end, activeRow } = SessionPicker.windowFor(sessions, 11);
  assert.equal(end, 12);
  assert.equal(start, 2);
  assert.equal(activeRow, 9);
});

test('windowFor handles empty list', () => {
  assert.deepEqual(SessionPicker.windowFor([], 0), { start: 0, end: 0, activeRow: 0 });
});

test('relativeTime buckets', () => {
  const now = Date.now();
  assert.equal(SessionPicker.relativeTime(new Date(now - 30e3).toISOString()), 'just now');
  assert.equal(SessionPicker.relativeTime(new Date(now - 5 * 60e3).toISOString()), '5m ago');
  assert.equal(SessionPicker.relativeTime(new Date(now - 3 * 3600e3).toISOString()), '3h ago');
  assert.equal(SessionPicker.relativeTime(new Date(now - 2 * 86400e3).toISOString()), '2d ago');
  assert.equal(SessionPicker.relativeTime('garbage'), '');
});

test('lineFor falls back to id without summary', () => {
  const line = SessionPicker.lineFor({ id: 'abc123', modified: new Date().toISOString() }, false, 80);
  assert.match(line, /\(no summary\) abc123/);
});

test('summarize flattens and truncates', () => {
  const msgs = [{ role: 'system', content: 'x' }, { role: 'user', content: 'first  user   message\nspanning lines' }];
  const { summary, messageCount } = SessionManager.summarize(msgs);
  assert.equal(summary, 'first user message spanning lines');
  assert.equal(messageCount, 2);
  const long = SessionManager.summarize([{ role: 'user', content: 'y'.repeat(200) }]);
  assert.equal(long.summary.length, SessionManager.SUMMARY_LENGTH);
});

test('summarize handles missing user message', () => {
  assert.deepEqual(SessionManager.summarize([{ role: 'model', content: 'hi' }]), { summary: '', messageCount: 1 });
});

test('lineFor prefers user-assigned name over summary', () => {
  const s = { ...fake(1), name: 'My Session' };
  assert.match(SessionPicker.lineFor(s, false, 80), /My Session/);
  assert.doesNotMatch(SessionPicker.lineFor(s, false, 80), /s1/);
});

// --- nameSession: uses a temp index file, restored afterwards ---
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function withTempIndex(run) {
  const realIndex = SessionManager.HISTORY_INDEX;
  const realDir = SessionManager.HISTORY_DIR;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-sessions-'));
  SessionManager.HISTORY_INDEX = path.join(tmp, 'history.jsonl');
  SessionManager.HISTORY_DIR = tmp;
  try {
    return run(SessionManager.HISTORY_INDEX);
  } finally {
    SessionManager.HISTORY_INDEX = realIndex;
    SessionManager.HISTORY_DIR = realDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('nameSession writes name into the index entry', () => withTempIndex((index) => {
  fs.writeFileSync(index, JSON.stringify({ id: 'a', summary: 'auto text', modified: 'x' }) + '\n');
  new SessionManager().nameSession('a', 'Custom   Name');
  const entries = new SessionManager().listSessions();
  assert.equal(entries[0].name, 'Custom Name'); // whitespace collapsed
  assert.equal(entries[0].summary, 'auto text'); // summary untouched
}));

test('nameSession ignores empty names and unknown ids', () => withTempIndex((index) => {
  fs.writeFileSync(index, JSON.stringify({ id: 'a', summary: 'auto text' }) + '\n');
  const sm = new SessionManager();
  sm.nameSession('a', '   ');
  sm.nameSession('nope', 'Ghost');
  const entries = sm.listSessions();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, undefined);
}));

test('saveSession preserves an existing name across saves', () => withTempIndex(() => {
  const sm = new SessionManager();
  const session = { id: 'a', name: 'Keep Me', context: { messages: [] } };
  sm.saveSession(session);                       // first save registers the id
  sm.nameSession('a', 'Keep Me');               // user renames in the index
  session.context.messages = [{ role: 'user', content: 'hello' }];
  sm.saveSession(session);                      // auto-summary must not clobber
  const entries = sm.listSessions();
  const entry = entries.find(e => e.id === 'a');
  assert.equal(entry.name, 'Keep Me');
  assert.equal(entry.summary, 'hello');         // summary still refreshed
}));