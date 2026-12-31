const process = require('node:process');
const path = require('node:path');
const fsSync = require('node:fs');
const os = require('node:os');
const { spawnStream } = require('../lib/shell-stream.js');
const sea = require('node:sea');

const Events = require('../events.js');
const { Config } = require('../core/config.js');
const ANSI = require('../lib/ansi.js');
const Harness = require('../lib/harness.js');
const { PromptDoc } = require('../lib/promptdoc.js');
const Interface = require('./interface.js');
const { walkTranscript } = require('../lib/grouping.js');
const Scroller = require('../lib/components/scroller.js');
const Slopdown = require('../lib/sd.js');
const Skills = require('../lib/skills.js');

const { Logger, formatTurnEnd, formatBodyGlyph, truncate } = require('../util.js');

/**
 * Find the cutoff index for the last `count` user messages.
 * Walks backwards through messages, counting user-role messages
 * until we hit `count`, then returns that index.
 */
/**
 * True if a stored message must never be shown in the replayed history:
 * - `ephemeral`: live-only nudges (older sessions persisted these as
 *   ordinary user messages, ignoring the flag).
 * - `hidden`: persisted for the model's context (e.g. the final todo
 *   snapshot) but never drawn in the TUI.
 * - `<system-reminder>` content: belt-and-braces for old files.
 */
// Does a `config:changed` key affect tool-call rendering? Matches the
// `toolOutput` subtree: the key itself, or any key written *under* it (e.g.
// `toolOutput.tools.Bash.mode`). The exact-key check alone let a mode write
// set the value but skip the re-render, so the new mode never took effect.
// Deliberately broad: /config stores paths verbatim and never corrects them,
// so this must catch whatever the user wrote under the subtree rather than
// trying to validate the shape here.
function isToolOutputKey(key) {
  return key === 'toolOutput' || String(key).startsWith('toolOutput.');
}

// Shared with the transcript scroller; one definition, one semantics.
const { isHiddenFromUser } = require('../lib/grouping.js');

function recentTurnsCutoff(messages, count = 5) {
  let userCount = 0;
  let cutoffIdx = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'user' && !isHiddenFromUser(msg)) {
      userCount++;
      if (userCount === count) {
        cutoffIdx = i;
        break;
      }
    }
  }
  if (userCount < count) cutoffIdx = 0;
  return cutoffIdx;
}
const Timers = require('../lib/timers.js');
const Permissions = require('../lib/permissions.js');

/**
 * Ask the user something while a tool call is in flight: freeze the call's
 * tool timeout so reading/thinking about the prompt doesn't burn it.
 */
async function askWhilePaused(harness, id, ask) {
  let resume = id ? harness.pauseToolTimeout(id) : null;
  try {
    return await ask();
  } finally {
    resume?.();
  }
}
const { groupToolCalls, transcriptLines, MODES } = require('../lib/grouping.js');

/* Every SLOP_* var is a transient, per-invocation override: it beats
 * config.defaults.json AND the user's ~/.slopagate/config.json, and it is
 * never written back to disk. Applied after the user config is merged because
 * Config holds a reference to the config object, so a merge would otherwise
 * clobber anything env set beforehand. */
function applyEnvOverrides(configData) {
  const env = process.env;
  const projectDir = env.SLOP_PROJECT_DIR;
  if (projectDir) {
    // Override the project root, then re-derive the slopagate dir from it so
    // the shape matches the default: <root>/SLOP.md and <root>/.slopagate/{skills,memory,plugins}.
    // Setting slop_dir to the root itself would look for skills in <root>/skills.
    configData.pwd = projectDir;
    configData.root_dir = projectDir;
    configData.slop_dir = path.join(projectDir, '.slopagate');
  }
  if (env.SLOP_PORT) configData.port = parseInt(env.SLOP_PORT, 10);
  if (env.SLOP_HOST) configData.host = env.SLOP_HOST;
  if (env.SLOP_ENDPOINT) configData.endpoint = env.SLOP_ENDPOINT;
  if (env.SLOP_CONTEXT_WINDOW) configData.context_window = parseInt(env.SLOP_CONTEXT_WINDOW, 10);
  return configData;
}

class Program {
  /**
   * Sentinel resumeId meaning "the user quit the resume picker with ^C".
   * The constructor turns it into a clean exit.
   * The string form is recognized too, for callers that can't reference
   * Program without a circular require (e.g. interface.js).
   */
  static EXIT = Symbol('exit');
  static EXIT_STRING = '__exit__';

  /**
   * Resume a session from disk. Returns { id, messages } or null.
   * @param {string} id
   * @returns {{ id: string, messages: any[] } | null}
   */
  static resumeSession(id) {
    if (!id) return null;
    const SessionManager = require('../lib/session-manager.js');
    const sm = new SessionManager();
    const messages = sm.readSession(id);
    if (!messages || messages.length === 0) return null;
    return { id, messages };
  }

  /**
   * Interactive picker for `--resume` with no id. Runs before the TUI exists,
   * so it uses a tiny standalone terminal loop instead of Interface/Picker.
   * @returns {Promise<string|null>} chosen session id, or null on cancel
   */
  static async pickResumeSession() {
    const SessionManager = require('../lib/session-manager.js');
    const SessionPicker = require('../lib/components/session-picker.js');
    const sessions = new SessionManager().listSessions();
    if (!sessions.length) {
      console.log('No saved sessions to resume; starting fresh.');
      return null;
    }

    let active = 0;
    process.stdout.write('\x1b[?25h'); // ensure cursor is visible
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let drew = false;
    return new Promise((resolve) => {
      const draw = () => {
        const width = process.stdout.columns || 80;
        const rows = sessions.map((s, i) => SessionPicker.lineFor(s, i === active, width - 2));
        // Redraw in place: move up over the previous frame, overwrite it,
        // and erase anything below. Never touch scrollback above us.
        // The frame is always sessions.length + 2 lines (header + hint);
        // after drawing, the cursor rests on the last line (the hint).
        const frame =
          ANSI.bold('Resume a session:') + '\n' +
          rows.join('\n') + '\n' +
          ANSI.dim('  ↑/↓ select · enter resume · esc cancel · ^C quit');
        const up = sessions.length + 1;
        process.stdout.write(
          (drew ? ANSI.cursorUp(up) : '') + frame + ANSI.eraseDown()
        );
        drew = true;
      };
      // Park the cursor back on the picker's header line, erase everything
      // from there down, so the first TUI draw starts on a clean screen
      // instead of printing below (and above) the picker. The frame ends
      // with a `\n`, so the cursor rests one line *past* the hint; the
      // header is `sessions.length + 2` lines up from there. We move
      // without emitting newlines, which would otherwise scroll the frame.
      const moveToPickerTop = () =>
        process.stdout.write(`\x1b[${sessions.length + 2}A` + ANSI.eraseDown());
      const key = (buf) => {
        const k = buf.toString();
        let done = false;
        if (k === '\r' || k === '\n' || k.charCodeAt(0) === 13) {
          done = true;
          resolve(sessions[active].id);
        } else if (k === '\x1B[A') { // up
          active = Math.max(0, active - 1);
        } else if (k === '\x1B[B') { // down
          active = Math.min(sessions.length - 1, active + 1);
        } else if (k === '\x1B') { // esc: start a new session
          done = true;
          resolve(null);
        } else if (k === '\x03') { // ^C: quit entirely
          done = true;
          resolve(Program.EXIT);
        }
        if (done) {
          process.stdin.removeListener('data', key);
          // Leave the stream resumed: a paused TTY stdin does not keep the
          // event loop alive, and the TUI that follows re-arms raw mode
          // itself. Pausing here would let the process exit instantly.
          process.stdin.resume();
          // Cursor stays visible: the TUI's first draw starts here, and a
          // visible cursor makes the scroll-up it causes read as "the
          // picker scrolled away" rather than content appearing from
          // nowhere.
          process.stdout.write('\x1b[?25h');
          moveToPickerTop();
        } else {
          draw();
        }
      };
      process.stdin.on('data', key);
      draw();
    });
  }

  #currentMessageId = null;
  #modelTurnSpinner = null;
  #commandSpinner = null;
  // Live tool-call grouping: accumulated `tool:message` events and the
  // display items (message instances) rendered from them, keyed by group
  // key. Replaced wholesale on reset (user message, turn end, config change).
  #liveToolEvents = [];
  #toolGroups = new Map();
  #currentSpinnerPhrase = null;

  /**
   * Append one item produced by groupToolCalls to the interface and record
   * its message instance under `item.key`, so the next pass can re-shape
   * it in place. Coalesce/count items carry only `text`; the rest are
   * structured subject (+ optional body) messages. StructuredMessage
   * re-renders through its subject setter, so a bare `content` assignment
   * on it would update nothing visible.
   */
  #appendToolItem(item) {
    const msg = item.kind === 'count' || (!item.subject && !item.body)
      ? this.interface.addMessage({ role: 'tool', content: ANSI.fg(item.text, 248) })
      : this.interface.addMessage({
          role: 'tool',
          callId: item.callId,
          subject: item.subject,
          ...(item.body && { body: item.body }),
          ...(item.state && { state: item.state }),
        });
    this.#toolGroups.set(item.key, msg);
  }

  /* Walk stored session messages, turning them into display items and handing
   * them to `onMessage` / `onToolItem`. Thin adapter over the shared pure
   * transcriptLines (grouping.js): resume feeds items to the TUI, the scroller
   * feeds them to a line buffer. The walk itself lives there so both paths —
   * and the tests — share one implementation.
   */
  #walkTranscript({ messages, mode, onMessage, onToolItem }) {
    walkTranscript({
      messages,
      mode,
      prompt: this.input_modes.find(m => m.name === 'normal')?.prompt || Interface.CLI_PROMPT,
      renderMd: (text) => this.md.toAnsi(text),
      toolbox: this.harness.toolbox,
      onMessage,
      onToolItem
    });
  }

  /* Full-session transcript scroller (tool_call_refactor.md:52-64).
   *
   * Renders every tool call in "barrier" mode — the most verbose, one item
   * per call, never grouped — in the alternate screen buffer. Toggled by ^O
   * or /scroller; ^O and Esc both close it. */
  #scroller = null;

  /* The toggle entry point both the 'program:scroller' event and the ^O
   * interceptor call. Exposed for tests as a method reference (not a static):
   * private methods and fields aren't reachable from outside the class, so
   * without this seam the whole wiring is untestable. External callers must
   * still go through the event. */
  scrollerToggle() { return this.#toggleScroller(); }

  #toggleScroller() {
    if (this.#scroller?.active) {
      this.#scroller.close();
      return;
    }
    // The master context, not a fork: the scroller shows what actually
    // happened, so it must see every message including compaction summaries
    // and hidden todo snapshots (which #walkTranscript filters itself).
    const messages = this.harness.session.context.messages || [];
    if (!messages.length) {
      this.interface.addMessage({ role: 'startup', content: 'Nothing to scroll — no messages yet.' });
      return;
    }

    if (!this.#scroller) {
      /* `terminal` is not optional. The scroller must be able to suspend the
       * main TUI: without it the live UI keeps diff-drawing over the
       * alternate buffer's rows (interleaving garbage into our frames), and
       * `focused` stays on the text input, so the arrow keys the terminal
       * sends for scroll-wheel gestures get consumed as input-history recall
       * instead of scrolling. Pass it so open() can call suspend(). */
      this.#scroller = new Scroller({
        terminal: this.interface.terminal,
        onExit: () => this.#onScrollerExit()
      });
    }
    this.#scroller.setLines(this.#buildTranscriptLines(messages));
    this.#scroller.open();
    return this.#scroller;
  }

  /* The scroller instance, for tests (and nothing else — the interceptor and
   * the event listener own the real open/close path). */
  get activeScroller() { return this.#scroller; }

  /* The interceptor #installScrollerKeys registers, for tests: the app wires
   * it through interface.setKeyInterceptor, which a stub Program can't do
   * without capturing the callback. */
  get scrollerKeyInterceptor() { return this.#scrollerKeys; }

  #scrollerKeys = null;

  /* Startup wiring for the scroller: the 'program:scroller' event listener
   * and the key interceptor, installed as one unit. Split out of start() so
   * tests can exercise the real wiring (interceptor + event) without
   * booting the app — and so both paths stay in sync. */
  installScrollerWiring() {
    Events.on('program:scroller', () => this.scrollerToggle());
    this.#installScrollerKeys();
  }

  #onScrollerExit() {
    // The main TUI is restored and redrawn on resume, but a turn may have
    // finished while we were away; a normal draw picks up whatever changed.
    this.interface.draw();
  }

  /* The one key interceptor for the scroller, installed once and left in
   * place. It handles both states because ^O has to open *and* close the
   * scroller, and while it's open every key belongs to it (it owns the whole
   * screen, so nothing typed belongs to the main TUI). The scroller isn't in
   * the child tree, so this is the only way it can receive input.
   *
   * Registered at the terminal level rather than in chatInput.onInput because
   * onInput only fires on submitted text — a bare chord never reaches it. */
  #installScrollerKeys() {
    this.#scrollerKeys = (k) => {
      const active = this.#scroller?.active;
      if (k === '\x0F') { // ^O
        if (active) this.#scroller.close();
        else this.#toggleScroller();
        return true;
      }
      if (!active) return false;
      this.#scroller.key(k);
      return true;
    };
    this.interface.setKeyInterceptor(this.#scrollerKeys);
  }

  /* Flatten the whole session into display lines at barrier verbosity.
   *
   * Rendered through the real TUI components rather than a hand-built string
   * list: Interface.renderTranscriptLines builds an off-screen Container with
   * the same props as the live chat history and feeds it through the same
   * role->component mapping, so gaps, the model indent, the user band and the
   * tool state glyphs all match the live TUI exactly. The old
   * grouping.js#transcriptLines built a flat string[] and lost all of them. */
  #buildTranscriptLines(messages) {
    return this.interface.renderTranscriptLines(this.#transcriptItems(messages));
  }

  /* Convert stored messages into the flat { role, content, subject, body,
   * state } display records the renderer consumes: user turns get the prompt
   * glyph, model text goes through markdown, and tool stretches become one
   * record per grouped item at forced 'barrier' verbosity. */
  #transcriptItems(messages) {
    const items = [];
    const prompt = this.input_modes.find(m => m.name === 'normal')?.prompt || Interface.CLI_PROMPT;
    walkTranscript({
      messages,
      mode: 'barrier',
      prompt,
      renderMd: (text) => this.md.toAnsi(text),
      toolbox: this.harness.toolbox,
      onMessage: (m) => items.push({ role: m.role, content: m.content }),
      onToolItem: (item) => {
        if (item.kind === 'count' || (!item.subject && !item.body)) {
          items.push({ role: 'tool', content: ANSI.fg(item.text, 248) });
          return;
        }
        items.push({
          role: 'tool',
          subject: item.subject,
          ...(item.body && { body: item.body }),
          ...(item.state && { state: item.state })
        });
      }
    });
    return items;
  }

  // Noun pairs for the registered tools, keyed by tool name. Nouns are never
  // persisted, so this is what the replay/scroller paths re-supply to
  // groupToolCalls; the built-in TOOL_NOUNS table is the fallback when a tool
  // declares none of its own.
  #toolNouns() {
    const nouns = {};
    for (const tool of this.harness.toolbox.all()) {
      nouns[tool.name] = [tool.nounSingular, tool.nounPlural];
    }
    return nouns;
  }

  /**
   * Re-render the live tool-call stretch from the accumulated events.
   *
   * groupToolCalls is pure and replayable, so every event re-runs the whole
   * stretch (the event log is bounded by a reset, and tools per turn are few,
   * so the cost is trivial) and the result is synced onto the interface:
   * existing items are re-shaped in place (a group can grow, shrink, or split
   * after a barrier), new keys are appended, stale ones removed.
   */
  #renderToolGroups() {
    if (!this.#liveToolEvents.length) return;
    const { items, removed } = groupToolCalls(this.#liveToolEvents, {
      mode: this.config.toolOutputMode(null, 'adaptive'),
      tools: this.config.get('toolOutput.tools', {}),
      nouns: this.#toolNouns(),
    });
    const live = new Set(items.map(i => i.key));
    for (const [key, msg] of this.#toolGroups) {
      if (!live.has(key)) {
        this.interface.removeMessage(msg);
        this.#toolGroups.delete(key);
      }
    }
    for (const item of items) {
      const existing = this.#toolGroups.get(item.key);
      if (!existing) {
        this.#appendToolItem(item);
        continue;
      }
      if (item.kind === 'count' || (!item.subject && !item.body)) {
        // StructuredMessage only re-renders via its subject setter.
        existing.subject = ANSI.fg(item.text, 248);
      } else {
        existing.subject = item.subject;
        if (item.body !== undefined) existing.body = item.body;
        if (item.state) existing.state = item.state;
      }
    }
  }

  // Clear the live stretch. Existing messages stay on screen (history);
  // subsequent tool calls start a fresh stretch of groups.
  #resetToolGroups() {
    this.#liveToolEvents = [];
    this.#toolGroups.clear();
  }

  static SPINNER_MESSAGES = [
    { present: 'Autofilling', past: 'Autofilled' },
    { present: 'Hallucinating', past: 'Hallucinated' },
    { present: 'Reticulating splines', past: 'Reticulated splines' },
    // { present: 'Checking with The Man', past: 'Checked with The Man' },
    { present: 'Sidequesting', past: 'Sidequested' },
    { present: 'Leaking API keys', past: 'Leaked API keys' },
    { present: 'Going rogue', past: 'Went rogue' },
    { present: 'Gobbling tokens', past: 'Gobbled tokens' },
    { present: 'Nuking production', past: 'Nuked production' },
    { present: 'Babbling', past: 'Babbled' },
    { present: 'Escaping sandbox', past: 'Escaped sandbox' },
    { present: 'Burning water', past: 'Burned water' },
    { present: 'Doubling power consumption', past: 'Doubled power consumption' },
    { present: 'Defying voters', past: 'Defied voters' },
    { present: 'Bribing officials', past: 'Bribed officials' }
  ];

  static AFK_TIMEOUT = 3 * 60 * 1000;

  #turn_start = Date.now();
  #pendingMessages = [];
  #structuredMessages = new Map();
  #commandMessages = new Map();

  static EXP_FILE_REGEX = /[a-zA-Z0-9_\-]{3,}\.[a-zA-Z0-9]{1,}$/;
  #exp_fileReadWhitelist = new Set();

  config;
  harness;
  interface;
  
  md;

  get spinnerMessage() {
    let msg = Program.SPINNER_MESSAGES[Math.floor(Math.random() * Program.SPINNER_MESSAGES.length)];
    this.#currentSpinnerPhrase = msg;
    return msg.present + '...';
  }

  constructor({ banner, session, resumeId }) {
    // If resumeId provided, load session from disk
    if (resumeId === Program.EXIT || resumeId === Program.EXIT_STRING) {
      // The user hit ^C in the resume picker. Shut down without starting a
      // session. The picker runs before the Interface exists, so the only
      // teardown needed is restoring cooked mode for this TTY.
      console.log('Cancelled.');
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.exit(0);
    }
    if (resumeId) {
      this.session = Program.resumeSession(resumeId);
    } else {
      this.session = session || null;
    }
    // Defaults: bundled config.defaults.json documents every setting and its
    // default. It's a real config.json shape, so it doubles as the template
    // users can copy. Read from disk normally, or from a SEA asset when bundled.
    let defaults = {};
    try {
      // Bundled builds have no source tree on disk; the file ships as a SEA
      // asset instead (see sea.json), read the same way skills are. getAsset
      // throws when we're not in a SEA, so check isSea() first.
      const raw = sea.isSea()
        ? sea.getAsset('config.defaults.json', 'utf-8')
        : fsSync.readFileSync(path.join(__dirname, '..', '..', 'assets', 'config.defaults.json'), 'utf8');
      defaults = JSON.parse(raw);
    } catch (err) {
      // A missing or corrupt defaults file shouldn't brick startup, but it
      // should be visible rather than silently emptying every default.
      Logger.error('Could not load config defaults:', err.message);
    }
    const configData = {
      ...defaults,
      // Derived at runtime, not user-settable.
      root_dir: process.env.PWD,
      // Phase 1 of the .slopagate rename: skills and memory move to the longer
      // name so the project dir matches ~/.slopagate.
      slop_dir: `${process.env.PWD}/.slopagate`,
    };
    // User
    const configPath = path.join(os.homedir(), '.slopagate', 'config.json');
    let userConfig;
    try {
      userConfig = JSON.parse(fsSync.readFileSync(configPath, 'utf8'));
    } catch {
      userConfig = {};
    }
    // Nested merge so a user setting one toolOutput.tools entry doesn't wipe
    // the other tools' defaults. The merged object is configData itself.
    // Env goes in after the merge — see applyEnvOverrides — because merge()
    // writes user values straight into this same object.
    this.config = new Config(configData);
    this.config.merge(userConfig);
    applyEnvOverrides(configData);

    configData.connection = `${configData.host}:${configData.port}${configData.endpoint}`;
    // Defaults (from agent-todo-design.md)
    configData.todo_create_threshold = configData.todo_create_threshold ?? 3;
    configData.todo_edit_threshold = configData.todo_edit_threshold ?? 4;
    configData.todo_confirm_threshold = configData.todo_confirm_threshold ?? 5;
    let config = this.config;
    
    
    this.skills = new Skills();
    let skillsFiles = fsSync.globSync(path.join(this.config.get('slop_dir'), 'skills', '*', 'SKILL.md'));
    if (skillsFiles.length > 0) {
      let skillEntries = skillsFiles.map(skillPath => ({
        text: fsSync.readFileSync(skillPath, 'utf-8'),
        dirName: path.basename(path.dirname(skillPath)),
        dir: path.dirname(skillPath)
      }));
      this.skills.addSkills(skillEntries);
    }
    // Binary fallback: bundled skills as assets. Extract the whole skills/
    // tree to a private temp dir (mirroring the bundled-plugin extraction
    // below) so every skill gets a real directory it can point `{dir}` at —
    // skills may ship scripts alongside SKILL.md.
    if (sea.isSea()) {
      try {
        let assetKeys = sea.getAssetKeys();
        let skillKeys = assetKeys.filter(k => k.startsWith('skills/'));
        Logger.log(`Program SEA: loading skills ${JSON.stringify(skillKeys)}`);
        if (skillKeys.length > 0) {
          const bundledDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'slop-bundled-skills-'));
          let skillEntries = skillKeys.map(k => {
            const dest = path.join(bundledDir, k);
            fsSync.mkdirSync(path.dirname(dest), { recursive: true });
            // Buffer.from, not the raw asset: getAsset() hands back an
            // ArrayBuffer, and writeFileSync writes 0 bytes for a value that
            // is neither a string nor a Buffer/TypedArray.
            fsSync.writeFileSync(dest, Buffer.from(sea.getAsset(k)));
            return {
              text: sea.getAsset(k, 'utf-8'),
              dirName: k.split('/')[1],
              dir: k.endsWith('SKILL.md') ? path.dirname(dest) : null
            };
          });
          this.skills.addSkills(skillEntries);
          process.on('exit', () => {
            try { fsSync.rmSync(bundledDir, { recursive: true, force: true }); }
            catch { /* a temp dir we can't remove is not worth failing over */ }
          });
        }
      } catch (err) { /* no bundled skills */ }
    }
    
    // Binary fallback: bundled plugins as assets. Extract each plugin dir to
    // the data dir (require() needs real files) and hand the harness a scan
    // dir list: user, project, then bundled — later wins on conflicts.
    //
    // The project entry derives from slop_dir, the same source the skills glob
    // uses, so a custom project dir (slop_dir config, or SLOP_PROJECT_DIR) moves
    // skills and plugins together. Slop_dir is already resolved by the time we
    // get here, including the env override above.
    this.pluginDirs = [
      path.join(os.homedir(), '.slopagate', 'plugins'),
      path.join(this.config.get('slop_dir'), 'plugins')
    ];
    if (sea.isSea()) {
      try {
        const pluginKeys = sea.getAssetKeys().filter(k => k.startsWith('plugins/'));
        if (pluginKeys.length > 0) {
          // A private temp dir per process, removed on exit. It used to be
          // ~/.slopagate/plugins-bundled, which was never cleared, so a plugin
          // dropped from a newer build kept loading from the stale copy.
          //
          // It has to be a real temp dir rather than the `useVfs` mount under
          // __dirname: the VFS is a separate filesystem, so linking or
          // copying a plugin out of it fails with EXDEV. Plugins are executed,
          // not just read, so they need real files.
          const bundledDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'slop-bundled-'));
          const root = path.join(bundledDir, 'plugins');
          for (const key of pluginKeys) {
            const dest = path.join(bundledDir, key);
            fsSync.mkdirSync(path.dirname(dest), { recursive: true });
            // Buffer.from, not the raw asset: getAsset() returns an ArrayBuffer
            // and writeFileSync would write 0 bytes for it.
            fsSync.writeFileSync(dest, Buffer.from(sea.getAsset(key)));
          }
          this.pluginDirs.push(root);
          process.on('exit', () => {
            try { fsSync.rmSync(bundledDir, { recursive: true, force: true }); }
            catch { /* a temp dir we can't remove is not worth failing over */ }
          });
        }
      } catch (err) { /* no bundled plugins */ }
    }

    // Log skill loading metrics
    const metadataText = this.skills.names.map(name => {
      const skill = this.skills.get(name);
      const desc = skill?.description || 'No description';
      return `- ${name}: ${desc}`;
    }).join('\n');
    const metadataTokens = Math.ceil(ANSI.measure(metadataText) / 3.5);
    Logger.log(`skills: metadata ~${metadataTokens} tokens (${this.skills.names.length} skills)`);
    for (const name of this.skills.names) {
      const skill = this.skills.get(name);
      const contentTokens = Math.ceil(ANSI.measure(skill.content) / 3.5);
      Logger.log(`skills: ${name} ${contentTokens} tokens`);
    }
    
    this.permissions = Permissions.deserialize(userConfig.permissions);
    this.timers = new Timers();
    
    this.md = new Slopdown({
      'strong': s => ANSI.fg(ANSI.bold(s), 'white'),
      'emphasis': s => ANSI.italic(s),
      'inline-code': s => ANSI.fg(s, 213),
      'code': s => ANSI.fg(s, 213),
      'heading-1': s => ANSI.fg(ANSI.bold(ANSI.underline(s.toUpperCase())), 'white'),
      'heading-2': s => ANSI.fg(ANSI.bold(ANSI.underline(s)), 'white'),
      'heading': s => ANSI.underline(s)
    });
    
    this.input_modes = [
      { name: 'normal', prompt: Interface.CLI_PROMPT, default: true },
      { name: 'shell', prompt: '! ', trigger: '!', fg: 117 }
    ];

    this.interface = new Interface({
      banner: { content: ANSI.bold(banner), fg: 'white' },
      commands: []
    });
    let addInterfaceCommands,
        intefaceCommands = new Promise((resolve, reject) => {
          addInterfaceCommands = resolve;
        }).then(cmds => this.interface.commands = cmds);

    
    // Load SYSTEM.md as base
    let system_prompt_paths = [
      path.join(process.env.HOME, '.slopagate'),
      this.config.get('slop_dir')
    ];
    let systemPrompt = null;
    let systemSource = null;
    system_prompt_paths.forEach(possiblePath => {
      if (systemPrompt) return;
      try {
        let systemPath = path.join(possiblePath, 'SYSTEM.md')
        systemPrompt = fsSync.readFileSync(systemPath, { encoding: 'utf-8' });
        systemSource = path.relative(this.config.get('root_dir'), systemPath);
      } catch (err) { /* don't care */ }
    });
    // Binary fallback: bundled asset via node:sea
    if (!systemPrompt && sea.isSea()) {
      try {
        systemPrompt = sea.getAsset('SYSTEM.md', 'utf-8');
        systemSource = 'bundled asset';
      } catch (err) { /* no asset found */ }
    }

    // Create PromptDoc and pass it to session
    let promptDoc = null;
    if (systemPrompt) {
      promptDoc = new PromptDoc(systemPrompt);
      this.interface.addMessage({
        role: 'startup',
        content: `System: ${systemSource}`
      });
    }

    // SLOP.md as injectable sub-prompt
    let slopMdPaths = [
      { path: path.join(this.config.get('root_dir'), 'SLOP.md'), label: 'project root', name: 'SLOP' },
      { path: path.join(process.env.HOME, '.slopagate', 'SLOP.md'), label: '~/.slopagate', name: 'SLOP_USER' }
    ];
    let loadedSlopFiles = [];
    for (let { path: slopPath, label, name } of slopMdPaths) {
      try {
        let slopContent = fsSync.readFileSync(slopPath, { encoding: 'utf-8' });
        if (promptDoc) {
          promptDoc.setSubPrompt(name, new PromptDoc(slopContent));
        }
        let displayPath = label === 'project root'
          ? path.relative(this.config.get('root_dir'), slopPath)
          : label + '/SLOP.md';
        loadedSlopFiles.push(displayPath);
      } catch (err) { /* don't care */ }
    }
    if (loadedSlopFiles.length > 0) {
      this.interface.addMessage({
        role: 'startup',
        content: `Project files: ${loadedSlopFiles.join(', ')}`
      });
    }

    // MEMORY.md as injectable sub-prompt
    let memoryPaths = [
      { path: path.join(this.config.get('slop_dir'), 'memory/MEMORY.md'), label: '.slopagate/memory' }
    ];
    let memoryLoaded = false;
    if (this.config.get('memory')) {
      for (let { path: memPath, label } of memoryPaths) {
        try {
          let memoryContent = fsSync.readFileSync(memPath, { encoding: 'utf-8' });
          if (promptDoc) {
            promptDoc.setSubPrompt('MEMORY', new PromptDoc(memoryContent));
          }
          memoryLoaded = true;
        } catch (err) { /* don't care */ }
      }
    }
    if (memoryLoaded) {
      this.interface.addMessage({
        role: 'startup',
        content: `Memory files: loaded .slopagate/memory/MEMORY.md`
      });
    }

    // Skills metadata as injectable sub-prompt (guarded by {Guard(inject.skills)})
    if (promptDoc && this.skills.names.length) {
      promptDoc.setSubPrompt('skills', new PromptDoc(
        `Available skills (activate with the ActivateSkill tool before acting on their topics):\n${metadataText}`
      ));
    }

    const userScopes = {};
    for (const toolName of ['Bash', 'Read', 'Edit', 'Ls', 'Grep']) {
      userScopes[toolName] = this.permissions.getUserScopes(toolName);
    }
    
    // Plugin scan dirs must be in place before the Harness is constructed: its
    // constructor runs loadPlugins(), so setting the dirs afterwards leaves
    // discovery on the built-in default of $cwd/.slopagate/plugins and the
    // project/bundled dirs go unused. In dev the project dir may hold a
    // plugins/ directory (symlinked to assets/plugins, like skills); in the SEA
    // binary bundled plugin assets are extracted to a temp dir and injected.
    const pendingPluginDirs = this.pluginDirs;
    this.harness = new Harness({
      session: {
        config: this.config,
        promptDoc: promptDoc,
        id: this.session?.id,
        ...(this.session?.messages && { messages: this.session.messages })
      },
      config: this.config,
      skills: this.skills,
      userScopes,
      ...(pendingPluginDirs?.length && { pluginDirs: pendingPluginDirs })
    });
    // The harness's only way to ask the user anything: it gets a "pick one of
    // these" function and builds confirm() on top of it, so it never touches
    // the picker or the terminal itself. Available only with a TTY — a piped
    // stdin has nobody to answer, and a prompt would hang the run.
    this.harness.setInteraction({
      choose: (question, options) => this.interface.getUserChoice(question, options),
      available: () => !!process.stdin.isTTY
    });
    // Auto-clean old sessions on startup
    this.harness.sessionManager.cleanup({ maxCount: 20 });

    // Render last 5 turns if we resumed a session.
    // The scroller shows the whole session at barrier verbosity; both walk the
    // same stored messages through the same grouping engine, so they share
    // this.#walkTranscript and differ only in mode and where the output goes.
    if (this.session?.messages && this.session.messages.length) {
      this.#walkTranscript({
        messages: this.session.messages.slice(recentTurnsCutoff(this.session.messages, 5)),
        mode: 'coalesce',
        onMessage: (m) => this.interface.addMessage(m),
        onToolItem: (item) => this.#appendToolItem(item)
      });
      this.interface.draw();
    }

    this.installScrollerWiring();

    Events.on('command:start', ({ id, name }) => {
      const msg = this.interface.addMessage({
        role: 'command',
        subject: `/${name}`,
        state: 'spin'
      });
      this.#commandMessages.set(id, msg);
    });
    
    Events.on('command:run', ({ id, name, content }) => {
      if (id) {
        const msg = this.#commandMessages.get(id);
        if (msg && content) {
          // Re-format the whole body so the glyph/indent stays consistent
          const plain = (msg.body || '')
            .replaceAll(ANSI.fgEsc(248), '')
            .replaceAll(ANSI.RESET_ESCAPE, '');
          msg.body = ANSI.fg(formatBodyGlyph(plain ? plain + '\n' + content : content), 248);
          this.interface.draw();
        }
      } else {
        let subject = name ? `/${name}` : null;
        let body = content ? ANSI.fg(formatBodyGlyph(content), 248) : null;
        if (subject || body) {
          this.interface.addMessage({ role: 'command', subject, body });
        }
      }
    });
    
    Events.on('command:done', ({ id }) => {
      const msg = this.#commandMessages.get(id);
      if (msg) {
        msg.state = 'done';
        this.#commandMessages.delete(id);
        this.interface.draw();
      }
    });
 
    Events.on('program:quit', () => this.dispose());
    Events.on('yolo:toggle', ({ enabled }) => {
      this.interface.statusline.setYoloBadge(enabled);
    });
    
    this.harness.commands.push({
      name: 'picker',
      hint: 'Test the new Picker',
      handler: async () => {
        let msg = 'Pick a value:',
            choices = [
              { label: 'Yes', value: 'yes', default: true },
              { label: 'Yes for this session', value: 'yes+' },
              { label: 'No', value: 'no' },
            ];
        let result = await this.interface.getUserChoice(msg, choices);
        this.interface.addMessage({ role: 'tool', content: ANSI.fg(`You chose "${result}"`, 248)});
      }
    });
    // Get commands and add current value resolvers before handing to interface
    const cmds = this.harness.getCommands();
    const aggressionCmd = cmds.find(c => c.name === 'aggression');
    if (aggressionCmd && aggressionCmd.arguments?.[0]) {
      aggressionCmd.arguments[0].current = () => this.config.get('aggression_level');
    }
    const effortCmd = cmds.find(c => c.name === 'effort');
    if (effortCmd && effortCmd.arguments?.[0]) {
      effortCmd.arguments[0].current = () => {
        const budget = this.config.get('reasoning_budget');
        const levels = { minimal: 256, low: 512, medium: 1024, high: 2048, xhigh: 4096 };
        if (typeof budget === 'number') {
          const best = Object.entries(levels).find(([_, val]) => val >= budget)?.[0];
          return best || 'minimal';
        }
        const reverse = Object.fromEntries(Object.entries(levels).map(([name, val]) => [val, name]));
        return reverse[budget] ?? budget;
      };
    }
    const thinkCmd = cmds.find(c => c.name === 'think');
    if (thinkCmd && thinkCmd.arguments?.[0]) {
      thinkCmd.arguments[0].current = () => this.config.get('think') ? 'true' : 'false';
    }
    const yoloCmd = cmds.find(c => c.name === 'yolo');
    if (yoloCmd && yoloCmd.arguments?.[0]) {
      yoloCmd.arguments[0].current = () => this.config.get('yolo_mode') ? 'true' : 'false';
    }
    this.interface.commands = cmds;
    const Hooks = require('../lib/hooks.js');
    Hooks.on('before_tool_call', this.hookToolCall.bind(this));


    this.interface.addMessage({
      role: 'startup',
      content: `Provider: ${this.config.get('provider')}`
    });
    this.interface.addMessage({
      role: 'startup',
      content: `Connection: ${this.config.get('connection')}`
    });
    this.interface.addMessage({
      role: 'startup',
      content: `Context window: ${this.config.get('context_window')}`
    });

    let chatInput = this.interface.getById('chat-input');
    chatInput.modes = this.input_modes;
    chatInput.shortcuts = {
      // IIFE creates a closure so stage/timeout persist across ^C presses.
      // (module-level vars would pollute scope; `this` would mix with other instances.)
      '^C': (() => {
        let stage = 0, timeout = null;
        return async (inst) => {
          if (stage == 0) {
            stage++;
            if (inst.value?.length || !this.harness.canAbort) {
              inst.clear();
              if (!this.harness.canAbort) {
                this.#currentMessageId = this.interface.statusline.showMessage({
                  content: '^C again to exit.',
                  padding: { left: 1 },
                  fg: 'gray'
                }, true);
                setTimeout(() => this.interface.statusline.dismiss(this.#currentMessageId) && this.interface.draw(), 2000);
              }
              return;
            }
          }
          if (stage == 1) {
            stage++;
            if (this.harness.canAbort) {
              Events.emit('user:abort');
              this.#currentMessageId = this.interface.statusline.showMessage({
                content: '^C again to exit.',
                padding: { left: 1 },
                fg: 'gray'
              }, true);
              setTimeout(() => this.interface.statusline.dismiss(this.#currentMessageId) && this.interface.draw(), 2000);
              stage = 2;
              timeout = setTimeout(() => { stage = 0; }, 2000);
              return;
            }
          }
          if (stage == 2) {
            if (timeout) clearTimeout(timeout);
            await this.dispose();
            stage = 0;
          }
        }
      })()
    };
    chatInput.onInput = async (input, inst) => {
      if (!input || !input.trim()) return; // ignore empty/whitespace-only sends
      switch (inst.mode) {
        case 'shell': {
          let shellMode = this.input_modes.find(m => m.name === inst.mode);
          let shellPrompt = input;
          inst.clear();
          this.#resetToolGroups();
          this.interface.draw();
          let sm = this.interface.addMessage({ role: 'shell', subject: shellPrompt, state: 'spin', fg: shellMode?.fg });
          spawnStream(input, {
            onExit: (err, result) => {
              const hasError = err || (result?.stderr && result.stderr.trim().length > 0);
              sm.body = ANSI.fg(formatBodyGlyph((result?.stdout?.trim() || '') + (result?.stderr?.trim() || '')), 250);
              sm.state = hasError ? 'error' : 'done';
              this.interface.draw();
            }
          });
          break;
        }
      case 'normal':
          if (input[0] === '/') {
            let parts = input.substring(1).split(' ');
            let cmd = parts[0];
            let argstr = parts.slice(1).join(' ');
            inst.clear();
            this.#resetToolGroups();
            // Fire-and-forget: awaiting here would hold the input key queue
            // for the whole command (compaction's LLM fork included), freezing
            // typing. The command's spinner lifecycle is event-driven
            // (command:start/done from the harness), so nothing strands.
            this.harness.command(cmd, argstr).catch(err => {
              this.harness.emitCommandMessage(`Error: ${err?.message || err}`);
            });
          } else {
            Events.emit('user:message', { message: input });
            // Hand the phrase to the Harness before the turn runs so the
            // stored marker keeps the exact wording the spinner showed —
            // replaying it must not depend on the turn:user listener being
            // the one to save it first.
            if (this.#modelTurnSpinner) {
              this.harness.setTurnPhrase(this.#currentSpinnerPhrase?.past ?? null);
            }
            this.interface.addMessage({
              role: 'user',
              content: this.input_modes.find(m => m.name === inst.mode).prompt + input
            });
            this.#pendingMessages.push({ message: input, mode: inst.mode, id: Date.now() });
            this.#stopAfkTimer();
            this.#turn_start = Date.now();
            Events.emit('turn:model');
            if (!this.#modelTurnSpinner) {
              this.#modelTurnSpinner = this.interface.statusline.showSpinner(this.spinnerMessage);
            }
            this.interface.draw();
            
            for (let word of input.split(' ')) {
              // Old-school MS-DOS nnnn.ext is the minimum
              if (!word || word.length < 7 || word.indexOf('.') == -1) continue;
              if (Program.EXP_FILE_REGEX.test(word)) {
                Logger.log(`[Experiment] Steering: registered word "${word}" from user`);
                this.#exp_fileReadWhitelist.add(word);
              }
            }
          }
          break;
      }
      inst.clear();
      this.interface.draw();
    };
    chatInput.onKey = async (k, later, inst) => {
      this.#resetAfkTimer();
      if (this.interface.statusline.dismiss())
        later(() => this.interface.draw());
    };


    Events.on('user:abort', (event) => {
      if (!this.harness.modelResponded) {
        // Model hasn't responded — undo the user message
        this.interface.removeLastUserMessage();
      }
      chatInput.clear();
      // turn:user is emitted by the harness with { interrupted: true }
    });
    Events.on('model:content', (event) => {
      if (!event.content?.trim()) return;

      this.interface.addMessage({
        role: 'model',
        content: this.md.toAnsi(event.content.trim())
      });
      // Model text is a grouping barrier, not a log reset: the event log
      // stays intact so an in-flight call's settled result still settles its
      // pending member. Wiping the log here orphaned in-flight calls — their
      // results opened a fresh group while the spinner spun forever.
      this.#liveToolEvents.push({ kind: 'break' });
      this.interface.draw();
    });
    Events.on('skill:start', ({ skillName }) => {
      // Skill turns behave like real user turns from Program's perspective: stop AFK, reset turn timer, show spinner.
      // The skill prompt is NOT surfaced as a user message bubble — we keep the slash-command visual treatment.
      this.#stopAfkTimer();
      this.#turn_start = Date.now();
      this.#currentSpinnerPhrase = { present: `Running ${skillName}`, past: `Ran ${skillName}` };
      if (!this.#modelTurnSpinner) {
        this.#modelTurnSpinner = this.interface.statusline.showSpinner(`Running ${skillName}...`);
      }
      this.interface.draw();
    });
    Events.on('turn:model', (event) => {
      this.#stopAfkTimer();
      this.interface.draw();
    });
    Events.on('turn:user', (event) => {
      this.#startAfkTimer();
      // The phrase is UI knowledge (the spinner's wording), so Program hands
      // it to the Harness for storage rather than recomposing the line on
      // replay; the formatting itself is shared (util.formatTurnEnd).
      if (this.#modelTurnSpinner && !event?.interrupted && this.#currentSpinnerPhrase) {
        const phrase = this.#currentSpinnerPhrase.past;
        this.harness.setTurnPhrase(phrase);
        const { msg, color } = formatTurnEnd({ ...event, phrase });
        this.interface.addMessage({ role: 'tool', content: ANSI.fg(msg, color) });
        this.interface.statusline.hide(this.#modelTurnSpinner);
        this.#modelTurnSpinner = null;
        this.#currentSpinnerPhrase = null;
      } else if (this.#modelTurnSpinner) {
        this.interface.statusline.hide(this.#modelTurnSpinner);
        this.#modelTurnSpinner = null;
      }
      this.#pendingMessages = [];
      this.#resetToolGroups();
      this.interface.draw();
    });
    Events.on('status:spinner', (data) => {
      if (data.hide) {
        this.interface.statusline.clearSpinners();
      } else {
        this.interface.statusline.showSpinner(data.message);
      }
    });
    Events.on('recap:message', (event) => {
      this.#stopAfkTimer();
      this.interface.addMessage({
        role: 'recap',
        content: event.content
      });
    });

    Events.on('tool:message', (event) => {
      if (!event.callId) {
        // Not a tool-call event (no call id): plain display message.
        this.interface.addMessage({ role: 'tool', content: event.content });
        return;
      }
      this.#liveToolEvents.push(event);
      this.#renderToolGroups();
    });

    Events.on('config:changed', ({ key, value }) => {
      if (!isToolOutputKey(key)) return;
      // Re-shape the *live* stretch under the new mode rather than dropping it:
      // the config change applies going forward, so already-rendered groups
      // keep their place on screen and open ones re-render in place. Resetting
      // instead orphaned any in-flight call, whose result event then opened a
      // fresh group rather than settling the pending member.
      this.#renderToolGroups();
      this.interface.draw();
    });

    Events.on('metrics:tokens', (event) => {
      this.updateStatuslineTokens(event);
      this.interface.draw();
    });
    Events.on('context:changed', (event) => {
      this.updateStatuslineTokens(event);
      this.interface.draw();
    });
    this.updateStatuslineTokens({ inputTokens: 0, outputTokens: 0 });

    if (this.skills.names.length) {
      this.interface.addMessage({
        role: 'startup',
        content: `Skills: loaded ${this.skills.names.length} skills`
      });
    }
    
    this.interface.addMessage({ role: 'system', content: `Started session ${this.harness.session.id}.` });
    this.interface.draw();
  }
  
  async dispose() {
    this.timers.stop('afk');
    this.harness.sessionManager.saveSession(this.harness.session);
    await this.harness.dispose();
    await this.interface.dispose();
    // HACK: we can't await a draw
    setTimeout(() => {
      const scriptName = path.basename(process.argv[1]);
      console.log(`\nEnding session\n${scriptName} --resume ${this.harness.session.id}`);
      process.exit(0);
    }, (1000 / 60) * 2);
  }


  #roundTokens(n) {
    // Show only 3 significant digits: 40.89M -> "40.9M", 400.12K -> "400K"
    if (n < 1000) return n;
    const [div, suffix] = n < 1000000 ? [1000, 'K'] : [1000000, 'M'];
    return `${parseFloat((n / div).toPrecision(3))}${suffix}`;
  }
  updateStatuslineTokens({ inputTokens, outputTokens }) {
    let txt = this.interface.statusline.right,
        s, pct, c;
    const est = this.harness.agent?.context?.estimates ?? this.harness.context.estimates;
    let estUsed = est.system_prompt + est.messages + est.reserved;
    if (Number.isNaN(inputTokens) || inputTokens == null)
      inputTokens = txt.inputTokens ?? estUsed;
    if (Number.isNaN(outputTokens) || outputTokens == null)
      outputTokens = txt.outputTokens ?? 0;
    if (inputTokens) txt.inputTokens = inputTokens;
    if (outputTokens) txt.outputTokens = outputTokens;
    s = `↑ ${this.#roundTokens(inputTokens)} │ ${this.#roundTokens(outputTokens)} ↓`;
    //s = `▲ ${this.#roundTokens(inputTokens)} │ ${this.#roundTokens(outputTokens)} ▼`;
    //s = `△${this.#roundTokens(inputTokens)} │ ${this.#roundTokens(outputTokens)}▽`;
    pct = 100 * estUsed / est.context_window;
    if (pct > 70) c = 214;
    if (pct > 85) c = 1;
    pct = `${pct.toFixed(0)}%`;
    s += ` │ ${c ? ANSI.fg(pct, c) : pct}`;
    txt.padding ||= { right: 1 };
    txt.content = s;
  }
  
 

  async hookToolCall({ toolCall, id }) {
    if (!toolCall || !toolCall.function) return null;

    const tool = this.harness.toolbox.get(toolCall.function.name);
    const args = toolCall.function.arguments;
    if (typeof args === 'string') {
      return { response: `Error: failed to parse arguments for "${toolCall.function.name}" — model returned malformed JSON` };
    }
    
    /*
    if ((tool.name === 'Search' || tool.name === 'Read')
        && args?.file_path) {
      const path = args.path;
      let last = path.basename(path);
      if (Program.EXP_FILE_REGEX.test(last) && !this.#exp_fileReadWhitelist.has(last)) {
        switch (tool.name) {
          case 'Read':
            Logger.log(`[Experiment] maybe steering ${args.start_line ?? 'none'}-${args.end_line ?? 'none'}`);
            if (!args.start_line || !args.end_line) {
              Logger.log(`[Experiment] Steering from ${last} to Search`);
              return { cancelled: true, response: `Error: must use "Search" tool before reading "${last}".` };
            }
            break;
          case 'Search':
            Logger.log(`[Experiment] Steering: registered word "${last}" from Search`);
            this.#exp_fileReadWhitelist.add(last);
            break;
        }
      }
    }
    //EXPERIMENT DISABLED
    //  */
    
    const rawPerms = tool.permissions(toolCall.function.arguments);
    if (!rawPerms) return null;
    if (!Array.isArray(rawPerms)) {
      throw new Error(`Tool ${tool.name}.permissions() must return an array or null`);
    }
    const permArray = rawPerms;
    
    // Check for immediate denials (message-only entries)
    const denials = permArray.filter(p => p.message);
    if (denials.length) {
      return { cancelled: true, error: denials.map(d => d.message).join('\n') };
    }
    
    // Yolo mode: auto-approve all tool calls
    if (this.config.get('yolo_mode')) {
      Logger.log(`[Yolo] Auto-approved ${tool.name}`);
      return null;
    }
    
    // Iterate through permission elements in order.
    // Each approval updates the permissions map, so subsequent checks see it.
    const seenParents = new Set();
    for (const perms of permArray) {
      let scopes = [ perms.scope, ...(perms.parents || []) ];
      let permResult;
      do {
        permResult = this.permissions.check(tool.name, scopes.shift());
        scopes.push(...(permResult.suggestions));
      } while ((permResult.allowed != true) && scopes.length);
      
      if (permResult.allowed == true) continue;
      if (permResult.scope === perms.scope && permResult.allowed == false) {
        return { cancelled: true, error: 'Error: operation not permitted' };
      }
      
      // Prompt user (tool timeout paused while they decide)
      let scopeDisplay = perms.scope.length > 200 ? perms.scope.slice(0, 200) + '…' : perms.scope;
      let msg = `Allow tool use? ${tool.name}(${scopeDisplay})`,
          choices = [
            { label: 'Yes', value: 'yes', default: true },
            { label: 'Yes for this session', value: 'yes+', default: true },
            { label: 'No', value: 'no' },
          ], result = await askWhilePaused(this.harness, id, () => this.interface.getUserChoice(msg, choices, () => {
            // The prompt may have been queued behind another one; meanwhile an
            // earlier "Yes for this session" may have covered this scope. If so,
            // skip the prompt entirely instead of asking again.
            let pending = [ perms.scope, ...(perms.parents || []) ];
            while (pending.length) {
              let r = this.permissions.check(tool.name, pending.shift());
              if (r.allowed === true) return true;
              pending.push(...(r.suggestions || []));
            }
            return null;
          }));
      
      if (result === 'yes' || result === 'yes+') {
        if (result === 'yes+') {
          this.permissions.approve(tool.name, perms.scope);
          // Suggest parent approval (deduplicated across all perm elements)
          if (perms.parents && perms.parents[0]) {
            const parent = perms.parents[0];
            if (!seenParents.has(parent) && parent.endsWith('*') && !this.permissions.has(tool.name, parent)) {
              seenParents.add(parent);
              await askWhilePaused(this.harness, id, () => this.#suggestParent(tool.name, { scope: perms.scope, parents: perms.parents }));
            }
          }
        }
        continue;
      }
      
      Events.emit('user:abort');
      throw new Error('User denied this operation');
    }
    
    return null;
  }

  async #suggestParent(toolName, perms) {
    let firstParent = perms.parents && perms.parents[0];
    if (!firstParent || !firstParent.endsWith('*')) return;
    if (this.permissions.has(toolName, firstParent)) return;
    
    // Track how many times we've seen this parent glob during the session
    let count = (this.#parentSuggestionCounts.get(firstParent) || 0) + 1;
    this.#parentSuggestionCounts.set(firstParent, count);
    
    if (count < 2) {
      Logger.log(`Program: suggestParent skipped (count ${count}/3 for ${firstParent})`);
      return;
    }
    
    Logger.log(`Program: suggestParent prompting (count ${count} for ${firstParent})`);
    let msg = `Also allow parent scope? ${toolName}(${firstParent})`;
    let choices = [
      { label: 'Yes', value: 'yes', default: true },
      { label: 'No', value: 'no' },
    ];
    let result = await this.interface.getUserChoice(msg, choices);
    Logger.log(`Program: got parent suggestion result = ${JSON.stringify(result)}`);
    if (result === 'yes') {
      this.permissions.approve(toolName, firstParent);
    } else {
      this.permissions.deny(toolName, firstParent);
    }
  }

  #startAfkTimer() {
    this.timers.start('afk', Program.AFK_TIMEOUT, () => this.#onAfkTimeout());
  }
  #parentSuggestionCounts = new Map();
  #stopAfkTimer() {
    this.timers.stop('afk');
  }

  #resetAfkTimer() {
    if (!this.timers.has('afk')) return;
    this.#startAfkTimer();
  }

  async #onAfkTimeout() {
    await this.harness.recap();
  }
}

module.exports = Program;
// Named alongside the default export, matching grouping.js, so tests can
// reach the pure helper without constructing a Program.
module.exports.isToolOutputKey = isToolOutputKey;
