const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PluginManager = require('../src/lib/plugin-manager.js');
const Toolbox = require('../src/lib/toolbox.js');
const PluginState = require('../src/lib/plugin-state.js');
const { Config } = require('../src/core/config.js');

/* Discovery is the gate in front of everything else: one broken plugin must
 * cost one plugin, not the whole load. */
function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'slop-plugins-'));
}

function plugin(root, dirname, manifest, { main = 'index.js', mainSource } = {}) {
  const dir = path.join(root, dirname);
  fs.mkdirSync(dir, { recursive: true });
  if (manifest !== null) fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
  if (mainSource !== null) fs.writeFileSync(path.join(dir, main), mainSource || 'module.exports = {};');
  return dir;
}

/* Scratch dirs live inside one root so a nested test can point at both a
 * user-level and a project-level plugin dir without touching $HOME. */
function scan(dirs) {
  const warnings = [];
  const entries = new PluginManager({ warn: (m) => warnings.push(m), dirs }).discover();
  return { entries, warnings };
}

test('a valid plugin is discovered with an absolute main path', () => {
  const root = scratch();
  const dir = plugin(root, 'demo', { name: 'demo', main: 'index.js', version: '1.2.3' });

  const { entries, warnings } = scan([root]);
  assert.equal(warnings.length, 0);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'demo');
  assert.equal(entries[0].version, '1.2.3');
  assert.equal(entries[0].main, path.join(dir, 'index.js'));
  assert.ok(path.isAbsolute(entries[0].main), 'main is resolved against the plugin dir');
  assert.equal(entries[0].dir, dir);
});

test('a missing or empty plugin dir is not an error', () => {
  const root = scratch();
  const { entries, warnings } = scan([path.join(root, 'nope'), root]);
  assert.equal(entries.length, 0);
  assert.equal(warnings.length, 0);
});

test('a plain directory with no manifest is skipped silently', () => {
  const root = scratch();
  fs.mkdirSync(path.join(root, 'not-a-plugin'), { recursive: true });
  const { entries, warnings } = scan([root]);
  assert.equal(entries.length, 0);
  assert.equal(warnings.length, 0, 'only real problems get a warning');
});

test('one bad manifest is skipped and the rest still load', () => {
  const root = scratch();
  plugin(root, 'good-a', { name: 'good-a', main: 'index.js' });
  fs.mkdirSync(path.join(root, 'bad-b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bad-b', 'plugin.json'), '{ not json');
  plugin(root, 'good-c', { name: 'good-c', main: 'index.js' });

  const { entries, warnings } = scan([root]);
  assert.deepEqual(entries.map((e) => e.name), ['good-a', 'good-c'], 'continue past the failure');
  assert.equal(warnings.length, 1, 'and say why');
  assert.match(warnings[0], /bad plugin\.json/);
});

test('a manifest whose name does not match its directory is rejected', () => {
  const root = scratch();
  plugin(root, 'real-dir', { name: 'other-name', main: 'index.js' });
  const { entries, warnings } = scan([root]);
  assert.equal(entries.length, 0, 'the directory name is the identity');
  assert.match(warnings[0], /directory name is "real-dir"/);
});

test('a manifest with a bad name or missing main is rejected', () => {
  const root = scratch();
  plugin(root, 'ok', { name: 'Ok', main: 'index.js' });
  plugin(root, 'nomains', { name: 'nomains' });
  plugin(root, 'emptymain', { name: 'emptymain', main: '' });
  const { entries, warnings } = scan([root]);
  assert.equal(entries.length, 0);
  assert.equal(warnings.length, 3);
  assert.match(warnings.join('\n'), /must match \[a-z0-9-\]\+/);
  assert.match(warnings.join('\n'), /requires "main"/);
});

test('a manifest pointing at a missing main file is rejected', () => {
  const root = scratch();
  plugin(root, 'ghost', { name: 'ghost', main: 'nope.js' }, { mainSource: null });
  const { entries, warnings } = scan([root]);
  assert.equal(entries.length, 0);
  assert.match(warnings[0], /main "nope\.js" not found/);
});

test('a later directory overrides an earlier same-named plugin, with a warning', () => {
  const root = scratch();
  const user = path.join(root, 'user');
  const project = path.join(root, 'project');
  plugin(user, 'user', { name: 'user', main: 'index.js' });
  plugin(project, 'user', { name: 'user', main: 'index.js' });
  plugin(project, 'only-in-project', { name: 'only-in-project', main: 'index.js' });

  const { entries, warnings } = scan([user, project]);
  assert.equal(entries.length, 2);
  assert.equal(entries.find((e) => e.name === 'user').dir, path.join(project, 'user'),
    'the later directory wins');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /overrides/);
});

/* --- loading: discovery is only half the gate. A plugin that requires or
 * activates badly must cost itself, not the session. --- */

/* A real Harness: setPluginDirs()/loadPlugins() write private #pluginDirs
 * state, so a prototype-faked instance can't be used. The constructor already
 * runs a load, so start it pointed at an empty dir and capture the command
 * channel loadPlugins() reports through. */
function loaderHarness(configOverrides = {}) {
  const Harness = require('../src/lib/harness.js');
  const { Config } = require('../src/core/config.js');
  const Events = require('../src/events.js');

  const messages = [];
  const listener = ({ content }) => messages.push(content);
  Events.on('command:run', listener);

  const h = new Harness({
    config: new Config({ plugins: { memory: { disabled: true } }, ...configOverrides }),
    session: {},
    commands: []
  });
  h.setPluginDirs([scratch()]);
  h.unloadPlugins();
  h.emitCommandMessage = (content) => messages.push(content);

  return {
    h,
    messages,
    close: () => Events.off('command:run', listener)
  };
}

function writePlugin(dir, name, source, manifest = {}) {
  plugin(dir, name, { name, main: 'index.js', ...manifest });
  fs.writeFileSync(path.join(dir, name, 'index.js'), source);
}

test('a plugin that throws on require is skipped and the rest still load', () => {
  const root = scratch();
  writePlugin(root, 'broken', 'throw new Error("boom on require");');
  writePlugin(root, 'fine', `module.exports = { activate(ctx) { ctx.name = ctx.name; } };`);

  const { h, messages, close } = loaderHarness();
  h.setPluginDirs([root]);
  h.loadPlugins();

  assert.deepEqual(h.loadedPlugins.map((p) => p.name), ['fine'], 'the good one still loads');
  assert.ok(messages.some((m) => /broken" failed to load/.test(m)), 'and the bad one is reported');
  close();
});

test('a plugin with no activate() export is skipped', () => {
  const root = scratch();
  writePlugin(root, 'notamodule', 'module.exports = { hello: 1 };');
  const { h, messages, close } = loaderHarness();
  h.setPluginDirs([root]);
  h.loadPlugins();
  assert.deepEqual(h.loadedPlugins, []);
  assert.ok(messages.some((m) => /does not export activate/.test(m)));
  close();
});

test('a plugin that throws during activate() is skipped, not fatal', () => {
  const root = scratch();
  writePlugin(root, 'bad', 'module.exports = { activate() { throw new Error("activate boom"); } };');
  writePlugin(root, 'good', 'module.exports = { activate() { return { dispose() {} } } };');
  const { h, messages, close } = loaderHarness();
  h.setPluginDirs([root]);
  h.loadPlugins();
  assert.deepEqual(h.loadedPlugins.map((p) => p.name), ['good']);
  assert.ok(messages.some((m) => /bad" failed to activate/.test(m)));
  close();
});

test('a module that exports a bare function is accepted as activate', () => {
  const root = scratch();
  writePlugin(root, 'bare', 'module.exports = function (ctx) { return { dispose() {} } };');
  const { h, close } = loaderHarness();
  h.setPluginDirs([root]);
  h.loadPlugins();
  assert.deepEqual(h.loadedPlugins.map((p) => p.name), ['bare']);
  close();
});

test('every plugin gets a fresh context bound to its own storage', () => {
  const root = scratch();
  writePlugin(root, 'a', 'module.exports = { activate(ctx) { ctx.storage.set("k", ctx.name); } };');
  writePlugin(root, 'b', 'module.exports = { activate(ctx) { ctx.storage.set("k", ctx.name); } };');
  const { h, close } = loaderHarness();
  h.setPluginDirs([root]);
  h.loadPlugins();

  const a = h.loadedPlugins.find((p) => p.name === 'a');
  const b = h.loadedPlugins.find((p) => p.name === 'b');
  assert.equal(a.storage.get('k'), 'a', 'storage is per plugin');
  assert.equal(b.storage.get('k'), 'b');
  assert.notEqual(a.storage, b.storage);
  close();
});

test('reload drops the require cache so a disk edit takes effect', () => {
  const root = scratch();
  const dir = plugin(root, 'edited', { name: 'edited', main: 'index.js' },
    { mainSource: 'module.exports = { activate() { return { version: "v1" } } };' });

  const { h, close } = loaderHarness();
  h.setPluginDirs([root]);
  h.loadPlugins();
  assert.equal(h.loadedPlugins[0].handle.version, 'v1');

  // Edit on disk, exactly as /reload would after the user saves a file.
  fs.writeFileSync(path.join(dir, 'index.js'),
    'module.exports = { activate() { return { version: "v2" } } };');
  h.unloadPlugins();
  h.loadPlugins();
  assert.equal(h.loadedPlugins[0].handle.version, 'v2', 'the reloaded plugin is the new code');
  close();
});

test('unloading removes the tools, commands and hooks a plugin registered', () => {
  const root = scratch();
  writePlugin(root, 'greeter', `
    module.exports = {
      activate(ctx) {
        ctx.tools.register({
          name: 'Greet', description: 'say hi',
          parameters: { type: 'object', properties: {} },
          handler: async () => 'hi'
        });
        ctx.commands.register({ name: 'hi', handler: () => {} });
        return { dispose() {} };
      }
    };
  `);
  const { h, close } = loaderHarness();
  h.setPluginDirs([root]);
  h.loadPlugins();

  assert.ok(h.toolbox.names().includes('Greet'), 'the tool is registered');
  assert.ok(h.commands.some((c) => c.name === 'hi'), 'the command is registered');

  h.unloadPlugins();
  assert.ok(!h.toolbox.names().includes('Greet'), 'the tool is gone');
  assert.ok(!h.commands.some((c) => c.name === 'hi'), 'the command is gone');
  assert.deepEqual(h.loadedPlugins, []);
  close();
});

/* Turning a plugin off is a config edit plus /reload: the flag is checked
 * before activation, so a disabled plugin never registers anything. */
function disabledHarness(root, configOverrides) {
  const { h, close } = loaderHarness(configOverrides);
  h.setPluginDirs([root]);
  h.loadPlugins();
  return { h, close };
}

test('plugins.<name>.disabled true skips the plugin entirely', () => {
  const root = scratch();
  writePlugin(root, 'greeter', `
    module.exports = {
      activate(ctx) {
        ctx.tools.register({
          name: 'Greet', description: 'say hi',
          parameters: { type: 'object', properties: {} },
          handler: async () => 'hi'
        });
        return { dispose() {} };
      }
    };
  `);
  const { h, close } = disabledHarness(root, {
    plugins: { greeter: { disabled: true } }
  });

  assert.deepEqual(h.loadedPlugins, [], 'the plugin never activates');
  assert.ok(!h.toolbox.names().includes('Greet'), 'and registers nothing');
  close();
});

test('a plugin with no flag at all runs — the dropped-in case', () => {
  const root = scratch();
  writePlugin(root, 'greeter',
    'module.exports = { activate() { return { dispose() {} }; } };');
  const { h, close } = disabledHarness(root);
  assert.deepEqual(h.loadedPlugins.map((p) => p.name), ['greeter']);
  close();
});

/* The reason the flag is inverted: a plugin dropped into ~/.slopagate/plugins
 * has no entry in the bundled defaults, so the *absence* of the key has to
 * mean "runs" rather than relying on a default nobody can see. */
test('flipping disabled and reloading is the whole enable/disable flow', () => {
  const root = scratch();
  writePlugin(root, 'greeter', `
    module.exports = {
      activate(ctx) {
        ctx.tools.register({
          name: 'Greet', description: 'say hi',
          parameters: { type: 'object', properties: {} },
          handler: async () => 'hi'
        });
        return { dispose() {} };
      }
    };
  `);
  const on = loaderHarness();
  const off = loaderHarness({ plugins: { greeter: { disabled: true } } });

  for (const { h } of [on, off]) {
    h.setPluginDirs([root]);
    h.loadPlugins();
  }
  assert.ok(on.h.toolbox.names().includes('Greet'));
  assert.ok(!off.h.toolbox.names().includes('Greet'));
  on.close();
  off.close();
});

/* Only a real "true" disables. A quoted "false" in JSON must not read as
 * "the flag is set" and turn a plugin off. */
test('disabled false does not disable, in any spelling', () => {
  const root = scratch();
  writePlugin(root, 'greeter',
    'module.exports = { activate() { return { dispose() {} }; } };');

  for (const flag of [false, 'false', 0, null, 'no']) {
    const { h, close } = loaderHarness({ plugins: { greeter: { disabled: flag } } });
    h.setPluginDirs([root]);
    h.loadPlugins();
    assert.deepEqual(h.loadedPlugins.map((p) => p.name), ['greeter'],
      `disabled: ${JSON.stringify(flag)} still runs the plugin`);
    close();
  }

  for (const flag of [true, 'true']) {
    const { h, close } = loaderHarness({ plugins: { greeter: { disabled: flag } } });
    h.setPluginDirs([root]);
    h.loadPlugins();
    assert.deepEqual(h.loadedPlugins, [], `disabled: ${JSON.stringify(flag)} disables it`);
    close();
  }
});

test('a plugin reads its own settings from ctx.settings, namespaced', () => {
  const root = scratch();
  writePlugin(root, 'tuned', `
    module.exports = {
      activate(ctx) {
        ctx.ui.message(JSON.stringify({
          create: ctx.settings.get('create_threshold'),
          edit: ctx.settings.get('edit_threshold', 4),
          window: ctx.config.get('context_window')
        }));
        return { dispose() {} };
      }
    };
  `);
  const { h, messages, close } = loaderHarness({
    context_window: 32000,
    plugins: { tuned: { create_threshold: 2 } }
  });
  h.setPluginDirs([root]);
  h.loadPlugins();

  const [report] = messages.map((m) => JSON.parse(m.replace(/^\[tuned\] /, '')));
  assert.equal(report.create, 2, 'plugins.tuned.create_threshold');
  assert.equal(report.edit, 4, 'falls back like any Config read');
  assert.equal(report.window, 32000, 'ctx.config still reaches the whole tree');
  close();
});

test('a plugin tool gets the harness per call, on its ToolContext', () => {
  // The tool instance carries no harness (a plugin registers a spec, not an
  // instance); the harness arrives with each call. Anything a plugin handler
  // reaches for has to be there, or it silently reads undefined.
  const root = scratch();
  writePlugin(root, 'peek', `
    module.exports = {
      activate(ctx) {
        ctx.tools.register({
          name: 'Peek', description: 'report what the call context carries',
          parameters: { type: 'object', properties: {} },
          handler: async (args, tc) => JSON.stringify({
            harness: !!tc.harness, temppath: typeof tc.temppath,
            config: !!tc.config, args: args
          })
        });
        return { dispose() {} };
      }
    };
  `);
  const { h, close } = loaderHarness();
  h.setPluginDirs([root]);
  h.loadPlugins();

  const tool = h.toolbox.get('Peek');
  assert.equal(tool.harness, null, 'the instance carries no harness');
  return tool.run({ q: 1 }, new (require('../src/tools/tool.js').ToolContext)({ harness: h }))
    .then((out) => {
      const reported = JSON.parse(out);
      assert.equal(reported.harness, true, 'the call context carries the harness');
      assert.equal(reported.args.q, 1);
      close();
    });
});

/* --- dedup: checkDedup runs on every tool call, so a tool whose normalize()
 * returns a bare string (the base default, which is what a plugin tool falls
 * back to) must not take the harness down with it. --- */
test('checkDedup accepts a string normalize and stores an array form', () => {
  const root = scratch();
  writePlugin(root, 'duplicable', `
    module.exports = {
      activate(ctx) {
        ctx.tools.register({
          name: 'Dup', description: 'no normalize hook in the spec',
          parameters: { type: 'object', properties: {} },
          handler: () => 'ok'
        });
        return { dispose() {} };
      }
    };
  `);
  const { h, close } = loaderHarness();
  h.setPluginDirs([root]);
  h.loadPlugins();

  const args = { file: 'a.md' };
  assert.doesNotThrow(() => h.checkDedup('Dup', args, 'call_1'),
    'a string normalize must not crash the caller');
  assert.doesNotThrow(() => h.checkDedup('Dup', args, 'call_2'),
    'and the history entry stays usable on the next call');

  // Both shapes must coexist: a sibling tool that does return an array.
  const Tool = require('../src/tools/tool.js');
  const arrayTool = new Tool({ name: 'Arr', description: 'd', parameters: {} });
  arrayTool.normalizeFor = () => ['a', 'b'];
  h.toolbox.register(arrayTool, 'test');
  assert.doesNotThrow(() => h.checkDedup('Arr', { x: 1 }, 'call_3'));
  assert.doesNotThrow(() => h.checkDedup('Arr', { x: 2 }, 'call_4'));
  close();
});

/* --- injection at construction: the entry point passes plugin dirs in the
 * constructor because the Harness loads plugins in its own constructor. Going
 * through props is what program.js does, and it silently did nothing while
 * #pluginDirs was private — Object.assign created an unrelated public field. --- */
test('pluginDirs passed to the constructor is what loadPlugins scans', () => {
  const Harness = require('../src/lib/harness.js');
  const { Config } = require('../src/core/config.js');
  const Events = require('../src/events.js');

  const root = scratch();
  writePlugin(root, 'early', `
    module.exports = {
      name: 'early',
      activate(ctx) {
        ctx.tools.register({
          name: 'Early', description: 'found at construction',
          parameters: { type: 'object', properties: {} },
          handler: () => 'ok'
        });
        return { dispose() {} };
      }
    };
  `);

  const messages = [];
  const listener = ({ content }) => messages.push(content);
  Events.on('command:run', listener);

  const h = new Harness({
    config: new Config({ plugins: { memory: { disabled: true } } }),
    session: {},
    commands: [],
    pluginDirs: [root]
  });
  h.emitCommandMessage = (content) => messages.push(content);

  assert.ok(h.toolbox.get('Early'),
    'a plugin in the injected dir must load during the constructor, with no setPluginDirs call');
  assert.deepEqual(h.pluginDirs, [root],
    'the injected dirs replace the defaults rather than being appended to them');
  Events.off('command:run', listener);
});

/* --- asking: the harness has exactly one way to prompt, injected by the
 * entry point. Everything a plugin does interactively is a wrapper over it. --- */

/* Install a fake front end and record what it was asked. */
function fakeInteraction(h, answer, { available = true } = {}) {
  const asked = [];
  h.setInteraction({
    choose: async (question, options) => {
      asked.push({ question, options });
      return typeof answer === 'function' ? answer(options) : answer;
    },
    available: () => available
  });
  return asked;
}

test('ui.confirm is a yes/no over choose, and the choice is what it returns', async () => {
  const { h, close } = loaderHarness();
  const asked = fakeInteraction(h, (options) => options.find((o) => o.label === 'No').value);
  const { PluginContext } = require('../src/lib/plugin-context.js');
  const ctx = new PluginContext({
    plugin: { name: 'demo' }, harness: h, toolbox: new Toolbox(null, []),
    commands: [], config: new Config({}), storage: new PluginState('demo-test')
  });

  assert.equal(await ctx.ui.confirm('Really?'), false);
  assert.equal(asked.length, 1, 'one prompt for one question');
  assert.equal(asked[0].question, 'Really?');
  assert.deepEqual(asked[0].options.map((o) => o.label), ['Yes', 'No']);
  close();
});

/* A piped stdin has nobody to answer. Hanging on a prompt would wedge the run,
 * so confirm must report "no" rather than block or throw. */
test('confirm is false with no interactive front end — the headless case', async () => {
  const { h, close } = loaderHarness();
  const asked = fakeInteraction(h, true, { available: false }); // installed, no one home
  assert.equal(h.canPrompt, false);
  assert.equal(await h.confirm('Really?'), false);
  assert.equal(asked.length, 0, 'the front end is never even reached');

  // Nothing installed at all — a harness built in a test, or a non-TTY run.
  const bare = loaderHarness();
  assert.equal(await bare.h.confirm('Really?'), false);
  assert.equal(await bare.h.choose('Which?', ['a', 'b']), undefined);
  bare.close();
  close();
});

test('choose returns the picked option, and undefined when nothing is asked', async () => {
  const { h, close } = loaderHarness();
  const asked = fakeInteraction(h, 'beta');
  assert.equal(h.canPrompt, true);
  assert.equal(await h.choose('Which model?', ['alpha', 'beta']), 'beta');
  assert.deepEqual(asked[0].options, ['alpha', 'beta'], 'options pass through untouched');

  // Cancel, and an empty option list: both mean "no answer", not a crash.
  const cancelled = loaderHarness();
  fakeInteraction(cancelled.h, undefined);
  assert.equal(await cancelled.h.choose('Which?', ['alpha']), undefined);
  assert.equal(await cancelled.h.choose('Which?', []), undefined);
  cancelled.close();
  close();
});

/* Plugins can't import the core Logger, so ctx.log is their only way into the
 * debug log — which means the plugin's own modules get it passed in. Both
 * halves are asserted: the wrapper attributes, and a module reached through
 * the memory plugin actually logs through the caller's function. */
test('ctx.log attributes to the plugin, and plugin modules log through it', () => {
  const { h, close } = loaderHarness();
  const { PluginContext } = require('../src/lib/plugin-context.js');
  const ctx = new PluginContext({
    plugin: { name: 'demo' }, harness: h, toolbox: new Toolbox(null, []),
    commands: [], config: new Config({}), storage: new PluginState('demo-log')
  });

  const dir = scratch();
  const lines = [];
  const { withLogCapture } = require('../src/util.js');

  let attributed = null;
  withLogCapture((lines) => {
    ctx.log('did the thing');
    attributed = lines[0];
  });
  assert.match(attributed, /^plugin demo: did the thing$/, 'attributed to the plugin');

  // The memory plugin owns its IO module; it must not reach for a core Logger.
  const Memory = require('../assets/plugins/memory/memory.js');
  const m = new Memory({
    config: new Config({ slop_dir: dir }),
    log: (x) => lines.push(x)
  });
  m.init(); // the tool calls this before any write; it creates the dir
  m.write('note.md', 'hello');
  assert.ok(fs.existsSync(path.join(dir, 'memory', 'note.md')), 'wrote through the config handle');
  assert.ok(lines.some((l) => /Writing memory file: note\.md/.test(l)),
    'the module logs through the injected function, not a Logger');

  close();
});

test('the bundled assets/plugins tree discovers the built-in plugins', () => {
  const bundled = path.join(__dirname, '..', 'assets', 'plugins');
  const { entries, warnings } = scan([bundled]);

  // Not an exhaustive list — the point is that every shipped plugin scans and
  // that none of them warn.
  assert.ok(entries.length >= 4, `expected the built-ins, got ${entries.map((e) => e.name)}`);
  for (const name of ['bug', 'memory', 'narrate', 'todo']) {
    assert.ok(entries.some((e) => e.name === name), `${name} is discovered`);
  }
  assert.equal(warnings.length, 0, `built-ins must not warn (got: ${warnings.join('; ')})`);
  for (const e of entries) assert.ok(fs.existsSync(e.main), `${e.name} main exists`);
});