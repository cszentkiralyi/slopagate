const test = require('node:test');
const assert = require('node:assert');

// Smoke test: every source file reachable via `require` from the main
// entry point must at least parse and evaluate. Catches syntax-level
// breakage (duplicated/corrupt tails from bad edits) without listing
// files individually: require()'s dep graph is discovered automatically.
//
// Note: we require core/program.js rather than slopagate.js (the bin)
// because the entry file instantiates the TUI/Program on load, which
// needs a real TTY. program.js transitively pulls in every tool and
// lib module (via harness.js), so coverage of "real" files is
// identical. New src files that aren't require'd from anywhere yet
// won't appear here — wire them up and they're covered.
const ENTRY = require.resolve('../src/core/program.js');

test('all transitively required source files load cleanly', () => {
  require(ENTRY);
  const srcFiles = Object.keys(require.cache)
    .filter(f => f.includes('/src/') && !f.includes('node_modules'));
  assert.ok(srcFiles.length > 0, 'expected source files in require cache');
  console.error(`smoke: ${srcFiles.length} files loaded OK`);
});