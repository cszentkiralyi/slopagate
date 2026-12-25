const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// The Harness registers the `before_message_add` persistence handler inside
// its constructor (which needs config/toolbox/skills). To keep the test
// dependency-free it loads the real handler out of the harness source and
// registers it against the global Hooks singleton, then emits the same
// events agent.js emits during a turn.

// Build the persistence handler exactly as harness.js registers it.
function loadPersistHandler() {
  const src = fs.readFileSync(path.join(__dirname, '../src/lib/harness.js'), 'utf8');
  const start = src.indexOf("Hooks.on('before_message_add'");
  assert.ok(start !== -1, 'harness.js must register a before_message_add handler');
  // Scan to the matching close of Hooks.on( ... ) by brace balance.
  let depth = 0, end = -1;
  for (let i = src.indexOf('(', start + 'Hooks'.length); i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  assert.ok(end !== -1, 'handler block must be closed');
  const body = src.slice(start, end);
  // Tripwire: the guard must account for tool_calls, or pure tool-call
  // steps get persisted as results with no matching call (the resume bug).
  assert.match(body, /tool_calls/, 'persistence guard must not skip tool_calls-only messages');
  // The handler is an arrow function closing over the Harness's `this`, so
  // `this` can't be re-bound after the fact. Run the extracted block as a
  // function body and invoke it with a stub receiver: the arrow then closes
  // over the stub instance.
  const registered = [];
  const HooksShim = {
    on: (name, fn) => { assert.equal(name, 'before_message_add'); registered.push(fn); }
  };
  // The handler's subagent guard compares agentId against this.agent.id, so
  // the stub must carry the agent the handler closes over.
  const stub = {
    agent: { id: 'main-agent' },
    session: { context: { messages: [], add(m) { this.messages.push(m); } } },
  };
  // The block is a statement (Hooks.on(...) evaluates to undefined), so wrap
  // it in an IIFE invoked with the stub receiver — the arrow handler then
  // closes over the stub as its lexical `this`.
  // eslint-disable-next-line no-new-func
  const make = new Function('Hooks', body);
  make.call(stub, HooksShim);
  assert.equal(registered.length, 1, 'handler should be registered once');
  return { messages: stub.session.context.messages, handle: registered[0] };
}

const persistHandler = loadPersistHandler();
const persist = persistHandler.handle;

test('assistant message carrying only tool_calls is persisted', (t) => {
  persist({
    agentId: 'main-agent',
    message: {
      role: 'assistant',
      content: null,
      tool_calls: [{ type: 'function', id: 'c1', function: { name: 'Bash', arguments: { command: 'ls' } } }]
    }
  });
  // Before the fix this was dropped (null content), persisting the tool
  // result with no matching call — the session that replayed with zero
  // tool calls.
  assert.equal(persistHandler.messages.length, 1);
  assert.equal(persistHandler.messages[0].tool_calls.length, 1);
});

test('empty assistant message (no content, no tool_calls) is not persisted', (t) => {
  const before = persistHandler.messages.length;
  persist({ agentId: 'main-agent', message: { role: 'assistant', content: null, tool_calls: [] } });
  persist({ agentId: 'main-agent', message: { role: 'assistant', content: '   ', tool_calls: [] } });
  persist({ agentId: 'main-agent', message: { role: 'user', content: '' } });
  assert.equal(persistHandler.messages.length, before);
});

test('narration assistant message is persisted', (t) => {
  persist({ agentId: 'main-agent', message: { role: 'assistant', content: 'Looking into it.', tool_calls: [] } });
  assert.equal(persistHandler.messages.at(-1).content, 'Looking into it.');
});

test('subagent messages are not persisted (agentId mismatch)', (t) => {
  const before = persistHandler.messages.length;
  // Summary/recap subagents share the global hook bus; their transcript
  // input and summary output used to leak into the session context.
  persist({ agentId: 'some-subagent', message: { role: 'user', content: 'user: big transcript dump' } });
  persist({ agentId: 'some-subagent', message: { role: 'assistant', content: '## Summary ...', tool_calls: [] } });
  assert.equal(persistHandler.messages.length, before);
});
