const test = require('node:test');
const assert = require('node:assert');
const { Config } = require('../src/core/config.js');

test('Config: flat get/set behaves as before', () => {
  const c = new Config({ think: false, port: 11434 });
  assert.equal(c.get('think'), false);
  assert.equal(c.get('port'), 11434);
  assert.equal(c.get('missing'), undefined);
  c.set('think', true);
  assert.equal(c.get('think'), true);
});

// Config.get used to ignore its second argument, silently killing defaults at
// call sites like harness.js's narration_plugin lookup.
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

test('Config: bundled defaults file covers every documented setting', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const defaults = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'config.defaults.json'), 'utf8'));
  assert.ok(defaults.port && defaults.context_window);
  assert.equal(defaults.toolOutput.default.mode, 'adaptive');
  for (const [tool, cfg] of Object.entries(defaults.toolOutput)) {
    assert.ok(typeof cfg.mode === 'string', tool + ' has a mode');
  }
});
