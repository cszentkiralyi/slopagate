const ANSI = require('../ansi.js');
const { Logger } = require('../../util.js');

const Component = require('./component.js');

class Text extends Component {
  content;
  padding;
  fg;
  bg;

  constructor(props) { 
    super(props);

    Object.assign(this, props);
    this._lines = [];
  }
  
  render(width) {
    let lines = [],
        blankLine = this.bg ? ANSI.eraseLine() : '',
        paddingLines;
    if (this.padding && this.padding.top) {
      paddingLines = (new Array(this.padding.top).fill(ANSI.eraseLine()));
      lines.push(...paddingLines);
    }
    //this.log(`Text: content = ${JSON.stringify(this.content)}`);
    (this.content || '').split('\n').forEach(line => {
      if (!line || !line.length) {
        lines.push(blankLine);
        return;
      }
      
      lines.push(...Text.fit(line, width, {
        padding: this.padding,
        align: !!this.align,
        indent: true, // carry leading whitespace into alignX so wrapped lines stay aligned
        fill: ('fill' in this) ? this.fill : !!this.bg,
        forceAlign: this.forceAlign,
        justify: this.justify
      }));
    });
    if (this.padding && this.padding.bottom) {
      paddingLines = (new Array(this.padding.bottom).fill(ANSI.eraseLine()));
      lines.push(...paddingLines);
    }

    // TODO: maybe make ANSI.#fgEsc & #bgEsc that guarantee their args are Numbers, so then
    // the public fgEsc & bgEsc can resolve the color and shorten stuff like this
    let applyFg = this.fg
          ? s => ANSI.esc(s, ANSI.fgEsc(ANSI.resolveColor(this.fg)))
          : s => s,
        applyBg = this.bg
          ? s => ANSI.esc(s, ANSI.bgEsc(ANSI.resolveColor(this.bg)))
          : s => s;
    //Logger.log(`Text: lines = ${JSON.stringify(lines)}`);
    lines = lines.map(l => applyFg(applyBg(l)));
    // `skip` tells the diff how many leading rows are already on screen, so it
    // may never count rows the diff is about to move. A component rendered
    // twice for one frame (Terminal#draw_inner calls render(), then draw()
    // calls it again) compares its second pass against its own first pass and
    // finds them identical — reporting the whole body as unchanged when every
    // row below a change has in fact shifted down. That inflated prefix made
    // the diff clear from the wrong row and repaint only a tail, so rows
    // appended mid-frame never reached the screen. The parent container is
    // what owns the prefix contract now: it stops accumulating the moment a
    // child reports dirty, so a child only ever needs to report its own
    // change, never a prefix.
    let dirty = Component.isDirty(this._lines, lines);
    this._lines = lines;
    return {
      lines,
      dirty,
      skip: 0
    };
  }
  
  static LEADING_WHITESPACE_REGEX = /^(\s*)/;
  static LIST_ITEM_REGEX = /^\s*([^\s]+\s*)/;
  static LIST_ITEM_REGEX_STRICT = /^\s*([0-9]*[\.\)]\s|[\-\*]\s)/;
  static fit(s, width, options) {
    let lines = [],
        { padding, align, forceAlign, indent, fill, justify } = (options || {}),
        leftPad = (padding && padding.left) || 0,
        rightPad = (padding && padding.right) || 0,
        blank = fill ? ANSI.eraseLine() : '',
        currentLine = '', alignX = 0, currentLen = 0,
        rem, m;
    let finishLine = () => {
      //Logger.log(`Text: (${fill}, ${width}, ${width - ANSI.measure(currentLine)}, ${ANSI.measure(currentLine)}) ${JSON.stringify(currentLine)}`);
      if (fill && (rem = Math.abs((width - ANSI.measure(currentLine)) % width)) > 0) {
        currentLine += ANSI.eraseLine();
      } else if (justify === 'right' && (rem = Math.abs((width - ANSI.measure(currentLine)) % width))) {
        currentLine = ' '.repeat(rem) + currentLine;
      }
      lines.push(currentLine);
    }
    s.split('\n').forEach(line => {
      currentLine = '';
      if (!line) {
        lines.push(blank);
      } else {
        alignX = 0;
        if (indent && (m = line.match(Text.LEADING_WHITESPACE_REGEX))) {
          alignX += ANSI.measure(m[1]);
          //Logger.log(`Text: indent detected ${JSON.stringify(alignStr)}`);
        }
        if ((forceAlign && (m = line.match(Text.LIST_ITEM_REGEX)))
            || (align && (m = line.match(Text.LIST_ITEM_REGEX_STRICT)))) {
          alignX += ANSI.measure(m[1]);
          //Logger.log(`Text: list item detected ${JSON.stringify(alignStr)}`);
        }
        if (leftPad) currentLine += ANSI.cursorHoriz(leftPad);
        currentLen = ANSI.measure(currentLine);
        if (fill) currentLine += ANSI.eraseLine();
        line.split(' ').forEach((word, idx) => {
          let len = ANSI.measure(word);
          let spaceLen = idx ? 1 : 0;
          if (currentLen + spaceLen + len + rightPad <= width) {
            if (idx) {
              currentLine += ' ';
              currentLen++;
            }
            currentLine += word;
            currentLen += len;
          } else {
            finishLine(currentLine);
            currentLine = '';
            if (fill) currentLine += ANSI.eraseLine();
            if (leftPad || alignX) currentLine += ANSI.cursorHoriz(leftPad + alignX);
            currentLine += word;
            currentLen = ANSI.measure(currentLine);
          }
        });
        if (ANSI.measure(currentLine)) finishLine();
      }
    });
    
    return lines;
  }
  
  static measure(s) {
    return (s || '').replaceAll(/(\x1B|\u001b)\[([0-9;:]*)+[A-Za-z]/g, '').length;
  }
}

module.exports = Text;