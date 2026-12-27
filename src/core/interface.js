const TUI = require('../lib/tui.js');
const ANSI = require('../lib/ansi.js');
const Events = require('../events.js');
const { Logger, formatTurnEnd } = require('../util.js');

class Interface {
  static CLI_PROMPT = '❯ ';
  //static CLI_PROMPT = 'Ⓢ ';

  #terminal;
  #chat_history;
  #startup_messages;
  #lower_panel;
  #statusline;
  #chat_input;
  
  #elements_by_id = new Map();
  #draw_timeout;
  #lastUserMessage = null;
  
  get statusline() { return this.#statusline; }

  constructor(props) {
    Object.assign(this, props);

    this.#terminal = new TUI.Terminal({ gap: 1 });
    this.#chat_history = new TUI.Container({ name: 'Container.chat_history', id: 'chat_history', gap: 1, padding: { right: 1 } });
    this.#startup_messages = new TUI.Container({ name: 'Container.startup' });
    this.#lower_panel = new TUI.Container({ name: 'Container.lower' });
    this.#statusline = new TUI.Statusline({
      spinner: new TUI.Spinner({
        id: 'global-spinner',
        animation: 'braille-small',
        message: 'Autofilling...',
        loop: false
      })
    });
    this.#chat_input = new TUI.TextInput({
      id: 'chat-input',
      prompt: Interface.CLI_PROMPT,
      state: 'normal',
      getHint: (v) => this.getInputHint(v)
    });
    
    this.#terminal.appendChild(this.#chat_history);
    this.#terminal.appendChild(this.#lower_panel);
    if (this.banner)
      this.#chat_history.appendChild(new TUI.Text(this.banner));
    this.#chat_history.appendChild(this.#startup_messages);
    this.#lower_panel.appendChild(this.#statusline);
    this.#lower_panel.appendChild(this.#chat_input);

    this.#chat_input.focus();
    
    // Subscribe to program:clear event
    Events.on('program:clear', () => {
      // Clear screen and reset cursor position
      process.stdout.write('\x1b[2J\x1b[H');
      
      // Re-print banner if it exists
      if (this.banner) {
        this.#chat_history.appendChild(new TUI.Text(this.banner));
      }

      // Show /clear as a command in chat history, in 'done' state
      this.addMessage({ role: 'command', subject: '/clear', state: 'done' });
    });
    
    this.registerId(this.#terminal);
    this.registerId(this.#chat_history);
    this.registerId(this.#startup_messages);
    this.registerId(this.#lower_panel);
    this.registerId(this.#statusline);
    this.registerId(this.#chat_input);
  }
  
  draw() {
    this.#terminal.draw();
  }
  // Draw no more than ms later, but may be sooner
  drawLater(ms) {
    let now = Date.now(),
        later = now + ms;
    if (this.#draw_timeout && this.#draw_timeout.then <= later
        || this.#terminal.last_draw + TUI.Terminal.DRAW_GAP_MS <= later)
      return;
    if (this.#draw_timeout) clearTimeout(this.#draw_timeout.id);
    this.#draw_timeout = {
      id: setTimeout(() => this.draw(), ms),
      then: later
    };
  }

  async dispose() {
    await this.#terminal.dispose();
  }

  /* The underlying Terminal. Exposed because the scroller needs a direct
   * handle to suspend it; suspend()/setKeyInterceptor() cover most needs but
   * the scroller holds its terminal reference for its own open/close path. */
  get terminal() {
    return this.#terminal;
  }

  /* Stop the main TUI drawing and take focus away, returning a resume().
   * Used by the transcript scroller, which owns the whole screen while it's
   * up: nothing here can be shown in the alternate buffer, and a draw from
   * either side would corrupt the other's frame. Also suppresses the
   * scheduled drawLater redraws for the same reason. */
  suspend() {
    if (this.#draw_timeout) {
      clearTimeout(this.#draw_timeout.id);
      this.#draw_timeout = null;
    }
    return this.#terminal.suspend();
  }

  /* Give the key interceptor through to the terminal, so a full-screen
   * component that isn't part of the child tree (the scroller) can still see
   * keypresses. Pass null to clear. */
  setKeyInterceptor(fn) {
    this.#terminal.setKeyInterceptor(fn);
  }
  
  registerId(component) {
    if (component && component.id) {
      this.#elements_by_id.set(component.id, component);
    }
  }
  getById(id) {
    // TODO: recursively look through children? or is that overkill?
    return this.#elements_by_id.get(id);
  }
  removeById(id) {
    let c = this.getById(id), result;
    if (!c) return false;
    result = this.#terminal.removeChild(c);
    if (result) {
      this.#elements_by_id.delete(id);
    }
    return result;
  }
  

  addStartupMessage({ content }) {
    this.addMessage({ role: 'startup', content });
  }

  getChatHistory() {
    return this.#chat_history.children.filter(c => c instanceof TUI.Text);
  }
  removeMessage(msg) {
    if (!msg) return false;
    const target = msg.role === 'startup' ? this.#startup_messages : this.#chat_history;
    // Find the last matching child (iterate backwards)
    for (let i = target.children.length - 1; i >= 0; i--) {
      const c = target.children[i];
      if ((msg.id && c.id === msg.id) || (c.content === msg.content && c.role === msg.role)) {
        this.#terminal.removeChild(c);
        return true;
      }
    }
    return false;
  }
  removeLastUserMessage() {
    if (!this.#lastUserMessage) return false;
    this.#terminal.removeChild(this.#lastUserMessage);
    this.#lastUserMessage = null;
    this.draw();
    return true;
  }

  /* Build the component for one message, per role. Pure: it does not append,
     draw, or track focus. Shared by addMessage (live) and
     renderTranscriptLines (off-screen, for the scroller) so a role's styling
     exists in exactly one place — duplicating it is what let the scroller
     drift out of sync with the live TUI. */
  #buildMessageComponent({ role, content, id, state, subject, body, turnEnd }) {
    if (role === 'user') {
      return new TUI.Text({
        id, role, content,
        forceAlign: Interface.CLI_PROMPT,
        bg: 237
      });
    }
    if (role === 'model') {
      return new TUI.Text({
        id, role, content,
        align: true,
        padding: { left: 2 }
      });
    }
    if (role === 'tool') {
      const inst = new TUI.StructuredMessage({ subject: subject || content, body });
      inst.state = state || 'static';
      return inst;
    }
    // Turn boundaries: the content arrives pre-formatted and pre-colored from
    // util.formatTurnEnd — the same string the live line used, and the same one
    // the scroller renders — so both paths land on one TUI.Text.
    if (role === 'turn_end') {
      // Same alignment as model messages: live boundaries render as tool
      // messages under the spinner, so replays must carry the same indent.
      return new TUI.Text({
        id, role,
        content: content || formatTurnEnd(turnEnd || {}).msg,
        align: true,
        padding: { left: 2 }
      });
    }
    if (role === 'startup') {
      return new TUI.Text({ id, role, content, fg: 'gray' });
    }
    if (role === 'recap') {
      return new TUI.Text({ id, role, content, fg: 242, padding: { left: 2 } });
    }
    if (role === 'shell') {
      const inst = new TUI.StructuredMessage({
        subject,
        body,
        icon: '!',
        animation: 'blink-exclamation-blue',
        subjectBg: 237
      });
      inst.subjectText.fg = 117;
      inst.bodyText.fg = 250;
      inst.state = state || 'spin';
      return inst;
    }
    if (role === 'command') {
      const subjectStr = subject || content;
      const inst = new TUI.StructuredMessage({
        subject: ANSI.bg(ANSI.fg(subjectStr, 232), 214),
        body
      });
      inst.state = state || 'static';
      return inst;
    }
    if (role === 'system') {
      return new TUI.Text({ id, role, content });
    }
    return null; // unknown role: nothing to render
  }

  addMessage({ role, content, id, state, subject, body, turnEnd }) {
    const inst = this.#buildMessageComponent({ role, content, id, state, subject, body, turnEnd });
    if (!inst) return;

    const target = role === 'startup' ? this.#startup_messages : this.#chat_history;
    target.appendChild(inst);
    if (role === 'user') {
      this.#lastUserMessage = inst;
    }
    // TODO: may be wrong for us to trigger this?
    this.draw();
    // Return the component instance so callers that re-render an item in
    // place (tool groups settling a result) can find and update it.
    return inst;
  }
  
  getInputHint(value) {
    let s = value,
        hints = [],
        slen, len;
    if (s[0] === '/' && this.commands && this.commands.length) {
      s = s.substring(1), slen = s.length;
      this.commands.forEach(cmd => {
        len = cmd.name.length;
        if (len > slen && cmd.name.startsWith(s)) {
          // Partial command name: display suffix + hint, tab-completes to full name + space
          let suffix = cmd.name.substring(slen);
          let displaySuffix = suffix;
          let sep = s.endsWith(' ') ? '' : ' ';
          if (cmd.arguments && cmd.arguments.length) {
            let arg = cmd.arguments[0];
            if (arg) {
              if (arg.possible) {
                let currentVal = typeof arg.current === 'function' ? arg.current() : null;
                displaySuffix += sep + arg.possible.map(v => v === currentVal ? `${v}*` : v).join('|');
              } else {
                displaySuffix += sep + arg.name;
              }
            }
          } else if (cmd.hint) {
            displaySuffix += sep + cmd.hint;
          }
          hints.push({
            hint: displaySuffix,
            completion: cmd.name.substring(slen) + ' '
          });
        }
        else if (s.startsWith(cmd.name) && slen >= len) {
          // Full command name: show argument or hint (no tab completion)
          let astr = s.substring(len);
          if (astr.trim().length === 0 || cmd.arguments) {
            let wordCount = astr.trim().length === 0
              ? (astr[astr.length - 1] === ' ' || astr === '' ? 0 : astr.split(' ').length - 1)
              : astr.split(' ').length - 1;
            if (cmd.arguments && wordCount < cmd.arguments.length) {
              let arg = cmd.arguments[wordCount];
              if (arg) {
                let sep = astr.endsWith(' ') ? '' : ' ';
                if (arg.possible) {
                  let currentVal = typeof arg.current === 'function' ? arg.current() : null;
                  let hint = sep + arg.possible.map(v => v === currentVal ? `${v}*` : v).join('|');
                  hints.push({ hint, completion: null });
                } else {
                  hints.push({ hint: sep + arg.name, completion: null });
                }
              }
            } else if (cmd.hint && slen === len) {
              let sep = astr.endsWith(' ') ? '' : ' ';
              hints.push({
                hint: sep + cmd.hint,
                completion: null
              });
            }
          }
        }
      });
    }
    
    if (hints.length) {
      let allSubsets = true;
      hints.sort((a, b) => {
        let la = a.hint.length, lb = b.hint.length;
        allSubsets = allSubsets && (a.hint.startsWith(b.hint) || b.hint.startsWith(a.hint));
        let r, i;
        for (i = 0; i < la && i < lb; i++) {
          r = a.hint.charCodeAt(i) - b.hint.charCodeAt(i);
          if (r != 0) return r;
        }
        if (la > lb) return -1;
        if (lb > la) return 1;
        return r;
      });
      // Pick longest
      if (allSubsets) return hints[hints.length - 1];
      // Pick shortest
      return hints[0];
    }
    return null;
  }
  
  getUserSessionChoice(sessions) {
    Logger.log(`Interface: received getUserSessionChoice() call`);
    const picker = new TUI.SessionPicker({ sessions });
    const prevFocus = this.#terminal.focused;
    return new Promise((resolve) => {
      picker.select = (id) => {
        this.#terminal.removeChild(picker);
        this.#terminal.giveFocus(prevFocus);
        this.#terminal.draw();
        resolve(id);
      };
      picker.cancel = () => picker.select(null);
      // ^C quits the app entirely: resolve the same sentinel the standalone
      // picker uses (can't require Program here — circular — so the string
      // form, which the Program constructor also recognizes).
      picker.exit = () => picker.select('__exit__');
      this.#terminal.appendChild(picker);
      this.#terminal.giveFocus(picker);
      this.#terminal.draw();
    });
  }

  #promptQueue = Promise.resolve();
  
  /**
   * Ask the user to pick among choices.
   * @param {string} message
   * @param {Array} choices
   * @param {Function} [revalidate] - Optional, called once the prompt has the
   *   queue and before it's drawn. If it returns truthy, the prompt is skipped
   *   and that value is resolved instead. Use for conditions (e.g. permission
   *   now granted) that may have changed while the prompt was queued.
   */
  getUserChoice(message, choices, revalidate) {
    Logger.log(`Interface: received getUserChoice() call`);
    // Serialize: overlapping requests (e.g. permission prompts racing across
    // concurrent turns) would otherwise stack multiple identical pickers with
    // keystrokes going to whichever holds focus. Chain onto the tail so the
    // next prompt only appears once the current one has been resolved.
    const run = this.#promptQueue.then(async () => {
      if (typeof revalidate === 'function') {
        const early = revalidate();
        if (early) return early;
      }
      return this.#runPicker(message, choices);
    });
    this.#promptQueue = run.catch(() => {});
    return run;
  }
  
  /* Render a stored transcript off-screen and return it as display lines.

     This is the transcript scroller's buffer, and it deliberately does NOT
     reimplement the layout: it builds a real Container with the same props as
     #chat_history, feeds it through the same addMessage the live path uses, and
     takes the .lines the Container produced. Gaps, the model's left indent, the
     user band, and tool state glyphs therefore come from the same code that
     draws the live TUI, so the scroller cannot drift out of sync with it —
     which is exactly what happened when transcriptLines built a flat string[]
     by hand (no gap lines, no model indent, no ◆/! glyphs).

     Width is taken from the terminal, matching what the live path draws at, so
     wrapping matches too. Nothing is appended to #chat_history and nothing is
     drawn: this tree is thrown away after render(). */
  renderTranscriptLines(messages, { roleFor = null } = {}) {
    const width = Math.max((this.#terminal?.columns || process.stdout.columns || 80) - 1, 20);
    const container = new TUI.Container({
      name: 'Container.transcript',
      gap: 1,
      padding: { right: 1 }
    });
    // Reuse the live role mapping. Callers can override how a stored role
    // maps to a display role (e.g. the resume path) without duplicating the
    // per-role styling here.
    const displayRole = roleFor || ((role) => role);
    for (const msg of messages) {
      const role = displayRole(msg.role, msg);
      if (!role) continue; // caller filtered (hidden/system-reminder)
      const inst = this.#buildMessageComponent({
        role,
        content: msg.content,
        subject: msg.subject,
        body: msg.body,
        state: msg.state,
        turnEnd: msg.turnEnd
      });
      if (inst) container.appendChild(inst);
    }
    return container.render(width).lines;
  }

  #runPicker(message, choices) {
    const picker = new TUI.Picker({ message, choices, inactiveSymbol: ' ' });
    // Capture the focus to hand back *after* resolving, not now: the turn keeps
    // running while the scroller owns the screen, so a prompt raised in the
    // background sees focused === null (suspend() took it). Restoring that null
    // would leave the screen with nothing focused once the answer lands, so
    // fall back to the text input the user is typing into.
    const fallbackFocus = this.#chat_input;
    return new Promise((resolve, reject) => {
      let select = (v) => {
        Logger.log(`Interface: selected choice, removing & drawing`);
        this.#terminal.removeChild(picker);
        this.#terminal.giveFocus(fallbackFocus);
        this.#terminal.draw();
        resolve(v);
      };
      picker.select = select;
      this.#terminal.appendChild(picker);
      this.#terminal.giveFocus(picker);
      this.#terminal.draw();
    });
  }
}

module.exports = Interface;
