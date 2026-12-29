const test = require('node:test');
const assert = require('node:assert');
const { Config } = require('../src/core/config.js');
const { isToolOutputKey } = require('../src/core/program.js');

// `/config toolOutput.Bash.mode barrier` writes a leaf path under toolOutput.
// The renderer's change handler used to match only the exact key 'toolOutput',
// so the value was stored but the live groups were never re-rendered.
test('isToolOutputKey matches the whole toolOutput subtree, not just the root', () => {
  assert.equal(isToolOutputKey('toolOutput'), true);
  assert.equal(isToolOutputKey('toolOutput.Bash.mode'), true);
  assert.equal(isToolOutputKey('toolOutput.tools.Bash'), true);
  assert.equal(isToolOutputKey('toolOutputDefault'), false);
  assert.equal(isToolOutputKey('think'), false);
  assert.equal(isToolOutputKey('toolOutputx.Bash'), false);
});

test('Config: flat get/set behaves as before', () => {
  const c = new Config({ think: false, port: 11434 });
  assert.equal(c.get('think'), false);
  assert.equal(c.get('port'), 11434);
  assert.equal(c.get('missing'), undefined);
  c.set('think', true);
  assert.equal(c.get('think'), true);
});

// Config.get used to ignore its second argument, silently killing defaults at
// call sites like the plugin enable/disable lookup.
test('Config: get honors a default when the key is absent', () => {
  const c = new Config({});
  assert.equal(c.get('narration_plugin', true), true);
  c.set('narration_plugin', false);
  assert.equal(c.get('narration_plugin', true), false);
  // A stored null/false must not be replaced by the default.
  c.set('x', null);
  assert.equal(c.get('x', 'fallback'), null);
});

test('Config: dot paths reach nested settings', () => {
  const c = new Config({ toolOutput: { default: { mode: 'adaptive' }, Bash: { mode: 'adaptive' } } });
  assert.equal(c.get('toolOutput.Bash.mode'), 'adaptive');
  assert.deepEqual(c.get('toolOutput.default'), { mode: 'adaptive' });
  assert.equal(c.get('toolOutput.Zzz.mode', 'adaptive'), 'adaptive');
  assert.equal(c.get('nope.nope.mode', 'FALLBACK'), 'FALLBACK');
});

test('Config: setting a nested path keeps siblings intact', () => {
  const c = new Config({ toolOutput: { Bash: { mode: 'adaptive' } } });
  c.set('toolOutput.Grep.mode', 'summary');
  assert.equal(c.get('toolOutput.Grep.mode'), 'summary');
  assert.equal(c.get('toolOutput.Bash.mode'), 'adaptive');
});

test('Config: nested setting replaces a scalar at that path', () => {
  const c = new Config({ toolOutput: 'oops' });
  c.set('toolOutput.Bash.mode', 'list');
  assert.equal(c.get('toolOutput.Bash.mode'), 'list');
});

// A plugin's settings live under its own namespace, and the handle a plugin
// holds must not be able to reach into someone else's.
test('Config: pluginConfig scopes reads and writes to one plugin', () => {
  const c = new Config({ plugins: { todo: { create_threshold: 4 } } });
  const todo = c.pluginConfig('todo');
  assert.equal(todo.get('create_threshold'), 4);
  assert.equal(todo.get('missing', 6), 6, 'falls back like Config.get');
  assert.equal(todo.get('enabled', true), true, 'unset means enabled');

  todo.set('create_threshold', 2);
  assert.equal(c.get('plugins.todo.create_threshold'), 2, 'writes land in the shared config');
  assert.equal(c.pluginConfig('todo').get('create_threshold'), 2);

  const other = c.pluginConfig('memory');
  assert.equal(other.get('create_threshold', 'unset'), 'unset', 'no bleed between plugins');
  assert.equal(c.get('plugins.memory.create_threshold'), undefined);
});

test('Config: bundled defaults file covers every documented setting', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const defaults = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'assets', 'config.defaults.json'), 'utf8'));
  assert.ok(defaults.port && defaults.context_window);
  assert.equal(defaults.toolOutput.default.mode, 'adaptive');
  // Per-tool entries are opt-in. Shipping defaults for every tool would pin
  // each one to the global mode, so a user changing toolOutput.default.mode
  // would see nothing change.
  assert.equal(defaults.toolOutput.tools, undefined);
  // The default mode must be one the renderer actually implements.
  assert.ok(require('../src/lib/grouping.js').MODES.includes(defaults.toolOutput.default.mode));
});

test('Config: toolOutputMode resolves per-tool, then default, then fallback', () => {
  const c = new Config({
    toolOutput: {
      default: { mode: 'summary' },
      tools: { Bash: { mode: 'barrier' }, Read: { mode: 'list' } },
    },
  });
  assert.equal(c.toolOutputMode('Bash'), 'barrier');
  assert.equal(c.toolOutputMode('Read'), 'list');
  // Unconfigured tool falls back to the global default.
  assert.equal(c.toolOutputMode('Grep'), 'summary');
  assert.equal(c.toolOutputMode('Grep', 'adaptive'), 'summary');

  // Config keys are matched against the registered tool name, not the file.
  const i = new Config({ toolOutput: { tools: { search: { mode: 'coalesce' } } } });
  assert.equal(i.toolOutputMode('Search'), 'coalesce');

  // Missing config entirely.
  assert.equal(new Config({}).toolOutputMode('Bash'), 'adaptive');
  assert.equal(new Config({}).toolOutputMode('Bash', 'barrier'), 'barrier');
  // Garbage in the file must not leak a non-string mode into the renderer.
  assert.equal(new Config({ toolOutput: { tools: { Bash: 'nope' } } }).toolOutputMode('Bash'), 'adaptive');
});

test('Config: merge is recursive, so per-tool user settings keep their siblings', () => {
  const c = new Config({ toolOutput: { default: { mode: 'adaptive' }, tools: { Bash: { mode: 'adaptive' }, Read: { mode: 'adaptive' } } } });
  c.merge({ toolOutput: { tools: { Bash: { mode: 'barrier' } } } });
  assert.equal(c.get('toolOutput.tools.Bash.mode'), 'barrier');
  assert.equal(c.get('toolOutput.tools.Read.mode'), 'adaptive');
  assert.equal(c.get('toolOutput.default.mode'), 'adaptive');
  // A user overriding the global mode is the common case; it must survive,
  // and must not disturb a tool that was pinned explicitly.
  c.merge({ toolOutput: { default: { mode: 'list' } } });
  assert.equal(c.toolOutputMode('Bash'), 'barrier');
  assert.equal(c.toolOutputMode('Grep'), 'list');
  // Scalars and arrays replace rather than merge.
  c.merge({ think: true, yolo_mode: false });
  assert.equal(c.get('think'), true);
  assert.equal(c.get('yolo_mode'), false);
});
