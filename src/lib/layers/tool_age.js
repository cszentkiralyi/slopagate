const { Logger } = require('../../util.js');

const PLACEHOLDER = 'Old tool result content cleared';

// Keeps the newest `config.ttl` tool results (counted per tool name,
// iterating backwards from the end). Older tool results are replaced
// IN PLACE with a placeholder so tool_call_id pairing with the
// preceding assistant message is preserved. `ttl: 0` culls ALL tool
// results (keep nothing — maximum culling, which is what an aggressive
// or emergency compaction wants); only `ttl == null` (unset) disables.
const tool_age = ({ messages, config }) => {
  const ttl = config && config.ttl;
  if (ttl == null) return;

  // Walk backwards counting per-tool occurrences; any tool message whose
  // count exceeds ttl gets culled. Keep the message (with placeholder) so
  // tool_call_id pairing is preserved.
  const counts = {};
  let new_messages = new Array(messages.length), culled = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== 'tool') {
      new_messages[i] = msg;
      continue;
    }
    const key = msg.name || '';
    counts[key] = (counts[key] || 0) + 1;
    if (counts[key] > ttl) {
      culled++;
      new_messages[i] = { ...msg, content: PLACEHOLDER };
    } else {
      new_messages[i] = msg;
    }
  }
  if (!culled) return;
  Logger.log(`tool_age: culled ${culled} tool result(s) past ttl=${ttl}`);
  return { messages: new_messages };
};

module.exports = tool_age;