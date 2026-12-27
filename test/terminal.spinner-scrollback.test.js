const test = require('node:test');
const assert = require('node:assert');
process.stdin.setRawMode = () => {};
process.stdin.on = () => {};
const fs = require('fs');
const Terminal = require('../src/lib/components/terminal.js');
const Text = require('../src/lib/components/text.js');
const Container = require('../src/lib/components/container.js');
const StructuredMessage = require('../src/lib/components/structured-message.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const makeTui = (rows = 24, historyLines = 5) => {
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

// Reconstruct the painted screen from stdout bytes, tracking a persistent
// cursor row. If the diff's cursor assumption desyncs, frames paint from the
// wrong row: old content survives as extra rows ("shitting out old frames")
// or rows go missing. This is exactly what the user sees when scrolling the
// emulator's scrollback during a turn.
// Reconstruct the painted screen from stdout bytes, tracking a persistent
// cursor row exactly as a terminal would: cursorUp clamps at row 0, each
// written line advances the cursor one row, and a trailing newline lands the
// cursor on the row below the last line. If the diff's cursor assumption
// desyncs, frames paint from the wrong row: old content survives as extra rows
// ("shitting out old frames") or rows go missing.
const paintedRows = (frames) => {
  const rows = [];
  let row = 0;
  for (const f of frames) {
    const segs = String(f).split('\n');
    for (let i = 0; i < segs.length; i++) {
      let seg = segs[i];
      const up = seg.match(/^\r\x1b\[(\d+)A/);
      if (up) { row = Math.max(0, row - parseInt(up[1], 10)); seg = seg.replace(/^\r\x1b\[\d+A/, ''); }
      seg = seg.replace(/^\x1b\[0J/, '');
      // A newline advances the cursor; the final segment after a trailing
      // newline is empty and only advances the cursor (no paint).
      if (seg === '' && i < segs.length - 1) { row += 1; continue; }
      if (seg === '') continue;
      rows[row] = plain(seg);
      row += 1;
    }
  }
  return rows;
};

test('spinner ticking while history appends never overpaints into scrollback', async () => {
  const { t, hist, lower } = makeTui(24, 5);
  process.stdout.rows = 24;
  process.stdout.columns = 80;

  const real = fs.writeSync;
  let cap = [];
  fs.writeSync = (fd, data) => cap.push(String(data));
  try {
    t.draw();                    // startup full frame
    await sleep(80);

    // A spinning tool message: the real live shape during a turn.
    const spin = new StructuredMessage({ subject: 'Ran a long command', state: 'spin' });
    hist.appendChild(spin);
    t.last_draw = 0;
    t.draw();
    await sleep(80);

    // While the spinner ticks on its own timer, the agent appends text lines
    // below it — every append is its own draw, and the spinner's root.draw()
    // fires between them. This interleaving is the user's scenario.
    const added = ['Searching 2 patterns', 'Read(src/core/program.js)', 'Bash(wc -l src/lib/agent.js)'];
    for (const text of added) {
      hist.appendChild(new Text({ content: text }));
      t.last_draw = 0;
      t.draw();
      await sleep(30);            // let spinner timer fire between appends
    }
    // Settle the spinner, then keep the turn going.
    spin.state = 'done';
    t.last_draw = 0;
    t.draw();
    await sleep(60);

    const screen = paintedRows(cap);
    // Every appended row must be on screen exactly once: if the diff's cursor
    // assumption desynced, old frame content persists as extra rows or rows
    // are missing.
    for (const text of added) {
      const hits = screen.filter(l => l === text);
      assert.equal(hits.length, 1,
        `row ${JSON.stringify(text)} painted ${hits.length} times — screen: ${JSON.stringify(screen.filter(Boolean))}`);
    }
    assert.ok(screen.some(l => l.includes('Ran a long command')),
      `spinner row missing: ${JSON.stringify(screen.filter(Boolean))}`);
    // No frame may have written outside the expected frame (scrollback leak):
    // every non-empty painted row must be part of it.
    const expected = ['history 0','history 1','history 2','history 3','history 4','Ran a long command', ...added, 'STATUSLINE'];
    for (const row of screen.filter(Boolean)) {
      assert.ok(expected.some(e => row.includes(e)),
        `unexpected row on screen (leaked frame?): ${JSON.stringify(row)}`);
    }
  } finally {
    fs.writeSync = real;
  }
});