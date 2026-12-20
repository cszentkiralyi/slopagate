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