class Config {
  #config

  constructor(config) {
    // Store as a plain object so dot-path traversal has a single shape to
    // walk (the previous Map-only form needed a bridge in set()).
    this.#config = (config && typeof config === 'object') ? config : {};
  }

  // Keys are dot paths ("toolOutput.bash.mode"); a key with no dots behaves
  // exactly as before, so existing callers are unaffected.
  get(k, defaultValue) {
    let cur = this.#config;
    for (const part of String(k).split('.')) {
      if (cur === null || typeof cur !== 'object') return defaultValue;
      if (!Object.prototype.hasOwnProperty.call(cur, part)) return defaultValue;
      cur = cur[part];
    }
    // undefined (absent) falls back; a stored null or false is returned as-is.
    return cur === undefined ? defaultValue : cur;
  }

  set(k, v) {
    const parts = String(k).split('.');
    const last = parts.pop();
    let cur = this.#config;
    for (const part of parts) {
      let next = cur[part];
      // Descend into an existing object; replace a scalar at this path with a
      // fresh object so nested writes work.
      if (next === null || typeof next !== 'object' || Array.isArray(next)) {
        next = {};
        cur[part] = next;
      }
      cur = next;
    }
    cur[last] = v;
  }

  // A plugin's slice of config: everything under plugins.<name>, with the
  // namespace prefix removed. Backed by the same Config, so reads fall through
  // to the same layering and writes persist to the same file. Returns itself
  // rather than a copy, so a plugin can also write its own settings back.
  pluginConfig(name) {
    const self = this;
    const prefix = `plugins.${name}.`;
    return {
      get: (key, defaultValue) => self.get(prefix + key, defaultValue),
      set: (key, value) => self.set(prefix + key, value)
    };
  }

  // Merge, used when layering user config over the bundled defaults. Plain
  // objects merge recursively so a user setting one toolOutput.tools entry
  // keeps the others; everything else replaces.
  merge(other) {
    if (!other || typeof other !== 'object') return this;
    for (const [k, v] of Object.entries(other)) {
      this.#config[k] = Config.#mergeValue(this.#config[k], v);
    }
    return this;
  }

  static #mergeValue(base, v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    if (!base || typeof base !== 'object' || Array.isArray(base)) return v;
    const out = { ...base };
    for (const [k, val] of Object.entries(v)) out[k] = Config.#mergeValue(out[k], val);
    return out;
  }

  // Mode for one tool call: the per-tool setting, else the global default,
  // else the caller's fallback. Keys are matched case-insensitively against
  // the tool's registered name ("Search", "Read", ...) so the config file
  // doesn't care how they were typed.
  toolOutputMode(toolName, fallback = 'adaptive') {
    const tools = this.get('toolOutput.tools');
    if (tools && typeof tools === 'object') {
      const want = String(toolName).toLowerCase();
      for (const [name, cfg] of Object.entries(tools)) {
        if (String(name).toLowerCase() !== want) continue;
        if (cfg && typeof cfg === 'object' && typeof cfg.mode === 'string') return cfg.mode;
      }
    }
    const dflt = this.get('toolOutput.default.mode');
    return typeof dflt === 'string' ? dflt : fallback;
  }
}


module.exports = { Config }
