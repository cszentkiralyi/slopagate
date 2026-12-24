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
const Slopdown = require('../lib/sd.js');
const Skills = require('../lib/skills.js');

const { Logger, formatMs, formatBodyGlyph, truncate } = require('../util.js');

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
function isHiddenFromUser(msg) {
  return !!msg.ephemeral
    || !!msg.hidden
    || (typeof msg.content === 'string' && msg.content.includes('<system-reminder>'));
}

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
const { MessageAggregator, summarizeToolCalls } = require('../lib/aggregator.js');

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
  #aggregator = null;
  #currentSpinnerPhrase = null;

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
    let defaults;
    try {
      defaults = JSON.parse(fsSync.readFileSync(path.join(__dirname, '..', 'config.defaults.json'), 'utf8'));
    } catch {
      defaults = {};
    }
    const configData = {
      ...defaults,
      // Derived at runtime, not user-settable.
      root_dir: process.env.PWD,
      slop_dir: `${process.env.PWD}/.slop`,
    };
    // User
    const configPath = path.join(os.homedir(), '.slopagate', 'config.json');
    let userConfig;
    try {
      userConfig = JSON.parse(fsSync.readFileSync(configPath, 'utf8'));
    } catch {
      userConfig = {};
    }
    // Deep-ish merge so a user setting one toolOutput entry doesn't wipe the
    // other tools' defaults.
    Object.entries(userConfig).forEach(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v)
        && configData[k] && typeof configData[k] === 'object') {
        configData[k] = { ...configData[k], ...v };
      } else {
        configData[k] = v;
      }
    });
    // Env
    if (process.env.SLOP_PROJECT_DIR) configData.slop_dir = process.env.SLOP_PROJECT_DIR;
    if (process.env.SLOP_PORT) configData.port = parseInt(process.env.SLOP_PORT, 10);
    if (process.env.SLOP_HOST) configData.host = process.env.SLOP_HOST;
    if (process.env.SLOP_ENDPOINT) configData.endpoint = process.env.SLOP_ENDPOINT;
    if (process.env.SLOP_CONTEXT_WINDOW) configData.context_window = parseInt(process.env.SLOP_CONTEXT_WINDOW, 10);

    configData.connection = `${configData.host}:${configData.port}${configData.endpoint}`;
    // Defaults (from agent-todo-design.md)
    configData.todo_create_threshold = configData.todo_create_threshold ?? 3;
    configData.todo_edit_threshold = configData.todo_edit_threshold ?? 4;
    configData.todo_confirm_threshold = configData.todo_confirm_threshold ?? 5;
    // Tool verbosity: 'aggregated' (default, groups calls with details)
    // or 'minimal' (one self-updating line: "searched 2 patterns, read 1 file").
    // A 'verbose' mode may come later.
    configData.tool_verbosity = configData.tool_verbosity ?? 'aggregated';
    let config = this.config = new Config(configData);
    
    
    this.skills = new Skills();
    let skillsFiles = fsSync.globSync(path.join(this.config.get('slop_dir'), 'skills', '*', 'SKILL.md'));
    if (skillsFiles.length > 0) {
      let skillEntries = skillsFiles.map(skillPath => ({
        text: fsSync.readFileSync(skillPath, 'utf-8'),
        dirName: path.basename(path.dirname(skillPath))
      }));
      this.skills.addSkills(skillEntries);
    }
    // Binary fallback: bundled skills as assets
    if (sea.isSea()) {
      try {
        let assetKeys = sea.getAssetKeys();
        let skillKeys = assetKeys.filter(k => k.startsWith('skills/'));
        Logger.log(`Program SEA: loading skills ${JSON.stringify(skillKeys)}`);
        if (skillKeys.length > 0) {
          let skillEntries = skillKeys.map(k => ({
            text: sea.getAsset(k, 'utf-8'),
            dirName: k.split('/')[1]
          }));
          this.skills.addSkills(skillEntries);
        }
      } catch (err) { /* no bundled skills */ }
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
      { path: path.join(this.config.get('root_dir'), 'SLOP.md'), label: 'project root' },
      { path: path.join(process.env.HOME, '.slopagate', 'SLOP.md'), label: '~/.slopagate' }
    ];
    let loadedSlopFiles = [];
    for (let { path: slopPath, label } of slopMdPaths) {
      try {
        let slopContent = fsSync.readFileSync(slopPath, { encoding: 'utf-8' });
        if (promptDoc) {
          promptDoc.setSubPrompt('SLOP', new PromptDoc(slopContent));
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
      { path: path.join(this.config.get('slop_dir'), 'memory/MEMORY.md'), label: '.slop/memory' }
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
        content: `Memory files: loaded .slop/memory/MEMORY.md`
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
    
    this.harness = new Harness({
      session: {
        config: this.config,
        promptDoc: promptDoc,
        id: this.session?.id,
        ...(this.session?.messages && { messages: this.session.messages })
      },
      config: this.config,
      skills: this.skills,
      userScopes
    });
    // Auto-clean old sessions on startup
    this.harness.sessionManager.cleanup({ maxCount: 20 });
    this.#aggregator = new MessageAggregator(this.interface, {
      verbosity: this.config.get('tool_verbosity')
    });

    // Render last 5 turns if we resumed a session
    if (this.session?.messages && this.session.messages.length) {
      const cutoff = recentTurnsCutoff(this.session.messages, 5);
      // A single user turn spans several stored assistant messages (one per
      // model iteration), each carrying its own tool_calls. Live, the
      // aggregator folds consecutive calls into one self-updating line; replay
      // has to do the same, or read+read+edit shows up as three "read 1 file"
      // lines. A stretch of tool calls ends — and a new summary line starts —
      // whenever the model says something visible to the user, so
      // "read, read, edit, <message>, edit" replays as three lines.
      let turnCalls = [];
      let turnSummaryMsg = null;
      // Add or update the current stretch's line from the accumulated calls.
      // StructuredMessage only re-renders via its subject setter, so writing
      // .content directly updates nothing visible.
      const renderTurnSummary = () => {
        if (!turnCalls.length) return;
        const calls = turnCalls.map(({ name }) => {
          const tool = this.harness.toolbox.get(name);
          return { name, nounSingular: tool?.nounSingular, nounPlural: tool?.nounPlural };
        });
        const text = summarizeToolCalls(calls);
        if (!text) return;
        const colored = ANSI.fg(text, 248);
        if (!turnSummaryMsg) {
          turnSummaryMsg = this.interface.addMessage({ role: 'tool', content: colored });
        } else {
          turnSummaryMsg.subject = colored;
        }
      };
      // Close the current stretch: the line is final, and subsequent calls
      // accumulate into a fresh one.
      const endToolStretch = () => { turnCalls = []; turnSummaryMsg = null; };
      for (const msg of this.session.messages.slice(cutoff)) {
        // Only show user and model messages in the chat history —
        // tool messages are ephemeral UI elements that get regenerated,
        // and hidden/reminder messages are never shown in a live session,
        // so they must not appear on resume either.
        // Always show one summary line per assistant turn's tool calls
        // ("searched 2 patterns, read 1 file") — replays regardless of
        // verbosity, so the model's references to its work make sense.
        if (msg.role !== 'user' && msg.role !== 'model' && msg.role !== 'assistant') continue;
        if (isHiddenFromUser(msg)) continue;
        // A user message — or the model's own visible text — ends the
        // current stretch of tool calls.
        if (msg.role === 'user') endToolStretch();
        // Map 'assistant' (API role) to 'model' (UI role)
        const role = msg.role === 'assistant' ? 'model' : msg.role;
        if (role === 'model') {
          // Text first, then calls: an iteration usually carries both, and the
          // visible text is what ends the previous stretch. Handling calls
          // first used to skip this entirely, collapsing the whole turn into
          // one line.
          const trimmed = (msg.content || '').trim();
          if (trimmed) {
            this.interface.addMessage({ role: 'model', content: this.md.toAnsi(trimmed) });
            endToolStretch();
          }
          if (msg.tool_calls?.length) {
            for (const tc of msg.tool_calls) {
              const name = tc.function?.name;
              if (name) turnCalls.push({ name });
            }
            // Update the stretch's line in place as calls accumulate, so
            // replay grows ("read 1 file" -> "read 2 files, edited 1 file")
            // exactly like the live aggregator does.
            renderTurnSummary();
          }
          continue;
        }
        this.interface.addMessage({ role, content: Interface.CLI_PROMPT + msg.content });
      }
      // Trailing calls after the last visible message still need their line.
      endToolStretch();
      this.interface.draw();
    }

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
          this.#aggregator.reset();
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
            this.#aggregator.reset();
            await this.harness.command(cmd, argstr);
          } else {
            Events.emit('user:message', { message: input });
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
      this.#aggregator.reset();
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
      if (this.#modelTurnSpinner && !event?.interrupted && this.#currentSpinnerPhrase) {
        const elapsed = Date.now() - this.#turn_start;
        const elapsedStr = formatMs(elapsed);
        let msg = this.#currentSpinnerPhrase.past;
        const timeStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        this.interface.addMessage({ role: 'tool', content: ANSI.fg(`${msg} for ${elapsedStr} · ${timeStr}`, 248) });
        this.interface.statusline.hide(this.#modelTurnSpinner);
        this.#modelTurnSpinner = null;
        this.#currentSpinnerPhrase = null;
      } else if (this.#modelTurnSpinner) {
        this.interface.statusline.hide(this.#modelTurnSpinner);
        this.#modelTurnSpinner = null;
      }
      this.#pendingMessages = [];
      this.#aggregator.reset();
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
      if (event.callId) {
        this.#aggregator.message(event);
      } else {
        this.interface.addMessage({
          role: 'tool',
          content: event.content
        });
      }
    });

    Events.on('config:changed', ({ key, value }) => {
      if (key !== 'tool_verbosity') return;
      this.#aggregator.verbosity = value;
      this.#aggregator.reset();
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
module.exports = Program;
