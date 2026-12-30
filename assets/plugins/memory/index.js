const VALID_TYPES = ['user', 'feedback', 'project', 'reference'];

const DESCRIPTION = `# Memory System — Persistent Storage

Use proactively across conversations. Save: key project facts, architecture decisions, configs, user preferences, recurring patterns, and design rationale. Don't save: transient details, raw code dumps, or info already in SLOP.md/SYSTEM.md.

Best practices: call memory.list() first to avoid duplicates, use memory.read('<file>') before updating, use descriptive names like 'project-config.md', and keep entries concise but complete. Use memory.delete('<file>') to remove outdated or no-longer-relevant memories.`;

const PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['read', 'write', 'list', 'search', 'delete'] },
    file: { type: 'string' },
    content: { type: 'array', items: { type: 'string' } },
    query: { type: 'string' },
    summary: { type: 'string' },
    type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] }
  },
  required: ['action']
};

module.exports = { activate };

function activate(ctx) {
  /* Memory is config-gated: when disabled, the tool and command don't exist,
   * so they cost the model nothing. */
  if (ctx.settings.get('disabled') === true) {
    ctx.ui.message('Memory disabled by config.');
    return {};
  }

  /* The store for this project's memory directory. Lazy: the module is only
   * loaded when the plugin is enabled, and the instance is per call so a
   * long-lived session always sees the live config. The module is this
   * plugin's own file, and it takes ctx.log rather than importing a Logger —
   * core logging isn't reachable from a plugin. */
  let Memory = null;
  function memoryStore() {
    Memory = Memory || require('./memory.js');
    return new Memory({ config: ctx.config, log: ctx.log });
  }

  /* Format entries the same way the core tool did. */
  const formatEntries = (entries) =>
    entries.length
      ? entries.map(e => '- ' + e.summary + ' (' + e.file + ') [' + (e.type || 'uncategorized') + ']').join('\n')
      : null;

  /* One entry point for every action; both the tool and /memory route here.
   * `report` is the caller's status channel — the tool's ToolContext.message
   * for model calls, a no-op for the slash command, which only prints the
   * final string. */
  async function run(action, args, report = () => {}) {
    const memory = memoryStore();
    await memory.init();
    report({ state: 'spin', summary: action });

    let result;

    if (action === 'read') {
      if (!args.file) {
        result = 'Error: Missing file argument';
      } else {
        const content = memory.read(args.file);
        result = content ? content : 'Error: File "' + args.file + '" not found';
      }
    } else if (action === 'write') {
      if (!args.file || !args.content) {
        result = 'Error: Missing file or content argument';
      } else if (args.type && !VALID_TYPES.includes(args.type)) {
        result = 'Error: Invalid type. Use user, feedback, project, or reference';
      } else {
        memory.write(args.file, args.content.join('\n'), args.type, args.summary);
        result = 'Wrote to ' + args.file;
      }
    } else if (action === 'list') {
      const entries = memory.list();
      result = formatEntries(entries) || 'No memories';
    } else if (action === 'search') {
      if (!args.query) {
        result = 'Error: Missing query argument';
      } else {
        const found = memory.search(args.query);
        result = formatEntries(found) || 'No matches';
      }
    } else if (action === 'delete') {
      if (!args.file) {
        result = 'Error: Missing file argument';
      } else {
        try {
          memory.delete(args.file);
          result = 'Deleted ' + args.file;
        } catch (err) {
          result = 'Error: ' + err.message;
        }
      }
    } else {
      result = 'Error: Invalid action. Use read, write, list, search, or delete';
    }

    report({ state: 'done', summary: action });
    return result;
  }

  ctx.tools.register({
    name: 'Memory',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    ttl: 3,
    nounSingular: 'memory',
    nounPlural: 'memories',
    /* Replay-side twin of the handler's summary: the action alone. */
    replaySummary: (args) => args.action || 'unknown',
    /* Opt out of dedup. The base default canonicalizes via JSON.stringify of
     * the whole args, so two consecutive `list` calls (or two identical
     * `read`s) would look ~0.8 similar and trip the loop detector even though
     * re-reading after a write is the normal pattern here. */
    normalize: () => null,
    /* Progress goes to this call's ToolContext channel, not to PluginContext. */
    handler: async (args, toolCtx) => run(args.action || 'unknown', args, toolCtx.message)
  });

  ctx.commands.register({
    name: 'memory',
    hint: 'Interact with the memory system',
    handler: async (cmdCtx) => {
      const argstr = cmdCtx.args;
      if (!argstr || !argstr.length) {
        cmdCtx.ui.message('Usage: /memory <action> [args]\nActions: list, read <file>, write <file> <type> <content>, search <query>, delete <file>');
        return;
      }

      const parts = argstr.split(' ');
      const action = parts[0];
      let args;

      if (action === 'list') {
        args = { action };
      } else if (action === 'read') {
        args = { action, file: parts[1] };
      } else if (action === 'write') {
        const file = parts[1];
        const maybeType = parts[2];
        const type = maybeType && VALID_TYPES.includes(maybeType) ? maybeType : null;
        const content = type ? parts.slice(3).join(' ') : parts.slice(2).join(' ');
        args = { action, file, content: [content], type };
      } else if (action === 'search') {
        args = { action, query: parts.slice(1).join(' ') };
      } else if (action === 'delete') {
        args = { action, file: parts[1] };
      } else {
        cmdCtx.ui.message('Unknown action. Use list, read, write, search, or delete');
        return;
      }

      cmdCtx.ui.message(await run(action, args));
    }
  });

  return {};
}