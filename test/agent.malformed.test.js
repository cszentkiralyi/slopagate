const test = require('node:test');
const assert = require('node:assert');

const Agent = require('../src/lib/agent.js');
const Context = require('../src/lib/context.js');

// Response builders shaped like what sendToEndpoint returns.
const malformed = (names = ['Bash']) => ({
  message: {
    content: 'let me check that',
    tool_calls: names.map((n, i) => ({
      id: `bad_${i}`,
      function: { name: n, arguments: '{"command": "echo \'unterminated' }
    }))
  }
});
const validCall = (cmd) => ({
  message: {
    content: null,
    tool_calls: [{ id: 'ok_1', function: { name: 'Bash', arguments: JSON.stringify({ command: cmd }) } }]
  }
});
const textOnly = (text) => ({ message: { content: text, tool_calls: null } });

// A harness: stub endpoint + real Context, no TTY, no disk.
const agentHarness = (responses) => {
  // no context_window -> overflow guard inert
  const config = { get: () => undefined, set: () => {} };
  const ctx = new Context({ config });
  ctx.system_prompt = 'sys';
  const seen = [];
  const toolCallsSeen = [];
  const modelContent = [];
  const agent = new Agent({
    config,
    callbacks: {
      onToolCalls: async (calls) => {
        toolCallsSeen.push(calls);
        return calls.map(c => ({ role: 'tool', content: 'ok', id: c.id, name: c.function.name }));
      },
      onModelContent: (content) => modelContent.push(content)
    }
  });
  let i = 0;
  agent.sendToEndpoint = async (context) => {
    seen.push(context.messages.map(m => m.role + ':' + JSON.stringify(m.content)));
    return responses[Math.min(i++, responses.length - 1)];
  };
  return { agent, ctx, seen, toolCallsSeen, modelContent };
};

test('all-malformed: turn continues with a hidden rejection, no orphaned tool_calls', async () => {
  const { agent, ctx, seen } = agentHarness([malformed(['Bash']), textOnly('done')]);
  const result = await agent.startTurn('go', null, ctx);

  // The endpoint was hit twice — the turn did NOT end on the bad call.
  assert.equal(seen.length, 2, 'loop continued after rejection');
  // No assistant message carrying unpaired tool_calls entered the context.
  const assistantWithCalls = ctx.messages.filter(m => m.role === 'assistant' && m.tool_calls?.length);
  assert.equal(assistantWithCalls.length, 0, 'malformed assistant message never added');
  // A hidden user message tells the model what happened.
  const rejection = ctx.messages.find(m => m.role === 'user' && /Tool call rejected/.test(m.content || ''));
  assert.ok(rejection, 'rejection message injected into context');
  assert.equal(rejection.ephemeral, true, 'rejection is ephemeral (never persisted)');
  assert.equal(result.content, 'done');
});

test('all-malformed: the rejection is sent to the model on the retry', async () => {
  const { agent, ctx, seen } = agentHarness([malformed(), textOnly('done')]);
  await agent.startTurn('go', null, ctx);
  // Second payload must contain the rejection so the model can retry.
  assert.match(seen[1].join('\n'), /Tool call rejected/);
  // ...and the dropped call's id must not appear anywhere (no orphan).
  assert.ok(!seen[1].some(s => s.includes('bad_0')), 'no orphaned call id in retry payload');
});

test('mixed: valid calls execute, no rejection injected', async () => {
  const halfMalformed = {
    message: {
      content: null,
      tool_calls: [
        { id: 'bad_0', function: { name: 'Bash', arguments: '{oops' } },
        { id: 'ok_1', function: { name: 'Bash', arguments: JSON.stringify({ command: 'ls' }) } }
      ]
    }
  };
  const { agent, ctx, toolCallsSeen } = agentHarness([halfMalformed, textOnly('done')]);
  await agent.startTurn('go', null, ctx);
  assert.equal(toolCallsSeen.length, 1, 'valid call executed once');
  assert.equal(toolCallsSeen[0].length, 1, 'only the valid call ran');
  const rejection = ctx.messages.find(m => /Tool call rejected/.test(m.content || ''));
  assert.ok(!rejection, 'no injection for partial drops');
});

test('cap: three consecutive rejections end the turn with one visible notice', async () => {
  const { agent, ctx, seen, modelContent } = agentHarness([malformed(['Bash'])]);
  const result = await agent.startTurn('go', null, ctx);
  // 1 initial + 2 retries; the 3rd consecutive rejection caps the turn.
  assert.equal(seen.length, 3, 'retries capped, turn ends');
  const notices = modelContent.filter(c => /unparseable/i.test(String(c)));
  assert.ok(notices.length > 0, 'the user is told, once, why the turn stopped');
  assert.equal(result.aborted, false);
});

test('cap: the counter resets after a good iteration', async () => {
  // bad, bad, GOOD, bad, bad, then text: never hits 3 consecutive.
  const { agent, ctx, seen } = agentHarness([
    malformed(), malformed(), validCall('ls'), malformed(), malformed(), textOnly('done')
  ]);
  const result = await agent.startTurn('go', null, ctx);
  assert.equal(result.content, 'done', 'turn completes instead of hitting the cap');
  assert.ok(seen.length >= 6);
});
