/**
 * Narration plugin — a built-in core plugin.
 *
 * Watches the turn loop for long stretches of tool calls with no
 * user-facing message and nudges the model to fill the user in.
 *
 * Behavior:
 * - Counts *successful* tool results toward the threshold; failed ones
 *   don't count (invisible to the user) but also don't reset the
 *   stretch, so a failing loop eventually trips the nudge.
 * - Any user-facing (non-empty) model content resets the counter.
 * - A new agent turn resets everything.
 * - Once the threshold is reached, queues a nudge via ctx.nudge and
 *   resets, so silence that continues can trip the nudge again.
 *
 * Activated by the harness like any plugin: activate(ctx) registers hooks
 * on the scoped ctx.hooks (try/catch'd, auto-removed on dispose), talks
 * back only through ctx.nudge, and reads its threshold from ctx.settings.
 */
const DEFAULT_THRESHOLD = 8;

function activate(ctx) {
  // settings.* is this plugin's namespace (plugins.narrate.*); turning the
  // plugin off entirely is plugins.narrate.enabled, handled by the harness.
  // Read per-check so edits to plugins.narrate.threshold take effect
  // immediately, without a /reload.
  let silentToolCalls = 0;
  let spokeThisIteration = false;

  ctx.hooks.on('after_tool_call', ({ success }) => {
    if (success) silentToolCalls++;
  });
  ctx.hooks.on('before_message_add', ({ message }) => {
    if (message?.role === 'assistant'
        && typeof message.content === 'string'
        && message.content.trim()) {
      spokeThisIteration = true;
    }
  });
  ctx.hooks.on('before_agent_iteration', () => {
    if (spokeThisIteration) {
      spokeThisIteration = false;
      silentToolCalls = 0;
      return;
    }
    if (silentToolCalls >= (ctx.settings.get('threshold') ?? DEFAULT_THRESHOLD)) {
      ctx.nudge(
        `You have made ${silentToolCalls} successful tool calls ` +
        `without sending the user any message. Briefly narrate what you ` +
        `are doing and why, and confirm you are still working the agreed ` +
        `plan.`
      );
      silentToolCalls = 0;
    }
  });
  ctx.hooks.on('before_agent_turn', () => {
    silentToolCalls = 0;
    spokeThisIteration = false;
  });
}

module.exports = { activate };