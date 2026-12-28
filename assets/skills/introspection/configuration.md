# Configuration

## Where config lives

- **User config**: `~/.slopagate/config.json` (`$HOME/.slopagate/config.json`).
  Parsed at startup; a missing/corrupt file is silently treated as `{}`.
- **Bundled defaults**: `assets/config.defaults.json` (ships as a SEA asset in
  binary builds). User config is **deep-merged** over the defaults, so a user
  setting one `toolOutput.tools` entry keeps the others' defaults.
- **Access**: `Config` (src/core/config.js) — dot-path `get`/`set` (e.g.
  `config.get('toolOutput.tools.Bash.mode')`), recursive `merge`.
- **Runtime-derived** (not user-settable): `root_dir`, `slop_dir` (`$PWD/.slop`).
- **Env overrides**: `SLOP_PROJECT_DIR` (slop_dir), `SLOP_PORT`, `SLOP_HOST`,
  `SLOP_ENDPOINT`, `SLOP_CONTEXT_WINDOW`.

## Options (with defaults from assets/config.defaults.json)

| Key | Default | Meaning |
|---|---|---|
| `port` | `11434` | Model server port |
| `host` | `"http://127.0.0.1"` | Model server host |
| `endpoint` | `"/api/chat"` | API path |
| `provider` | `"ollama"` | Provider (`ollama` or openai-style) |
| `keep_alive` | `"5m"` | Ollama keep-alive |
| `stream` | `false` | Stream responses |
| `context_window` | `65536` | Model context window (tokens) |
| `num_predict` | `16384` | Max response tokens |
| `reasoning_budget` | `262144` | Reasoning token budget |
| `think` | `false` | Enable thinking |
| `yolo_mode` | `false` | Auto-approve all tool calls (also `/yolo`) |
| `memory` | `true` | MEMORY.md memory opt-in |
| `todo_create_threshold` | `3` | Todo-create nudge threshold |
| `todo_edit_threshold` | `4` | Todo-edit nudge threshold |
| `todo_confirm_threshold` | `5` | Todo-confirm nudge threshold |
| `max_output_bytes` | `1048576` | Cap on spawned-process output (kills on exceed) |
| `skill_description_tokens` | `128` | Per-skill description budget in system prompt |

### Tool output settings (especially)

Verbosity of how tool calls render, via the `toolOutput` subtree. Resolution
(`Config.toolOutputMode`): per-tool `toolOutput.tools.<Name>.mode` wins over
`toolOutput.default.mode`, which wins over the caller's fallback (`adaptive`).
Tool names match case-insensitively. Writing anywhere under `toolOutput`
re-renders live tool groups (the `toolOutput` config event).

Modes, least → most verbose (src/lib/grouping.js):

- `coalesce` — per-tool counts, adjacent groups merged onto one line
- `summary` — per-tool counts, one line per tool ("read 3 files")
- `adaptive` (default) — one group per contiguous run; 1 call shows
  description + body, several show a count + description list
- `list` — like adaptive's grouped form, but even a single call shows a count
- `barrier` — never grouped; each call standalone and closes open groups

Example:

```json
{
  "toolOutput": {
    "default": { "mode": "adaptive" },
    "tools": {
      "Bash": { "mode": "barrier" },
      "Search": { "mode": "summary" }
    }
  }
}
```

The transcript scroller and session replay force `barrier`/coalesce modes
regardless of these settings.

### Permissions (in user config)

`permissions` maps tool names to scope entries:
`{ "Bash": [{ "scope": "git log *", "verdict": "allow" | "deny" | "prompt" }] }`.
Only loaded from the **user config** (never from defaults); `allow`/`deny`
become standing verdicts, `prompt` (or unknown values) defer to prompting.
Verdicts live in `Permissions` (src/lib/permissions.js) — exact match or
longest-prefix `*` wildcard wins. Note: tools still enforce their own
gates (e.g. Bash's safe-command list), so config `allow` does not by itself
bypass a tool's internal restrictions.