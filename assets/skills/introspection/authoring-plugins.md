# Authoring plugins

## Where plugins live

- **Bundled in the binary**: `assets/plugins/<name>/` in the source repo, listed in
  `sea.json` under `"assets"`. Built-ins live here — the source tree is not the
  plugin root.
- **User**: `~/.slopagate/plugins/<name>/`
- **Project**: `.slopagate/plugins/<name>/`

Later directories win on name conflicts: bundled < project < user. In dev,
`.slopagate/plugins` is a symlink to `assets/plugins` (mirrors how `skills`
works). In the SEA binary, bundled plugin assets are extracted to
`~/.slopagate/plugins-bundled/` and injected as real paths, because plugins are
loaded with `require()` and need real files on disk.

## File format

One plugin per directory; the directory name must match the manifest `name`.

```
assets/plugins/<name>/
  plugin.json     # manifest
  index.js        # entry point, path relative to the plugin dir
```

The entry point exports `activate(ctx)`; `PluginManager` calls it once at load.

```json
{
  "name": "example",
  "main": "index.js",
  "version": "1.0.0"
}
```

Manifest rules (`src/lib/plugin-manager.js`):

- `name`: required, `^[a-z0-9-]+$`, must equal the directory name.
- `main`: required, resolved relative to the plugin directory; must exist.
- `version`: optional.
- A bad manifest, name mismatch, or missing `main` skips **that plugin only** —
  it never breaks startup. Load and activate errors are likewise logged,
  reported via `ui.message`, and skipped.

Entry point: export `activate(ctx)`, or export the function directly.
`activate` may return a handle; if it has a `dispose()` method the harness
calls it on unload.

## The contract: PluginContext

**This is the whole API.** A plugin may use `PluginContext` and Node builtins.
It must never `require()` from the source tree (`../lib/...`, `Tool`,
`PluginTool`, `PluginState`, ...). Those classes are exposed *through* the
context object. If a plugin seems to need one, the context surface is
incomplete — fix `src/lib/plugin-context.js`, don't add a bundling workaround.

| Member | Purpose |
| --- | --- |
| `ctx.name` | plugin name, for attribution |
| `ctx.tools.register(spec)` | register a model-facing tool |
| `ctx.commands.register(cmd)` | register a slash command (bespoke, or `config`/`toggle` flavor) |
| `ctx.hooks.on/once/off(name, fn)` | scoped, try/catch'd hook listeners |
| `ctx.storage.get/set/keys/delete` | persisted key/value store |
| `ctx.settings.get(key, fallback)` | this plugin's setting, `plugins.<name>.<key>` |
| `ctx.config.get(key)`, `ctx.config.keys()` | the whole config, by full dot path |
| `ctx.harness` | the Harness instance |
| `ctx.ui.message(content)` | console output under the invoking command's header |
| `ctx.ui.choose(question, options)` | ask which one; `undefined` if nobody can answer |
| `ctx.ui.confirm(question)` | yes/no as a boolean — `false` when headless or cancelled |
| `ctx.log(text)` | append to the debug log, attributed to this plugin |
| `ctx.nudge(text)` | ephemeral reminder (see below) |
| `ctx.message(textOrMsg)` | standing context message (see below) |

### Config

Two handles, on purpose. `ctx.settings` is this plugin's slice —
`ctx.settings.get('create_threshold')` reads `plugins.todo.create_threshold`,
which is what a user edits in their config file. `ctx.config` is the whole
tree by full dot path, for settings the plugin doesn't own (`context_window`,
another plugin's namespace).

`plugins.<name>.disabled` is checked by the harness before activation, and
the flag is spelled `disabled` on purpose: with no key at all a plugin runs,
which is what a plugin dropped into `~/.slopagate/plugins/` should get — it
has no entry in the bundled defaults, so the absence of the flag has to carry
the meaning. A plugin that loads while disabled never registers tools,
commands or hooks. Turn one off by setting the flag and running `/reload` —
the reload unregisters what it registered. Turning a plugin off does not
forget it: its `ctx.storage` survives in the session.

A plugin that wants a switch of its own reads `ctx.settings.get('disabled')`
and declines to register, which costs the model nothing either way.

### Logging

`ctx.log(text)` writes one attributed line to the debug log. It is the plugin's
only logging channel: the core `Logger` is not importable, and in a SEA build
there is no module graph to reach it through. It never writes to the TUI —
`ctx.ui.message` is the user-visible channel, `ctx.log` is for diagnostics a
human reads after something goes wrong.

Pass `ctx.log` into any helper module the plugin owns. A plugin may carry its own
implementation files (`assets/plugins/memory/memory.js` is the memory IO layer,
for instance); they count as plugin code, so they may use Node builtins and
`require()` each other, but a core class has to come in as a parameter.

### Tools

`ctx.tools.register({ name, description, handler })` with optional
`parameters` (JSON Schema), `readonly`, `ttl`, `nounSingular`/`nounPlural`,
`permissionsFor`, `normalizeFor`, `replaySummaryFor`.

`handler(args, ctx)` returns a string. First registration wins a name
collision: core tools beat plugins, and `Toolbox.register` warns with the
winner's owner rather than silently shadowing.

The `ctx` handed to a tool is a `ToolContext`, built per call — *not* the
`PluginContext`. It carries `args`, `config`, `temppath`, `harness`,
`simplifyPath(p)`, and `message({ state, summary, body })`, the per-call
progress channel that drives the spinner (`'spin'` → `'done'`/`'error'`).
Report progress there and return the result string; never reach for
`ctx.harness` to emit it yourself, and never pass a status object to
`PluginContext.ui.message`, which is text-only.

Only `PluginContext` can ask the user anything — `ctx.ui.choose(question,
options)` takes strings or `{ label, value }` and resolves to the picked
value, `ctx.ui.confirm(question)` is a yes/no on top of it. Both are async
and both answer `undefined`/`false` when there is no interactive front end
(piped stdin, `--print`, tests), so a plugin never needs to detect headless
mode; it just has to decide what "no answer" means for it.

Slash commands get a `CommandContext` of their own — `args`, `config`
(`get`/`set`), `events`, `hooks`, `harness`, and `ui.message(string)`;
`cmdCtx.ui.message` is the only output channel there, so a command prints
its result as text and gets no picker. A command registers as
`{ name, hint?, silent?, handler?, config?, toggle? }`.

You don't have to hand-roll an argument parser or a picker — declare the
behavior and the harness supplies the same uniform UI it gives core
commands (`Commands.resolveHandler` runs for plugin commands too):

- **bespoke** — `handler(args, ctx)` does everything itself.
- **value list** — `config: { key, translate? }`, where
  `translate: (values, current) => possible`. Every entry in the returned
  array becomes a `possible` option, and picking one calls
  `ctx.config.set(key, picked)`. Use it for a command that switches between
  a known set of values; `translate` can derive the list from config or
  disk instead of hardcoding it.
- **toggle** — `toggle: { key }` flips a boolean config value and reports
  the new state.

Prefer a flavor over a bespoke handler when one fits: the picker is shared
with core commands, so a plugin's settings command looks and behaves like
the rest rather than inventing its own parsing.

### Hooks

Events: `before_user_message`, `before_agent_turn`, `before_agent_iteration`,
`before_message_add`, `before_tool_call`, `after_tool_call`.

Listeners are wrapped so a throwing plugin can't break the harness or other
plugins. Only `before_tool_call` results are consumed (and it is awaited); the
rest are fire-and-forget. Use `before_tool_call` to cancel or override a tool
call.

### Storage

`ctx.storage` persists across sessions: the harness snapshots it into the
session log as one hidden record per save and restores it *before*
instantiate, so plugins see it during `activate`. Values must survive JSON
round-tripping; the store is size-capped (64KB) and oversized or circular
values are logged and refused, never thrown.

### Talking to the model

Two helpers, both stamped with the plugin's name:

- `ctx.nudge(text)` — **ephemeral**. Batched with other pending nudges into one
  user message at the next iteration, wrapped in `<system-reminder>`, deduped
  against the last user message, never persisted. For poking the model about
  something happening now.
- `ctx.message(textOrMsg)` — **standing**. Added to the session context, so it
  persists, survives compaction, and replays in the transcript. For a plugin's
  ongoing contribution.

Both record provenance (`plugin` on the message). That field is deliberately
not a wire key: it is metadata for auditing and future compaction layers, and
never reaches the model — an untagged message would otherwise be
indistinguishable from user input.

## Session message flags

When writing anything model-facing or user-facing, the three axes are
independent:

| flag | user (TUI) | wire (model) | persisted |
| --- | --- | --- | --- |
| `hidden` | no | yes | yes |
| `clientOnly` | no | no | yes (as state, restored) |
| `ephemeral` | yes | yes (once) | no |

`hidden` means invisible to the *user* but still sent to the model — that is
what compaction summaries use. Don't filter on it when building wire payloads;
filter on `clientOnly`.

## Verifying

```bash
node --test test/            # full suite
node -e "
const PluginManager=require('./src/lib/plugin-manager.js');
const m=new PluginManager({warn:console.log, dirs:['./.slopagate/plugins']});
console.log(JSON.stringify(m.discover(),null,1));
"
```

Startup reports what it loaded; a plugin that fails to parse its manifest or
activate is reported and skipped rather than fatal.
