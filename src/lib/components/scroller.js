const process = require('node:process');
const fs = require('node:fs');

const ANSI = require('../ansi.js');
const Component = require('./component.js');
const TextInput = require('./textinput.js');

/* Full-screen transcript scroller (tool_call_refactor.md:52-64).
 *
 * Renders a pre-built line array in the alternate screen buffer, so leaving
 * it hands the terminal back the main TUI and all real scrollback. We never
 * draw over the user's scrollback, which is the point of wanting to inspect
 * verbose tool output in the first place.
 *
 * Deliberately outside the Container/Terminal render pipeline: it owns the
 * screen outright and writes a full frame per change. Terminal.suspend()
 * keeps the main TUI from drawing into our buffer while we're up, and takes
 * focus away so permission prompts and other key handlers stay inert until
 * the user leaves (they can't be shown in the alternate buffer anyway).
 */
class Scroller extends Component {
  name = 'Scroller';

  // NOTE: `lines`, `onExit` and `terminal` are deliberately *not* field
  // initializers. Component's constructor does the `Object.assign(this, props)`,
  // and a subclass field initializer runs after super() — so `lines = []` here
  // would silently wipe a caller-supplied array. Assign them in the
  // constructor instead, which runs last.
  #offset = 0;         // lines scrolled up from the end of the buffer
  #active = false;
  #resume = null;
  #sigint = null;
  #cleanup = null;

  constructor(props) {
    super(props);
    Object.assign(this, props);
    this.lines = props?.lines || [];
    this.onExit = props?.onExit || (() => {});
    this.terminal = props?.terminal || null;
  }

  static KEYS = {
    UP: TextInput.KEYS.UP,
    DOWN: TextInput.KEYS.DOWN,
    ESC: TextInput.KEYS.ESC,
    CTRL_C: TextInput.KEYS.CTRL_C,
    PAGE_UP: '\x1B[5~',
    PAGE_DOWN: '\x1B[6~',
    HOME: '\x1B[H'
  };

  get #height() {
    return Math.max(process.stdout.rows || 24, 2);
  }

  get #maxOffset() {
    return Math.max(this.lines.length - (this.#height - 1), 0);
  }

  /* Take over the screen. Idempotent; a second call is a no-op. */
  open() {
    if (this.#active) return;
    this.#active = true;
    // #offset counts lines scrolled up from the *end*, so opening at the
    // bottom — where the newest transcript is — is offset 0, not maxOffset.
    this.#offset = 0;

    // If we die while up, the shell is left in the alternate buffer with the
    // cursor hidden — the user loses the main buffer and its scrollback. A
    // SIGINT handler is not enough: SIGTERM, an uncaught exception, and a
    // direct process.exit() from the caller all bypass it, and any of them
    // strands the terminal. Register a restore for every way this can end.
    this.#sigint = () => { this.close(); process.exit(130); };
    process.on('SIGINT', this.#sigint);
    this.#cleanup = () => this.#restoreScreen();
    for (const sig of ['SIGTERM', 'SIGHUP', 'SIGWINCH', 'exit', 'beforeExit']) {
      process.on(sig, this.#cleanup);
    }

    this.#resume = this.terminal ? this.terminal.suspend() : null;

    fs.writeSync(process.stdout.fd, ANSI.smcup() + ANSI.hideCursor());
    this.#draw();
  }

  /* Leave the alternate buffer and hand the screen back. Idempotent, so Esc,
   * ^O, and Ctrl-C all funnel through here safely. */
  close() {
    if (!this.#active) return;
    this.#active = false;
    this.#detach();
    fs.writeSync(process.stdout.fd, ANSI.rmcup() + ANSI.showCursor());
    const resume = this.#resume;
    this.#resume = null;
    // Restore the main TUI *before* notifying, so anything the caller does on
    // exit (redraw, prompt) lands on a screen we've already given back.
    if (resume) resume();
    this.onExit();
  }

  /* Last-resort screen restore for teardown paths we don't control (signals,
   * uncaught exceptions, a caller's process.exit). Deliberately does *not*
   * call onExit — nothing is listening at that point, and throwing from a
   * signal handler would be worse than the stranded screen it prevents. */
  #restoreScreen() {
    if (!this.#active) return;
    this.#active = false;
    this.#detach();
    try {
      fs.writeSync(process.stdout.fd, ANSI.rmcup() + ANSI.showCursor());
    } catch {
      // stdout may already be closed on the way out; nothing left to try.
    }
    const resume = this.#resume;
    this.#resume = null;
    try { resume?.(); } catch { /* same */ }
  }

  #detach() {
    if (this.#sigint) {
      process.removeListener('SIGINT', this.#sigint);
      this.#sigint = null;
    }
    if (this.#cleanup) {
      for (const sig of ['SIGTERM', 'SIGHUP', 'SIGWINCH', 'exit', 'beforeExit']) {
        process.removeListener(sig, this.#cleanup);
      }
      this.#cleanup = null;
    }
  }

  get active() { return this.#active; }

  scrollBy(n) {
    this.#offset = Math.min(Math.max(this.#offset + n, 0), this.#maxOffset);
    this.#draw();
  }

  scrollTo(line) {
    this.#offset = Math.min(Math.max(line, 0), this.#maxOffset);
    this.#draw();
  }

  /* Replace the buffer contents, e.g. on reopen. Clamps so a shrinking
   * transcript can't leave the window past the end. */
  setLines(lines) {
    this.lines = lines || [];
    this.#offset = Math.min(this.#offset, this.#maxOffset);
    if (this.#active) this.#draw();
  }

  async key(k) {
    if (!this.#active) return;
    const h = this.#height - 1;
    if (k === Scroller.KEYS.UP || k === 'k') this.scrollBy(-1);
    else if (k === Scroller.KEYS.DOWN || k === 'j') this.scrollBy(1);
    else if (k === 'b' || k === Scroller.KEYS.PAGE_UP) this.scrollBy(-h);
    else if (k === ' ' || k === Scroller.KEYS.PAGE_DOWN) this.scrollBy(h);
    else if (k === 'g') this.scrollTo(0);
    else if (k === 'G') this.scrollTo(this.#maxOffset);
    else if (k === Scroller.KEYS.ESC || k === '\x0F' /* ^O */) this.close();
    else if (k === Scroller.KEYS.CTRL_C) this.close();
  }

  /* Wrap one logical line into physical rows of at most `width` display cells.
   *
   * Text.fit word-wraps but never splits a word longer than the width, so a
   * 400-char tool result comes back as a single 400-cell row. Emitting that
   * into a narrower terminal makes the terminal wrap it, and the extra rows
   * scroll the alternate buffer itself — the runaway this whole component
   * exists to avoid. So: hard-split over-long runs, then pad or truncate every
   * row to exactly `width` cells, making the row count trustworthy. */
  static wrapToRows(text, width) {
    const rows = [];
    for (const logical of String(text ?? '').split('\n')) {
      let row = '';
      let len = 0;
      for (const ch of logical) {
        const w = ANSI.measure(ch);
        if (len + w > width) {
          rows.push(row);
          row = '';
          len = 0;
        }
        row += ch;
        len += w;
      }
      rows.push(row);
    }
    if (!rows.length) rows.push('');
    return rows;
  }

  /* One full frame: the window of lines plus a status line. The alternate
   * buffer has no scrollback, so anything past the bottom is simply not
   * drawn (spec step 3). */
  #draw() {
    const width = Math.max(process.stdout.columns || 80, 20);
    const height = this.#height;
    const bodyHeight = height - 1;

    // Wrap the *whole* buffer into rows first, so scrolling can be done in
    // physical rows and the window we show matches what the status bar claims.
    const allRows = [];
    for (const line of this.lines) allRows.push(...Scroller.wrapToRows(line, width));

    // Show the tail of the rows, ending `#offset` rows above the bottom.
    const end = Math.max(allRows.length - this.#offset, 0);
    const start = Math.max(end - bodyHeight, 0);
    const window = allRows.slice(start, end);

    // Every row is exactly bodyHeight long: pad a short transcript so stale
    // rows can't survive from a previous frame, and drop rows that ran past
    // the bottom, reserving the last row for the status bar.
    const body = window.slice(0, bodyHeight);
    while (body.length < bodyHeight) body.push('');

    const last = end;
    const pos = `${allRows.length ? start + 1 : 0}-${last}/${allRows.length}`;
    // padEnd/slice count UTF-16 units, not display cells; measure before
    // trimming so a narrow terminal can't get an over-wide status row.
    const label = ' TRANSCRIPT  ' + pos + '  ^O/Esc exit ';
    let status = '';
    let sw = 0;
    for (const ch of label) {
      const cw = ANSI.measure(ch);
      if (sw + cw > width) break;
      status += ch;
      sw += cw;
    }
    status = status.padEnd(width - sw);
    status = ANSI.invert(status);

    // Home, then a full eraseLine per row: the buffer may hold stale content
    // from the main TUI on first entry. The final row is the status bar with
    // no trailing newline, so the cursor rests on it instead of wrapping the
    // screen by one and scrolling.
    let out = ANSI.home();
    for (const line of body) out += ANSI.eraseLine() + line + '\r\n';
    out += ANSI.eraseLine() + status;
    fs.writeSync(process.stdout.fd, out);
  }
}

module.exports = Scroller;