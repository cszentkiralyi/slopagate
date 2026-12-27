const ANSI = require('../ansi.js');
const Component = require('./component.js');
const Text = require('./text.js');

class Spinner extends Component {
  static ANIMATIONS = {
    'braille-small': {
      delay: 150,
      frames: [ '⠟', '⠯', '⠷', '⠾', '⠽', '⠻' ]
    },
    'braille-large': {
      delay: 150,
      frames: [ '⡿', '⣟', '⣯', '⣷', '⣾', '⣽', '⣻', '⢿' ]
    },
    'braille-vert-scroll': {
      delay: 200,
      frames: [ ' ', '⠈', '⠘', '⠸', '⠰', '⠠' ]
    },
    'block-fade': {
      delay: 150,
      frames: [ ' ', '░', '▒', '▓', '█', '▓', '▒', '░' ]
    },
    'star': {
      delay: 300,
      frames: [ '-', '\\', '|', '/', '-', '\\', '|', '/' ]
    },
    'bar': {
      delay: 300,
      frames: [ '[    ]', '[=   ]', '[==  ]', '[=== ]', '[ ===]', '[  ==]', '[   =]' ]
    },
    'blink-diamond-gray': {
      delay: 600,
      frames: [
        ANSI.fg('◆', 242),
        ANSI.fg('◆', 255)
      ]
    },
    'blink-exclamation-blue': {
      delay: 600,
      frames: [
        ANSI.fg('!', 242),
        ANSI.fg('!', 117)
      ]
    }
  }
  
  #lastRender = null;
  #lastRenderedFrame = -1;
  #loop = true;
  #timer = null;
  message = null;
  animation = null;
  
  constructor(props) {
    super(props);
    Object.assign(this, props);
    
    if (this.loop || typeof this.loop === 'undefined') {
      if (!this.animation) { this.log('no animation, not looping'); this.#loop = false; }
      else if (this.root) {
        this.#timer = setTimeout(() => this.drawTimer(), Spinner.ANIMATIONS[this.animation].delay);
      }
    } else {
      this.#loop = false;
    }
    delete this.loop;
  }
  
  start() {
    this.#loop = true;
    if (this.root && this.animation && !this.#timer) {
      this.#timer = setTimeout(() => this.drawTimer(), 0);
    }
  }
  
  stop() {
    this.#loop = false;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }
  
  dispose() {
    this.stop();
  }
  
  drawTimer() {
    this.#timer = null;
    this.root.draw();
  }
  
  render(width) {
    //this.log(`Spinner: render ${this.#lastRenderedFrame} : ${this.#lastRender}`);
    if (!this.animation) return { lines: [], dirty: true, skip: 0 };

    let now = Date.now(),
        diff = (now - this.#lastRender),
        frame = this.#lastRenderedFrame,
        { frames, delay } = Spinner.ANIMATIONS[this.animation],
        timeout = null;
    if (!this.#lastRender || diff >= delay) 
      frame++;

    //this.log(`Spinner: ${this.animation} ${this.#lastRenderedFrame} -> ${frame} after ${diff}ms`);
    if (frame > frames.length - 1)
       frame = 0;
    let lines, dirty = false;
    if (frame === this.#lastRenderedFrame && this._lines) {
      //this.log(`Spinner: recycling previous lines`);
      timeout = Math.max(delay - diff, 0);
      lines = this._lines;
    } else {
      //this.log(`Spinner: ${this.animation} rendering frame ${frame} after ${diff}ms`);
      let leftPad = this.padding && this.padding.left ? this.padding.left : 0,
          rightPad = this.padding && this.padding.right ? this.padding.right : 0,
          topPad = this.padding && this.padding.top ? this.padding.top : 0,
          bottomPad = this.padding && this.padding.bottom ? this.padding.bottom : 0,
          spin = `${frames[frame]} ${this.message || ''}`;
      timeout = delay;
      lines = [];
      if (topPad) lines.push(...new Array(topPad).fill(ANSI.eraseLine()));
      lines.push(...Text.fit(spin, width, {
        padding: { left: leftPad, right: rightPad },
        fill: this.fill ?? !!this.bg,
        forceAlign: false
      }));
      if (bottomPad) lines.push(...new Array(bottomPad).fill(ANSI.eraseLine()));
      dirty = true;
      this._lines = lines;
      this.#lastRenderedFrame = frame;
      this.#lastRender = now;
    }

    if (!this.#timer && this.#loop && this.root) {
      this.#timer = setTimeout(() => this.drawTimer(), timeout);
    }
    
    // Apply fg/bg via Text's mechanism
    if (this.fg || this.bg) {
      let applyFg = this.fg ? s => ANSI.esc(s, ANSI.fgEsc(ANSI.resolveColor(this.fg))) : s => s;
      let applyBg = this.bg ? s => ANSI.esc(s, ANSI.bgEsc(ANSI.resolveColor(this.bg))) : s => s;
      lines = lines.map(l => applyFg(applyBg(l)));
    }

    //this.log(`Spinner: returning result of ${lines.length} lines, skip ${(dirty ? 0 : lines.length)}, dirty ${dirty}`);

    // Same contract as Text: report the body as an unchanged prefix while the
    // spinner recycles byte-identical lines; when a new animation frame lands
    // the body is dirty and skip drops to 0. Reporting 0 unconditionally halts
    // the container's prefix accumulation at the spinner, dragging the diff's
    // repaint point up to the spinner and forcing every tick to redraw the
    // whole frame.
    return {
      lines, dirty, skip: dirty ? 0 : lines.length
    };
  }
}

module.exports = Spinner;