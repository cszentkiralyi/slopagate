#!/usr/bin/env node
// Analyze slopagate session logs: which searches happen, how often, and what
// gets looked for. Streams JSONL so it's safe on multi-MB histories.
//
// Usage:
//   node analyze-session-searches.js [options]
//     --history-dir <dir>   default ~/.slopagate/history
//     --session <id>        limit to one session id (no .jsonl)
//     --tool <name>         also treat Bash as a search source (repeatable)
//     --json                emit JSON instead of text
//     -n <N>                top N patterns per section (default 15)

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const SEARCH_TOOLS = new Set(['Search', 'Grep', 'Glob', 'SearchTool', 'GrepTool', 'GlobTool']);

function parseArgs(argv) {
  const opts = { historyDir: path.join(os.homedir(), '.slopagate', 'history'), sessions: [], tools: new Set(), json: false, top: 15 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--history-dir') opts.historyDir = argv[++i];
    else if (a === '--session') opts.sessions.push(argv[++i]);
    else if (a === '--tool') opts.tools.add(argv[++i]);
    else if (a === '--json') opts.json = true;
    else if (a === '-n') opts.top = parseInt(argv[++i], 10) || 15;
  }
  return opts;
}

function listSessions(dir, wanted) {
  if (!fs.existsSync(dir)) { console.error('No history dir: ' + dir); process.exit(1); }
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => f.replace(/\.jsonl$/, ''))
    .filter(id => wanted.length === 0 || wanted.includes(id));
}

// Normalize a pattern into a comparable shape class.
function classifyPattern(raw) {
  const p = String(raw == null ? '' : raw);
  if (!p) return '(empty)';
  if (/\.(js|ts|mjs|cjs|json|md|sh|css|html)$/.test(p)) return 'file-type filter';
  if (p.includes('/') || /^[A-Za-z]:[\\/]/.test(p)) return 'path-scoped pattern';
  if (/\s/.test(p.trim()) && p.split(/\s+/).length > 2) return 'multi-word phrase';
  if (/^[A-Za-z_$][\w$.]*$/.test(p)) return 'single identifier';
  if (/^[a-z]+(-[a-z0-9]+)*$/.test(p)) return 'kebab/snake term';
  if (/[^\w\s]/.test(p)) return 'regex/symbol';
  return 'single word';
}

// Detect accesses to slopagate's own session logs (meta-introspection).
const HISTORY_RE = /\.slopagate\/history|history\.jsonl/;
function historyAccess(args) {
  for (const k of ['path', 'file_path', 'command', 'glob', 'dir']) {
    if (args[k] && HISTORY_RE.test(String(args[k]))) {
      // Which log target, if identifiable:
      const m = String(args[k]).match(/\.slopagate\/history(\/[\w.-]+)?|history\.jsonl/);
      return m ? (m[0] === 'history.jsonl' ? 'history.jsonl' : (m[1] ? 'history/' + m[1].replace(/^\//, '') : '.slopagate/history')) : '.slopagate/history';
    }
  }
  return null;
}

// Extract likely shell search commands from a bash "command" arg.
function bashSearchKind(cmd) {
  const c = String(cmd || '');
  if (/\b(rg|grep|ag|ack)\b/.test(c)) return 'shell grep/ripgrep';
  if (/\bfind\b/.test(c)) return 'shell find';
  if (/\b(ls|which|whereis)\b/.test(c)) return 'shell file listing (ls/which)';
  return null;
}

function readLines(file) {
  return new Promise(resolve => {
    const out = [];
    const stream = fs.createReadStream(file, { encoding: 'utf-8' });
    stream.on('data', chunk => out.push(chunk));
    stream.on('end', () => resolve(out.join('').split('\n').filter(Boolean)));
    stream.on('error', () => resolve([]));
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ids = listSessions(opts.historyDir, opts.sessions);
  const perSession = [];
  const totals = {
    searchCalls: 0, sessionsWithSearches: 0,
    byTool: {}, byPath: {}, byPatternClass: {}, byBashKind: {}, pathSegments: {},
    historyAccesses: {},
  };
  const patternCounts = new Map();

  for (const id of ids) {
    const lines = await readLines(path.join(opts.historyDir, id + '.jsonl'));
    const s = { id, entries: 0, searchCalls: 0, historyAccesses: 0, historyTargets: new Set() };
    for (const line of lines) {
      let o; try { o = JSON.parse(line); } catch { continue; }
      s.entries++;
      for (const tc of (o.tool_calls || [])) {
        const fn = tc.function || {};
        const name = fn.name || '?';
        let args = fn.arguments;
        if (typeof args === 'string') { try { args = JSON.parse(args || '{}'); } catch { args = {}; } }
        if (args == null || typeof args !== 'object') args = {};
        const isSearch = SEARCH_TOOLS.has(name);
        const bashKind = name === 'Bash' ? bashSearchKind(args.command) : null;
        // Track history access on any tool (Read/Search/Bash...), not just searches.
        const hist = historyAccess(args);
        if (hist) {
          if (hist !== id) { // ignore the session's own transcript
            s.historyAccesses++;
            s.historyTargets.add(hist);
            totals.historyAccesses[hist] = (totals.historyAccesses[hist] || 0) + 1;
          }
        }
        if (!isSearch && !bashKind) continue;
        s.searchCalls++; totals.searchCalls++;
        if (isSearch) {
          totals.byTool[name] = (totals.byTool[name] || 0) + 1;
          const pat = args.pattern || args.query || args.glob || '(none)';
          const cls = classifyPattern(pat);
          totals.byPatternClass[cls] = (totals.byPatternClass[cls] || 0) + 1;
          const key = String(pat).slice(0, 80);
          const e = patternCounts.get(key) || { n: 0, cls };
          e.n++; patternCounts.set(key, e);
          const sp = String(args.path || args.dir || '');
          if (sp) {
            const seg = sp.split('/').filter(Boolean).slice(-2).join('/');
            totals.pathSegments[seg] = (totals.pathSegments[seg] || 0) + 1;
          }
        } else if (bashKind) {
          totals.byBashKind[bashKind] = (totals.byBashKind[bashKind] || 0) + 1;
        }
      }
    }
    if (s.searchCalls > 0) totals.sessionsWithSearches++;
    s.historyTargets = [...s.historyTargets];
    perSession.push(s);
  }

  const topPatterns = [...patternCounts.entries()]
    .map(([pattern, e]) => ({ pattern, cls: e.cls, n: e.n }))
    .sort((a, b) => b.n - a.n).slice(0, opts.top);
  const sortDesc = obj => Object.entries(obj).sort((a, b) => b[1] - a[1]);

  const result = {
    sessions: perSession,
    totals: {
      sessionsScanned: ids.length,
      sessionsWithSearches: totals.sessionsWithSearches,
      totalSearchCalls: totals.searchCalls,
      topTools: sortDesc(totals.byTool),
      bashSearchKinds: sortDesc(totals.byBashKind),
      patternClasses: sortDesc(totals.byPatternClass),
      topPaths: sortDesc(totals.pathSegments).slice(0, opts.top),
      topPatterns,
      historyAccesses: sortDesc(totals.historyAccesses),
      metaSessions: perSession.filter(s => s.historyAccesses > 0)
        .map(s => ({ id: s.id, accesses: s.historyAccesses, targets: s.historyTargets })),
    },
  };

  if (opts.json) { console.log(JSON.stringify(result, null, 2)); return; }

  console.log(`Scanned ${ids.length} sessions; ${totals.sessionsWithSearches} contain searches; ${totals.searchCalls} search tool calls.`);
  const section = (title, rows) => {
    if (!rows || rows.length === 0) return;
    console.log('\n' + title);
    for (const [k, n] of rows) console.log(`  ${String(n).padStart(5)}  ${k}`);
  };
  section('Search tool usage:', result.totals.topTools);
  section('Shell-based searches (Bash):', result.totals.bashSearchKinds);
  section('Pattern shape classes:', result.totals.patternClasses);
  section('Most-searched paths (last 2 segments):', result.totals.topPaths);
  section('Sessions that inspect session history itself (meta-introspection):', result.totals.historyAccesses);
  for (const m of result.totals.metaSessions) console.log(`  ${m.id}  ${m.accesses} accesses -> ${m.targets.join(', ')}`);
  console.log('\nMost frequent patterns:');
  for (const p of topPatterns) console.log(`  ${String(p.n).padStart(5)}  [${p.cls}] ${p.pattern}`);
  console.log('\nPer session:');
  for (const s of result.sessions) if (s.searchCalls > 0) console.log(`  ${s.id}  ${String(s.searchCalls).padStart(4)} searches  (${s.entries} entries)`);
}

main().catch(e => { console.error(e); process.exit(1); });