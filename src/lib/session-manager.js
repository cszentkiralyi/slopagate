const fs = require('node:fs');
const path = require('node:path');

class SessionManager {
  static HISTORY_INDEX = path.join(process.env.HOME, '.slopagate', 'history.jsonl');
  static HISTORY_DIR = path.join(process.env.HOME, '.slopagate', 'history');

  // --- Index ---

  static SUMMARY_LENGTH = 80;

  /**
   * List all sessions from the index file, newest-modified first.
   * @returns {{id: string, created: string, modified: string, summary?: string, messageCount?: number}[]}
   */
  listSessions() {
    if (!fs.existsSync(SessionManager.HISTORY_INDEX)) {
      return [];
    }

    const lines = fs.readFileSync(SessionManager.HISTORY_INDEX, 'utf-8').trim().split('\n');
    return lines
      .filter(line => line.trim())
      .map(line => JSON.parse(line))
      .sort((a, b) => new Date(b.modified) - new Date(a.modified));
  }

  /**
   * Derive a short human-usable summary of a session from its messages.
   * Used so the resume picker can show something other than a bare id.
   * @param {{role: string, content: any}[]} messages
   * @returns {{ summary: string, messageCount: number }}
   */
  static summarize(messages) {
    const count = (messages || []).length;
    const first = (messages || []).find(m => m && m.role === 'user');
    if (!first) return { summary: '', messageCount: count };

    let text = first.content;
    // Tool-shaped content may not be a plain string
    if (typeof text !== 'string') {
      text = typeof text === 'object' ? JSON.stringify(text) : String(text ?? '');
    }
    // Collapse newlines/whitespace so a summary is always one line
    text = text.replace(/\s+/g, ' ').trim();
    if (text.length > SessionManager.SUMMARY_LENGTH) {
      text = text.slice(0, SessionManager.SUMMARY_LENGTH - 1) + '…';
    }
    return { summary: text, messageCount: count };
  }

  /**
   * Append a session record to the index.
   */
  #appendIndex(session) {
    fs.mkdirSync(path.dirname(SessionManager.HISTORY_INDEX), { recursive: true });
    fs.appendFileSync(SessionManager.HISTORY_INDEX, JSON.stringify(session) + '\n');
  }

  /**
   * Update a session's modified timestamp in the index.
   */
  #updateIndex(session, modified) {
    if (!fs.existsSync(SessionManager.HISTORY_INDEX)) return;
    modified = modified || new Date().toISOString();

    const lines = fs.readFileSync(SessionManager.HISTORY_INDEX, 'utf-8').trim().split('\n');
    const updated = lines.map(line => {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (err) {
        return line; // leave unparseable lines alone
      }
      if (entry.id === session.id) {
        // Spread first so summary/messageCount (and anything else already
        // recorded) survive; only fields we pass in are overwritten.
        return JSON.stringify({
          ...entry,
          ...(session.summary !== undefined && { summary: session.summary }),
          ...(session.name !== undefined && { name: session.name }),
          ...(session.messageCount !== undefined && { messageCount: session.messageCount }),
          modified
        });
      }
      return line;
    });

    fs.writeFileSync(SessionManager.HISTORY_INDEX, updated.join('\n') + '\n');
  }

  // --- Session persistence ---

  #savedSessions = new Set();

  /**
   * Save a session to disk.
   * @param {Session} session - The session to save
   * @param {Array} [extra] - Extra records to append (e.g. a hidden todo
   *   snapshot) that are not part of the live context.
   */
  saveSession(session, extra = null) {
    // Ensure history directory exists
    fs.mkdirSync(SessionManager.HISTORY_DIR, { recursive: true });

    // Write all messages as JSONL, skipping ephemeral ones (e.g. injected
    // system reminders) that are only meaningful within a live context.
    const allMessages = extra
      ? [...session.context.messages.filter(m => !m.ephemeral), ...extra]
      : session.context.messages.filter(m => !m.ephemeral);
    const messages = allMessages.map(m => JSON.stringify(m));

    fs.writeFileSync(
      path.join(SessionManager.HISTORY_DIR, `${session.id}.jsonl`),
      messages.join('\n')
    );

    // Index entry, with a summary so the resume picker has something to show
    const now = new Date().toISOString();
    const { summary, messageCount } = SessionManager.summarize(allMessages);
    const indexEntry = {
      id: session.id,
      summary,
      messageCount,
      modified: now
    };
    // A user-assigned name wins over the auto summary and must survive saves.
    if (session.name) indexEntry.name = session.name;

    if (this.#savedSessions.has(session.id)) {
      this.#updateIndex(indexEntry, now);
    } else {
      // `created` only applies to a fresh record; updates must preserve it.
      this.#appendIndex({ ...indexEntry, created: now });
      this.#savedSessions.add(session.id);
    }
  }

  /**
   * Set (or clear, with an empty name) a user-chosen label for a session.
   * The name takes precedence over the auto summary in pickers/lists.
   * @param {string} id
   * @param {string} name
   */
  nameSession(id, name) {
    name = (name || '').replace(/\s+/g, ' ').trim();
    if (!name) return;
    if (!fs.existsSync(SessionManager.HISTORY_INDEX)) return;

    const lines = fs.readFileSync(SessionManager.HISTORY_INDEX, 'utf-8').trim().split('\n');
    const updated = lines.map(line => {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (err) {
        return line;
      }
      if (entry.id === id) {
        return JSON.stringify({ ...entry, name });
      }
      return line;
    });
    fs.writeFileSync(SessionManager.HISTORY_INDEX, updated.join('\n') + '\n');
  }

  /**
   * Read messages for a session from disk.
   * @param {string} id
   * @returns {{role: string, content: string}[]}
   */
  readSession(id) {
    const filePath = path.join(SessionManager.HISTORY_DIR, `${id}.jsonl`);
    if (!fs.existsSync(filePath)) {
      return [];
    }

    const lines = fs.readFileSync(filePath, 'utf-8').trim().split('\n');
    return lines
      .filter(line => line.trim())
      .map(line => JSON.parse(line));
  }

  /**
   * Load messages for a session from disk.
   * @param {string} id
   * @returns {{role: string, content: string}[]}
   */
  loadSession(id) {
    return this.readSession(id);
  }

  /**
   * Delete a session and its index entry.
   * @param {string} id
   */
  deleteSession(id) {
    // Remove messages file
    const filePath = path.join(SessionManager.HISTORY_DIR, `${id}.jsonl`);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    // Remove from index
    if (fs.existsSync(SessionManager.HISTORY_INDEX)) {
      const lines = fs.readFileSync(SessionManager.HISTORY_INDEX, 'utf-8').trim().split('\n');
      const filtered = lines.filter(line => {
        const entry = JSON.parse(line);
        return entry.id !== id;
      });
      fs.writeFileSync(SessionManager.HISTORY_INDEX, filtered.join('\n') + '\n');
    }
  }

  /**
   * Clean up old sessions, keeping the most recent `maxCount` of any age.
   *
   * Age-based pruning is intentionally disabled: with a session picker
   * (`--resume` with no id) the user can find anything we still keep, so
   * age alone isn't a good reason to lose a conversation.
   *
   * @param {Object} options
   * @param {number} [options.maxCount] - Max sessions to keep (default: 20)
   * @param {number} [options.maxAge] - Ignored; retained for `/clean-sessions` callers
   */
  cleanup({ maxCount = 20, maxAge } = {}) {
    const sessions = this.listSessions(); // already newest-first
    if (sessions.length <= maxCount) return;

    // Drop the excess (oldest) tail
    for (const session of sessions.slice(maxCount)) {
      this.deleteSession(session.id);
    }
  }
}

module.exports = SessionManager;
