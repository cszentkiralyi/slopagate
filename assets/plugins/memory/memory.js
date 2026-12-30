const fs = require('node:fs');
const path = require('node:path');

/* This module is the plugin's own IO implementation, so it stays inside the
 * plugin directory and uses only Node builtins. Logging comes in from the
 * caller rather than from a core Logger — see ctx.log. */
class Memory {
  /* `log` is ctx.log, injected because this module can't import the core
   * Logger. `config` is the harness config handle: reads go through get(),
   * so a plain { get } stands in for the whole thing. */
  constructor({ log = () => {}, config = { get: () => undefined } } = {}) {
    this.log = log;
    this.config = config;
    this.slopDir = config.get('slop_dir');
    this.memoryDir = path.join(this.slopDir, 'memory');
    this.indexFile = path.join(this.memoryDir, 'MEMORY.md');
    this.summaryTokenBudget = config.get('memory_summary_budget') || 500;
  }

  /* The one warn channel: ctx.log is info-level, and this module's
   * stale/invalid-frontmatter notices are warnings. Prefix matches the
   * core logger's [WARN] line. */
  warn(content) {
    this.log(`[WARN] ${content}`);
  }

  async init() {
    try {
      if (!fs.existsSync(this.memoryDir)) {
        fs.mkdirSync(this.memoryDir, { recursive: true });
      }
      if (!fs.existsSync(this.indexFile)) {
        this.createIndex();
      }
    } catch (e) {
      this.log(`Memory init failed: ${e.message}`);
      return 'Error: tool use failed';
    }
  }

  createIndex() {
    try {
      const files = fs.readdirSync(this.memoryDir)
        .filter(f => f.endsWith('.md') && f !== 'MEMORY.md')
        .sort();

      const entries = files.map(f => {
        const content = fs.readFileSync(path.join(this.memoryDir, f), 'utf8');
        const { metadata, content: body } = this.parseFrontmatter(content);
        const name = f.replace(/\.md$/, '');
        const description = metadata.summary || this.autoSummary(body);
        return `- ${name}: ${description}`;
      });

      const index = entries.join('\n') + (entries.length ? '\n' : '');
      fs.writeFileSync(this.indexFile, index);
    } catch (e) {
      this.log(`createIndex failed: ${e.message}`);
      return 'Error: tool use failed';
    }
  }

  parseFrontmatter(content) {
    const fmRegex = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/;
    const match = content.match(fmRegex);
    if (!match) return { metadata: {}, content: content, hasFrontmatter: false };
    const meta = {};
    match[1].split('\n').forEach(line => {
      const [key, ...val] = line.split(':');
      if (key && val.length) meta[key.trim()] = val.join(':').trim();
    });
    return { metadata: meta, content: match[2], hasFrontmatter: true };
  }

  autoSummary(body) {
    const firstLine = body.split('\n')[0]?.trim().replace(/^#+\s*/, '') || '';
    return this.truncateSummary(firstLine);
  }

  truncateSummary(text) {
    const MAX = (30 * 3.5);
    if (text.length <= MAX) return text;
    return text.slice(0, MAX);
  }

  validateLastUpdated(dateStr) {
    if (!dateStr) return false;
    const d = new Date(dateStr);
    return !isNaN(d.getTime());
  }

  isStale(dateStr) {
    if (!dateStr) return true;
    const d = new Date(dateStr);
    const now = new Date();
    return (now - d) > 86400000; // 1 day in ms
  }

  list() {
    try {
      this.log(`Listing memory entries`);
      if (!fs.existsSync(this.memoryDir)) return [];
      this.createIndex();
      const entries = fs.readdirSync(this.memoryDir)
        .filter(f => f.endsWith('.md') && f !== 'MEMORY.md')
        .sort()
        .map(f => {
          const content = fs.readFileSync(path.join(this.memoryDir, f), 'utf8');
          const { metadata, content: body, hasFrontmatter } = this.parseFrontmatter(content);
          const summary = metadata.summary || this.autoSummary(body);
          const lastUpdated = metadata.lastUpdated;

          if (lastUpdated && !this.validateLastUpdated(lastUpdated)) {
            this.warn(`Memory file "${f}" has invalid lastUpdated date: ${lastUpdated}`);
          }
          if (this.isStale(lastUpdated)) {
            this.warn(`Memory file "${f}" is stale (last updated: ${lastUpdated || 'never'})`);
          }

          return { file: f, summary, lastUpdated, type: metadata.type || null };
        });
      return entries;
    } catch (e) {
      this.log(`list failed: ${e.message}`);
      return 'Error: tool use failed';
    }
  }

  read(file) {
    try {
      this.log(`Reading memory file: ${file}`);
      const filePath = path.join(this.memoryDir, file);
      if (!fs.existsSync(filePath)) return null;
      const content = fs.readFileSync(filePath, 'utf8');
      const { content: body, hasFrontmatter } = this.parseFrontmatter(content);
      if (!hasFrontmatter) {
        this.warn(`Memory file "${file}" is missing frontmatter — consider adding lastUpdated and summary fields`);
      }
      return body;
    } catch (e) {
      this.log(`read failed: ${e.message}`);
      return 'Error: tool use failed';
    }
  }

  write(file, content, type, summary) {
    try {
      this.log(`Writing memory file: ${file}`);
      if (!content || !content.trim()) {
        throw new Error('Empty content');
      }
      const filePath = path.join(this.memoryDir, file);
      const timestamp = new Date().toISOString();
      const typeLine = type ? `type: ${type}\n` : '';
      let summaryLine = '';
      if (summary) {
        summaryLine = `summary: ${this.truncateSummary(summary)}\n`;
      } else {
        summaryLine = `summary: ${this.truncateSummary(content.split('\n')[0]?.trim().replace(/^#+\s*/, '') || '')}\n`;
      }
      const frontmatter = `---\nlastUpdated: ${timestamp}\n${typeLine}${summaryLine}---\n`;
      fs.writeFileSync(filePath, frontmatter + content);
      this.createIndex();
    } catch (e) {
      this.log(`write failed: ${e.message}`);
      return 'Error: tool use failed';
    }
  }

  delete(file) {
    try {
      this.log(`Deleting memory file: ${file}`);
      const filePath = path.join(this.memoryDir, file);
      if (!fs.existsSync(filePath)) throw new Error('File not found');
      fs.unlinkSync(filePath);
      this.createIndex();
    } catch (e) {
      this.log(`delete failed: ${e.message}`);
      return 'Error: tool use failed';
    }
  }

  search(query) {
    try {
      this.log(`Searching memory for: ${query}`);
      const q = query.toLowerCase();
      const entries = this.list();
      if (entries === 'Error: tool use failed') return entries;
      return entries.filter(e => {
        const content = fs.readFileSync(path.join(this.memoryDir, e.file), 'utf8');
        return content.toLowerCase().includes(q);
      });
    } catch (e) {
      this.log(`search failed: ${e.message}`);
      return 'Error: tool use failed';
    }
  }
}

module.exports = Memory;