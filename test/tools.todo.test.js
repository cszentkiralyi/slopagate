const test = require('node:test');
const Hooks = require('../src/lib/hooks.js');
const PluginState = require('../src/lib/plugin-state.js');
const Toolbox = require('../src/lib/toolbox.js');
const { Config } = require('../src/core/config.js');
const { PluginContext } = require('../src/lib/plugin-context.js');
const { activate } = require('../assets/plugins/todo/index.js');

/* Activate the todo plugin against a real Toolbox and a scratch PluginState,
 * returning the registered Todo tool plus the nudges it queued. */
function createPlugin(nudge = () => {}, settings = {}, state) {
  const toolbox = new Toolbox(null, []);
  const nudges = [];
  const harness = {
    nudge: (m) => nudges.push(m),
    ambientReminder: () => {},
    emitCommandMessage: () => {}
  };
  const ctx = new PluginContext({
    plugin: { name: 'todo' },
    harness,
    toolbox,
    commands: [],
    // A real Config: the plugin reads its settings through ctx.settings, which
    // only exists on a real Config (pluginConfig), and a stub would quietly
    // make every threshold read undefined.
    config: new Config({ plugins: { todo: settings } }),
    storage: state || new PluginState('todo-test-' + Math.random())
  });
  const handle = activate(ctx);
  return { todo: toolbox.get('Todo'), nudges, ctx, handle };
}

function parseItems(viewResult) {
  if (viewResult === '(empty)') return [];
  return viewResult.split('\n');
}

function edit(todo, content) {
  return todo.handler({ mode: 'edit', content });
}
function view(todo) {
  return todo.handler({ mode: 'view' });
}

test('todo: plugin registers the tool and the /todo command', (t) => {
  const { ctx } = createPlugin();
  t.assert.ok(ctx.tools, 'tools registry present');
});

test('todo: edit nudges with the updated compact list', (t) => {
  const { todo, nudges } = createPlugin((m) => nudges.push(m));
  const content = `- [ ] Buy groceries
- [x] Call dentist`;
  edit(todo, content);
  t.assert.equal(nudges.length, 1, 'should have 1 nudge');
  t.assert.ok(nudges[0].includes('Todo list updated:'), 'nudge should start with updated message');
  t.assert.ok(nudges[0].includes('- [ ] Buy groceries'), 'nudge should include unchecked item');
  t.assert.ok(nudges[0].includes('- [x] Call dentist'), 'nudge should include checked item');
});

test('todo: edit with all items checked triggers both nudges', (t) => {
  const { todo, nudges } = createPlugin((m) => nudges.push(m));
  edit(todo, '- [x] Item one\n- [x] Item two');
  t.assert.equal(nudges.length, 2, 'should have 2 nudges');
  t.assert.ok(nudges[0].includes('Todo list updated:'), 'first nudge is the updated list');
  t.assert.ok(nudges[1].includes('Todo list is fully completed'), 'second nudge is completion message');
});

test('todo: edit with mixed items triggers only updated-list nudge', (t) => {
  const { todo, nudges } = createPlugin((m) => nudges.push(m));
  edit(todo, '- [x] Done item\n- [ ] Pending item');
  t.assert.equal(nudges.length, 1, 'should have 1 nudge');
  t.assert.ok(nudges[0].includes('Todo list updated:'), 'nudge should be the updated list');
  t.assert.ok(!nudges[0].includes('fully completed'), 'should not include completion nudge');
});

test('todo: parse ignores leading non-item lines', (t) => {
  const { todo } = createPlugin();
  const content = `# My Todo List
Some preamble text here.

- [ ] First item
- [x] Second item`;
  edit(todo, content);
  const items = parseItems(view(todo));
  t.assert.equal(items.length, 2, 'should have 2 items');
  t.assert.equal(items[0], '- [ ] First item');
  t.assert.equal(items[1], '- [x] Second item');
});

test('todo: parse joins continuation lines into one item', (t) => {
  const { todo } = createPlugin();
  const content = `- [ ] Buy groceries
  with milk and eggs
  and bread too
- [x] Call dentist`;
  edit(todo, content);
  const items = parseItems(view(todo));
  t.assert.equal(items.length, 2, 'should have 2 items');
  t.assert.equal(items[0], '- [ ] Buy groceries with milk and eggs and bread too');
  t.assert.equal(items[1], '- [x] Call dentist');
});

test('todo: parse handles empty content', (t) => {
  const { todo } = createPlugin();
  edit(todo, '');
  t.assert.equal(view(todo), '(empty)', 'should be empty');
});

test('todo: parse handles null content', (t) => {
  const { todo } = createPlugin();
  edit(todo, null);
  t.assert.equal(view(todo), '(empty)', 'should be empty');
});

test('todo: parse handles content with no items', (t) => {
  const { todo } = createPlugin();
  edit(todo, 'This is just text with no todo items.');
  t.assert.equal(view(todo), '(empty)', 'should be empty');
});

test('todo: parse accepts both [x] and [X]', (t) => {
  const { todo } = createPlugin();
  const content = `- [x] Lowercase x
- [X] Uppercase X
- [ ] Active item`;
  edit(todo, content);
  const items = parseItems(view(todo));
  t.assert.equal(items.length, 3, 'should have 3 items');
  t.assert.equal(items[0], '- [x] Lowercase x');
  t.assert.equal(items[1], '- [X] Uppercase X');
  t.assert.equal(items[2], '- [ ] Active item');
});

test('todo: view returns concatenated items', (t) => {
  const { todo } = createPlugin();
  edit(todo, `- [ ] Item one
- [x] Item two
- [ ] Item three`);
  t.assert.equal(view(todo), '- [ ] Item one\n- [x] Item two\n- [ ] Item three');
});

test('todo: view returns (empty) when no items', (t) => {
  const { todo } = createPlugin();
  t.assert.equal(view(todo), '(empty)');
});

test('todo: edit with no content clears list', (t) => {
  const { todo } = createPlugin();
  edit(todo, '- [ ] Existing item');
  edit(todo, '');
  t.assert.equal(view(todo), '(empty)', 'should be cleared');
});

test('todo: parse strips whitespace from continuation lines', (t) => {
  const { todo } = createPlugin();
  const content = `- [ ] Task with
    heavy
    indentation
    continuation`;
  edit(todo, content);
  t.assert.equal(parseItems(view(todo))[0], '- [ ] Task with heavy indentation continuation');
});

test('todo: parse skips blank lines between items', (t) => {
  const { todo } = createPlugin();
  const content = `- [ ] First

- [x] Second`;
  edit(todo, content);
  const items = parseItems(view(todo));
  t.assert.equal(items.length, 2, 'should have 2 items');
  t.assert.equal(items[0], '- [ ] First');
  t.assert.equal(items[1], '- [x] Second');
});

test('todo: state persists across activation and is restored', (t) => {
  const state = new PluginState('todo-restore');
  const a = createPlugin(() => {}, {}, state);
  edit(a.todo, '- [ ] keep me');
  const b = createPlugin(() => {}, {}, state);
  t.assert.equal(view(b.todo), '- [ ] keep me', 'restored from storage');
});

test('todo: all-complete list auto-clears on next user message', (t) => {
  const { todo, ctx } = createPlugin();
  edit(todo, '- [x] only item');
  Hooks.emit('before_user_message', {});
  t.assert.equal(view(todo), '(empty)', 'cleared');
  t.assert.equal(ctx.storage.get('todos'), undefined, 'state deleted');
});
