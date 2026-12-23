const test = require('node:test');
const assert = require('node:assert');
const parse = require('../src/lib/bash-parser');
const parseBash = parse;

test('parses simple command', (t) => {
  const result = parse('ls');
  assert.strictEqual(result.raw, 'ls');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.deepStrictEqual(result.commands[0].tokens, ['ls']);
});

test('parses heredoc with quoted delimiter', (t) => {
  const result = parse('cat <<\'EOF\'\nhello\nworld\nEOF');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'cat');
  assert.deepStrictEqual(result.commands[0].flags, []);
  assert.deepStrictEqual(result.commands[0].paths, ['<<\'EOF\'\nhello\nworld\nEOF']);
});

test('parses heredoc with unquoted delimiter', (t) => {
  const result = parse('cat <<EOF\nhello\nworld\nEOF');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'cat');
  assert.deepStrictEqual(result.commands[0].flags, []);
  assert.deepStrictEqual(result.commands[0].paths, ['<<EOF\nhello\nworld\nEOF']);
});

test('parses heredoc with - flag (strip leading tabs)', (t) => {
  const result = parse('cat <<-\'EOF\'\n\thello\nworld\nEOF');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'cat');
  assert.deepStrictEqual(result.commands[0].flags, []);
  assert.deepStrictEqual(result.commands[0].paths, ['<<-\'EOF\'\n\thello\nworld\nEOF']);
});

test('parses heredoc spanning multiple lines as single command', (t) => {
  const result = parse('cat <<EOF\nline1\nline2\nline3\nEOF');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'cat');
  assert.deepStrictEqual(result.commands[0].paths, ['<<EOF\nline1\nline2\nline3\nEOF']);
});

test('handles heredoc in compound command', (t) => {
  const result = parse('cat <<EOF\nhello\nEOF && ls');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'cat');
  assert.strictEqual(result.commands[1].command, 'ls');
});

test('parses compound commands with &&', (t) => {
  const result = parse('ls && git reset --hard HEAD');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.strictEqual(result.commands[1].command, 'git');
  assert.strictEqual(result.commands[1].subcommand, 'reset');
  assert.deepStrictEqual(result.commands[1].flags, ['--hard']);
  assert.deepStrictEqual(result.commands[1].paths, ['HEAD']);
});

test('parses compound commands with ||', (t) => {
  const result = parse('ls || echo "not found"');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.strictEqual(result.commands[1].command, 'echo');
  assert.deepStrictEqual(result.commands[1].paths, ['not found']);
});

test('parses compound commands with ;', (t) => {
  const result = parse('ls ; echo done');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.strictEqual(result.commands[1].command, 'echo');
  assert.deepStrictEqual(result.commands[1].paths, ['done']);
});

test('parses compound commands with |', (t) => {
  const result = parse('ls | grep done');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.strictEqual(result.commands[1].command, 'grep');
  assert.deepStrictEqual(result.commands[1].paths, ['done']);
});

test('parses mixed compound operators', (t) => {
  const result = parse('ls && git reset --hard HEAD ; echo done | grep done');
  assert.strictEqual(result.commands.length, 4);
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.strictEqual(result.commands[1].command, 'git');
  assert.strictEqual(result.commands[1].subcommand, 'reset');
  assert.strictEqual(result.commands[2].command, 'echo');
  assert.strictEqual(result.commands[3].command, 'grep');
});

test('handles double quotes', (t) => {
  const result = parse('echo "hello world" && ls');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'echo');
  assert.deepStrictEqual(result.commands[0].paths, ['hello world']);
  assert.strictEqual(result.commands[1].command, 'ls');
});

test('handles single quotes', (t) => {
  const result = parse("ls 'file with spaces'");
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.deepStrictEqual(result.commands[0].paths, ['file with spaces']);
});

test('handles escaped quotes inside double quotes', (t) => {
  const result = parse('echo "hello \\"world\\"" && ls');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'echo');
  assert.deepStrictEqual(result.commands[0].paths, ['hello "world"']);
  assert.strictEqual(result.commands[1].command, 'ls');
});

test('handles escaped backslashes', (t) => {
  const result = parse('echo "hello \\\\ world" && ls');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'echo');
  assert.deepStrictEqual(result.commands[0].paths, ['hello \\ world']);
  assert.strictEqual(result.commands[1].command, 'ls');
});

test('handles $() nesting', (t) => {
  const result = parse('echo $(ls $(pwd)) && ls');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'echo');
  assert.deepStrictEqual(result.commands[0].paths, ['$(ls $(pwd))']);
  assert.strictEqual(result.commands[1].command, 'ls');
});

test('handles backtick interpolation', (t) => {
  const result = parse('echo `ls` && ls');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'echo');
  assert.deepStrictEqual(result.commands[0].paths, ['`ls`']);
  assert.strictEqual(result.commands[1].command, 'ls');
});

test('detects subcommands for known compound commands', (t) => {
  const result = parse('git reset --hard HEAD');
  assert.strictEqual(result.commands[0].command, 'git');
  assert.strictEqual(result.commands[0].subcommand, 'reset');
  assert.deepStrictEqual(result.commands[0].flags, ['--hard']);
  assert.deepStrictEqual(result.commands[0].paths, ['HEAD']);
});

test('detects subcommands for npm', (t) => {
  const result = parse('npm install lodash');
  assert.strictEqual(result.commands[0].command, 'npm');
  assert.strictEqual(result.commands[0].subcommand, 'install');
  assert.deepStrictEqual(result.commands[0].paths, ['lodash']);
});

test('detects subcommands for docker', (t) => {
  const result = parse('docker run -it ubuntu');
  assert.strictEqual(result.commands[0].command, 'docker');
  assert.strictEqual(result.commands[0].subcommand, 'run');
  assert.deepStrictEqual(result.commands[0].flags, ['-it']);
  assert.deepStrictEqual(result.commands[0].paths, ['ubuntu']);
});

test('detects flags with --', (t) => {
  const result = parse('ls -la');
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.deepStrictEqual(result.commands[0].flags, ['-la']);
  assert.deepStrictEqual(result.commands[0].paths, []);
});

test('detects flags with --flag=value', (t) => {
  const result = parse('echo --color=always');
  assert.strictEqual(result.commands[0].command, 'echo');
  assert.deepStrictEqual(result.commands[0].flags, ['--color=always']);
  assert.deepStrictEqual(result.commands[0].paths, []);
});

test('detects paths after command', (t) => {
  const result = parse('ls /tmp/foo');
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.deepStrictEqual(result.commands[0].paths, ['/tmp/foo']);
  assert.deepStrictEqual(result.commands[0].flags, []);
});

test('handles empty string', (t) => {
  const result = parse('');
  assert.strictEqual(result.commands.length, 0);
});

test('handles whitespace only', (t) => {
  const result = parse('   ');
  assert.strictEqual(result.commands.length, 0);
});

test('handles only separators', (t) => {
  const result = parse('&& && ; ; |');
  assert.strictEqual(result.commands.length, 0);
});

test('handles newlines as separators', (t) => {
  const result = parse('ls\necho done');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'ls');
  assert.strictEqual(result.commands[1].command, 'echo');
  assert.deepStrictEqual(result.commands[1].paths, ['done']);
});

test('preserves raw strings', (t) => {
  const result = parse('ls && git reset --hard HEAD');
  assert.strictEqual(result.commands[0].raw, 'ls');
  assert.strictEqual(result.commands[1].raw, 'git reset --hard HEAD');
});

test('preserves tokens', (t) => {
  const result = parse('git reset --hard HEAD');
  assert.deepStrictEqual(result.commands[0].tokens, ['git', 'reset', '--hard', 'HEAD']);
});

test('parses git add with multiple paths and git commit with -m flag', (t) => {
  const result = parse('git add file1 lib/file2 vendor/foo/file3 && git commit -m "some long message"');
  assert.strictEqual(result.commands.length, 2);
  
  // First command: git add with 3 paths
  assert.strictEqual(result.commands[0].command, 'git');
  assert.strictEqual(result.commands[0].subcommand, 'add');
  assert.deepStrictEqual(result.commands[0].paths, ['file1', 'lib/file2', 'vendor/foo/file3']);
  assert.deepStrictEqual(result.commands[0].flags, []);
  
  // Second command: git commit with -m flag and message
  assert.strictEqual(result.commands[1].command, 'git');
  assert.strictEqual(result.commands[1].subcommand, 'commit');
  assert.deepStrictEqual(result.commands[1].flags, ['-m']);
  assert.deepStrictEqual(result.commands[1].paths, ['some long message']);
});

test('parses npm install with multiple packages and --save-dev flag', (t) => {
  const result = parse('npm install lodash express --save-dev');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'npm');
  assert.strictEqual(result.commands[0].subcommand, 'install');
  assert.deepStrictEqual(result.commands[0].flags, ['--save-dev']);
  assert.deepStrictEqual(result.commands[0].paths, ['lodash', 'express']);
});

test('parses docker commands with flags and multiple arguments', (t) => {
  const result = parse('docker run -d --name mycontainer -p 8080:80 nginx');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'docker');
  assert.strictEqual(result.commands[0].subcommand, 'run');
  assert.deepStrictEqual(result.commands[0].flags, ['-d', '--name', '-p']);
  assert.deepStrictEqual(result.commands[0].paths, ['mycontainer', '8080:80', 'nginx']);
});

test('parses chained commands with pipes and multiple operators', (t) => {
  const result = parse('cat file1.txt && grep "error" file2.log | wc -l && echo "done"');
  assert.strictEqual(result.commands.length, 4);
  
  assert.strictEqual(result.commands[0].command, 'cat');
  assert.deepStrictEqual(result.commands[0].paths, ['file1.txt']);
  
  assert.strictEqual(result.commands[1].command, 'grep');
  assert.deepStrictEqual(result.commands[1].paths, ['error', 'file2.log']);
  
  assert.strictEqual(result.commands[2].command, 'wc');
  assert.deepStrictEqual(result.commands[2].flags, ['-l']);
  assert.deepStrictEqual(result.commands[2].paths, []);
  
  assert.strictEqual(result.commands[3].command, 'echo');
  assert.deepStrictEqual(result.commands[3].paths, ['done']);
});

test('parses git commit with quoted message containing special characters', (t) => {
  const result = parse('git commit -m "fix: resolve issue #123 (bug in auth)"');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'git');
  assert.strictEqual(result.commands[0].subcommand, 'commit');
  assert.deepStrictEqual(result.commands[0].flags, ['-m']);
  assert.deepStrictEqual(result.commands[0].paths, ['fix: resolve issue #123 (bug in auth)']);
});

test('parses tar with flags and multiple paths', (t) => {
  const result = parse('tar -czvf archive.tar.gz src/ lib/ --exclude "*.log"');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'tar');
  assert.strictEqual(result.commands[0].subcommand, null);
  assert.deepStrictEqual(result.commands[0].flags, ['-czvf', '--exclude']);
  assert.deepStrictEqual(result.commands[0].paths, ['archive.tar.gz', 'src/', 'lib/', '*.log']);
});

test('handles newlines inside double quotes (multiline commit message)', (t) => {
  const result = parse('git commit -m "VIBE: refactor\n\nReplace inline regex"');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'git');
  assert.strictEqual(result.commands[0].subcommand, 'commit');
  assert.deepStrictEqual(result.commands[0].flags, ['-m']);
  assert.deepStrictEqual(result.commands[0].paths, ['VIBE: refactor\n\nReplace inline regex']);
});

test('exposes subcommand set for compound commands', (t) => {
  assert.ok(parseBash.subcommands.has('git'));
  assert.ok(parseBash.subcommands.has('npm'));
  assert.ok(!parseBash.subcommands.has('ls'));
});

test('gate form normalizes whitespace and preserves token boundaries', (t) => {
  const result = parse('node    -e "const x = 1"');
  assert.strictEqual(result.commands[0].gate, 'node -e const x = 1');

  // Heredoc tokens are restored, so the gate form contains the full body
  const heredoc = parse('cat <<EOF\nhello\nEOF');
  assert.strictEqual(heredoc.commands[0].gate, 'cat <<EOF\nhello\nEOF');

  // input keeps the original text; raw is the pre-tokenization text
  const multi = parse('git commit -m "line1\n\nline2"');
  assert.strictEqual(multi.commands[0].input, 'git commit -m "line1\n\nline2"');
  assert.strictEqual(multi.commands[0].raw, 'git commit -m "line1\n\nline2"');
  assert.strictEqual(multi.commands[0].gate, 'git commit -m line1\n\nline2');
});

test('handles newlines inside single quotes', (t) => {
  const result = parse("git commit -m 'VIBE: fix\n\nSmall change'");
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'git');
  assert.strictEqual(result.commands[0].subcommand, 'commit');
  assert.deepStrictEqual(result.commands[0].flags, ['-m']);
  assert.deepStrictEqual(result.commands[0].paths, ['VIBE: fix\n\nSmall change']);
});

// ===== Quoted separators (fix: script bodies must not be shredded) =====

test('semicolons and commas inside double quotes do not split', (t) => {
  const result = parse('node -e "const x = 1; console.log(x, x)"');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'node');
  assert.deepStrictEqual(result.commands[0].tokens, ['node', '-e', 'const x = 1; console.log(x, x)']);
});

test('for-loop script body with ; and < > stays one command', (t) => {
  const result = parse('node -e "for(let i = 0; i < 3; i++){ console.log(i); }"');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'node');
  assert.strictEqual(result.commands[0].tokens[1], '-e');
  assert.strictEqual(result.commands[0].tokens[2], 'for(let i = 0; i < 3; i++){ console.log(i); }');
});

test('script body with ? : && inside quotes is not split', (t) => {
  const result = parse('node -e "const a = true ? 1 : 2; if (a && a) console.log(a);"');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'node');
});

test('semicolon inside single quotes does not split', (t) => {
  const result = parse("echo 'a;b|c&&d'");
  assert.strictEqual(result.commands.length, 1);
  assert.deepStrictEqual(result.commands[0].paths, ['a;b|c&&d']);
});

test('real separators outside quotes still split', (t) => {
  const result = parse('node -e "console.log(1)"; git status');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'node');
  assert.strictEqual(result.commands[1].command, 'git');
  assert.strictEqual(result.commands[1].subcommand, 'status');
});

test('trailing semicolon after quoted script yields no empty command', (t) => {
  const result = parse('node -e "console.log(1);"');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'node');
});

test('unbalanced quote inside script does not leak into later commands', (t) => {
  // Previously: 'it\'s' toggled the splitter into quote mode and swallowed
  // the '&& ls' that followed. Balanced quoting must keep both commands.
  const result = parse('echo "it\'s fine" && ls');
  assert.strictEqual(result.commands.length, 2);
  assert.strictEqual(result.commands[0].command, 'echo');
  assert.strictEqual(result.commands[1].command, 'ls');
});

test('escaped double quote inside double-quoted script', (t) => {
  const result = parse('node -e "console.log(\\"a;b\\"); console.log(2)"');
  assert.strictEqual(result.commands.length, 1);
  assert.strictEqual(result.commands[0].command, 'node');
  assert.strictEqual(result.commands[0].tokens[2], 'console.log("a;b"); console.log(2)');
});

// ===== Fuzz tests =====
// Property-style checks over randomly generated token soup. The invariants
// are what the parser must guarantee regardless of input:
//   1. No empty or malformed commands (the `command "" not allowed` class).
//   2. No NUL bytes leak out of heredoc masking into tokens.
//   3. Quotes are balanced within each token; no token ends mid-quote.
//   4. Parsing is deterministic (same input -> same result).
// Seeded PRNG so any failure is reproducible.

function seededRandom(seed) {
  let state = seed >>> 0;
  return function () {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const FUZZ_ALPHABET = [
  'a', 'b', 'x', '1', '2', ' ', '  ', '\t', '\n',
  ';', '&&', '||', '|', '&',
  '"', "'", '\\', '$',
  'foo', 'bar', 'a;b', 'a&&b', 'echo', 'cat', 'node', '-e', '>', '>>',
  '"foo"', "'bar'", '"a;b"', "'a&&b'", '"unbalanced', "'unbalanced",
  '<<EOF', 'EOF', '"a\\"b"', '\\;', '""', "''",
];

function fuzzCommand(rand) {
  const len = 2 + Math.floor(rand() * 14);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += FUZZ_ALPHABET[Math.floor(rand() * FUZZ_ALPHABET.length)];
    if (rand() < 0.35) out += ' ';
  }
  return out;
}

test('fuzz: random token soup never produces empty/garbage commands', (t) => {
  const rand = seededRandom(0xC0FFEE);
  for (let iter = 0; iter < 1000; iter++) {
    const input = fuzzCommand(rand);
    const result = parse(input);
    if (result.commands.length === 0) continue; // empty input, fine
    for (const cmd of result.commands) {
      assert.ok(cmd.command, `fuzz iter ${iter}: null command for input ${JSON.stringify(input)}`);
      assert.ok(cmd.tokens.length > 0, `fuzz iter ${iter}: empty tokens for input ${JSON.stringify(input)}`);
      assert.ok(!cmd.gate.includes('\u0000'), `fuzz iter ${iter}: NUL leaked into gate for input ${JSON.stringify(input)}`);
      for (const tok of cmd.tokens) {
        assert.ok(!tok.includes('\u0000'), `fuzz iter ${iter}: NUL leaked into token ${JSON.stringify(tok)} from input ${JSON.stringify(input)}`);
      }
    }
  }
});

test('fuzz: real separators outside quotes always split commands', (t) => {
  const rand = seededRandom(0xBADF00D);
  // Build inputs by joining quoted/unquoted segments with ; or && outside
  // quotes. Every join point is a real separator, so the parser must never
  // produce fewer commands than join points + 1 (it may produce more only
  // if a segment itself contains separators, which this generator avoids).
  for (let iter = 0; iter < 1000; iter++) {
    const segments = 2 + Math.floor(rand() * 3);
    const parts = [];
    for (let s = 0; s < segments; s++) {
      // Alternating quoted / unquoted segments; quoted bodies contain
      // separators that must NOT split.
      const body = s % 2 === 0
        ? `a;b|c&&${s}`   // quoted: must stay together
        : `plain${s}`;     // unquoted: plain token
      parts.push(s % 2 === 0 ? `"${body}"` : body);
    }
    const sep = rand() < 0.5 ? ' ; ' : ' && ';
    const input = parts.join(sep);
    const result = parse(input);
    assert.strictEqual(result.commands.length, segments,
      `fuzz iter ${iter}: expected ${segments} commands from ${JSON.stringify(input)}, got ${result.commands.length}`);
  }
});

test('fuzz: parsing is deterministic', (t) => {
  const rand = seededRandom(0xDEADBEEF);
  for (let iter = 0; iter < 500; iter++) {
    const input = fuzzCommand(rand);
    const a = parse(input);
    const b = parse(input);
    assert.deepStrictEqual(a.commands.map(c => c.tokens), b.commands.map(c => c.tokens),
      `fuzz iter ${iter}: non-deterministic parse of ${JSON.stringify(input)}`);
  }
});
