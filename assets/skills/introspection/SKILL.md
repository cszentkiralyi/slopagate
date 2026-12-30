---
name: introspection
description: How the slopagate harness works internally. Activate whenever the user asks anything about the harness itself (architecture, prompts, tools, context management, session history, configuration) or before answering or modifying anything about it. Contains Markdown references describing each subsystem.
---

# Introspection

This skill contains Markdown references describing how the slopagate harness works,
so the agent can answer questions about the harness and tweak it (SYSTEM.md, skills,
source in `src/`, assets in `assets/`).

## References

- `configuration.md` — `~/.slopagate/config.json`, all config options, and tool output verbosity settings.
- `session-history.md` — where session history lives, its format, and how to inspect it safely.
- `scripts/analyze-session-searches.js` — run `node <skill_dir>/scripts/analyze-session-searches.js`
  to summarize search behavior across all session logs (tools used, pattern shapes,
  hot paths, per-session counts) and flag meta-sessions that inspect the history
  dir itself. Options: `--history-dir`, `--session <id>`, `--json`, `-n <N>`.
  Streams JSONL, so it's safe on large histories — use it instead of reading logs by hand.
- `scripts/read-session.js` — query session logs instead of hand-rolling JSONL parsers.
  `node <skill_dir>/scripts/read-session.js --index` lists sessions; then
  `read-session.js <id>` with filters: `--role`, `--tool <name>`, `--text`, `--pattern`,
  `--since/--until`, `--hidden`, `--all`, output `--summary|--full|--json`, `-n <N>` for
  the last N matches. Prefer this over ad-hoc `node -e` parsing.
- `authoring-skills.md` — how to create and edit skills (format, loader rules, where they load from, how to verify).
- `authoring-plugins.md` — how to create plugins (PluginContext contract, tools/commands/hooks, storage, nudges vs. standing messages, the hidden/clientOnly/ephemeral flag axes).

If a reference isn't listed above, look for it alongside this SKILL.md:
user installs live at `<slop_dir>/skills/introspection/`; in the source repo at
`assets/skills/introspection/`.

## Ground rules

- Prefer these docs over guessing at harness internals.
- The source repo is the final truth (`src/`, `assets/`); if a doc conflicts with the
  code, the code wins — then update the doc.
- The user's harness setup is delicate: read before writing, make minimal edits.