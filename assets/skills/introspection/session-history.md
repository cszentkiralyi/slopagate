# Session history

## Where it lives

- Transcripts: `~/.slopagate/history/<session ID>.jsonl`
- Index (id, summary, messageCount, modified, optional user-assigned name):
  `~/.slopagate/history.jsonl`

To find a session's ID or its summary, read the index file first — not the transcript.

## Format

- One JSON object per line (JSONL). Each line is one history entry: a message
  (`role`, `content`, tool-call/tool-result fields, timestamps) or a hidden record
  such as a todo snapshot.
- Ephemeral messages (e.g. injected system reminders) are never persisted to disk.
- Written by `src/lib/session-manager.js` (`saveSession`); resume/select code in the
  same file and `src/lib/components/session-picker.js`.

## Preferred tools — don't parse by hand

Do NOT hand-roll `node -e` JSONL parsers or read transcripts linearly. Use the
bundled scripts in this skill directory:

- `scripts/read-session.js` — the default for any log question. `--index` to list
  sessions; `<id>` with filters (`--role`, `--tool`, `--text`, `--pattern`,
  `--since/--until`, `--hidden`, `--all`) and output modes (`--summary|--full|--json`,
  `-n N`).
- `scripts/analyze-session-searches.js` — aggregate stats on search behavior and
  meta-sessions that inspect history.

Both stream JSONL and are safe on multi-MB files. Only fall back to manual
inspection for one-off structural questions the scripts don't cover.

## Size — read with care

History files are very likely **larger than the entire context window**. Never
`cat` or `Read` a whole history file. Safe inspection:

- `wc -c ~/.slopagate/history/<id>.jsonl` / `wc -l` to size it before reading.
- `tail -n <N>` for the most recent entries.
- `head -n <N>` for the first entries.
- `Search` for a specific string instead of reading through it.
- For structure, read one line and pretty-print it:
  `sed -n '1p' <file> | node -e "console.log(JSON.stringify(JSON.parse(require('fs').readFileSync(0,'utf-8')), null, 2))"`

## Caveats

- `content` can be a plain string or a structured array (blocks); tool results can be
  large.
- The file is rewritten in full on save, so line order is chronological but older
  entries may be compacted out of the *live context* while still present on disk.