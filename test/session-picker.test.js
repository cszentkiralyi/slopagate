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

// --- key handling: enter picks, esc cancels, ^C exits ---

const mkPicker = (props = {}) => {
  const sessions = [fake(1), fake(2)];
  return new SessionPicker({ sessions, select() {}, cancel() {}, ...props });
};

test('^C calls exit(), not cancel or select', async () => {
  const calls = [];
  const picker = mkPicker({
    select: () => calls.push('select'),
    cancel: () => calls.push('cancel'),
    exit: () => calls.push('exit')
  });
  await picker.key('\x03');
  assert.deepEqual(calls, ['exit']);
});

test('^C falls back to cancel when no exit handler is set', async () => {
  const calls = [];
  const picker = mkPicker({ cancel: () => calls.push('cancel') });
  await picker.key('\x03');
  assert.deepEqual(calls, ['cancel']);
});

test('esc calls cancel, enter picks the active session', async () => {
  const calls = [];
  const picker = mkPicker({
    select: (id) => calls.push(['select', id]),
    cancel: () => calls.push(['cancel'])
  });
  await picker.key('\x1B');            // esc
  await picker.key('\x1B[B');          // down -> id2
  await picker.key(13);                // enter
  assert.deepEqual(calls, [['cancel'], ['select', 'id2']]);
});

test('hint line advertises both esc and ^C', () => {
  const ANSI = require('../src/lib/ansi.js');
  const picker = mkPicker();
  picker.render(80);
  const flat = ANSI.stripANSIRegex();
  const text = picker.render(80).lines.join('\n').replace(flat, '');
  assert.match(text, /esc cancel/);
  assert.match(text, /\^C quit/);
});

test('^C from the standalone picker exits the process cleanly', async () => {
  // The picker only arms itself when sessions exist, so the child process
  // seeds its own temp session store. stdin is a pipe, so raw mode is
  // shimmed away; ^C must resolve Program.EXIT and never fall through to
  // the TUI.
  const { spawn } = require('node:child_process');
  const os = require('node:os');
  const p = require('node:path');
  const f = require('node:fs');
  const root = p.join(__dirname, '..');
  const tmp = f.mkdtempSync(p.join(os.tmpdir(), 'slop-exit-'));
  const CHILD_SCRIPT = `
      const path = require('node:path');
      process.stdin.setRawMode = () => {};
      global.__keys = [];
      process.stdin.on('data', d => global.__keys.push(d.toString()));
      const origWrite = process.stdout.write.bind(process.stdout);
      const cursorRe = new RegExp(String.fromCharCode(27) + '\\\\[\\\\?25[hl]', 'g');
      process.stdout.write = (chunk, ...rest) =>
        origWrite(String(chunk).replace(cursorRe, ''), ...rest);
      const Program = require(path.join(${JSON.stringify(root)}, 'src', 'core', 'program.js'));
      const SessionManager = require(path.join(${JSON.stringify(root)}, 'src', 'lib', 'session-manager.js'));
      SessionManager.HISTORY_INDEX = path.join(${JSON.stringify(tmp)}, 'history.jsonl');
      SessionManager.HISTORY_DIR = path.join(${JSON.stringify(tmp)}, 'history');
      require('node:fs').mkdirSync(SessionManager.HISTORY_DIR, { recursive: true });
      new SessionManager().saveSession({ id: 'a', context: { messages: [{ role: 'user', content: 'hi' }] } });
      (async () => {
        const picked = await Program.pickResumeSession();
        // The real entry point hands the result to the Program constructor;
        // stop here so the test never boots the full TUI.
        if (picked !== Program.EXIT) throw new Error('expected the EXIT sentinel, got ' + String(picked));
        console.log('EXIT sentinel received');
      })();
    `;
  // spawn, not execFileSync: the ^C must arrive while the child is alive.
  const out = await new Promise((resolve) => {
    const child = spawn('node', ['-e', CHILD_SCRIPT], { env: process.env });
    let buf = '';
    child.stdout.on('data', d => buf += d);
    child.stderr.on('data', d => buf += d);
    child.on('close', () => resolve(buf));
    setTimeout(() => child.stdin.write('\x03'), 200);
    setTimeout(() => child.kill(), 4000); // safety net
  });
  try {
    assert.match(out, /EXIT sentinel received/);
    assert.doesNotMatch(out, /Error/);
  } finally {
    f.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- nameSession: uses a temp index file, restored afterwards ---
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function withTempIndex(run) {
  const realIndex = SessionManager.HISTORY_INDEX;
  const realDir = SessionManager.HISTORY_DIR;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-sessions-'));
  // Mirror production layout: index and transcript dir must be distinct
  SessionManager.HISTORY_INDEX = path.join(tmp, 'history.jsonl');
  SessionManager.HISTORY_DIR = path.join(tmp, 'history');
  fs.mkdirSync(SessionManager.HISTORY_DIR);
  try {
    return run(SessionManager.HISTORY_INDEX);
  } finally {
    SessionManager.HISTORY_INDEX = realIndex;
    SessionManager.HISTORY_DIR = realDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('nameSession writes name into the index entry', () => withTempIndex((index) => {
  fs.writeFileSync(path.join(SessionManager.HISTORY_DIR, 'a.jsonl'), JSON.stringify({ role: 'user', content: 'auto text' }) + '\n');
  fs.writeFileSync(index, JSON.stringify({ id: 'a', summary: 'auto text', created: 'x', modified: 'x' }) + '\n');
  new SessionManager().nameSession('a', 'Custom   Name');
  const entries = new SessionManager().listSessions(); // also validates post-repair
  assert.equal(entries[0].name, 'Custom Name'); // whitespace collapsed
  assert.equal(entries[0].summary, 'auto text'); // summary untouched
}));

test('nameSession ignores empty names and unknown ids', () => withTempIndex((index) => {
  fs.writeFileSync(path.join(SessionManager.HISTORY_DIR, 'a.jsonl'), JSON.stringify({ role: 'user', content: 'auto text' }) + '\n');
  fs.writeFileSync(index, JSON.stringify({ id: 'a', summary: 'auto text', created: 'x', modified: 'x' }) + '\n');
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

// --- Resume: summary role conversion ---

test('readSession converts persisted summary roles to user for the API', () => withTempIndex(() => {
  const lines = [
    { role: 'user', content: 'Old Q1' },
    { role: 'assistant', content: 'Old A1' },
    { role: 'summary', content: 'Context summary here' },
    { role: 'user', content: 'New Q2' }
  ].map(l => JSON.stringify(l)).join('\n') + '\n';
  fs.writeFileSync(path.join(SessionManager.HISTORY_DIR, 'a.jsonl'), lines);
  const messages = new SessionManager().readSession('a');
  assert.equal(messages.filter(m => m.role === 'summary').length, 0);
  assert.equal(messages[2].role, 'user');
  assert.equal(messages[2].content, 'Context summary here');
}));

// --- Index repair ---

test('mergeEntries keeps earliest created and latest modified', () => {
  const merged = SessionManager.mergeEntries([
    { id: 'a', created: '2025-01-02', modified: '2025-01-01', messageCount: 3, summary: 'old' },
    { id: 'a', created: '2025-01-01', modified: '2025-01-03', messageCount: 5, summary: 'new' }
  ]);
  assert.equal(merged.created, '2025-01-01');
  assert.equal(merged.modified, '2025-01-03');
  assert.equal(merged.messageCount, 5);
  assert.equal(merged.summary, 'old'); // any present value wins over absent
});

test('mergeEntries lets a user name win over summary-only copies', () => {
  const merged = SessionManager.mergeEntries([
    { id: 'a', summary: 'auto', name: 'Picked' },
    { id: 'a', summary: 'auto2' }
  ]);
  assert.equal(merged.name, 'Picked');
});

test('repairIndex merges duplicate entries and drops unparseable lines', () => withTempIndex((index) => {
  const dir = SessionManager.HISTORY_DIR;
  fs.writeFileSync(path.join(dir, 'a.jsonl'), JSON.stringify({ role: 'user', content: 'hi' }) + '\n');
  fs.writeFileSync(index,
    JSON.stringify({ id: 'a', created: '2025-01-02', modified: '2025-01-01', summary: 'hi', messageCount: 1 }) + '\n' +
    'not json at all\n' +
    JSON.stringify({ id: 'a', created: '2025-01-01', modified: '2025-01-05' }) + '\n'
  );
  const sm = new SessionManager();
  const entries = sm.listSessions();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].created, '2025-01-01');
  assert.equal(entries[0].modified, '2025-01-05');
  assert.equal(entries[0].summary, 'hi');
  assert.equal(entries[0].messageCount, 1);
  assert.ok(entries[0]);
  assert.ok(dir);
}));

test('repairIndex drops entries with no transcript file', () => withTempIndex((index) => {
  fs.writeFileSync(index, JSON.stringify({ id: 'ghost', created: 'x', modified: 'x' }) + '\n');
  const entries = new SessionManager().listSessions();
  assert.deepEqual(entries, []);
  assert.equal(fs.readFileSync(index, 'utf-8').trim(), '');
}));



test('repairIndex strips empty and corrupt sessions, files included', () => withTempIndex((index) => {
  const dir = SessionManager.HISTORY_DIR;
  fs.writeFileSync(path.join(dir, 'empty.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'corrupt.jsonl'), JSON.stringify({ role: 'user', content: 'ok' }) + '\nnot-json\n');
  fs.writeFileSync(path.join(dir, 'allcorrupt.jsonl'), 'garbage\nlines\n');
  fs.writeFileSync(path.join(dir, 'salvage.jsonl'), 'garbage\n{"role":"user","content":"ok"}\n');
  fs.writeFileSync(index,
    JSON.stringify({ id: 'salvage', created: 'x', modified: 'x' }) + '\n' +
    JSON.stringify({ id: 'empty', created: 'x', modified: 'x' }) + '\n' +
    JSON.stringify({ id: 'corrupt', created: 'x', modified: 'x' }) + '\n' +
    JSON.stringify({ id: 'allcorrupt', created: 'x', modified: 'x' }) + '\n'
  );
  const listed = new SessionManager().listSessions();
  assert.deepEqual(listed.map(e => e.id).sort(), ['corrupt', 'salvage']);
  assert.equal(fs.existsSync(path.join(dir, 'empty.jsonl')), false);
  assert.equal(fs.existsSync(path.join(dir, 'allcorrupt.jsonl')), false);
  assert.equal(fs.existsSync(path.join(dir, 'corrupt.jsonl')), true); // salvageable
  assert.equal(fs.existsSync(path.join(dir, 'salvage.jsonl')), true); // kept too
}));

test('repairIndex re-indexes orphan transcripts with file creation date', () => withTempIndex((index) => {
  const dir = SessionManager.HISTORY_DIR;
  const file = path.join(dir, 'orphan.jsonl');
  fs.writeFileSync(file, JSON.stringify({ role: 'user', content: 'found me' }) + '\n');
  fs.writeFileSync(index, '');
  const entries = new SessionManager().listSessions();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 'orphan');
  assert.equal(entries[0].summary, 'found me');
  assert.equal(entries[0].messageCount, 1);
  // created comes from the filesystem, not "right now"
  const stat = fs.statSync(file);
  const created = Date.parse(entries[0].created);
  assert.ok(created >= (stat.birthtimeMs || stat.mtimeMs) - 1 && created <= Date.now() + 1);
}));

test('repairIndex ignores legacy .json files', () => withTempIndex((index) => {
  const dir = SessionManager.HISTORY_DIR;
  fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify({ history: [{ role: 'user', content: 'legacy' }] }));
  fs.writeFileSync(index, '');
  assert.deepEqual(new SessionManager().listSessions(), []);
  assert.equal(fs.existsSync(path.join(dir, 'old.json')), true); // untouched
}));

test('repairIndex leaves a clean index untouched', () => withTempIndex((index) => {
  const dir = SessionManager.HISTORY_DIR;
  fs.writeFileSync(path.join(dir, 'a.jsonl'), JSON.stringify({ role: 'user', content: 'hi' }) + '\n');
  fs.writeFileSync(index, JSON.stringify({ id: 'a', summary: 'hi', messageCount: 1, created: 'c', modified: 'm' }) + '\n');
  assert.equal(new SessionManager().repairIndex(), false);
}));

// --- Save only when the session actually changed ---
const Session = require('../src/lib/session.js');
const sessionLike = (id, messages, loadedCount = 0) =>
  new Session({ id, messages, loadedMessageCount: loadedCount });

test('saveSession skips a resumed session with no new messages', () => withTempIndex(() => {
  const sm = new SessionManager();
  const msgs = [{ role: 'user', content: 'old question' }, { role: 'model', content: 'old answer' }];
  sm.saveSession(sessionLike('a', msgs));
  const before = fs.readFileSync(path.join(SessionManager.HISTORY_DIR, 'a.jsonl'), 'utf-8');
  const entryBefore = sm.listSessions().find(e => e.id === 'a');

  // Resume: same messages loaded, nothing new, quit without chatting
  const resumed = sessionLike('a', msgs.map(m => ({ ...m })), msgs.length);
  sm.saveSession(resumed);
  const after = fs.readFileSync(path.join(SessionManager.HISTORY_DIR, 'a.jsonl'), 'utf-8');
  assert.equal(after, before); // transcript untouched
  assert.equal(sm.listSessions().find(e => e.id === 'a').modified, entryBefore.modified);
}));

test('resume in a fresh process still skips an unchanged save', () => withTempIndex(() => {
  const msgs = [{ role: 'user', content: 'q' }, { role: 'model', content: 'a' }];
  new SessionManager().saveSession(sessionLike('a', msgs));
  const entry = fs.readFileSync(path.join(SessionManager.HISTORY_DIR, 'a.jsonl'), 'utf-8');
  const modifiedBefore = new SessionManager().listSessions().find(e => e.id === 'a').modified;

  // Simulate `--resume` in a new process: fresh SessionManager (empty
  // instance state), real Session constructed with loaded messages,
  // quit with no new messages.
  const Session = require('../src/lib/session.js');
  const session = new Session({ messages: new SessionManager().readSession('a') });
  new SessionManager().saveSession(session);

  assert.equal(fs.readFileSync(path.join(SessionManager.HISTORY_DIR, 'a.jsonl'), 'utf-8'), entry);
  assert.equal(new SessionManager().listSessions().find(e => e.id === 'a').modified, modifiedBefore);
}));

test('saveSession still writes when new messages arrive', () => withTempIndex(() => {
  const sm = new SessionManager();
  const msgs = [{ role: 'user', content: 'old' }];
  sm.saveSession(sessionLike('a', msgs));
  const resumed = sessionLike('a', msgs.map(m => ({ ...m })), msgs.length);
  resumed.context.add({ role: 'user', content: 'new' });
  sm.saveSession(resumed);
  assert.equal(sm.listSessions().find(e => e.id === 'a').messageCount, 2);
}));

test('saveSession skips empty sessions entirely', () => withTempIndex(() => {
  const sm = new SessionManager();
  sm.saveSession({ id: 'a', context: { messages: [] } });
  sm.saveSession({ id: 'b', context: { messages: [{ role: 'user', content: 'x', ephemeral: true }] } });
  assert.equal(sm.listSessions().length, 0);
  assert.equal(fs.existsSync(path.join(SessionManager.HISTORY_DIR, 'a.jsonl')), false);
}));