const { Logger } = require('../../util.js');
const Tool = require('../../tools/tool.js');
const Context = require('../context.js');

const tool_total = ({ messages, config, context_window }) => {
  // Fractional budgets are TOKEN budgets: max * context_window tokens
  // (previously scaled to chars via * 3.5, making the medium 1/2 budget
  // ~175% of the window in tokens — effectively dead). Absolute budgets
  // (max > 1) stay char counts.
  const maxTok = (config.max > 1) ? null : (config.max * context_window);
  let maxBytes = (config.max > 1) ? config.max : Infinity,
      total = 0,
      trimIdx = -1;

  // Walk backwards, summing tool response sizes in tokens (or chars)
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'tool' && messages[i].content !== Tool.TRIM_MSG) {
      const m = messages[i];
      total += maxTok != null
        ? (m.tokenCount || Context.estimate(m.content))
        : (m.content || '').length;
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
        ret[i] = { ...ret[i], content: Tool.TRIM_MSG };
      }
    }
    return { messages: ret };
  }

  return { messages };
};

module.exports = tool_total;
