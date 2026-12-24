const { Logger } = require('../../util.js');

const ERROR = '[Error]';

const tool_error = ({ messages, config }) => {
  let time = 0, ret = [], seen = new Set(), i, m;
  for (i = messages.length - 1; i >= 0; i--) {
    m = messages[i];
    if (m.role === 'tool') {
      // Tool content is stored as JSON.stringify(toolResults) — an array of
      // { tool_call_id, content } — so error detection has to look inside the
      // parsed results, not at the raw string.
      const results = m.content === ERROR ? [] : parseResults(m.content);
      const failed = results.filter(r => typeof r?.content === 'string'
        && r.content.startsWith('Error:'));
      if (failed.length) {
        const isHint = (text) => text.includes('use ') && text.endsWith('tool instead');
        const ttl = failed.every(({ content }) => isHint(content))
          ? (config.hint_ttl || config.ttl)
          : config.ttl;
        if (time > ttl) {
          // The failing call's id is the only reliable link back to the
          // assistant message that requested it: tool messages have no `id`.
          for (const r of failed) {
            // Results are persisted with the link renamed to tool_call_id
            // (see harness.js: `msg.tool_call_id = msg.id`).
            const id = r.tool_call_id || r.id;
            if (id) seen.add(id);
          }
          m = null;
        }
      }
      time++;
    } else if (m.role === 'assistant' && m.tool_calls) {
      // Filter in one pass: the old code spliced while iterating, which skips
      // the element after each removal and could strip calls that succeeded.
      const kept = m.tool_calls.filter(c => !(c && c.id && seen.has(c.id)));
      if (kept.length !== m.tool_calls.length) m = { ...m, tool_calls: kept };
    }
    if (m) ret.unshift(m);
  }

  return { messages: ret };
}

// Tool results are appended as a JSON stringified array; tolerate a bare
// object or unparseable content rather than throwing inside compaction.
function parseResults(content) {
  if (Array.isArray(content)) return content;
  try {
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
  } catch {
    return [];
  }
}

module.exports = tool_error;