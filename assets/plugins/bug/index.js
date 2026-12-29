/* /bug — append a one-line record of an observed bug to bugs.jsonl.
 *
 * A development tool, not a feature: it writes to the current project
 * directory, so it is only useful in a repository you are developing. That
 * is expected here — it was extracted from core precisely because it is a
 * devtool, and it is fine that it does nothing elsewhere.
 *
 * It is command-only. A bug is something the operator observed; letting the
 * model write into the operator's triage file would be backwards.
 */

const fs = require('node:fs');

function activate(ctx) {
  const FILE = 'bugs.jsonl';

  ctx.commands.register({
    name: 'bug',
    hint: 'Record a brief bug into bugs.jsonl for later',
    handler: async (cmdCtx) => {
      const description = (cmdCtx.args || '').trim();
      if (!description) {
        cmdCtx.ui.message('Usage: /bug <description>');
        return;
      }

      const entry = JSON.stringify({
        description,
        timestamp: new Date().toISOString(),
        sessionId: cmdCtx.harness?.session?.id || null
      });

      try {
        fs.appendFileSync(FILE, entry + '\n');
      } catch {
        /* No file yet — this is the first entry of the session. */
        fs.writeFileSync(FILE, entry + '\n');
      }
      cmdCtx.ui.message(`Bug logged: ${description}`);
    }
  });
}

module.exports = { activate };