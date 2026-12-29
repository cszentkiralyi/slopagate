const { Logger } = require('../util.js');

/* Per-plugin KV store persisted in the session log.
 *
 * Serialized as a single hidden JSONL record per save:
 *   { role: 'user', content: '[plugin:<name>] ...', hidden: true, clientOnly: true }
 * - hidden:     never drawn in the TUI replay (user-facing invisibility)
 * - clientOnly: dropped by the Agent before the payload goes to the endpoint
 *               (model-facing invisibility; also excluded from wire estimates)
 * The trailing record is replaced (not appended) on every save and is the
 * single source of truth: on load, records are extracted for restore and
 * removed from the loaded messages.
 *
 * Writes are capped: a plugin whose serialized state exceeds MAX_BYTES is
 * rejected with a logged error; values must survive JSON round-tripping
 * (circular references throw at serialize time and are reported). */
class PluginState {
  static MARKER_PREFIX = '[plugin:';
  static MAX_BYTES = 64 * 1024;

  #name;
  #data = new Map();

  constructor(name) {
    this.#name = name;
  }

  get name() { return this.#name; }

  get(key) { return this.#data.get(key); }

  set(key, value) {
    this.#data.set(key, value);
    return this;
  }

  delete(key) { return this.#data.delete(key); }

  has(key) { return this.#data.has(key); }

  keys() { return Array.from(this.#data.keys()); }

  /* True when nothing was ever written — saves skip empty stores. */
  get empty() { return this.#data.size === 0; }

  /* Hidden session-log record carrying this store, or null when empty.
   * Throws on non-serializable values (callers catch and log). */
  toRecord() {
    if (this.#data.size === 0) return null;
    const payload = Object.fromEntries(this.#data);
    const json = JSON.stringify(payload);
    if (Buffer.byteLength(json) > PluginState.MAX_BYTES) {
      throw new Error(`state exceeds ${PluginState.MAX_BYTES} byte cap`);
    }
    return {
      role: 'user',
      content: `${PluginState.MARKER_PREFIX}${this.#name}] state`,
      data: payload,
      hidden: true,
      clientOnly: true
    };
  }

  /* Restore a state object from a record produced by toRecord(). */
  static fromRecord(record) {
    const state = new PluginState(record.pluginName || record.name || 'unknown');
    if (record.data && typeof record.data === 'object') {
      for (const [k, v] of Object.entries(record.data)) state.#data.set(k, v);
    }
    return state;
  }

  /* Is this a plugin-state session record? */
  static isRecord(msg) {
    return !!msg && msg.hidden === true && msg.clientOnly === true
      && typeof msg.content === 'string'
      && msg.content.startsWith(PluginState.MARKER_PREFIX);
  }

  /* Best-effort plugin name from a record (display only). */
  static nameOf(record) {
    if (!PluginState.isRecord(record)) return null;
    const end = record.content.indexOf(']');
    return end > PluginState.MARKER_PREFIX.length
      ? record.content.slice(PluginState.MARKER_PREFIX.length, end)
      : null;
  }

  /* Snapshot for saving: the hidden record, or null. Logs and returns null
   * instead of throwing when the state can't be serialized. */
  serialize() {
    try {
      return this.toRecord();
    } catch (err) {
      Logger.log(`plugin ${this.#name} state not saved: ${err.message}`);
      return null;
    }
  }
}

module.exports = PluginState;