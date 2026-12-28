const ANSI = require('../ansi.js');
const Component = require('./component.js');
const Text = require('./text.js');

class TextInput extends Component {
  static KEYS = {
    CR: 13,
    ESC: '\x1B',
    CTRL_C: '\x03',
    BS: 127,
    DEL: '\x1B[3~',
    UP: '\x1B[A',
    DOWN: '\x1B[B',
    RIGHT: '\x1B[C',
    LEFT: '\x1B[D'
  };

  #value = '';
  #valueInstances = 0;
  #caret = 0;
  #history = {};
  #historyIdx = {};
  #hint;
  #mode = 'normal';
  #_keyQueue = Promise.resolve();
  #_keyPromise = Promise.resolve();
  
  shortcuts;
  modes;
  
  get mode() { return this.#mode; }

  get value() { return this.#value; }
  set value(v) {
    if (typeof v !== 'string') console.error('SETVALUE:', JSON.stringify(v), new Error().stack);
    this.#value = v;
  }
  static instances = 0;
  get hint() {
    // Never call if we can't, or the user ain't typing
    if (!this.getHint || !this.#value || !this.value.length)
      return '';
    if (this.#hint && this.#hint.value === this.#value)
      return this.#hint.content;
    
    let h = this.getHint(this.#value);
    if (h) {
      // Normalize to object form: { content: display string, completion: optional }
      let obj = typeof h === 'string' ? { content: h } : h;
      this.#hint = { value: this.#value, content: obj };
      return obj;
    }
    return '';
  }

  render(width) {
    let activeMode = this.modes ? (this.#mode || 'normal') : null,
        mode = this.modes
          ? this.modes.find(m => m.name === activeMode)
          : null,
        prompt = (mode ? mode.prompt : this.prompt) || '',
        padding = this.padding || {},
        bg = mode?.bg || this.bg || 237,
        fg = mode?.fg || null,
        hint, value, lines, dirty;
    
    if (this.#caret >= this.#value.length) {
      value = this.#value;
      if (hint = this.hint) {
        let hintStr = typeof hint === 'object' ? hint.hint : hint;
        //this.log(`TextInput hint: ${JSON.stringify(hint)}`);
        if (hintStr.length) {
          value += ANSI.invert(hintStr.charAt(0));
          value += ANSI.fg(hintStr.substring(1), 'gray');
        }
      } else {
        value += '█';
      }
    } else {
      value = this.#value.substring(0, this.#caret)
        + ANSI.invert(this.#value.substring(this.#caret, this.#caret + 1))
        + this.#value.substring(this.#caret + 1);
    }
    
    lines = Text.fit(
      fg ? ANSI.fg(prompt + value, fg) : prompt + value,
      width,
      {
        padding,
        indent: true,
        forceAlign: this.prompt && this.prompt.length,
        fill: !!bg
      }
    );
    lines = [
      ANSI.fg('\u2584'.repeat(width), bg),
      ...(lines.map(l => ANSI.bg(l, bg))),
      ANSI.fg('\u2580'.repeat(width), bg),
    ];

    dirty = Component.isDirty(this._lines, lines);
    this._lines = lines;
    return { lines, dirty, skip: (dirty ? 0 : lines.length) };
  }
  
  async key(k) {
    // Serialize key handlers to prevent race conditions when typing quickly
    // under heavy load. Each key waits for the previous one to finish.
    let resolve;
    const p = new Promise(r => { resolve = r; });
    this.#_keyQueue = this.#_keyQueue.then(() => this.#handleKey(k)).then(resolve, resolve);
    await p;
  }
  
  async #handleKey(k) {
    // TODO: URGENT: premature returns shouldn't prevent laters
    // TODO: this.shortcuts is basically shitty shorthand... I don't feel
    //       great about it now that I've taken another look.
    let char = k.charCodeAt(0),
        len = this.#value ? this.#value.length : 0,
        [laters, later] = this.#makeLater(),
        mode = this.modes
          ? this.modes.find(m => m.name === this.#mode)
          : null;
    if (this.onKey) await this.onKey(k, later, this);
    if (this.#caret > len) this.#caret = len;
    if (char === TextInput.KEYS.CR && k.length == 1) { // cr
      if (!this.#history[this.#mode]) this.#history[this.#mode] = [];
      this.#history[this.#mode].unshift(this.#value);
      this.#historyIdx[this.#mode] = -1;
      // Don't await: a slow onInput (e.g. a command handler) must not hold
      // the key queue — the user should be able to keep typing while it runs.
      // The submitted value and history entry are already snapshotted above.
      this.onInput(this.#value, this);
      if (this.modes && this.#mode !== 'normal')
        this.#mode = 'normal';
    } else if (char === 127 || char === 8) { // bs
      if (len == 0) {
        if (this.#mode && this.#mode !== 'normal') {
          let next = this.modes.find(m => m.default);
          this.#value = this.modes.find(m => m.name === this.#mode).prompt;
          this.#caret = this.#value.length;
          this.#mode = next.name;
          this.prompt = next.prompt;
          this.#historyIdx[this.#mode] = -1;
        } else {
          return;
        }
      }
      if (this.#caret == len && len > 0) {
        this.#value = this.#value.substring(0, len - 1);
      } else {
        this.#value = this.#value.substring(0, this.#caret - 1)
          + this.#value.substring(this.#caret);
      }
      this.#caret--;
    } else if (k ===TextInput.KEYS.DEL) { // del
      if (len == 0) return;
      if (this.#caret == len) {
        this.#value = this.#value.substring(0, len);
      } else {
        this.#value = this.#value.substring(0, this.#caret)
          + this.#value.substring(this.#caret + 1);
      }
    } else if (k === TextInput.KEYS.UP || k === TextInput.KEYS.DOWN) { // history recall
      const modeHistory = this.#history[this.#mode] || [];
      if (modeHistory.length === 0) return;
      let idx = this.#historyIdx[this.#mode];
      if (k === TextInput.KEYS.UP) {
        // Walk toward newest; stop before pasting an empty entry on top of
        // an unfinished draft.
        if (idx === undefined || idx < 0) idx = 0;
        else if (idx < modeHistory.length - 1 && modeHistory[idx + 1] !== '') idx++;
      } else {
        // Walk toward older; -1 means "back to the draft".
        if (idx > 0) idx--;
      }
      this.#historyIdx[this.#mode] = idx;
      this.#value = idx >= 0 ? (modeHistory[idx] ?? '') : '';
      this.#caret = this.#value.length;
    } else if (k ===TextInput.KEYS.RIGHT) { // right
      if (this.#caret < len) this.#caret++;
    } else if (k ===TextInput.KEYS.LEFT) { // left
      if (this.#caret > 0) this.#caret--;
    } else if (char === 1) { // ^A (maybe home? not sure)
      this.#caret = 0;
    } else if (char === 5) { // ^E (maybe end)
      this.#caret = this.#value.length;
    } else if (char === 3) { // ^C
      //this.log(`Have ^C shortcut? ${'^C' in this.shortcuts} ${JSON.stringify(this.shortcuts)}`);
      if (!('^C' in this.shortcuts)) return;
      this.shortcuts['^C'](this);
    } else if (char === 4) { // ^D 
      if (!('^D' in this.shortcuts)) return;
      this.shortcuts['^D'](this);
    } else if (k === '\t' || char === 9) { // tab
      let hint;
      if ((hint = this.hint) && typeof hint === 'object' && hint.completion) {
        this.#value += hint.completion;
      }
      this.#caret = this.#value.length;
      return;
    } else if (char >= 32 && (char - 127) != 0) {
      if (this.#caret == len) {
        this.#value += k;
      } else {
        this.#value = this.#value.substring(0, this.#caret)
          + k
          + this.#value.substring(this.#caret);
      }
      if (mode && mode.name === 'normal') {
        let nextMode = this.modes.find(m => m.trigger === this.#value);
        if (nextMode) {
          this.#mode = nextMode.name;
          this.#value = '';
          this.#caret = 0;
          this.prompt = nextMode.prompt;
          this.#historyIdx[this.#mode] = -1;
          return;
        }
      }
      this.#caret += k.length;
    }
    /*
    else {
      this.log(`key: ${JSON.stringify({ k, char, len })}`);
    }
    //*/
   
    if (laters.length) await laters.run();
  }
  
  clear() {
    this.#value = '';
  }
  
  getHistory(n, mode) {
    const h = this.#history[mode || this.#mode] || [];
    return h[n] || '';
  }
  
  #makeLater() {
    let laters = [],
        later = (f) => laters.push(f);
    laters.run = laters.forEach.bind(laters, f => f());
    return [laters, later];
  }
}

module.exports = TextInput;