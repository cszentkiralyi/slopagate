const process = require('node:process');
const fs = require('node:fs');

const ANSI = require('../ansi.js');
const Container = require('./container.js');

class Terminal extends Container {
  #first_draw = true;
  focused = null;
  #was_raw = false;
  
  #last_draw = null;
  #next_draw_id = null;
  #suspended = false;
  #keyInterceptor = null;
  
  name = 'Terminal';
  
  get last_draw() { return this.#last_draw };
  set last_draw(v) { this.#last_draw = v };
  
  static DRAW_FPS = 30; //60;
  static DRAW_GAP_MS = 1000 / this.DRAW_FPS;
  
  constructor(props) {
    super(props);
    Object.assign(this, props);
    
    this.#was_raw = process.stdin.isRaw || false;
    process.stdin.setEncoding('utf-8');
    process.stdin.setRawMode(true);

    console.log(ANSI.hideCursor());

    process.stdin.on('data', async (k) => { await this.key(k); });
    process.stdin.on('resize', () => this.draw());
  }

  async dispose() {
    console.log(ANSI.showCursor());
    process.stdin.setRawMode(this.#was_raw);
  }

  /* Suspend: stop drawing and stop routing keys to the focused component, so
   * something else (the scroller) can own the screen. The pending-draw timer
   * is cleared rather than let to fire into the alternate buffer; a draw
   * requested while suspended is *not* queued, because whatever was pending
   * belongs to the screen we just left. Returns a resume() that must be
   * called to restore normal operation — the scroller redraws on resume so
   * the user sees the live UI current as of their return. */
  suspend() {
    if (this.#suspended) return () => {};
    this.#suspended = true;
    if (this.#next_draw_id) {
      clearTimeout(this.#next_draw_id);
      this.#next_draw_id = null;
    }
    // takeFocus() nulls this.focused, so remember it to hand back on resume.
    const focus = this.focused;
    this.takeFocus();
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.#suspended = false;
      // Restore only if the screen hasn't taken focus since. The turn keeps
      // running while the scroller is up, so a permission prompt can be raised
      // in the background: it captures a null prevFocus (we just took it),
      // then takes focus for itself. Handing back a stale focus here would
      // steal it from that picker, leaving it rendered but deaf — no key ever
      // reaches it, so the prompt can never be answered and the turn hangs.
      if (focus && !this.focused) this.giveFocus(focus);
      // I don't know why Qwen did this, it's not necessary, the whole point
      // of the ANSI alt buffer is to *preserve* main scrollback. We're just
      // filling it with a duplicate render if we force this. I don't even
      // know if we necessarily have to draw at all...
      //this.#first_draw = true; // force a full redraw of the restored screen
      this.draw();
    };
  }

  get suspended() { return this.#suspended; }

  draw() {
    // Suspended: the alternate-screen owner is drawing. Touching stdout here
    // would corrupt their screen, and re-entering would strand the main TUI.
    if (this.#suspended) return;
    let nextDrawMs = this.#last_draw + Terminal.DRAW_GAP_MS,
        now = Date.now();
    //this.log(JSON.stringify({ nextDrawMs, now, last_draw: this.#last_draw, gap: Terminal.DRAW_GAP_MS }))
    let impl = () => {
      if (this.#next_draw_id) {
        clearTimeout(this.#next_draw_id);
        this.#next_draw_id = null;
      }
      this.#last_draw = Date.now();
      this.#draw_inner();
    };
    if (this.#next_draw_id) return;
    if (!this.#last_draw || now >= nextDrawMs) {
      //this.log(`Drawing immediately! last_draw=${this.#last_draw} delta=${nextDrawMs - now}`);
      impl();
      return;
    }
    //this.log(`Queueing draw for ${nextDrawMs - now}ms in the future`);
    this.#next_draw_id = setTimeout(impl, Math.max(nextDrawMs - now, 0));
    return;
  }
  
  #draw_inner() {
    //this.log('Term: starting draw');
    this.#last_draw = Date.now();

    let width = process.stdout.columns,
        height = process.stdout.rows;
        
    let prev = this._lines;
    let { lines, dirty, skip } = this.render(width);

    if (this.#first_draw) {
      this.#first_draw = false;
      //this.log('Term: first draw');
      fs.writeSync(process.stdout.fd, ANSI.eraseDown() + lines.join('\n'));
      this._lines = lines;
      return;
    }
    
    let len = lines.length, plen = prev.length;
    // skip is a prefix count of rows byte-identical to the last drawn frame,
    // so it can never exceed either frame's height (else the cursor travels
    // above row 0, or the repaint starts above rows that never existed).
    if (skip > plen) skip = plen;
    if (skip > len) skip = len;
    if (!dirty && len >= plen && skip >= len) return; // nothing changed and nothing to clear

    // The cursor sits on the last drawn row of the previous frame. Travelling
    // up `plen - skip` rows lands it on the first row the new frame changed,
    // and we repaint exactly that tail — travel and repaint cover the same
    // rows, so nothing is painted twice and nothing bleeds into scrollback.
    let clearHeight = plen - skip;
    if (!dirty && !clearHeight) return;

    let output = '';
    if (clearHeight > 0) output += ANSI.cursorUp(clearHeight);
    output += ANSI.eraseDown();
    // Repaint only the changed tail — a spinner tick rewrites one glyph, not
    // the session. Repaint when something is dirty or the frame grew (the new
    // rows below the old frame's end were never painted). The trailing newline
    // leaves the cursor one row below the last drawn line for the next diff.
    if (dirty || len > plen) output += lines.slice(skip).join('\n') + '\n';

    fs.writeSync(process.stdout.fd, output);
  }
  
  giveFocus(c) {
    this.focused = c;
  }
  takeFocus() {
    this.focused = null;
  }
  /* Route a keypress. `keyInterceptor`, if set, gets first refusal: the
   * transcript scroller uses it to claim ^O and the scroll chords while it
   * owns the screen. It must exist because suspend() takes focus away (so the
   * main TUI's handlers stay inert) — the scroller is not a child component,
   * so `focused` can't be how it receives keys. Returning true means the key
   * was consumed; the normal focus/draw path is then skipped. */
  setKeyInterceptor(fn) {
    this.#keyInterceptor = fn;
  }

  async key(k) {
    if (this.#keyInterceptor && this.#keyInterceptor(k)) return;
    //this.log(`key() going to ${this.focused} ${this.focused && this.focused.key}`)
    if (this.focused && this.focused.key) {
      await this.focused.key(k);
    }
    this.draw();
  }
  
}

module.exports = Terminal;
