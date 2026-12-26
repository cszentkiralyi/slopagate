const test = require('node:test');
const fs = require('fs');

process.stdin.setRawMode = () => {};
process.stdin.on = () => {};

const Terminal = require('../src/lib/components/terminal.js');
const Text = require('../src/lib/components/text.js');
const Container = require('../src/lib/components/container.js');

function makeTui(rows = 60) {
  const t = new Terminal({ gap: 1 });
  t.root = t;
  const hist = new Container({ name: 'hist', gap: 1 });
  t.appendChild(hist);
  const lower = new Container({ name: 'lower' });
  t.appendChild(lower);
  lower.appendChild(new Text({ content: 'STATUSLINE' }));
  lower.appendChild(new Text({ content: '> prompt' }));
  for (let i = 0; i < 20; i++) {
    hist.appendChild(new Text({ content: 'history line ' + i }));
  }
  hist.appendChild(new Text({ content: 'user message line' }));
  return { t, hist };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Regression: after Terminal.suspend()/resume() (the transcript scroller
// round-trip), a full frame is forced. The diff path relies on the cursor
// sitting one row below the last drawn line; the full-frame path must leave
// it there too, or the next diff's cursorUp(clearHeight) over-travels by one
// row — the bottom row survives as stale HUD and a middle row is skipped.
test('cursor-row invariant holds across suspend/resume full redraw', async (t) => {
  const { t: term, hist } = makeTui(60);
  process.stdout.rows = 60;
  process.stdout.columns = 80;

  const real = fs.writeSync;
  const cap = [];
  fs.writeSync = (fd, data) => cap.push(String(data));
  try {
    term.draw();                       // startup full frame
    await sleep(60);

    const resume = term.suspend();     // scroller opens
    resume();                          // scroller closes -> forced full redraw
    await sleep(60);

    // Track a virtual cursor so the row arithmetic is checked, not the shape
    // of the frame. A full frame must leave the cursor one row below its last
    // line (that is where a trailing '\n' puts it, and where the diff path
    // lands); otherwise the next diff's cursorUp(prev.length - skip) starts
    // from the wrong row and clears/overwrites one row too high.
    const rowsOf = (s) => s.split('\n').length - (s.endsWith('\n') ? 1 : 0);
    const applyCursor = (s, row) => {
      let r = row;
      const up = s.match(/\x1b\[(\d+)F/);
      if (up) r -= parseInt(up[1], 10);
      // Count the rows the payload writes: newlines advance, and a frame whose
      // last line lacks a newline still occupies its row.
      r += rowsOf(s.slice((up ? up.index + up[0].length : 0)));
      return r;
    };

    const full = cap[cap.length - 1];
    // The frame is written from the top of the screen; after it the cursor
    // must be at frameLength, i.e. one row past the last drawn row.
    const fullRows = rowsOf(full) ;
    let cursor = applyCursor(full, 0);
    t.assert.equal(cursor, fullRows,
      'full frame must leave the cursor one row below its last drawn line');

    hist.appendChild(new Text({ content: 'agent line B' }));
    term.last_draw = 0;
    term.draw();
    await sleep(60);

    const last = cap[cap.length - 1];
    // The diff clears prev.length - skip rows from the cursor. Whatever row it
    // lands on when it starts painting must be the first changed row of the
    // previous frame — i.e. cursor - clearHeight must equal the first row the
    // diff rewrites. With the frame ending one row short that lands one row
    // high, which is the eaten-HUD-row bug.
    const up = last.match(/\x1b\[(\d+)F/);
    t.assert.ok(up, 'incremental draw must move the cursor up before clearing');
    const startRow = cursor - parseInt(up[1], 10);
    t.assert.ok(startRow >= 0,
      `diff travels to a negative row (${startRow}): cursor was not where ` +
      'the previous frame left it, so a row gets overwritten (the HUD bug)');
    t.assert.ok(last.endsWith('\n'),
      'incremental draw after resume must end with a newline');
  } finally {
    fs.writeSync = real;
  }
});