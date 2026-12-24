const fs = require('node:fs');
const path = require('node:path');
const { Logger } = require('../util.js');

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

    // Repair silently on load so the user never has to think about this.
    this.repairIndex();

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

  // --- Repair ---

  /**
   * Merge duplicate index entries for one session into a single record.
   * Keeps the earliest `created`, the latest `modified`/summary, and lets a
   * user-assigned `name` from any copy win.
   * @param {Object[]} dupes - entries sharing an id, any order
   */
  static mergeEntries(dupes) {
    const merged = { ...dupes[0] };
    for (const entry of dupes) {
      for (const [key, value] of Object.entries(entry)) {
        if (key === 'id' || value === undefined || value === null) continue;
        if (key === 'created') {
          if (merged.created === undefined || value < merged.created) merged.created = value;
        } else if (key === 'modified') {
          if (merged.modified === undefined || value > merged.modified) merged.modified = value;
        } else if (key === 'messageCount') {
          merged.messageCount = Math.max(merged.messageCount ?? 0, value);
        } else {
          // name, summary, anything else: any present value beats absent
          if (merged[key] === undefined) merged[key] = value;
        }
      }
    }
    return merged;
  }

  /**
   * Read a JSONL file, dropping blank and unparseable lines.
   * @param {string} filePath
   * @returns {any[]}
   */
  static readJsonl(filePath) {
    const lines = fs.readFileSync(filePath, 'utf-8').trim().split('\n');
    const records = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch { /* drop corrupted lines */ }
    }
    return records;
  }

  /**
   * Parse a transcript message file into plain messages, or return null when
   * the file is unreadable or contains no usable messages.
   * Handles both current JSONL transcripts and the legacy single-document
   * JSON format.
   * @param {string} filePath
   * @returns {{role: string, content: any}[]|null}
   */
  static parseTranscriptFile(filePath) {
    let messages;
    if (filePath.endsWith('.jsonl')) {
      messages = SessionManager.readJsonl(filePath);
    } else if (filePath.endsWith('.json')) {
      try {
        const doc = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        messages = Array.isArray(doc?.history) ? doc.history : null;
      } catch {
        messages = null;
      }
    } else {
      messages = null;
    }
    if (!Array.isArray(messages)) return null;
    messages = messages.filter(m => m && typeof m.role === 'string');
    return messages.length ? messages : null;
  }

  /**
   * Validate and repair the session index against what is actually on disk.
   * Runs silently as part of listSessions():
   *  - duplicate entries are merged (see mergeEntries)
   *  - missing summary/messageCount are backfilled from the transcript
   *  - unparseable index lines are dropped
   *  - entries with no transcript file are dropped
   *  - empty sessions (no usable messages) are dropped, index and file
   *  - transcript files missing from the index are re-added, using the
   *    file's creation date (falling back to modified date) as `created`
   * @returns {boolean} whether the index file was rewritten
   */
  repairIndex() {
    if (!fs.existsSync(SessionManager.HISTORY_INDEX)) return false;

    const entries = SessionManager.readJsonl(SessionManager.HISTORY_INDEX)
      .filter(entry => entry && typeof entry.id === 'string' && entry.id);

    // Merge duplicates by id
    const byId = new Map();
    for (const entry of entries) {
      if (!byId.has(entry.id)) {
        byId.set(entry.id, entry);
      } else {
        byId.set(entry.id, SessionManager.mergeEntries([byId.get(entry.id), entry]));
      }
    }

    const now = new Date().toISOString();
    const kept = new Map();
    for (const entry of byId.values()) {
      const filePath = path.join(SessionManager.HISTORY_DIR, `${entry.id}.jsonl`);
      if (!fs.existsSync(filePath)) continue; // no transcript: drop entry

      const messages = SessionManager.parseTranscriptFile(filePath);
      if (!messages) {
        // Corrupt or empty transcript: drop the entry and the unusable file
        fs.unlinkSync(filePath);
        continue;
      }

      const { summary, messageCount } = SessionManager.summarize(messages);
      if (!entry.summary) entry.summary = summary;
      if (entry.messageCount === undefined) entry.messageCount = messageCount;
      if (!entry.modified) entry.modified = now;
      if (!entry.created) entry.created = entry.modified;
      kept.set(entry.id, entry);
    }

    // Re-index transcript files the index doesn't know about
    if (fs.existsSync(SessionManager.HISTORY_DIR)) {
      for (const name of fs.readdirSync(SessionManager.HISTORY_DIR)) {
        if (!name.endsWith('.jsonl')) continue; // only current format is re-indexed
        const id = name.slice(0, -'.jsonl'.length);
        if (!id || byId.has(id)) continue;

        const filePath = path.join(SessionManager.HISTORY_DIR, name);
        const messages = SessionManager.parseTranscriptFile(filePath);
        if (!messages) {
          // Corrupt or empty: remove the file so it can't be re-discovered
          fs.unlinkSync(filePath);
          continue;
        }

        const stat = fs.statSync(filePath);
        const created = new Date(stat.birthtimeMs || stat.mtimeMs).toISOString();
        const { summary, messageCount } = SessionManager.summarize(messages);
        kept.set(id, {
          id, summary, messageCount,
          created,
          modified: stat.mtime.toISOString()
        });
      }
    }

    // Rewrite only if something actually changed (kept may contain re-indexed
    // files that are not in the original entries)
    const changed = kept.size !== entries.length
      || [...kept.values()].some(entry => {
        const original = entries.find(e => e.id === entry.id);
        return !original || JSON.stringify(original) !== JSON.stringify(entry);
      });
    if (!changed) return false;

    const content = [...kept.values()].map(entry => JSON.stringify(entry)).join('\n');
    fs.writeFileSync(SessionManager.HISTORY_INDEX, content ? content + '\n' : '');
    return true;
  }

  // --- Session persistence ---

  #savedSessions = new Set();

  /**
   * Has this session gained anything worth writing since its last save?
   * Compares the current message list against a baseline recorded either
   * from the session itself (messages loaded on resume) or from a previous
   * save. The baseline is persisted in the index so a fresh process
   * (resume, quit, resume again) still sees "unchanged" without touching
   * the transcript or the `modified` stamp.
   */
  #hasChanged(session, nonEphemeral) {
    const fingerprint =
      typeof session.context.fingerprint === 'function'
        ? session.context.fingerprint()
        : null;

    // A baseline only exists once the session has been saved at least once
    // (index entry) or was resumed from a transcript. A brand-new session
    // is always a change — its first save must land.
    const filePath = path.join(SessionManager.HISTORY_DIR, `${session.id}.jsonl`);
    const hasTranscript = fs.existsSync(filePath);
    if (!hasTranscript) return true;

    // Preferred baseline: what the session started from (messages loaded on
    // resume), recorded as `fingerprint` in the index entry. Cheap compare.
    // Only trusted when it isn't just the snapshot of this session's own
    // (possibly empty) starting context with nothing on disk to compare.
    const baseFingerprint = session.baselineFingerprint ?? null;
    if (fingerprint != null && baseFingerprint != null) {
      return baseFingerprint !== fingerprint;
    }

    // Fallback baseline: compare against the transcript on disk. Covers
    // sessions resumed without a recorded baseline (e.g. from an older
    // build) and contexts without fingerprint().
    const onDisk = fs.readFileSync(filePath, 'utf-8').trim().split('\n').filter(Boolean);
    return JSON.stringify(nonEphemeral) !== JSON.stringify(onDisk);
  }

  /**
   * Save a session to disk.
   * @param {Session} session - The session to save
   * @param {Array} [extra] - Extra records to append (e.g. a hidden todo
   *   snapshot) that are not part of the live context.
   */
  saveSession(session, extra = null) {
    // Never persist empty sessions; there is nothing worth resuming.
    const nonEphemeral = session.context.messages.filter(m => !m.ephemeral);
    if (!nonEphemeral.length) return;

    // Nothing changed since the last save (e.g. resumed, read the history,
    // quit without any new messages): don't rewrite the transcript or bump
    // `modified` — the session wasn't actually modified.
    if (!extra && !this.#hasChanged(session, nonEphemeral)) return;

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
      // `fingerprint` is the baseline for "did anything change since load":
      // it is written once and never touched again, so resume-without-changes
      // can skip the write even from a fresh process.
      const baseFingerprint =
        typeof session.context.fingerprint === 'function'
          ? session.context.fingerprint()
          : null;
      this.#appendIndex({ ...indexEntry, created: now, ...(baseFingerprint && { fingerprint: baseFingerprint }) });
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

    // Tolerate corrupt lines rather than throwing mid-resume
    const messages = SessionManager.readJsonl(filePath);
    return SessionManager.sanitizeOrphans(
      SessionManager.convertSummaryRoles(messages)
    );
  }

  /**
   * Convert persisted compaction summaries (role: 'summary', an internal
   * marker that the summary supersedes everything before it) into the
   * user-message representation the API accepts. Summaries stay marked as
   * 'summary' in the session file; only this in-memory resume load is
   * converted — chat_summary produces this same shape on the first fork.
   * @param {{role: string, content: unknown}[]} messages
   * @returns {{role: string, content: unknown}[]}
   */
  static convertSummaryRoles(messages) {
    return (messages || []).map(msg =>
      msg && msg.role === 'summary'
        ? { ...msg, role: 'user' }
        : msg
    );
  }

  /**
   * Drop tool-result blocks whose tool_call_id has no matching assistant
   * tool_call earlier in the history (e.g. a turn that died mid-flight and
   * persisted a result without its call). Unpaired tool results are rejected
   * by the API, which would make an otherwise-resumable session unrecoverable.
   * @param {{role: string, content: unknown}[]} messages
   * @returns {{role: string, content: unknown}[]}
   */
  static sanitizeOrphans(messages) {
    const callIds = new Set();
    const clean = [];
    for (const msg of messages) {
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (tc && tc.id) callIds.add(tc.id);
        }
        clean.push(msg);
        continue;
      }
      if (msg.role === 'tool') {
        let blocks = msg.content;
        if (typeof blocks === 'string') {
          try { blocks = JSON.parse(blocks); } catch { blocks = null; }
        }
        if (!Array.isArray(blocks)) {
          clean.push(msg); // unparseable: leave as-is
        } else {
          const kept = blocks.filter(b => !b || !b.tool_call_id || callIds.has(b.tool_call_id));
          if (kept.length < blocks.length) {
            Logger.log(`SessionManager.sanitizeOrphans: dropped ${blocks.length - kept.length} orphaned tool result(s)`);
            if (kept.length === 0) continue; // whole message is orphaned
            msg = { ...msg, content: JSON.stringify(kept) };
          }
          clean.push(msg);
        }
        continue;
      }
      clean.push(msg);
    }
    return clean;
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
