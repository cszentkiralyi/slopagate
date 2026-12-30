const fs = require('node:fs');
const path = require('node:path');

const DIR_NAME = 'plugins';
const MANIFEST_NAME = 'plugin.json';

/* Scan plugin directories, later ones winning on name conflicts:
 *
 *   1. ~/.slopagate/plugins          (user)
 *   2. ./.slopagate/plugins          (project; dev symlinks this to assets/plugins)
 *   3. assets/plugins (bundled)      (built-ins; injected by the harness)
 *
 * A plugin is one directory containing a plugin.json manifest:
 *
 *   { "name": "example",            // required, [a-z0-9-]+
 *     "main": "index.js",           // required, relative to plugin dir
 *     "version": "1.0.0" }          // optional
 *
 * Plugins are trusted-local code: they run in-process via require() and
 * are expected to limit themselves to PluginContext + Node builtins
 * (internal requires are an unsupported contract violation, not enforced). */
class PluginManager {
  #warn;
  #dirs;

  /* dirs: override the scanned directories (later wins). Default is the
   * user and project plugin dirs. warn(message) surfaces problems to the
   * user (via ui.message). */
  constructor({ warn = () => {}, dirs } = {}) {
    this.#warn = warn;
    this.#dirs = dirs || [
      path.join(process.env.HOME || '', '.slopagate', DIR_NAME),
      path.join(process.cwd(), '.slopagate', DIR_NAME)
    ];
  }

  /* Returns [{ name, dir, main, version }] with later dirs overriding
   * same-named entries from earlier ones. */
  discover() {
    const found = new Map();
    for (const dir of this.#dirs) {
      for (const entry of this.#scanDir(dir)) {
        if (found.has(entry.name)) {
          this.#warn(`plugin "${entry.name}" in ${dir} overrides ${found.get(entry.name).dir}`);
        }
        found.set(entry.name, entry);
      }
    }
    return Array.from(found.values());
  }

  #scanDir(dir) {
    const results = [];
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      /* A missing plugins dir is normal, but a DANGLING SYMLINK is not: the
       * project dir is a symlink to assets/plugins in dev, and if the link's
       * target moves (different checkout, absolute path from another machine)
       * readdir throws ENOENT and silently reporting zero plugins made a
       * broken link indistinguishable from "no plugins installed". Distinguish
       * the two so the failure is visible. */
      if (err.code === 'ENOENT' && !this.#isDanglingLink(dir)) {
        return results;
      }
      this.#warn(`could not read plugins directory ${dir}: ${err.code || err.message}`);
      return results;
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

  /* A symlink whose target does not exist. lstat, not stat: stat follows the
   * link and would itself throw ENOENT for exactly this case. */
  #isDanglingLink(dir) {
    try {
      const st = fs.lstatSync(dir);
      return st.isSymbolicLink() && !fs.existsSync(dir);
    } catch {
      return false;
    }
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