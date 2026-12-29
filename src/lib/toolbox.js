const Events = require('../events.js');
const Tool = require('../tools/tool.js');
const { Logger } = require('../util.js');

class Toolbox {
  _handledCalls = new Set();
  _tools = new Map();
  #registrations = [];
  #toolCallBound = null;
  #harness = null;
  get tools() { return this._tools; }
  
  constructor(harness, tools) {
    this.#harness = harness;
    if (tools) tools.forEach(t => this.register(t));
  }

  /* First registration wins on name collisions (core tools beat plugin
   * tools, which are loaded in scan order); the loser is skipped with a
   * warning rather than silently shadowing. owner attributes the winner. */
  register(tool, owner) {
    if (this._tools.has(tool.name) && this._tools.get(tool.name)) {
      const winner = this.#registrations.find(r => r.name === tool.name);
      Logger.warn(`tool "${tool.name}" already registered (owner: ${winner?.owner || 'core'}) — ignoring duplicate`);
      return false;
    }

    this._tools.set(tool.name, tool);
    this.#registrations.push({ name: tool.name, owner });

    // One tool:call listener for the whole toolbox; per-registration tracking
    // above keeps it orphan-free when tools are unregistered.
    if (!this.#toolCallBound) {
      this.#toolCallBound = ({ id, name, args, temppath, config }) => this.#onToolCall({ id, name, args, temppath, config });
      Events.on('tool:call', this.#toolCallBound);
    }
    return true;
  }

  async #onToolCall({ id, name, args, temppath, config }) {
    let tool = this.get(name), content;
    if (tool) {
      if (this._handledCalls.has(id)) return;
      this._handledCalls.add(id);
      try {
        const context = new Tool.ToolContext({
          temppath,
          config,
          harness: this.#harness,
          message: ({ state, summary, body }) => {
            Events.emit('tool:message', { callId: id, group: name, state, summary, body, nounPlural: tool.nounPlural, nounSingular: tool.nounSingular });
          }
        });
        content = await tool.run(args, context);
      } catch (err) {
        Logger.log(`tool.run error (${name}): ${err.message}`);
        content = `Error: ${err.message}`;
      }
    } else {
      content = `Error: tool "${name}" not found!`;
    }
    Events.emit('tool:response', { id, name, content });
    this._handledCalls.delete(id);
  }

  /* Remove a tool. Returns true when a registration was actually removed. */
  unregister(name) {
    const idx = this.#registrations.findIndex(r => r.name === name);
    if (idx < 0) return false;
    this.#registrations.splice(idx, 1);
    this._tools.delete(name);
    return true;
  }

  /* Drop every registration. Used on session end so a plugin's tools/hook
   * registrations don't outlive it. */
  clear() {
    this._tools.clear();
    this.#registrations.length = 0;
  }

  all() {
    return Array.from(this._tools.values());
  }
  names() {
    return Array.from(this._tools.keys());
  }
  
  get(name) {
    return this._tools.get(name);
  }
  getDescription(name) {
    return this._tools.get(name).description;
  }
}

module.exports = Toolbox;