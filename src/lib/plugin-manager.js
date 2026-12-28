const fs = require('node:fs');
const path = require('node:path');

const DIR_NAME = 'plugins';
const MANIFEST_NAME = 'plugin.json';

/* Scan ~/.slopagate/plugins and ./.slopagate/plugins. Project plugins
 * shadow user plugins with the same name. A plugin is one directory
 * containing a plugin.json manifest:
 *
 *   { "name": "example",            // required, [a-z0-9-]+
 *     "main": "index.js",           // required, relative to plugin dir
 *     "version": "1.0.0" }          // optional
 *
 * User plugins are trusted-local code: they run in-process via require()
 * and are expected to limit themselves to PluginContext + Node builtins
 * (internal requires are an unsupported contract violation, not enforced). */
class PluginManager {
  #warn;

  /* warn(message) — surfaces problems to the user (via ui.message). */
  constructor({ warn = () => {} } = {}) {
    this.#warn = warn;
  }

  /* Returns [{ name, dir, main, version }] with user dir scanned first and
   * project dir overriding same-named entries. */
  discover() {
    const found = new Map();
    for (const dir of this.#dirs()) {
      for (const entry of this.#scanDir(dir)) {
        if (found.has(entry.name)) {
          this.#warn(`plugin "${entry.name}" in ${dir} overrides ${found.get(entry.name).dir}`);
        }
        found.set(entry.name, entry);
      }
    }
    return Array.from(found.values());
  }

  #dirs() {
    return [
      path.join(process.env.HOME || '', '.slopagate', DIR_NAME),
      path.join(process.cwd(), '.slopagate', DIR_NAME)
    ];
  }

  #scanDir(dir) {
    const results = [];
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return results; // no plugins dir here — fine
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const pdir = path.join(dir, ent.name);
      const manifestPath = path.join(pdir, MANIFEST_NAME);
      let raw;
      try {
        raw = fs.readFileSync(manifestPath, 'utf8');
      } catch {
        continue; // not a plugin directory
      }
      const entry = this.#validate(ent.name, pdir, raw);
      if (entry) results.push(entry);
    }
    return results;
  }

  #validate(dirname, dir, raw) {
    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch (err) {
      this.#warn(`skipping plugin in ${dir}: bad ${MANIFEST_NAME} (${err.message})`);
      return null;
    }
    const name = manifest.name;
    if (typeof name !== 'string' || !/^[a-z0-9-]+$/.test(name)) {
      this.#warn(`skipping plugin ${name}: manifest name must match [a-z0-9-]+`);
      return null;
    }
    if (name !== dirname) {
      this.#warn(`skipping plugin ${name}: directory name is "${dirname}", not "${name}"`);
      return null;
    }
    if (typeof manifest.main !== 'string' || !manifest.main) {
      this.#warn(`skipping plugin ${name}: manifest requires "main"`);
      return null;
    }
    const main = path.resolve(dir, manifest.main);
    if (!fs.existsSync(main)) {
      this.#warn(`skipping plugin ${name}: main "${manifest.main}" not found`);
      return null;
    }
    return { name, dir, main, version: manifest.version || null, manifest };
  }

}

module.exports = PluginManager;