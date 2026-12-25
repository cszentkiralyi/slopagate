const { Logger } = require('../../util.js');
const Tool = require('../../tools/tool.js');

const TRIM_MSG = Tool.TRIM_MSG;
const TRIM_MSG_LEN = TRIM_MSG.length;

const trim = (s, start, end) => {
  return s.substring(0, start) + TRIM_MSG + s.substring(end);
};

// Fractional budgets are TOKEN budgets: max * context_window tokens.
// (Historically they were scaled to chars via * 3.5, which silently made
// a 1/10 config a ~35%-of-window token cap — the bug behind session
// c8606c2cf5c52304's 51k-token tool result.) Absolute budgets (max > 1)
// stay char counts; the trim keeps head and tail, so a single pass can
// leave ~2x max chars.
// estimate comes from the compaction arg (context.js passes a wrapper around
// Context.estimate); requiring Context here would be a module-level circular
// require that resolves to undefined.
const tool_length = ({ messages, config, context_window, estimate }) => {
  let max = (config.max > 1) ? config.max : (config.max * context_window * 3.5),
      ret = [],
      len, d, start, end, next, args, arg,
      c, i, j, k, m, t, u;
  for (i = messages.length - 1; i >= 0; i--) {
    m = messages[i];
    if (!m.content) { ret.unshift(m); continue; }
    len = m.content.length;
    if (config.max <= 1) {
      // Token-based budget: trim only while the estimate exceeds max tokens.
      // The trim keeps head and tail, so repeat (halving) until under budget
      // or the content is too small to trim further.
      const maxTok = config.max * context_window;
      let tok = m.tokenCount || estimate(m.content);
      while (tok > maxTok && len > TRIM_MSG_LEN + 64) {
        const target = Math.max(TRIM_MSG_LEN + 2, Math.floor(len / 2));
        const keep = Math.max(1, Math.floor((target - TRIM_MSG_LEN) / 2));
        start = Math.max(0, Math.floor((len - keep) / 2 - TRIM_MSG_LEN / 2) - 1);
        end = Math.ceil((len + keep) / 2 + TRIM_MSG_LEN / 2 + 1);
        m = { ...m };
        m.content = trim(m.content, start, end);
        len = m.content.length;
        tok = m.tokenCount = estimate(m.content);
      }
      if (m.content !== messages[i].content) {
        Logger.log(`[tool_length] (maxTok=${maxTok}) reduced index ${i} from ${messages[i].content.length} to ${len} chars (${tok} tok)`);
      }
    } else if (len > max) {
      d = len - max;
      start = Math.floor((len - d) / 2 - (TRIM_MSG_LEN / 2) - 1);
      end = Math.ceil((len / 2) + (d / 2) + (TRIM_MSG_LEN / 2) + 1)
      m = { ...m };
      m.content = trim(m.content, start, end);
      Logger.log(`[tool_length] (max=${max}) reduced index ${i} from ${len} to ${m.content.length}`);
    }
    /*
    if (m.tool_calls) {
      for (j = m.tool_calls.length - 1; j >= 0; j--) {
        next = null;
        c = m.tool_calls[j];
        if (c.function.name === 'Edit'
            && (args = c.arguments)
            && Object.values(c.arguments).some(v => v.length > max)) {
          u = true;
          next = [ ...(m.tool_calls) ];
          c = { ...next.tool_calls };
          c.args = args = [ ...args ];
          next.splice(j, 1, c);
          for (k = args.length - 1; k >= 0; k--) {
            arg = c.arguments[k];
            if (typeof arg === 'string' && (len = arg.length) > max) {
              start = Math.floor((len - max) / 2 - (TRIM_MSG_LEN / 2) - 1);
              end = Math.ceil((len - start - (max / 2)) - (TRIM_MSG_LEN / 2) - 1);
              c.arguments[k] = trim(arg, start, end);
      Logger.log(`[tool_length] reduced argument from ${len} to ${c.arguments[k].length}`);
            }
          }
        }
        if (next) {
          m = { ...m };
          m.tool_calls = next;
        }
      }
    }
    */
    
    ret.unshift(m);
  }
  
  return { messages: ret };
};

module.exports = tool_length;