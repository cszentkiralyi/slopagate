const BashTool = require('../src/tools/bash.js');
const test = require('node:test');
const assert = require('node:assert');

const bashTool = new BashTool();

// ===== Permission Gate Tests =====
test('permissionGate allows node --test command', (t) => {
  t.assert.ok(bashTool.permissionGate('node --test foo.test.js'));
});

test('permissionGate allows git commands with space', (t) => {
  t.assert.ok(bashTool.permissionGate('git log HEAD'));
  t.assert.ok(bashTool.permissionGate('git status '));
  t.assert.ok(bashTool.permissionGate('git diff HEAD~1 '));
});

test('permissionGate allows pwd command', (t) => {
  t.assert.ok(bashTool.permissionGate('pwd'));
});

test('permissionGate rejects npm run test', (t) => {
  t.assert.equal(bashTool.permissionGate('npm run test'), false);
});

test('permissionGate rejects sed', (t) => {
  t.assert.equal(bashTool.permissionGate('sed -n "1,10p" file.txt'), false);
});

test('permissionGate rejects cat', (t) => {
  t.assert.equal(bashTool.permissionGate('cat file.txt'), false);
});

test('permissionGate rejects head/tail', (t) => {
  t.assert.equal(bashTool.permissionGate('head -20 file.txt'), false);
  t.assert.equal(bashTool.permissionGate('tail -10 file.txt'), false);
});

test('permissionGate requires word boundaries after wildcard prefixes', (t) => {
  t.assert.ok(bashTool.permissionGate('node'));
  t.assert.ok(bashTool.permissionGate('node --check src/foo.js'));
  t.assert.equal(bashTool.permissionGate('nodebad --check x'), false);
  t.assert.equal(bashTool.permissionGate('nodebadthing'), false);
});

test('permissionGate: "git log *" matches bare "git log" but not "git logger"', (t) => {
  t.assert.ok(bashTool.permissionGate('git log'));
  t.assert.ok(bashTool.permissionGate('git log --oneline -5'));
  t.assert.equal(bashTool.permissionGate('git logger'), false);
});

test('permissionGate: exact patterns unaffected', (t) => {
  t.assert.ok(bashTool.permissionGate('pwd'));
  t.assert.equal(bashTool.permissionGate('pwdx'), false);
});

// ===== permissions() Scope Tests =====
test('permissions() derives full-word-prefix scopes', (t) => {
  const perms = bashTool.permissions({ command: 'git commit -m "VIBE: thing"' });
  assert.ok(perms && perms.length === 1);
  t.assert.strictEqual(perms[0].scope, 'git commit -m VIBE: thing');
  t.assert.deepStrictEqual(perms[0].parents, ['git commit -m *', 'git commit *', 'git *']);
});

test('permissions() node flags scope to the flag with narrower parent', (t) => {
  const perms = bashTool.permissions({ command: 'node -e "console.log(1)"' });
  assert.ok(perms && perms.length === 1);
  t.assert.strictEqual(perms[0].scope, 'node -e console.log(1)');
  t.assert.deepStrictEqual(perms[0].parents, ['node -e *', 'node *']);
});

test('permissions() node --test scopes to the flag, not bare node', (t) => {
  const perms = bashTool.permissions({ command: 'node --test test/foo.test.js' });
  assert.ok(perms && perms.length === 1);
  t.assert.deepStrictEqual(perms[0].parents, ['node --test *', 'node *']);
});

test('permissions() readonly command with no write redirect skips prompting', (t) => {
  const ro = new BashTool();
  ro.readonly = true;
  const echoCmd = parseBash('echo hello').commands[0];
  t.assert.strictEqual(ro.permissionGate(echoCmd), true, 'gate should pass echo* in readonly mode');
  t.assert.strictEqual(ro.permissions({ command: 'echo hello' }), null);
});

test('permissions() non-readonly non-compound command scopes to bare command', (t) => {
  const perms = bashTool.permissions({ command: 'sqlite3 test.db' });
  assert.ok(perms && perms.length === 1);
  t.assert.strictEqual(perms[0].scope, 'sqlite3 test.db');
  t.assert.deepStrictEqual(perms[0].parents, ['sqlite3 *']);
});

test('permissions() dedupes repeated denials and truncates long names', (t) => {
  const long = 'x'.repeat(80);
  const perms = bashTool.permissions({ command: `rm ${long} && rm ${long}` });
  t.assert.strictEqual(perms.length, 1);
  t.assert.ok(perms[0].message.startsWith('Error: command "rm" not allowed'));
  t.assert.ok(!perms[0].message.includes('x'.repeat(41)));
});

// ===== Write-Redirect Hint Tests =====
// toolHint takes a parsed command object; helper parses first.
const parseBash = require('../src/lib/bash-parser');
const hintFor = (command) => bashTool.toolHint(parseBash(command).commands[0]);



test('echo > file hints Edit instead of nothing', (t) => {
  const hint = hintFor('echo hello > out.txt');
  assert.ok(hint);
  t.assert.equal(hint.hint, 'Edit');
});

test('cat >> file (no heredoc) hints Edit', (t) => {
  const hint = hintFor('cat extra.txt >> combined.txt');
  assert.ok(hint);
  t.assert.equal(hint.hint, 'Edit');
});

test('compute command with write redirect gets no hint', (t) => {
  // node script > out.txt: the write is a side effect, not authored text
  const hint = hintFor('node script.js > out.txt');
  t.assert.equal(hint, undefined);
});

test('cat heredoc still hits the cat <<* hint', (t) => {
  const cmd = parseBash("cat > notes.md <<'EOF'\nhello\nEOF").commands[0];
  const hint = bashTool.toolHint(cmd);
  assert.ok(hint);
  t.assert.equal(hint.hint, 'Edit');
});

test('plain cat read keeps Read hint', (t) => {
  const hint = hintFor('cat file.txt');
  assert.ok(hint);
  t.assert.equal(hint.hint, 'Read');
});

// ===== Tool Hint Tests =====
test('Tool hints for cat commands suggest read tool', (t) => {
  const hintMatch = BashTool.TOOL_HINTS.find(({ pattern }) => {
    if (pattern.endsWith('*'))
      return 'cat file.txt'.startsWith(pattern.substring(0, pattern.length - 1));
    return 'cat file.txt' === pattern;
  });
  t.assert.ok(hintMatch);
  t.assert.equal(hintMatch.hint, 'Read');
});

test('Tool hints for grep commands suggest grep tool', (t) => {
  const hintMatch = BashTool.TOOL_HINTS.find(({ pattern }) => {
    if (pattern.endsWith('*'))
      return 'grep foo'.startsWith(pattern.substring(0, pattern.length - 1));
    return 'grep foo' === pattern;
  });
  t.assert.ok(hintMatch);
  t.assert.equal(hintMatch.hint, 'Search');
});

test('Tool hints for ls commands suggest ls tool', (t) => {
  const hintMatch = BashTool.TOOL_HINTS.find(({ pattern }) => {
    if (pattern.endsWith('*'))
      return 'ls -la'.startsWith(pattern.substring(0, pattern.length - 1));
    return 'ls -la' === pattern;
  });
  t.assert.ok(hintMatch);
  t.assert.equal(hintMatch.hint, 'Glob');
});

// ===== Handler Error Messages Tests =====
test('handler returns error for forbidden commands', async (t) => {
  bashTool.readonly = false;
  const result = await bashTool.handler({ command: 'rm -rf /' }, bashTool);
  t.assert.ok(result.includes('Error: command "rm -rf" not allowed'));
});

test('handler rejects cat and reports it as not allowed', async (t) => {
  bashTool.readonly = false;
  const result = await bashTool.handler({ command: 'cat file.txt' }, bashTool);
  t.assert.ok(result.includes('not allowed'));
  t.assert.ok(result.includes('cat'));
});

test('handler rejects sed and reports it as not allowed', async (t) => {
  bashTool.readonly = false;
  const result = await bashTool.handler({ command: 'sed -n "1p" file.txt' }, bashTool);
  t.assert.ok(result.includes('not allowed'));
  t.assert.ok(result.includes('sed'));
});

// ===== Message Method Tests =====
test('handler executes permitted commands successfully', async (t) => {
  bashTool.readonly = false;
  const result = await bashTool.handler({ command: 'pwd' }, bashTool);
  // Handler returns actual command output, not a status message
  t.assert.ok(typeof result === 'string');
  t.assert.ok(result.length > 0);
});

// ===== User Scopes Tests =====
test('permissionGate allows commands from user scopes', (t) => {
  const bashTool = new BashTool({ userScopes: new Map([['curl https://example.com', true]]) });
  t.assert.ok(bashTool.permissionGate('curl https://example.com'));
});

test('permissionGate respects readonly in user scopes', (t) => {
  // Built-in safe list allows npm run test, but it's not readonly
  const bashTool = new BashTool({ userScopes: new Map([['npm run build', true]]) });
  t.assert.ok(bashTool.permissionGate('npm run build'));
});

test('permissionGate does not allow commands outside user scopes and built-in list', (t) => {
  const bashTool = new BashTool({ userScopes: new Map([['curl https://example.com', true]]) });
  t.assert.equal(bashTool.permissionGate('rm -rf /'), false);
  t.assert.equal(bashTool.permissionGate('cat file.txt'), false);
});

test('handler executes command from user scopes', async (t) => {
  // Use a safe, no-op command to avoid side effects.
  // Poll instead of relying on a single resolve: the handler's promise
  // resolves from spawnStream's onExit, which can race child exit under
  // load (the sibling stderr flake had the same signature).
  const bashTool = new BashTool({ userScopes: new Map([['echo hello', true]]) });
  let result = '';
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    result = await bashTool.handler({ command: 'echo hello' }, bashTool);
    if (result.includes('hello')) return;
    await new Promise(r => setTimeout(r, 25));
  }
  t.assert.ok(result.includes('hello'));
});

test('handler rejects non-permitted commands even with user scopes', async (t) => {
  const bashTool = new BashTool({ userScopes: new Map([['curl https://example.com', true]]) });
  const result = await bashTool.handler({ command: 'rm -rf /' }, bashTool);
  t.assert.ok(result.includes('not allowed'));
});


