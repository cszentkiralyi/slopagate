const Hooks = require('./hooks.js');
const { Logger } = require('../util.js');
const Tool = require('../tools/tool.js');

/* Hooks.emit returns the raw (sync) listener result and does not catch. Our
 * wrappers are async, so a listener that returns a value to a result-bearing
 * hook (e.g. before_tool_call cancel/override) must resolve it via the
 * result object passed as the second argument. */
function wrapPluginHook(plugin, fn) {
  return async (...args) => {
    try {
      const result = await fn(...args);
      if (result !== undefined) {
        const last = args[args.length - 1];
        if (last && typeof last === 'object' && 'result' in last) last.result = result;
      }
    } catch (err) {
      Logger.log(`plugin ${plugin.name} hook error: ${err.message}`);
    }
  };
}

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
  #registrations = { tools: [], commands: [], hooks: [] };
  #toolbox;
  #commands;
  #config;
  #disposed = false;

  constructor({ plugin, harness, toolbox, commands, config }) {
    this.#plugin = plugin;
    this.#harness = harness;
    this.#toolbox = toolbox;
    this.#commands = commands;
    this.#config = config;
    this.hooks = this.#makeScopedHooks();
    this.tools = this.#makeScopedTools();
    this.commands = this.#makeScopedCommands();
    this.ui = {
      message: (content) => harness.emitCommandMessage(`[${plugin.name}] ${content}`),
      confirm: null, // Phase 6: wire to a real confirmation flow
      choose: null
    };
  }

  /* The plugin's name, for log/error attribution. */
  get name() { return this.#plugin.name; }

  /* Read-only access to the full config. Plugins get their own sub-object via
   * PluginConfig (Phase 6); this is the escape hatch for shared settings. */
  get config() {
    const cfg = this.#config;
    return {
      get: (key) => cfg.get(key),
      keys: () => cfg.keys()
    };
  }

  get harness() { return this.#harness; }

  /* harness.nudge() is the sanctioned way for a plugin to inject a message. */
  get nudge() { return (content) => this.#harness.nudge(content); }

  #makeScopedHooks() {
    const track = (kind, name, id, unsub) => {
      this.#registrations.hooks.push({ kind, name, id, unsub });
      return id;
    };
    const wrap = (fn) => async (...args) => {
      try {
        return await fn(...args);
      } catch (err) {
        Logger.log(`plugin ${this.#plugin.name} hook error: ${err.message}`);
      }
    };
    const api = {
      on: (name, fn) => {
        const id = Hooks.on(name, wrap(fn));
        track('on', name, id);
        return id;
      },
      once: (name, fn) => {
        const id = Hooks.once(name, wrap(fn));
        track('once', name, id);
        return id;
      },
      off: (id) => {
        Hooks.off(id);
        this.#registrations.hooks = this.#registrations.hooks.filter(r => r.id !== id);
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
        const tool = new PluginTool(spec);
        this.#toolbox.register(tool);
        this.#registrations.tools.push({ name: spec.name });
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
        if (r.kind === 'on' && r.unsub) r.unsub();
        else Hooks.off(r.id);
      } catch { /* already gone */ }
    }
    this.#registrations = { tools: [], commands: [], hooks: [] };
  }
}

module.exports = { PluginContext, HOOK_EVENTS };