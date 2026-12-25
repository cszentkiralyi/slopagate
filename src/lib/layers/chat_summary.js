const { Logger } = require('../../util.js');

const chat_summary = ({ messages }) => {
  Logger.log(`chat_summary: running, ${messages.length} messages`);

  // Find most-recent compaction summary (a hidden user message whose
  // content is wrapped in <compaction-summary> markers)
  let summaryIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user'
        && typeof messages[i].content === 'string'
        && messages[i].content.startsWith('<compaction-summary>')) {
      summaryIndex = i;
      break;
    }
  }

  // No summary found — return as-is
  if (summaryIndex === -1) {
    return { messages };
  }

  // Drop all older messages; the summary is already a plain user message
  // (it just carries hidden:true, which only affects the TUI, not the API)
  const ret = messages.slice(summaryIndex);

  Logger.log(`chat_summary: compacted (kept ${ret.length} messages from summary onwards)`);
  return { messages: ret };
};

module.exports = chat_summary;