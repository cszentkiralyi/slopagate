const Component = require('./component.js');
const ANSI = require('../ansi.js');

class Container extends Component {
  _lines = []; // cache
  children = [];
  name = 'Container';
  #root = null;
  
  get root() { return this.#root; }
  set root(r) {
    //this.log(`${this.name}: setting root (null? ${this.#root == null}) (new root? ${(r === this.#root)})`);
    if (r === this.#root) return;
    this.#root = r;
    if (this.children.length) {
      //this.log(`${this.name}: recursively setting root on ${this.children.length} children`);
      this.children.forEach(c => c.root = r);
    }
  }
  
  constructor(props) { super(props); Object.assign(this, props); }
  
  render(width) {
    let lines = [],
        skip = 0,
        dirty = false,
        lastChild = this.children.length - 1,
        haveGap;
    let leftPad = this.padding?.left || 0,
        rightPad = this.padding?.right || 0,
        childWidth = width - leftPad - rightPad;
    //this.log(`${this.name}: starting render, width=${width}, childWidth=${childWidth}, pl=${leftPad}, pr=${rightPad}`);
    this.children.forEach((child,  i) => {
      if (!child || child.hidden) return;
      let result = child.render(childWidth);
      if (!result || !result.lines) {
        console.log(result);
        throw new Error();
      }
      lines.push(...result.lines.map(l => ANSI.cursorHoriz(leftPad) + l + ANSI.cursorHoriz(rightPad)));
      // A gap only produces a screen row when another *visible* child follows
      // it. Counting a gap after the last visible child (or before a hidden
      // one) inflates the skip prefix with a row that doesn't exist, so the
      // diff concludes nothing changed and never paints the rows below.
      haveGap = this.gap && this.children.slice(i + 1).some(c => c && !c.hidden);
      if (haveGap) lines.push('');
      // skip is the count of leading rows that are byte-identical to the last
      // drawn frame, so the diff can leave the cursor there instead of
      // travelling to row 0. It is a *prefix* property: a child's skip counts
      // unchanged rows *inside* that child, which is only meaningful while
      // every row above it is also unchanged. Accumulate only while nothing
      // above has gone dirty, and only add the gap row when this child is
      // fully unchanged — a dirty child's gap sits below its first changed
      // row, so it can never join the unchanged prefix.
      if (!dirty && result.skip) skip += result.skip + (haveGap && !result.dirty ? 1 : 0);
      dirty ||= result.dirty;
    });
    //this.log(`${this.name}: done rendering, ${lines.length} lines, skip ${skip}, dirty ${dirty}`);
    this._lines = lines;
    return { lines, dirty, skip };
  }
  
  dispose() {
    if (!this.children || !this.children.length) return;
    this.children.forEach(c => c.dispose());
  }
  
  appendChild(c) {
    //if (!this.root) this.log(`Missing root in ${this.name}!`);
    //if (this.root === this) this.log(`${this.name}.root is this.`);
    c.root = this.root || this;
    //this.log(`${this.name}: root is ours ${this.root === c.root}? us ${this === c.root}? Something else ${c.root != null}?`)
    c.depth = (this.depth || 0) + 1;
    this.children.push(c);
    return true;
  }
  removeChild(c) {
    if (this.children.includes(c)) {
      this.children = this.children.filter(cc => cc !== c);
      c.dispose();
      return true;
    }
    let foundInner = false;
    this.children.forEach(child => {
      if (Container.isContainer(child) && child.children.length) {
        foundInner ||= child.removeChild(c);
      }
    });
    return foundInner;
  }
  removeAllChildren() {
    if (!this.children || !this.children.length) return;
    this.children.forEach(c => c.dispose());
    this.children = [];
  }
  
  static isContainer(inst) {
    return inst && inst.children && inst.removeChild;
  }
}

module.exports = Container;