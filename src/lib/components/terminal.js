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
  
  static DRAW_FPS = 60;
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
      this.#first_draw = true; // force a full redraw of the restored screen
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
      // The next diff clears `prev.length - skip` rows by moving the cursor
      // up that many rows, which is only the right distance if the cursor
      // starts one row *below* the last drawn line. The diff path ends with
      // '\n' and so lands there naturally; a full frame writing its lines
      // joined with no trailing newline leaves the cursor *on* the last row,
      // one row short. The first diff after that over-travels: it clears from
      // a row too high, redrawing the HUD row and skipping the one beneath.
      // Emit the newline the diff path emits, so both leave the cursor in the
      // same place. (The previous attempt stepped the cursor *up* instead,
      // which is the same error in the other direction.)
      fs.writeSync(process.stdout.fd, ANSI.eraseDown() + lines.join('\n') + '\n');
      this._lines = lines;
      return;
    }
    
    let len = lines.length, plen = prev.length;
    // skip is a prefix count of rows that are byte-identical to the last drawn
    // frame, so it is always bounded by both frames' lengths. Clamping it to
    // `plen` only while the frame grew (the old guard) silently turned a
    // legitimate large prefix into "paint everything from here", and one that
    // exceeded `plen` made the diff travel to a negative row. Clamp unconditionally.
    if (skip > plen) skip = plen;
    if (skip > len) skip = len;
    if (!dirty && skip < len) return; // TODO: is this witchcraft? idk why it's here
    
    let output = '',
        clearHeight = plen - skip;
        
    if (!dirty && !clearHeight) return;
        
    if (clearHeight > 0) output += ANSI.cursorUp(clearHeight);
    output += ANSI.eraseDown();

    //this.log(`Term: ${JSON.stringify({ len, plen, skip, clearHeight, dirty })}`)
    
    if (dirty || len > plen)
      output += lines.slice(skip).join('\n') + '\n';

    //this.log(`Term: got ${lines.length} lines, last draw ${plen}; skipping ${skip} so we clear ${clearHeight}`);

    fs.writeSync(process.stdout.fd, output);
    this._lines = lines;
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
