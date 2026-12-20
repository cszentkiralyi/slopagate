const ANSI = require('../ansi.js');
const Text = require('./text.js');
const TextInput = require('./textinput.js');
const Component = require('./component.js');

/**
 * Scrollable picker over saved sessions.
 *
 * Kept separate from Picker because the two differ in kind: Picker shows a
 * handful of short choices and needs no paging, while a session list can
 * outgrow the terminal and has to scroll a window around #active.
 *
 * Expected props: sessions, message, select(id), cancel(), exit()
 *   sessions - [{ id, summary, messageCount, modified }]
 *   cancel() - Escape: start a new session
 *   exit()   - ^C: quit the app entirely (defaults to cancel when unset)
 *
 * The pure display math lives in statics so it can be tested without a TTY.
 */
class SessionPicker extends Component {
  name = 'SessionPicker';

  // Rows of sessions visible at once, excluding the message and hint lines.
  static WINDOW = 10;

  sessions = [];
  message = 'Resume a session:';

  #active = 0;
  #text;

  constructor(props) {
    super(props);
    Object.assign(this, props);
    this.#text = new Text({ padding: { left: 1, right: 1 } });
  }

  /**
   * Compute the scroll window: which slice of sessions to show, and where
   * the selected row sits within that slice.
   * @param {any[]} sessions
   * @param {number} active - selected index
   * @param {number} [size] - rows to show
   * @returns {{ start: number, end: number, activeRow: number }}
   */
  static windowFor(sessions, active, size = SessionPicker.WINDOW) {
    const total = (sessions || []).length;
    const height = Math.min(size, total);
    let start = Math.max(0, active - Math.floor(height / 2));
    // Don't let the window slide past the end of the list.
    if (start + height > total) start = Math.max(0, total - height);
    return { start, end: start + height, activeRow: active - start };
  }

  /**
   * "3h ago" / "2d ago", falling back to a plain date for anything old.
   * @param {string} iso
   * @returns {string}
   */
  static relativeTime(iso) {
    if (!iso) return '';
    const then = new Date(iso).getTime();
    if (isNaN(then)) return '';
    const secs = Math.floor((Date.now() - then) / 1000);
    if (secs < 60) return 'just now';
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d ago`;
    return new Date(iso).toISOString().slice(0, 10);
  }

  /**
   * One display line for a session: marker, relative time, summary.
   * @param {any} session
   * @param {boolean} active
   * @param {number} width - available width
   * @returns {string}
   */
  static lineFor(session, active, width) {
    const marker = active ? '❯' : ' ';
    const when = SessionPicker.relativeTime(session.modified);
    // A user-assigned name wins over the auto summary; older sessions
    // predate summary recording, so fall back to the id.
    const summary = (session.name && session.name.length)
      ? session.name
      : (session.summary && session.summary.length)
        ? session.summary
        : `(no summary) ${session.id}`;

    const meta = `  ${when}  `;
    const indent = 2; // marker + space
    const count = session.messageCount ? ANSI.dim(`  (${session.messageCount})`) : '';
    // Reserve room for the count suffix so the whole line fits `width` and
    // never wraps — callers redraw in place based on line count.
    const avail = Math.max(1, width - indent - ANSI.measure(meta) - ANSI.measure(count));
    // Summaries are already single-line plain text, so measuring is safe.
    const shown = ANSI.measure(summary) > avail
      ? summary.slice(0, Math.max(0, avail - 1)) + '…'
      : summary;

    const pad = ' '.repeat(Math.max(0, avail - ANSI.measure(shown)));
    const body = active ? ANSI.bold(shown) : shown;
    return `${marker} ${ANSI.dim(meta)}${body}${pad}${count}`;
  }

  updateContent(width = process.stdout.columns || 80) {
    const { start, end } = SessionPicker.windowFor(this.sessions, this.#active);
    const lines = [ ANSI.bold(this.message) ];

    if (!this.sessions.length) {
      lines.push(ANSI.dim('  No saved sessions yet.'));
    } else {
      for (let i = start; i < end; i++) {
        lines.push(SessionPicker.lineFor(this.sessions[i], i === this.#active, width - 2));
      }
      if (start > 0 || end < this.sessions.length) {
        const more = [];
        if (start > 0) more.push(`${start} above`);
        if (end < this.sessions.length) more.push(`${this.sessions.length - end} below`);
        lines.push(ANSI.dim(`  … ${more.join(', ')}`));
      }
    }

    lines.push(ANSI.dim('  ↑/↓ select · enter resume · esc cancel · ^C quit'));
    this.#text.content = lines.join('\n');
  }

  render(width) {
    this.updateContent(width);
    return this.#text.render(width);
  }

  async key(k) {
    // CR arrives as the number 13 or the string '\r' depending on source.
    const cr = (typeof k === 'string') ? k.charCodeAt(0) : k;
    let update = false;

    if (cr === TextInput.KEYS.CR) {
      if (this.sessions.length) this.select(this.sessions[this.#active].id);
    } else if (k === TextInput.KEYS.UP) {
      if (this.#active > 0) { this.#active--; update = true; }
    } else if (k === TextInput.KEYS.DOWN) {
      if (this.#active < this.sessions.length - 1) { this.#active++; update = true; }
    } else if (k === TextInput.KEYS.CTRL_C) {
      // ^C quits entirely, distinct from Escape's "start a new session".
      if (typeof this.exit === 'function') this.exit();
      else if (typeof this.cancel === 'function') this.cancel();
      return;
    } else if (k === TextInput.KEYS.ESC) {
      if (typeof this.cancel === 'function') this.cancel();
      else this.select(null);
      return;
    }

    if (!update) return;
    this.updateContent();
    if (this.root && this.root.draw) this.root.draw();
  }
}

module.exports = SessionPicker;