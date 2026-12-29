# Changelog

## Unreleased (since alpha-4, 2026-06-27)

### New features
- **Skills system** — agent skills with argument interpolation (positional/splat, `$ARGUMENTS`), built-in `code-review`, `init`, `plan`, and `introspection` skills; skill metadata injected into the system prompt.
- **Todo tool & nudge system** — persistent task tracking with mutation tracking, auto-nudges, ambient reminders, `/todo` dump command, and per-turn nudge state.
- **Transcript scroller** — full-screen transcript viewer (alt-buffer, ^O toggle) with correct scrollback, cursor handling, and turn-boundary replay.
- **Session management** — interactive picker for bare `--resume`, named sessions via `/name`, session index validation/repair, skip-unchanged writes, ^C exits picker cleanly.
- **YOLO mode** — `/yolo` command to auto-approve all tool calls, with badge display.
- **`/clear`, `/system-prompt` commands**; memory made opt-in via config.
- **Tool output control** — `tool_verbosity` config (minimal summaries), config-driven output cap with `{Config()}` interpolation, OOM-proof output capping for spawned processes.
- **Permissions** — user-configurable bash whitelist, tool-level user scopes, bash subcommand scopes from canonical token form, serialized permission prompts (tool timeouts paused during them), config-driven verdicts (`allow`/`deny`/`prompt`).
- **Compaction** — context-compaction hysteresis with watermarks across aggression levels, token-based tool layer budgets, session analysis script.
- **Bash parser rewrite** — built around real ARGV: quote-aware splitting, heredoc handling, write-redirect detection with tool steering hints (e.g. "use Edit instead"), fuzz test suite.

### Fixes
- Tool-call UI: grouping double-counts, orphaned tool state poisoning sessions, spinner stranding, `$-pattern` corruption in Edit, malformed tool-call retry within a turn.
- Resume/compaction: `summary` role leaking to the API, deterministic layers undercounting on resume, tool_error layer destroying successful calls, token estimation from wire projection.
- TUI: up/down history recall clobbering input, cursor alignment after scroller resume, scrollback obliteration, ghost lines, minified-build breakage.
- Misc: heredoc handling, grep ReferenceError, empty-prompt guard, end-of-turn time display, timestamps in session logs and bug reports.