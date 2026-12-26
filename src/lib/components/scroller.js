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
  #offset = 0;         // rows scrolled *up* from the newest line
                       // (0 = pinned to the bottom; larger = older lines)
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

  /* Largest value #offset may take: the row index of the last full window.
   * Derived from the wrapped row count, not the logical line count, so a
   * transcript full of over-long lines can still reach its true first row.
   * Computed with the
   * same width/body height #draw uses, so the clamp can never disagree with
   * the frame it is clamping for. */
  get #maxRowOffset() {
    return Math.max(this.#allRows().length - (this.#height - 1), 0);
  }

  /* Wrapped rows of the whole buffer — the single source of truth for both
   * the scroll clamp and the frame, so the two cannot drift apart.
   *
   * Memoized on (lines, width): the buffer contents are fixed while the scroller
   * is up, only the window moves, so re-wrapping every line on each keystroke
   * was O(transcript) per frame — and `#maxRowOffset` calls this too, making it
   * twice per key. Invalidate on content or width change; a resize has to
   * rewrap anyway. */
  #rows = null;
  #rowsWidth = null;
  #rowsLines = null;

  #allRows() {
    const width = Math.max(process.stdout.columns || 80, 20);
    if (this.#rows && this.#rowsWidth === width && this.#rowsLines === this.lines) {
      return this.#rows;
    }
    const rows = [];
    for (const line of this.lines) rows.push(...Scroller.wrapToRows(line, width));
    this.#rows = rows;
    this.#rowsWidth = width;
    this.#rowsLines = this.lines;
    return rows;
  }

  /* Take over the screen. Idempotent; a second call is a no-op. */
  open() {
    if (this.#active) return;
    this.#active = true;
    // Open on the newest transcript: offset 0 means pinned to the bottom.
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
    // Re-hide the cursor: Terminal hides it once in its constructor, so after
    // the alt buffer tears down nothing re-asserts that and a visible block
    // cursor is left stranded on the status line.
    fs.writeSync(process.stdout.fd, ANSI.rmcup() + ANSI.hideCursor());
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
      // Hide, not show: this is the same strand the user saw after a normal
      // close, and a crash path is exactly when it would be left on screen.
      fs.writeSync(process.stdout.fd, ANSI.rmcup() + ANSI.hideCursor());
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
    this.#offset = Math.min(Math.max(this.#offset + n, 0), this.#maxRowOffset);
    this.#draw();
  }

  /* Jump to a row measured from the *top* of the buffer (row 0 = oldest),
   * translated into the offset-from-newest the window uses. */
  scrollTo(line) {
    const max = this.#maxRowOffset;
    const start = Math.min(Math.max(line, 0), max);
    this.#offset = max - start;
    this.#draw();
  }

  /* Replace the buffer contents, e.g. on reopen. Clamps so a shrinking
   * transcript can't leave the window past the end. */
  setLines(lines) {
    this.lines = lines || [];
    this.#offset = Math.min(this.#offset, this.#maxRowOffset);
    if (this.#active) this.#draw();
  }

  async key(k) {
    if (!this.#active) return;
    const h = this.#height - 1;
    // `#offset` counts rows back from the newest line, so toward-older keys
    // *increase* it: k/up reveal older rows, j/down come back toward newest.
    if (k === Scroller.KEYS.UP || k === 'k') this.scrollBy(1);
    else if (k === Scroller.KEYS.DOWN || k === 'j') this.scrollBy(-1);
    else if (k === 'b' || k === Scroller.KEYS.PAGE_UP) this.scrollBy(h);
    else if (k === ' ' || k === Scroller.KEYS.PAGE_DOWN) this.scrollBy(-h);
    // Emacs-style screenfuls: ^F forward (toward newest), ^B back (toward oldest).
    else if (k === '\x06' /* ^F */) this.scrollBy(-h);
    else if (k === '\x02' /* ^B */) this.scrollBy(h);
    else if (k === 'g') this.scrollTo(0);                    // oldest
    else if (k === 'G') this.scrollTo(this.#maxRowOffset);   // newest
    else if (k === Scroller.KEYS.ESC || k === '\x0F' /* ^O */ || k === 'q' || k === 'Q') this.close();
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
      /* Walk character by character, but measure like ANSI.measure does on a
       * whole string: CSI sequences count as zero cells, except \x1B[nC /
       * \x1B[nD which move the cursor n cells. Measuring each character in
       * isolation charged every ESC byte and each escape letter a cell, so a
       * model line's `\x1B[2C` indent consumed 4 cells instead of 2 — rows
       * wrapped early and the indent was chopped off at the wrap point,
       * leaving text against the terminal edge. */
      const s = logical;
      let i = 0;
      while (i < s.length) {
        const ch = s[i];
        if (ch === '\x1B' && s[i + 1] === '[') {
          // Consume the whole CSI sequence: params, then a final byte.
          let j = i + 2;
          while (j < s.length && /[0-9;:?]/.test(s[j])) j++;
          const seq = s.slice(i, j + 1);
          let w = 0;
          const m = seq.match(/^\x1B\[([0-9]+)([CD])$/);
          if (m) w = (m[2] === 'C' ? 1 : -1) * parseInt(m[1], 10);
          row += seq;
          len += w;
          i = j + 1;
          continue;
        }
        const w = ANSI.measure(ch);
        if (len + w > width) {
          rows.push(row);
          /* Carry the row's open position into the next row: the trailing
           * `\x1B[1C` right-pad the Container emitted is part of the *next*
           * row's cursor state (the terminal's cursor travels between rows),
           * and so is the model line's `\x1B[2C` indent if the wrap lands
           * before it. Dropping it made every continuation row start at
           * column 0 — no left padding, and wrapped text running into the
           * edge. */
          const m = row.match(/\x1B\[(\d+)(C|D)$/);
          const carry = m ? (m[2] === 'C' ? 1 : -1) * parseInt(m[1], 10) : 0;
          row = carry > 0 ? `\x1B[${carry}C` : '';
          len = carry > 0 ? carry : 0;
        }
        row += ch;
        len += w;
        i++;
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
    const allRows = this.#allRows();

    // `#offset` counts rows back from the newest line, so the window's end is
    // anchored and only its start moves: `k` reveals older rows without ever
    // dropping the one the user was reading, and `j` walks back to it.
    const start = Math.max(allRows.length - bodyHeight - this.#offset, 0);
    const window = allRows.slice(start, start + bodyHeight);

    // Pad a short transcript so stale rows can't survive from a previous frame.
    const body = window;
    while (body.length < bodyHeight) body.push('');

    const last = Math.min(start + body.length, allRows.length);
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
    // from the main TUI on first entry. The last body row carries NO trailing
    // \r\n: emitting one made the frame bodyHeight+1 rows tall, so a terminal
    // whose real height disagreed with ours (tmux, a resize, rows unknown)
    // scrolled the buffer by a row every frame — polluting the main scrollback
    // whenever we were not actually in the alt buffer. The status bar is its
    // own row, prefixed with \r to cancel the column carry from the last body
    // row; the frame is still exactly `height` rows because no newline follows
    // the status.
    let out = ANSI.home();
    for (const line of body) {
      out += ANSI.eraseLine() + line + '\r\n';
    }
    out += '\r' + ANSI.eraseLine() + status;
    fs.writeSync(process.stdout.fd, out);
  }
}

module.exports = Scroller;