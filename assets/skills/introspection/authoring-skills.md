# Authoring and editing skills

## Where skills live

- **User-installed**: `<slop_dir>/skills/<name>/SKILL.md` — read first, wins over bundled.
  `slop_dir` defaults to `~/.slopagate` (override: `SLOP_PROJECT_DIR` env var).
- **Bundled in the binary**: `assets/skills/<name>/SKILL.md` in the source repo, listed
  in `sea.json` under `"assets"`. Add new bundled skills (and any extra `.md` files a
  skill ships alongside its SKILL.md) to `sea.json`, then rebuild with `scripts/sea.sh`.

## File format

One skill per directory; the directory name must match the front matter `name`.

```markdown
---
name: my-skill
description: Single-line description shown to the model in the ActivateSkill tool listing and as a /command hint.
---

Skill body (Markdown). This full text is what the agent receives on activation —
keep it as short as the task allows; split long material into separate .md files
in the skill directory and reference them from the body.
```

Loader rules (`src/lib/skills.js`, `Skills.parse`):

- Front matter is delimited by `---` lines; only `name` and `description` keys are read.
- `name`: required, 1-64 chars, lowercase alphanumeric with single hyphens
  (`^[a-z0-9]+(-[a-z0-9]+)*$`), must equal the directory name.
- `description`: required, 1-1024 chars; longer is truncated with a console warning.
- A missing/invalid field makes the whole skill silently fail to load — no error at startup.
- Everything after the closing `---` is the skill body.

## Verifying

After creating or editing a skill, confirm it actually parses before relying on it:

```bash
node -e "
const Skills = require('./src/lib/skills.js');
const fs = require('fs');
const s = new Skills({skillTexts: [{
  text: fs.readFileSync('assets/skills/<name>/SKILL.md','utf-8'),
  dirName: '<name>'
}]});
console.log(s.get('<name>') ? 'OK' : 'FAILED TO PARSE');
"
```

The startup log also reports token sizes per skill (`skills: <name> N tokens`); keep
bodies lean since they only cost tokens when activated but descriptions cost on every request.

## Picking up changes

- Restart the app, or run the `/skills` reload command (`harness.reloadSkills()` in
  `src/lib/harness.js`) to re-read user skills from disk without restarting.