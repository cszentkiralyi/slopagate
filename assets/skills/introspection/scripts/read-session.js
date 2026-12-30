#!/usr/bin/env node
// Query slopagate session logs without hand-rolling JSON parsers. Streams the
// transcript, filters entries, and prints compact summaries or full detail.
//
// Usage:
//   node read-session.js <session-id | --all> [options]
//
// Filters (combine; AND together unless noted):
//   --role <role>            user | assistant | tool | system (repeatable)
//   --tool <name>            only entries with a tool call of this name (repeatable)
//   --no-tools               hide entries that only carry tool calls
//   --hidden                 only hidden records (todo snapshots etc.)
//   --type <type>            narrow --hidden to this record type (repeatable)
//   --text <substr>          substring match in content (case-insensitive; repeatable)
//   --pattern <regex>        regex match in content (repeatable)
//   --since <ISO>            timestamp >= (e.g. 2026-12-30)
//   --until <ISO>            timestamp <=
//
// Output:
//   --summary                one line per entry (default)
//   --full                   full content for matching entries (use with care)
//   --json                   raw JSON objects, one per line
//   -n <N>, --last <N>       only the last N matching entries (default: all)
//   --index                  list sessions from history.jsonl index and exit
//
// Content may be a string or an array of blocks; tool calls print as
// NAME(arg-preview). Timestamps shown when --summary.

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

function parseArgs(argv) {
  const o = {
    historyDir: path.join(os.homedir(), '.slopagate', 'history'),
    targets: [], roles: new Set(), tools: new Set(), types: new Set(),
    text: [], patterns: [], noTools: false, hiddenOnly: false,
    since: null, until: null,
    mode: 'summary', json: false, index: false, last: 0, top: 20,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--history-dir') o.historyDir = argv[++i];
    else if (a === '--role') o.roles.add(argv[++i]);
    else if (a === '--tool') o.tools.add(argv[++i]);
    else if (a === '--no-tools') o.noTools = true;
    else if (a === '--type') o.types.add(argv[++i]);
    else if (a === '--hidden') o.hiddenOnly = true;
    else if (a === '--text') o.text.push(argv[++i]);
    else if (a === '--pattern') o.patterns.push(argv[++i]);
    else if (a === '--since') o.since = argv[++i];
    else if (a === '--until') o.until = argv[++i];
    else if (a === '--summary') o.mode = 'summary';
    else if (a === '--full') o.mode = 'full';
    else if (a === '--json') o.json = true;
    else if (a === '--index') o.index = true;
    else if (a === '-n' || a === '--last') o.last = parseInt(argv[++i], 10) || 0;
    else if (a === '-m' || a === '--top') o.top = parseInt(argv[++i], 10) || 20;
    else if (a === '--all') o.targets.push('--all');
    else if (!a.startsWith('-')) o.targets.push(a);
    else { console.error('Unknown option: ' + a); process.exit(1); }
  }
  return o;
}

function contentToString(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(b => {
      if (typeof b === 'string') return b;
      if (b && typeof b === 'object') return b.text || b.content || JSON.stringify(b);
      return String(b);
    }).join('\n');
  }
  return String(content);
}

function toolCallsOf(o) {
  return (o.tool_calls || []).map(tc => {
    const fn = tc.function || {};
    let args = fn.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args || '{}'); } catch { args = { raw: args }; } }
    return { name: fn.name || '?', args: args || {} };
  });
}

function argPreview(args, len = 90) {
  let s = typeof args === 'string' ? args : JSON.stringify(args);
  s = String(s).replace(/\s+/g, ' ');
  return s.length > len ? s.slice(0, len) + '…' : s;
}

function matches(o, opt) {
  if (opt.roles.size && !opt.roles.has(o.role)) return false;
  const calls = toolCallsOf(o);
  if (opt.tools.size) {
    if (!calls.some(c => opt.tools.has(c.name))) return false;
  } else if (opt.noTools && calls.length && !contentToString(o.content)) {
    return false;
  }
  if (opt.hiddenOnly) {
    if (!o.hidden) return false;
    if (opt.types.size && !opt.types.has(o.type || o.record_type || '?')) return false;
  }
  const text = contentToString(o.content);
  if (opt.text.length && !opt.text.every(t => text.toLowerCase().includes(t.toLowerCase()))) return false;
  if (opt.patterns.length && !opt.patterns.every(p => { try { return new RegExp(p).test(text); } catch { return false; } })) return false;
  if (opt.since && !(o.timestamp >= opt.since)) return false;
  if (opt.until && !(o.timestamp <= opt.until)) return false;
  return true;
}

function summarize(o) {
  const ts = (typeof o.timestamp === 'string' && o.timestamp) ? o.timestamp.replace('T', ' ').replace(/\.\d+Z$/, '') : '              ';
  if (o.hidden) return `${ts} [hidden${o.type ? ':' + o.type : ''}] ${argPreview(o.content || o, 70)}`;
  const parts = [];
  if (o.role) parts.push(o.role);
  const text = contentToString(o.content);
  if (text) parts.push(text.replace(/\s+/g, ' ').slice(0, 100) + (text.length > 100 ? '…' : ''));
  for (const c of toolCallsOf(o)) parts.push(`→ ${c.name}(${argPreview(c.args)})`);
  return `${ts} ${parts.join(' ') || '(empty)'}`;
}

function readLines(file) {
  return new Promise(resolve => {
    const out = [];
    const stream = fs.createReadStream(file, { encoding: 'utf-8' });
    stream.on('data', c => out.push(c));
    stream.on('end', () => resolve(out.join('').split('\n').filter(Boolean)));
    stream.on('error', () => resolve([]));
  });
}

async function printIndex(dir) {
  const idx = path.join(path.dirname(dir), 'history.jsonl');
  if (!fs.existsSync(idx)) { console.error('No index at ' + idx); process.exit(1); }
  const lines = await readLines(idx);
  const rows = [];
  for (const l of lines) {
    try { const o = JSON.parse(l); rows.push(o); } catch {}
  }
  rows.sort((a, b) => String(b.modified || '').localeCompare(String(a.modified || '')));
  for (const r of rows.slice(0, 100)) {
    console.log(`${r.id}\t${r.messageCount ?? '?'} msgs\t${r.modified || ''}\t${r.name || ''} ${(r.summary || '').replace(/\s+/g, ' ').slice(0, 90)}`);
  }
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.index) { await printIndex(opt.historyDir); return; }
  if (opt.targets.length === 0) { console.error('Specify a session id (see --index), or --all.'); process.exit(1); }

  const dir = opt.historyDir;
  let ids;
  if (opt.targets.includes('--all')) {
    ids = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => f.slice(0, -6));
  } else {
    ids = opt.targets;
  }

  let matched = [];
  for (const id of ids) {
    const file = path.join(dir, id + '.jsonl');
    if (!fs.existsSync(file)) { console.error(`No transcript for ${id} (only .jsonl sessions have transcripts)`); continue; }
    const lines = await readLines(file);
    let lineNo = 0;
    for (const line of lines) {
      lineNo++;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (!matches(o, opt)) continue;
      matched.push(opt.targets.includes('--all') || ids.length > 1 ? { _session: id, _line: lineNo, ...o } : o);
    }
  }
  const total = matched.length;
  if (opt.last && matched.length > opt.last) matched = matched.slice(-opt.last);

  if (opt.json) {
    for (const o of matched) console.log(JSON.stringify(o));
  } else if (opt.mode === 'full') {
    for (const o of matched) {
      const tag = o._session ? `[${o._session}:${o._line}] ` : '';
      console.log(tag + (o.role || o.hidden ? (o.role || 'hidden') + ': ' : ''));
      console.log(contentToString(o.content) || JSON.stringify(o));
      for (const c of toolCallsOf(o)) console.log(`  → ${c.name} ${JSON.stringify(c.args)}`);
      console.log('');
    }
  } else {
    for (const o of matched) {
      const tag = o._session ? `[${o._session}:${o._line}] ` : '';
      console.log(tag + summarize(o));
    }
  }
  console.error(`\n${matched.length} of ${total} entries shown.`);
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });