const { Logger } = require('../../util.js');
const Tool = require('../../tools/tool.js');

const TRIM_MSG = Tool.TRIM_MSG;

// Size a tool message for budget accounting. Already-cleared results count
// as their placeholder; messages tool_length partially trimmed (head +
// placeholder + tail) must count their REAL size — skipping them undercounts
// the tool footprint, which is how a 130%-of-window resume slipped past this
// layer. tokenCount is only trusted when the content hasn't been trimmed
// since it was set; a partially-trimmed message is always recomputed.
const toolSize = (m, maxTok, estimate) => {
  const content = m.content || '';
  if (content === TRIM_MSG) return TRIM_MSG.length / 3.5;
  if (content.includes(TRIM_MSG)) {
    return maxTok != null ? estimate(content) : content.length;
  }
  return maxTok != null
    ? (m.tokenCount || estimate(content))
    : content.length;
};

const tool_total = ({ messages, config, context_window, estimate }) => {
  // Fractional budgets are TOKEN budgets: max * context_window tokens
  // (previously scaled to chars via * 3.5, making the medium 1/2 budget
  // ~175% of the window in tokens — effectively dead). Absolute budgets
  // (max > 1) stay char counts.
  const maxTok = (config.max > 1) ? null : (config.max * context_window);
  const est = estimate || ((s) => Math.ceil(s.length / 3.5));
  let maxBytes = (config.max > 1) ? config.max : Infinity,
      total = 0,
      trimIdx = -1;

  // Walk backwards, summing tool response sizes in tokens (or chars)
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'tool') {
      total += toolSize(messages[i], maxTok, est);
      if (total > (maxTok != null ? maxTok : maxBytes) && trimIdx === -1) {
        trimIdx = i;
        break;
      }
    }
  }

  // If we need to trim, replace older tool responses
  if (trimIdx !== -1) {
    const trimCount = messages.filter((m, i) => i <= trimIdx && m.role === 'tool').length;
    Logger.log(`[tool_total] exceeded ${maxTok != null ? maxTok + ' tok' : maxBytes + ' bytes'} at index ${trimIdx}, trimming ${trimCount} tool response(s)`);
    const ret = [ ...messages ];
    for (let i = 0; i <= trimIdx; i++) {
      if (ret[i].role === 'tool') {
        ret[i] = { ...ret[i], content: TRIM_MSG, tokenCount: undefined };
      }
    }
    return { messages: ret };
  }

  return { messages };
};

module.exports = tool_total;
