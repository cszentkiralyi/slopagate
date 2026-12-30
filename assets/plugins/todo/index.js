const TRUNCATE_LIMIT = 70;
const MIN_APPROVED_LENGTH = 5;
/* Tools that change the project. mutationCount counts these, and only these:
 * the nag is about untracked *work*, so a read must never trip it. Inverting
 * the test means an unknown or new tool counts as a write — the nag might fire
 * spuriously, which is the cheap error. Enumerating readers instead would fail
 * the other way and let a real mutation slip through uncounted. */
const MUTATION_TOOLS = new Set([
  'Edit', 'Bash'
]);
const DESCRIPTION = '# Todo System — Persistent Task Tracker\n\nUse proactively to track tasks across conversations. Save: action items, multi-step plans, and tasks needing follow-up. Don\'t save: transient details or info already resolved.\n\nBest practices: call with mode "edit" to set the full list, and "view" to check status. Keep items concise and actionable.';

const PARAMS = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['edit', 'view'] },
    content: { type: 'string' }
  },
  required: ['mode']
};

/* Truncate to the first unchecked item, then cap the rest. */
function compactList(items) {
  if (items.length === 0) return '(empty)';
  let foundUnchecked = false;
  return items.map(item => {
    if (!item.startsWith('- [x') && !item.startsWith('- [X') && !foundUnchecked) {
      foundUnchecked = true;
      return item;
    }
    return item.length > TRUNCATE_LIMIT ? item.slice(0, TRUNCATE_LIMIT) + '…' : item;
  }).join('\n');
}

/* Checkbox-list parser: a line starting "- [ ]" opens an item, following
 * indented lines continue it. */
function parse(content) {
  if (!content) return [];
  const items = [];
  let current = null;
  let started = false;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    const isOpenBox = trimmed.startsWith('- [ ') || trimmed.startsWith('- [x') || trimmed.startsWith('- [X');
    if (isOpenBox) {
      if (current !== null) items.push(current);
      started = true;
      current = trimmed;
    } else if (started && current !== null) {
      if (trimmed) current += ' ' + trimmed;
    }
  }
  if (current !== null) items.push(current);
  return items;
}

module.exports = { activate };

function activate(ctx) {
  let todos = [];
  let mutationCount = 0;
  let nextNudgeThreshold = null;
  let nudgeGiven = 0;
  let nextEditNudgeThreshold = null;
  let editNudgeGiven = 0;
  let lastNudgeType = null;
  let lastNudgeSnapshot = null;

  const snapshot = () => todos.map(i => i.trim()).join('\n');
  const isDone = (i) => i.startsWith('- [x') || i.startsWith('- [X');

  /* Restore before the model ever sees the list. */
  const restored = ctx.storage.get('todos');
  if (Array.isArray(restored)) todos = restored.map(i => String(i).trim()).filter(Boolean);

  /* Did the model act on a nudge? Diagnostics only: this reports on nudges the
   * model already saw, so it belongs in the debug log (as it did before the
   * plugin migration, via Logger) and never on the user's screen. */
  function logNudgeResponse() {
    if (lastNudgeSnapshot === null) return;
    const acted = snapshot() !== lastNudgeSnapshot;
    ctx.log('nudge response: model ' + (acted ? 'acted on' : 'ignored') + ' ' + lastNudgeType + ' nudge (' + mutationCount + ' mutations since)');
    lastNudgeSnapshot = null;
  }

  ctx.tools.register({
    name: 'Todo',
    description: DESCRIPTION,
    parameters: PARAMS,
    ttl: 5,
    nounSingular: 'todo',
    nounPlural: 'todos',

    /* Gate the new list, not the (empty) existing one. Returns the array shape
     * both callers read; null means no approval. No `parents`: a todo list
     * has no broader scope to offer as a standing approval (Edit gives parent
     * directories, Bash gives word prefixes), and the pre-plugin version
     * referenced a `listFiles` method that never existed, so this field was
     * always undefined. */
    permissions(args) {
      if (args.mode !== 'edit' || !args.content) return null;
      if (todos.length > 0) return null;
      if (parse(args.content).length <= MIN_APPROVED_LENGTH) return null;
      return [{ scope: 'Todo list update:\n' + args.content }];
    },

    handler(args) {
      if (args.mode === 'edit') {
        todos = parse(args.content);
        if (todos.length === 0) {
          nudgeGiven = 0;
          nextNudgeThreshold = null;
        }
        mutationCount = 0;
        ctx.nudge('Todo list updated:\n' + compactList(todos));
        editNudgeGiven = 0;
        nextEditNudgeThreshold = null;
        ctx.storage.set('todos', todos);
        const allDone = todos.length > 0 && todos.every(isDone);
        if (allDone) {
          ctx.nudge("Todo list is fully completed. Use the Todo tool to uncheck any items that weren't actually finished, or add new items if needed. If accurate, continue.");
        }
        return 'Todo list updated (' + todos.length + ' items).';
      }
      if (args.mode === 'view') {
        return todos.length > 0 ? todos.join('\n') : '(empty)';
      }
      return 'Error: Invalid mode. Use "edit" or "view".';
    }
  });

  ctx.commands.register({
    name: 'todo',
    hint: 'View the current todo list',
    handler: async () => {
      ctx.ui.message(todos.length > 0 ? todos.join('\n') : '(empty)');
    }
  });

  /* Snapshot on save so the list survives the session. */
  ctx.hooks.on('before_agent_iteration', () => {
    if (todos.length > 0) {
      if (editNudgeGiven >= 2) return;
      if (nextEditNudgeThreshold === null) {
        nextEditNudgeThreshold = ctx.settings.get('edit_threshold');
      }
      if (mutationCount >= nextEditNudgeThreshold) {
        lastNudgeType = 'edit';
        lastNudgeSnapshot = snapshot();
        ctx.nudge('You\'ve made ' + mutationCount + ' write operations without updating your todo list. Use the Todo tool to update it, then continue.');
        editNudgeGiven++;
        if (editNudgeGiven === 1) nextEditNudgeThreshold *= 2;
      }
      return;
    }
    if (nudgeGiven >= 1) return;
    if (nextNudgeThreshold === null) {
      nextNudgeThreshold = ctx.settings.get('create_threshold');
    }
    if (mutationCount >= nextNudgeThreshold) {
      lastNudgeType = 'create';
      lastNudgeSnapshot = snapshot();
      ctx.nudge('You\'ve made ' + mutationCount + ' write operations without setting a todo list. Use the Todo tool to create one, then continue.');
      nudgeGiven++;
    }
  });

  ctx.hooks.on('after_tool_call', ({ toolCall, success }) => {
    if (success && MUTATION_TOOLS.has(toolCall.function.name)) {
      mutationCount++;
      if (lastNudgeSnapshot !== null) logNudgeResponse();
    }
  });

  ctx.hooks.on('before_user_message', () => {
    if (todos.length === 0) return;
    /* Auto-clear once everything is checked off. */
    if (todos.every(isDone)) {
      todos = [];
      ctx.storage.delete('todos');
      return;
    }
    const incomplete = todos.filter(i => !isDone(i)).length;
    if (mutationCount > 0 && editNudgeGiven < 1) {
      ctx.harness.ambientReminder('You\'ve made ' + mutationCount + ' change' + (mutationCount === 1 ? '' : 's') + ' since your todo list was last updated.');
    }
    ctx.harness.ambientReminder('[Todo]\n' + compactList(todos));
  });

  ctx.hooks.on('before_agent_turn', () => {
    /* Reset the create nudge each turn while no list exists. */
    if (todos.length === 0) {
      nudgeGiven = 0;
      nextNudgeThreshold = null;
    }
  });

  return {
    dispose() {
      ctx.storage.set('todos', todos);
    },
    get todos() { return todos.length > 0 ? [...todos] : null; }
  };
}