class Skills {
  static FRONT_MATTER_KEYS = [ 'name', 'description' ];
  static NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
  
  #skills = new Map();
  // Which entries came from disk/assets (rebuildable) versus a runtime
  // registration like a plugin's. A reload drops the former and replays the
  // latter, so a plugin skill survives /reload.
  #runtime = new Set();

  get names() { return Array.from(this.#skills.keys()); }

  constructor(props) {
    let { skillTexts } = props || {};
    this.addSkills(skillTexts);
  }
  
  get(skill) {
    return this.#skills.get(skill);
  }
  
  has(skill) {
    return this.#skills.has(skill);
  }
  
  /* Register skills read from disk or bundled assets. These are rebuildable:
   * a reload simply reads them again. Later entries win on name conflicts. */
  addSkills(skillTexts) {
    if (!skillTexts) return;
    for (let { text, dirName, dir } of skillTexts) {
      let skill = Skills.parse(text, dirName);
      if (skill) {
        // Directory the skill's files live in, so SKILL.md can reference
        // sibling scripts (`{dir}/script.sh`). Null when the skill exists only
        // as text — see the extraction note in program.js.
        skill.dir = dir || null;
        this.#skills.set(skill.name, skill);
        this.#runtime.add(skill.name);
      }
    }
  }

  /* Register a skill from runtime text rather than a file — used by plugin
   * skills. `dir` points at the files it ships (defaults to the skill's own
   * directory) so `{dir}/script.sh` resolves. Returns false on an invalid
   * definition, so a bad plugin skill warns instead of silently vanishing. */
  addRuntimeSkill({ name, description, text, dir, dirName }) {
    if (!name || !description || !text) return false;
    let skill = Skills.parse(text, dirName || name);
    if (!skill) return false;
    skill.dir = dir || null;
    this.#skills.set(skill.name, skill);
    this.#runtime.add(skill.name);
    return true;
  }

  /* Remove one skill (a plugin being unloaded, for example). No-op when the
   * name is unknown. */
  removeSkill(name) {
    this.#skills.delete(name);
    this.#runtime.delete(name);
  }

  /* Drop everything read from disk/assets, keeping runtime registrations. Used
   * before a reload rebuilds from disk. */
  clearRebuildable() {
    for (const name of Array.from(this.#skills.keys())) {
      if (!this.#runtime.has(name)) this.#skills.delete(name);
    }
  }

  /* Runtime registrations only, for replay after a reload. */
  runtimeSkills() {
    return Array.from(this.#skills.values()).filter(s => this.#runtime.has(s.name));
  }
  
  static parse(skillText, dirName) {
    if (!skillText || typeof skillText !== 'string') return null;
    let blockStart = skillText.indexOf('---'),
        blockEnd = skillText.indexOf('---', 3),
        content = skillText.substring(blockStart + 3, blockEnd),
        lines = content.split('\n'),
        ret = {}, line, i, k, s_k, v;
        
    let collecting = false, valueLines = [], vStart;
    lines.forEach(line => {
      if (collecting) {
        if (line.length > 0 && line[0] === ' ') {
          let trimmed = line.trim();
          if (trimmed.length > 0) valueLines.push(trimmed);
        } else {
          collecting = false;
        }
        return;
      }
      for (i in Skills.FRONT_MATTER_KEYS) {
        k = Skills.FRONT_MATTER_KEYS[i];
        s_k = k + ':';
        if (line.startsWith(s_k)) {
          v = line.substring(s_k.length).trim();
          if (v === '>') {
            collecting = true;
            valueLines = [];
          } else {
            ret[k] = v;
          }
          break;
        }
      }
    });
    if (collecting && valueLines.length > 0) {
      ret.description = valueLines.join(' ');
    }
    
    let name = ret.name, desc = ret.description;
    
    // Validate required fields
    if (!name || !desc) return null;
    
    // Name must be 1-64 characters
    if (name.length < 1 || name.length > 64) return null;
    
    // Name must match directory name
    if (dirName && name !== dirName) return null;
    
    // Name format: lowercase alphanumeric and hyphens, no consecutive hyphens, no start/end with hyphen
    if (!Skills.NAME_RE.test(name)) return null;
    
    // Description must be 1-1024 characters
    if (!desc || desc.length < 1) return null;
    if (desc.length > 1024) {
      console.warn(`[skills] Description for '${name}' truncated from ${desc.length} to 1024 characters`);
      desc = desc.substring(0, 1024);
    }
    
    ret.content = skillText.substring(blockEnd + 3);
    return ret;
  }

}

module.exports = Skills;