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

    const full = cap[cap.length - 1];
    // The full frame ends without a newline (a trailing '\n' would advance
    // the cursor to a phantom row that eraseDown paints over on the next
    // render — eating a line), but must step the cursor back up one row so
    // it sits one row below the last drawn line, exactly like the diff path.
    t.assert.ok(!full.endsWith('\n'), 'full frame must not end with a newline');
    t.assert.ok(full.endsWith('\x1b[1F'),
      'full frame must step the cursor up one row, got ' + JSON.stringify(full.slice(-20)));

    hist.appendChild(new Text({ content: 'agent line B' }));
    term.last_draw = 0;
    term.draw();
    await sleep(60);

    const last = cap[cap.length - 1];
    t.assert.ok(last.endsWith('\n'),
      'incremental draw after resume must end with a newline');
    // The diff must clear exactly the previous frame's rows. History grew
    // by one line, plus the gap row below the hist container: cursorUp(2),
    // not three — the off-by-one this guards would travel one row further.
    t.assert.ok(last.startsWith('\x1b[2F'),
      'diff should move up by the grown row count, got ' + JSON.stringify(last.slice(0, 20)));
  } finally {
    fs.writeSync = real;
  }
});