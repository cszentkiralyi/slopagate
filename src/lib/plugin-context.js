const Hooks = require('./hooks.js');
const { Logger } = require('../util.js');

/* The hook events a plugin may subscribe to. Scoped wrappers try/catch each
 * listener so a throwing plugin can't break the harness or other plugins. */
const HOOK_EVENTS = [
  'before_user_message',
  'before_agent_turn',
  'before_agent_iteration',
  'before_message_add',
  'before_tool_call',
  'after_tool_call'
];

/* Per-plugin scoped view of the global singletons. Every registration is
 * tracked so dispose() can remove it without orphaning listeners; every
 * handler is wrapped in try/catch because Hooks.emit is synchronous
 * fire-and-forget with no error handling. */
class PluginContext {
  #plugin;
  #harness;
  #registrations = { tools: [], commands: [], hooks: [], skills: [] };
  #toolbox;
  #commands;
  #config;
  #storage;
  #disposed = false;

  constructor({ plugin, harness, toolbox, commands, config, storage }) {
    this.#plugin = plugin;
    this.#harness = harness;
    this.#toolbox = toolbox;
    this.#commands = commands;
    this.#config = config;
    this.#storage = storage;
    this.hooks = this.#makeScopedHooks();
    this.tools = this.#makeScopedTools();
    this.commands = this.#makeScopedCommands();
    this.skills = this.#makeScopedSkills();
    this.ui = {
      /* Unprefixed on purpose: the output is drawn under the `/name` header
       * the harness opens for the invocation, so tagging every line with the
       * plugin name just repeats what's already on screen. Plugins that need
       * attribution outside a command have ctx.log and ctx.message. */
      message: (content) => harness.emitCommandMessage(content),
      /* Ask the user one of several things. Options are strings or
       * { label, value }; resolves to the picked value, or undefined if the
       * user cancelled or there's no interactive front end to ask (headless
       * runs, tests). Never throws for "can't ask" — check for undefined. */
      choose: (question, options) => harness.choose(question, options),
      /* Yes/No. false when the user said no, cancelled, or nobody was there
       * to answer, so a plugin can act on the boolean without special-casing
       * the headless path. */
      confirm: (question) => harness.confirm(question)
    };
  }

  /* The plugin's name, for log/error attribution. */
  get name() { return this.#plugin.name; }

  /* The plugin's directory on disk — the root its `main` resolves against, and
   * the base for relative paths in files it ships (scripts, data). This is a
   * real path in every build, including the SEA binary: bundled plugin assets
   * are extracted to a temp dir before loading, so anything under here is
   * readable and runnable. Do not assume it is writable — it may be a temp
   * tree or a read-only install; use ctx.storage for state. */
  get dir() { return this.#plugin.dir; }

  /* Diagnostic log, attributed to this plugin. The single Logger instance is
   * core code and not importable from a plugin — in a SEA build there is no
   * module graph to reach it through — so this is the plugin's channel into
   * the debug log. Goes to the same file as everything else, never to the
   * TUI. Nothing here may throw: logging must never take down a plugin. */
  get log() {
    const plugin = this.#plugin.name;
    return (content) => {
      try {
        Logger.log(`plugin ${plugin}: ${content}`);
      } catch { /* logging must never take down a plugin */ }
    };
  }

  /* This plugin's persisted key/value store (storage.get/set). Backed by
   * PluginState; values must survive JSON round-tripping and the store is
   * size-capped. The harness snapshots it into the session log on save and
   * restores it before instantiate. */
  get storage() {
    const s = this.#storage;
    return {
      get: (k) => s.get(k),
      set: (k, v) => s.set(k, v),
      keys: () => s.keys(),
      delete: (k) => s.delete(k)
    };
  }

  /* The whole config, keyed by full dot path. Read-only by convention: this
   * is how a plugin reaches settings it does not own (context_window, another
   * plugin's namespace) without inventing a prefix for itself. */
  get config() {
    const cfg = this.#config;
    return {
      get: (key) => cfg.get(key),
      keys: () => cfg.keys()
    };
  }

  /* This plugin's own settings, under plugins.<name>.<setting> with the
   * namespace removed: settings.get('create_threshold') reads
   * plugins.todo.create_threshold. A second handle on purpose — this is what
   * a user edits in their config file, while ctx.config stays the whole
   * tree. Writes are live and persist with everything else. */
  get settings() {
    const cfg = this.#config;
    if (cfg && typeof cfg.pluginConfig === 'function') return cfg.pluginConfig(this.#plugin.name);
    return { get: () => undefined, set: () => {} };
  }

  get harness() { return this.#harness; }

  /* Inject a one-shot reminder into context. Ephemeral: sent to the model on
   * the next iteration, never persisted, batched with other pending nudges.
   * The reminder is tagged with this plugin's name. */
  get nudge() {
    const plugin = this.#plugin.name;
    return (content) => this.#harness.nudge(content, { plugin });
  }

  /* Add a standing message to the session context: persisted, survives
   * compaction, replays in the transcript. Tagged with this plugin's name so
   * provenance is auditable — an untagged message would be indistinguishable
   * from user input on the wire. */
  get message() {
    const plugin = this.#plugin.name;
    return (message) => this.#harness.message(message, { plugin });
  }

  /* Hooks.on returns undefined, so track the raw listener to support off().
   * Result-bearing hooks (before_tool_call) get an async wrapper whose
   * return value is awaited by emitWithResultsAsync; fire-and-forget
   * listeners keep their raw sync form so nothing changes for them. */
  #makeScopedHooks() {
    const wrap = (fn) => async (...args) => {
      try {
        return await fn(...args);
      } catch (err) {
        Logger.log(`plugin ${this.#plugin.name} hook error: ${err.message}`);
      }
    };
    const api = {
      on: (name, fn) => {
        const raw = (...args) => fn(...args);
        const listener = name === 'before_tool_call' ? wrap(fn) : raw;
        Hooks.on(name, listener);
        this.#registrations.hooks.push({ name, fn: raw, listener });
      },
      once: (name, fn) => {
        const listener = name === 'before_tool_call' ? wrap(fn) : fn;
        Hooks.once(name, listener);
        this.#registrations.hooks.push({ name, fn, listener });
      },
      off: (name, fn) => {
        const rec = this.#registrations.hooks.find(r => r.name === name && r.fn === fn);
        if (rec) {
          Hooks.off(name, rec.listener);
          this.#registrations.hooks.splice(this.#registrations.hooks.indexOf(rec), 1);
        }
      }
    };
    return api;
  }

  #makeScopedTools() {
    return {
      register: (spec) => {
        if (!spec || typeof spec.name !== 'string' || !spec.name) {
          throw new Error(`plugin ${this.#plugin.name}: tool requires a name`);
        }
        if (typeof spec.handler !== 'function') {
          throw new Error(`plugin ${this.#plugin.name}: tool ${spec.name} requires a handler`);
        }
        if (this.#toolbox.get(spec.name)) {
          this.ui.message(`tool "${spec.name}" already registered — ignoring`);
          return;
        }
        const PluginTool = require('../tools/plugin-tool.js');
        // The harness belongs on the per-call ToolContext (which Toolbox
        // already builds), not on the tool instance.
        const tool = new PluginTool(spec);
        const registered = this.#toolbox.register(tool, `plugin:${this.#plugin.name}`);
        if (registered) this.#registrations.tools.push({ name: spec.name });
      }
    };
  }

  /* Provide skills to the model, the same way `<slop_dir>/skills/*/SKILL.md`
   * does for a user: register them before the skills metadata is injected, and
   * the agent sees them in the skill list and can ActivateSkill.
   *
   *   ctx.skills.register({
   *     name: 'my-skill',              // matches NAME_RE, unique
   *     description: 'when to use it', // shown in the injected metadata
   *     text: '---\nname: ...\n---\nbody' // SKILL.md contents, or omit for a
   *                                    // generated definition
   *   })
   *
   * Pass `text` when the skill is a file you maintain (conventionally
   * `<dir>/skills/<name>/SKILL.md`, which is also the default `dir`); omit it
   * and give `body` when the plugin generates the definition. `dir` defaults to
   * `<dir>/skills/<name>` and is what the dir placeholder expands to, so the
   * skill can reference scripts it ships. Skills are removed on dispose and
   * replayed across /reload. */
  #makeScopedSkills() {
    return {
      register: ({ name, description, text = null, body = null, dir = null } = {}) => {
        const plugin = this.#plugin.name;
        if (!name || typeof name !== 'string') {
          throw new Error(`plugin ${plugin}: skill requires a name`);
        }
        if (!description && !text) {
          throw new Error(`plugin ${plugin}: skill ${name} requires a description or text`);
        }
        // A generated definition has no front matter of its own, so build one
        // that satisfies the same parser a file-backed skill goes through.
        let content = text;
        if (!content) {
          if (!body) {
            throw new Error(`plugin ${plugin}: skill ${name} requires text or body`);
          }
          content = `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
        }
        const skillDir = dir || (this.#plugin.dir ? require('node:path').join(this.#plugin.dir, 'skills', name) : null);
        if (!this.#harness.skills.addRuntimeSkill({
          name,
          description,
          text: content,
          dirName: name,
          dir: skillDir
        })) {
          throw new Error(
            `plugin ${plugin}: skill ${name} rejected — name must be lowercase ` +
            'alphanumeric with hyphens, and must match the name in the front matter'
          );
        }
        this.#registrations.skills.push({ name });
      }
    };
  }

  #makeScopedCommands() {
    return {
      register: (cmd) => {
        if (!cmd || typeof cmd.name !== 'string' || !cmd.name) {
          throw new Error(`plugin ${this.#plugin.name}: command requires a name`);
        }
        this.#commands.push(cmd);
        this.#registrations.commands.push({ name: cmd.name });
      }
    };
  }

  /* Remove everything this plugin registered. Safe to call twice. */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const r of this.#registrations.tools) this.#toolbox.unregister(r.name);
    const owned = new Set(this.#registrations.commands.map(r => r.name));
    this.#commands.splice(0, this.#commands.length, ...this.#commands.filter(c => !owned.has(c.name)));
    for (const r of this.#registrations.hooks) {
      try {
        Hooks.off(r.name, r.listener);
      } catch { /* already gone */ }
    }
    // Only drop skills this plugin actually added: another plugin may have
    // registered the same name, and a reload replays the survivors.
    for (const r of this.#registrations.skills) {
      this.#harness.skills.removeSkill(r.name);
    }
    this.#registrations = { tools: [], commands: [], hooks: [], skills: [] };
  }
}

module.exports = { PluginContext, HOOK_EVENTS };