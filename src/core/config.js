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

  // Shallow merge, used when layering user config over the bundled defaults.
  merge(other) {
    if (!other || typeof other !== 'object') return this;
    for (const [k, v] of Object.entries(other)) {
      if (v && typeof v === 'object' && !Array.isArray(v)
          && this.#config[k] && typeof this.#config[k] === 'object'
          && !Array.isArray(this.#config[k])) {
        this.#config[k] = { ...this.#config[k], ...v };
      } else {
        this.#config[k] = v;
      }
    }
    return this;
  }
}


module.exports = { Config }
