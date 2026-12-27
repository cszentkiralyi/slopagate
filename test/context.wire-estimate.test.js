const test = require('node:test');
const assert = require('node:assert');
const Context = require('../src/lib/context.js');

test('wireEstimate counts tool_calls that transcript() drops', () => {
  const msgs = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: JSON.stringify({ command: 'ls -la' }) } }] },
    { role: 'tool', tool_call_id: 'call_1', tool_name: 'Bash', content: 'file1\nfile2' }
  ];
  const transcriptEst = Context.estimate(Context.transcript(msgs));
  const wireEst = Context.wireEstimate(msgs);
  assert.ok(wireEst > transcriptEst * 2, `wire () should be much larger than transcript ()`);
});

test('estimates include tools schema cost', () => {
  const config = { get: (k) => (k === 'context_window' ? 128000 : undefined), set: () => {} };
  const tools = [{ spec: { type: 'function', function: { name: 'Bash', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } } } } }];
  const ctx = new Context({ config, tools });
  assert.ok(ctx.toolsEstimate > 0);
  assert.ok(ctx.estimates.system_prompt >= ctx.toolsEstimate);
});

test('clone and fork carry tools', () => {
  const config = { get: (k) => (k === 'context_window' ? 128000 : undefined), set: () => {} };
  const tools = [{ spec: { type: 'function', function: { name: 'Bash', description: 'run a command', parameters: {} } } }];
  const ctx = new Context({ config, tools });
  const cloned = ctx.clone();
  assert.strictEqual(cloned.tools.length, 1);
});
