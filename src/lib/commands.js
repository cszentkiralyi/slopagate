const fs = require('node:fs');
const ANSI = require('./ansi.js');
const Events = require('../events.js');
const Hooks = require('./hooks.js');
const { Logger, formatRelativeDate, formatDate, isRecent } = require('../util.js');

/* CommandContext is built by Harness#command() and passed to every handler:
 *   ctx.harness — the Harness
 *   ctx.args    — raw command arguments (bstr)
 *   ctx.config  — { get(key), set(key, value) } — set() persists and echoes
 *                 `${key} = ${value}` like the legacy handlers did
 *   ctx.events  — the Events emitter
 *   ctx.ui      — { message(content) } — emits via harness.emitCommandMessage
 *   ctx.hooks   — the Hooks bus
 *
 * Flavors:
 *   - bespoke: a `handler(ctx)` of your own.
 *   - value-list: a `config` declaration — one config key set from the
 *     arguments, with `possible` values and an optional `translate` map.
 *     Generated via configSetCommand().
 *   - toggle: a `toggle` declaration — flips a boolean config key, or sets
 *     it from a true/false argument. Generated via toggleCommand().
 *     The optional `event` is emitted after the flip.
 *
 * Commands registered by plugins must use these flavors (or a bespoke
 * handler) so the picker/argument UI stays uniform. */
function configSetCommand(key, allowedValues, translateFn) {
  return async function handler(ctx) {
    const bstr = ctx.args;
    if (!bstr || !bstr.length) {
      ctx.ui.message(`${key} = ${ctx.config.get(key)}`);
      return;
    }
    let value = bstr;
    const lower = bstr.toLowerCase();
    if (allowedValues.map(v => v.toLowerCase()).includes(lower)) {
      value = lower;
    } else {
      ctx.ui.message(`Invalid value. Allowed: ${allowedValues.join(', ')}`);
      return;
    }
    // Value parsing
    if (value === 'true') value = true;
    else if (value === 'false') value = false;
    else if (!isNaN(value) && value.length > 0) value = parseInt(value, 10);
    if (translateFn) value = translateFn(value);
    ctx.config.set(key, value);
    ctx.ui.message(`${key} = ${ctx.config.get(key)}`);
  };
}

/* Resolve a command's handler from its declaration: explicit handler wins,
 * then `config`, then `toggle`. Exported for plugin-registered commands. */
function resolveHandler(command) {
  if (typeof command.handler === 'function') return command.handler;
  if (command.config) return configSetCommand(command.config.key, command.config.possible, command.config.translate);
  if (command.toggle) return toggleCommand(command.toggle.key, command.toggle);
  return null;
}

function toggleCommand(key, options = {}) {
  const { event } = options;
  return async function handler(ctx) {
    const bstr = ctx.args;
    if (!bstr || !bstr.length) {
      const newValue = !ctx.config.get(key);
      ctx.config.set(key, newValue);
      if (event) ctx.events.emit(event, { enabled: newValue });
      return;
    }
    const lower = bstr.toLowerCase();
    const val = ['true', 'on'].includes(lower) ? true : ['false', 'off'].includes(lower) ? false : null;
    if (val === null) {
      ctx.ui.message(`Usage: /${key} [true|false]`);
      return;
    }
    ctx.config.set(key, val);
    if (event) ctx.events.emit(event, { enabled: val });
  };
}

const Commands = [
  
  {
    name: 'quit',
    silent: true,
    handler: async (ctx) => ctx.events.emit('program:quit')
  },
  
  {
    name: 'commands',
    hint: 'List available commands',
    handler: async (ctx) => {
      const lines = ctx.harness.commands
        .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
        .map(c => c.hint ? `/${c.name} - ${c.hint}` : `/${c.name}`)
        .join('\n');
      if (lines) {
        ctx.ui.message(lines);
      }
    }
  },
  
  {
    name: 'scroller',
    silent: true,
    hint: 'Open the full transcript scroller (all tool calls, most verbose)',
    handler: async (ctx) => ctx.events.emit('program:scroller')
  },

  {
    name: 'compact',
    hint: 'Compact the context window',
    handler: async (ctx) => {
      await ctx.harness.compact();
      // The summary lands in the master context; persist immediately so it
      // isn't lost if the process exits before the next turn's onTurnEnd.
      ctx.harness.saveSession();
    }
  },
  
  {
    name: 'context',
    hint: 'Display context window usage',
    handler: async (ctx) => {
      const harness = ctx.harness;
      let est = harness.agent?.context?.estimates ?? harness.context.estimates,
          win = est.context_window,
          sysTok = Math.floor(est.system_prompt),
          upTok = Math.floor(est.messages),
          genReserve = Math.floor(est.reserved),
          used = sysTok + upTok + genReserve,
          free = win - used,
          barLen = 40,
          bar = '',
          i, fillChar;
      
      // Build the bar
      let sysEnd = (sysTok / win) * barLen,
          upEnd = sysEnd + (upTok / win) * barLen,
          genEnd = upEnd + (genReserve / win) * barLen;
      bar += ANSI.fg('▐', 238);
      for (i = 0; i < barLen; i++) {
        if (i < sysEnd) {
          fillChar = ANSI.fg('█', 9);
        } else if (i < upEnd) {
          fillChar = ANSI.fg('█', 11);
        } else if (i < genEnd) {
          fillChar = ANSI.fg('█', 5);
        } else {
          fillChar = ANSI.fg('░', 238);
        }
        bar += fillChar;
      }
      bar += ANSI.fg('▌', 238);
      
      let pct = ((used / win) * 100).toFixed(1);
      let pctColor = used / win > 0.85 ? 1 : used / win > 0.7 ? 214 : null;
      
      let lines = [
        ANSI.bold(`Context Window: ${pctColor ? ANSI.fg(pct + '%', pctColor) : pct + '%'} used`),
        bar,
        '',
        `  ${ANSI.fg('█', 9)} system   ${sysTok} tokens`,
        `  ${ANSI.fg('█', 11)} messages ${upTok} tokens`,
        `  ${ANSI.fg('█', 5)} reserved ${genReserve} tokens`,
        `  ${ANSI.fg('░', 238)} free     ${free} tokens`,
        `  ${ANSI.fg('─', 238)} window   ${win} tokens total`
      ];
      
      ctx.ui.message(lines.join('\n'));
      ctx.events.emit('metrics:tokens', {});
    }
  },
  
  {
    name: 'transcript',
    handler: async (ctx) => {
      const harness = ctx.harness;
      const argstr = ctx.args;
      const now = new Date();
      const timestamp = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      const defaultFilename = `${timestamp}.transcript.json`;
      const useActive = argstr && (argstr.includes('--active') || argstr.includes('-a'));
      const filename = useActive ? argstr.replace(/--active|-a/g, '').trim() || defaultFilename : (argstr || defaultFilename);
      const source = useActive ? harness.session.messages : harness.session.history;
      const lines = [];
      for (const m of source) {
        if (!m.content) continue;
        const copy = { ...m };
        if (copy.role === 'tool') copy.content = copy.content.startsWith('Error') ? '[Error]' : '[Result]';
        lines.push(JSON.stringify(copy));
      }
      const transcript = lines.join('\n');
      try {
        fs.writeFileSync(filename, transcript, { encoding: 'utf-8' });
      } catch (err) {
        harness.emitCommandMessage(`Error writing file: ${err.message}`);
        return;
      }
      harness.emitCommandMessage(`Transcript written to ${filename}`);
    },
    hint: 'Dump session history to a file (default: YYMMDD-hhmm.transcript.json). Use --active or -a to export current context instead of full history.'
  },
  
  {
    name: 'memory',
    handler: async (ctx) => {
      const harness = ctx.harness;
      const argstr = ctx.args;
      if (!harness.config.get('memory')) {
        ctx.ui.message('Memory disabled.');
        return;
      }
      if (!argstr || !argstr.length) {
        ctx.ui.message('Usage: /memory <action> [args]\nActions: list, read <file>, write <file> <type> <content>, search <query>, delete <file>');
        return;
      }
      
      const parts = argstr.split(' ');
      const action = parts[0];
      
      const memoryTool = harness.toolbox.all().find(t => t.name === 'Memory');
      
      let response;
      if (action === 'list') {
        response = await memoryTool.handler({ action: 'list' }, memoryTool);
      } else if (action === 'read') {
        response = await memoryTool.handler({ action: 'read', file: parts[1] }, memoryTool);
      } else if (action === 'write') {
        const file = parts[1];
        const validTypes = ['user', 'feedback', 'project', 'reference'];
        const maybeType = parts[2];
        const type = maybeType && validTypes.includes(maybeType) ? maybeType : null;
        const content = type ? parts.slice(3).join(' ') : parts.slice(2).join(' ');
        response = await memoryTool.handler({ action: 'write', file, content: [content], type }, memoryTool);
      } else if (action === 'search') {
        response = await memoryTool.handler({ action: 'search', query: parts.slice(1).join(' ') }, memoryTool);
      } else if (action === 'delete') {
        response = await memoryTool.handler({ action: 'delete', file: parts[1] }, memoryTool);
      } else {
        ctx.ui.message('Unknown action. Use list, read, write, search, or delete');
        return;
      }
      ctx.ui.message(response);
    },
    hint: 'Interact with the memory system'
  },
  
  {
    name: 'think',
    hint: 'Toggle thinking mode',
    arguments: [{ name: 'state', possible: ['true', 'false'] }],
    toggle: { key: 'think' }
  },
  
  {
    name: 'yolo',
    hint: 'Toggle yolo mode (auto-approve all tool calls)',
    arguments: [{ name: 'state', possible: ['true', 'false'] }],
    toggle: { key: 'yolo_mode', event: 'yolo:toggle' }
  },
  
  {
    name: 'aggression',
    hint: 'Set aggression level',
    arguments: [{ name: 'level', possible: ['low', 'medium', 'high', 'xhigh'] }],
    config: { key: 'aggression_level', possible: ['xhigh', 'high', 'medium', 'low'] }
  },
  
  {
    name: 'effort',
    hint: 'Set reasoning budget effort level',
    arguments: [{ name: 'level', possible: ['minimal', 'low', 'medium', 'high', 'xhigh'] }],
    config: { key: 'reasoning_budget', possible: ['minimal', 'low', 'medium', 'high', 'xhigh'], translate: v => ({ minimal: 256, low: 512, medium: 1024, high: 2048, xhigh: 4096 }[v]) }
  },
  
  {
    name: 'bug',
    hint: 'Record a brief bug into bugs.jsonl for later',
    handler: async (ctx) => {
      const harness = ctx.harness;
      const description = ctx.args;
      if (!description || !description.length) {
        ctx.ui.message('Usage: /bug <description>');
        return;
      }
      const entry = JSON.stringify({
        description,
        timestamp: new Date().toISOString(),
        sessionId: harness.session?.id || null
      });
      try {
        fs.appendFileSync('./bugs.jsonl', entry + '\n');
      } catch (err) {
        fs.writeFileSync('./bugs.jsonl', entry + '\n');
      }
      ctx.ui.message(`Bug logged: ${description}`);
    }
  },

  {
    name: 'name',
    hint: 'Name the current session',
    arguments: [{ name: 'name' }],
    handler: async (ctx) => {
      const harness = ctx.harness;
      let name = ctx.args;
      const id = harness.session?.id;
      if (!id) {
        ctx.ui.message('No active session to name.');
        return;
      }
      name = (name || '').trim();
      if (!name) {
        ctx.ui.message('Usage: /name <name>');
        return;
      }
      harness.sessionManager.nameSession(id, name);
      harness.session.name = name;
      ctx.ui.message(`Session named: ${name}`);
    }
  },

  {
    name: 'sessions',
    hint: 'List all saved sessions',
    handler: async (ctx) => {
      const harness = ctx.harness;
      const sessions = harness.sessionManager.listSessions();
      if (sessions.length === 0) {
        ctx.ui.message('No saved sessions.');
        return;
      }
      const idWidth = Math.max(...sessions.map(s => s.id.length));
      const lines = sessions
        .map(s => {
          const modified = isRecent(s.modified) ? formatRelativeDate(s.modified) : formatDate(s.modified);
          let label = s.name || s.summary || '';
          if (s.name && s.summary) label += ` (${s.summary})`;
          if (!label) label = '(unnamed)';
          const head = `  ${s.id.padEnd(idWidth)}  modified: ${modified}`;
          return `${head}\n      ${label}`;
        })
        .join('\n');
      ctx.ui.message(`${sessions.length} session(s):\n${lines}`);
    }
  },

  {
    name: 'clean-sessions',
    hint: 'Clean up old sessions [maxCount]',
    handler: async (ctx) => {
      const harness = ctx.harness;
      const parts = (ctx.args || '').trim().split(/\s+/).filter(Boolean);
      const maxCount = parts[0] ? parseInt(parts[0], 10) : 20;
      if (isNaN(maxCount) || maxCount < 0) {
        ctx.ui.message('Usage: /clean-sessions [maxCount]\nDefault: keep the 20 most recent sessions');
        return;
      }
      const before = harness.sessionManager.listSessions().length;
      harness.sessionManager.cleanup({ maxCount });
      const removed = before - harness.sessionManager.listSessions().length;
      ctx.ui.message(`Cleaned up sessions: kept ${maxCount}, removed ${removed}.`);
    }
  },

  {
    name: 'reload',
    hint: 'Reload skills from disk',
    handler: async (ctx) => {
      await ctx.harness.reloadSkills();
    }
  },

  {
    name: 'todo',
    hint: 'View the current todo list',
    handler: async (ctx) => {
      const todoTool = ctx.harness.toolbox.all().find(t => t.name === 'Todo');
      if (!todoTool) {
        ctx.ui.message('Todo tool not available.');
        return;
      }
      const result = await todoTool.handler({ mode: 'view' }, todoTool);
      ctx.ui.message(result);
    }
  }

];

module.exports = Commands;
module.exports.resolveHandler = resolveHandler;
module.exports.configSetCommand = configSetCommand;
module.exports.toggleCommand = toggleCommand;