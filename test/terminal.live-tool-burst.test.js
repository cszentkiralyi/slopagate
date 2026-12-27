const test = require('node:test');
const assert = require('node:assert');
process.stdin.setRawMode = () => {};
process.stdin.on = () => {};
const fs = require('fs');
const ANSI = require('../src/lib/ansi.js');
const Terminal = require('../src/lib/components/terminal.js');
const Text = require('../src/lib/components/text.js');
const Container = require('../src/lib/components/container.js');
const StructuredMessage = require('../src/lib/components/structured-message.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Build a TUI shaped like the real one: chat history above a lower panel,
// both with the same gap/padding the Interface uses.
const makeTui = (rows = 60, historyLines = 5) => {
  const t = new Terminal({ gap: 1 });
  t.root = t;
  const hist = new Container({ name: 'hist', gap: 1, padding: { right: 1 } });
  t.appendChild(hist);
  const lower = new Container({ name: 'lower' });
  t.appendChild(lower);
  lower.appendChild(new Text({ content: 'STATUSLINE' }));
  for (let i = 0; i < historyLines; i++) hist.appendChild(new Text({ content: 'history ' + i }));
  return { t, hist, lower };
};

const ESCAPES = /\x1b\[[0-9;?]*[A-Za-z]/g;
const plain = (l) => String(l).replace(ESCAPES, '');

// Reconstruct the screen from the bytes written to stdout: walk every frame in
// order, maintaining one persistent cursor row. Cursor-up moves the cursor,
// erase-down clears from the cursor, and written rows advance it. This is what
// the user actually sees, as opposed to the component tree, which is always
// correct.
const paintedRows = (frames) => {
  const rows = [];
  let row = 0;
  for (const f of frames) {
    const segs = String(f).split('\n');
    for (let i = 0; i < segs.length; i++) {
      let seg = segs[i];
      // Cursor movement: CUU is \x1b[nA prefixed by \r; the old \x1b[nF was
      // CHA (column) and never moved the cursor up.
      const up = seg.match(/^\r\x1b\[(\d+)A/);
      if (up) { row = Math.max(0, row - parseInt(up[1], 10)); seg = seg.replace(/^\r\x1b\[\d+A/, ''); }
      seg = seg.replace(/^\x1b\[0J/, '');
      // A newline advances the cursor; the final empty segment after a
      // trailing newline only advances the cursor (no paint).
      if (seg === '' && i < segs.length - 1) { row += 1; continue; }
      if (seg === '') continue;
      rows[row] = plain(seg);
      row += 1;
    }
  }
  return rows;
};

test('every message appended during a burst is painted by the diff', async () => {
  const { t, hist, lower } = makeTui();
  process.stdout.rows = 60;
  process.stdout.columns = 80;

  const real = fs.writeSync;
  let cap = [];
  fs.writeSync = (fd, data) => cap.push(String(data));
  try {
    t.draw();                    // startup full frame
    await sleep(60);
    const baseline = t._lines.length;

    // A tool burst: each append draws immediately after the previous one, the
    // way a settling tool call does. The last frame must contain every line
    // appended since the baseline, or those calls are on screen nowhere.
    const added = ['Searched 2 patterns', 'Read(src/core/program.js)', 'Bash(wc -l src/lib/agent.js)'];
    for (const text of added) {
      hist.appendChild(new Text({ content: text }));
      t.last_draw = 0;          // force the immediate path, not the coalescing timer
      t.draw();
    }
    // A status-line update in the lower panel: content changes *below* the
    // burst, displacing the last row. The real app does this on every frame.
    lower.children[0].content = 'BUSY…';
    t.last_draw = 0;
    t.draw();

    // What the screen actually holds after the burst, as reconstructed from
    // the frames written to stdout — not the tree, which is always correct.
    const screen = paintedRows(cap);
    for (const text of added) {
      assert.ok(screen.includes(text),
        `row for ${JSON.stringify(text)} is missing from the drawn screen (baseline ${baseline}, now ${t._lines.length})`);
    }
    // Exactly one frame per step: the startup full frame, one diff per burst
    // append, one for the status update. A coalescing timer firing between
    // steps would mean the app can double-draw and double-count rows.
    assert.equal(cap.length, 1 + added.length + 1,
      'one frame per append and status update, no timer-driven extra draws');
  } finally {
    fs.writeSync = real;
  }
});

test('in-flight tool messages settling during a burst stay painted', async () => {
  // The real live shape: a tool call renders as a spinner (StructuredMessage
  // state 'spin'), the next call appends below it, then the first settles.
  // Spinner rows recycle identical lines between animation frames, which is
  // exactly when the draw path used to claim rows it had moved.
  const { t, hist } = makeTui();
  process.stdout.rows = 60;
  process.stdout.columns = 80;

  const real = fs.writeSync;
  let cap = [];
  fs.writeSync = (fd, data) => cap.push(String(data));
  try {
    t.draw();                    // startup full frame
    await sleep(60);

    const first = new StructuredMessage({ subject: 'Ran ls', state: 'spin', body: 'Error: ls not allowed' });
    hist.appendChild(first);
    t.last_draw = 0;
    t.draw();

    const later = 'Searched 2 patterns';
    hist.appendChild(new Text({ content: later }));
    t.last_draw = 0;
    t.draw();

    first.state = 'error';       // settles: spinner row becomes the ◆ row
    t.last_draw = 0;
    t.draw();
    await sleep(50);             // let spinner animation timers fire
    t.last_draw = 0;
    t.draw();                    // a frame with the spinner gone, rows below shifted
    await sleep(50);

    const screen = paintedRows(cap);
    assert.ok(screen.some(l => l.includes('Ran ls')),
      `settled tool row missing from the screen: ${JSON.stringify(screen.filter(Boolean).slice(-8))}`);
    assert.ok(screen.includes(later),
      `later append missing from the screen: ${JSON.stringify(screen.filter(Boolean).slice(-8))}`);
  } finally {
    fs.writeSync = real;
  }
});