const Hooks = require('../hooks.js');  // global singleton

/**
 * Narration plugin — a proto-plugin for Harness.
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
 * - Once the threshold is reached, queues a nudge via the nudge
 *   callback and resets, so silence that continues can trip the nudge
 *   again.
 *
 * The plugin registers itself on the global Hooks singleton and talks
 * back to the rest of the system only through injected callbacks
 * (like the summarize callback passed to context layers) — no Harness
 * internals required.
 */
class NarrationPlugin {
  static DEFAULT_THRESHOLD = 8;

  #silentToolCalls = 0;
  #spokeThisIteration = false;

  constructor({ threshold = NarrationPlugin.DEFAULT_THRESHOLD, nudge } = {}) {
    this.threshold = threshold;
    this.nudge = nudge || null;

    Hooks.on('after_tool_call', ({ success }) => {
      if (success) this.#silentToolCalls++;
    });
    Hooks.on('before_message_add', ({ message }) => {
      if (message?.role === 'assistant'
          && typeof message.content === 'string'
          && message.content.trim()) {
        this.#spokeThisIteration = true;
      }
    });
    Hooks.on('before_agent_iteration', () => {
      if (this.#spokeThisIteration) {
        this.#spokeThisIteration = false;
        this.#silentToolCalls = 0;
        return;
      }
      if (this.#silentToolCalls >= this.threshold && this.nudge) {
        this.nudge(
          `You have made ${this.#silentToolCalls} successful tool calls ` +
          `without sending the user any message. Briefly narrate what you ` +
          `are doing and why, and confirm you are still working the agreed ` +
          `plan.`
        );
        this.#silentToolCalls = 0;
      }
    });
    Hooks.on('before_agent_turn', () => {
      this.#silentToolCalls = 0;
      this.#spokeThisIteration = false;
    });
  }
}

module.exports = NarrationPlugin;