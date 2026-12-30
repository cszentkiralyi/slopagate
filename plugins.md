# The Great Plugin Project

## Objective

Implement loading patterns and APIs to allow extending the harness via standalone plugins instead of always being forced to modify and hack into core logic. This will also enable extracting current core functionality into self-contained plugins to keep the core harness lean.

## Specifications

### Plugin structure

Plugins are organized in a specific directory structure, either for the current user (`~/.slopagate`) or the current project (`./.slopagate`):

```
.slopagate/
` plugins/
  |- my_plugin/
  |  |- plugin.json
  |  |- index.js
  |  `- ...other files/folders
  ` ...other plugins
```

`plugin.json` is a JSON manifest describing the plugin, with with following key/value pairs:

- `name`: required string, unique name for the plugin; plugins in `~/.slopagate` are overridden by identically-named ones in `./.slopagate` (or should it be the other way around? not sure yet)
- `version`: required string, *mabye* enforce semver
- `description`: optional string, arbitrary human-readable user-facing description; defaults to `null`
- `main`: optional string, path to entry point of the plugin; defaults to `"index.js"`

`index.js` (or whatever "main" is specified in the manifest) needs to export a plugin constructor, but otherwise can do whatever it wants. Additional code can be loaded, disk assets can be referenced/used, etc.

### Loading process

1. Scan `~/.slopagate/plugins/` and `./.slopagate/plugins/` (like we do for skills) to identify valid plugins and read their metadata. The result should be an array of unique plugins' metadata main entry point paths resolved. Core behavior extracted to plugins will be part of the standard distribution and needs to have the same SEA lookup we use for bundled skills.
2. Pass the list of plugins to `Harness` (if that's not where we identify them) and instantiate each one with `PluginContext`. Plugin constructors are responsible for using the context's callbacks to register for hooks, add commands and tools, set up timers, and so on.
3. Dispose and re-create plugins for new sessions.

### Plugin context

Every plugin constructor receives a `PluginContext` instance that exposes callbacks to plug in to the harness. Some plugins will want to store this context as an instance variable or hang on to specific callbacks, others will only need to call helpers once at instantiation; all plugins get the same thing regardless:

- `hooks`: scoped wrappers around global `Hooks`
  - `hooks.on(h, f)`: executes `f` when the hook `h` fires
- `tools`
  - `tools.register(t)`: wraps `t` in a `Tool` instance to add to the harness' toolbox
- `commands`
  - `commands.register(c)`: adds `c` to the harness' commands
- `storage`: key/value storage, will be (de)serialized in session load/save for persistence
  - `storage.get(k)`: returns the value of the key `k`
  - `storage.set(k, v)`: sets the value of `k` to `v`
- `harness`: the `Harness` reference, for the rare plugin that needs a real API
- `nudge(text)`: queue an ephemeral reminder for the model (batched, not persisted)
- `message(text)`: add a standing message to the context
- `ui`
  - `ui.message(m)`: show the user a message string `m`
  - `ui.choose(m, os)`: with the message `m`, make the user choose one `o : { value, label }` out of the array `os`; resolves to `undefined` if nobody can be asked (piped stdin, `--print`)
  - `ui.confirm(m)`: yes/no-only version of `choose`; `false` when headless or cancelled
- `log(m)`: one attributed line to the debug log. Plugins can't import the core `Logger`, so this is their channel into it; pass it to any helper module the plugin owns

Asking is implemented once, on the harness, and injected: the entry point
hands `Harness` a `setInteraction({ choose, available })` and the harness
builds `confirm` on top of it. The harness never constructs a picker or
touches the terminal, and `Interface` stays uncoupled from both.

Hook, tool, and command callbacks need to be 1. wrapped in try/catch blocks so plugins don't crash the harness outright, and 2. need to be tracked per-plugin so the harness can gracefully add & remove plugins without duplicating or orphaning the things they register.

### Plugin tools

Plugins cannot load the `Tool` class directly to extend it for new tools; additionally, some things that need to be overridden are methods and cannot be directly assigned to via `Object.merge()`. Plugins will instead pass plain objects to `tools.register()`, the harness will pass that to a new instance of `PluginTool`, and that new `Tool` subclass will handle bridging the plain object and the `Tool` API:

- `name`: required string, becomes `tool.name`
- `description`: string, becomes `tool.description`
- `parameters`: schema object, becomes `tool.parameters`
- `handler`: async function `(ctx) => any` tool implementation, becomes `tool.handler`
- `permissionsFor`: function `(args, ctx) => scope_array|null`, exposed as `tool.permissionsFor()`
- `normalizeFor`: function `(args, ctx) => string`, exposed as `tool.normalizeFor()`
- `replaySummaryFor`: function `(args, ctx) => string`, the one-line label a stored call replays as
- Other tool instance properties:
    - `readonly`: boolean, the tool is skipped by permission prompting
    - `nounPlural`: string, describes what n>1 operations are (e.g. "commands" for the Bash tool)
    - `nounSingular`: string, the same for one operation
    - `ttl`: number, becomes `tool.ttl`

### Tools refactor & context

To support `PluginTool` having the same capabilities as built-in `Tool` classes, we need to refactor how tools work. Currently we pass instance methods `args`, and then some additional data when appropriate (e.g. the tempdir path & config for the tool handler, but not when normalizing). We will unify all of those into an external `ToolContext`, much like `PluginContext`, that exposes callbacks/data we currently provide piecemeal; it will be passed to `run()`/`handler()`, `permissions()`, and `normalize()`: 

- `args`: bare string or token array, essentially our current `args` argument
- `config`: the existing `config` we pass to `handler()` which allows looking up configuration values
- `message`: the existing `message()` used to send `{ state, summary, body, nounPlural }` to the UI
- `temppath`: the existing tempdir path
- `simplifyPath`: extracted version of the `Tool#simplifyPath()` instance method
- `harness`: the `Harness` reference, for the rare tool that needs a real API

Existing tools and `Tools` itself need to be rewritten around `ToolContext`.

### Commands refactor & context

Commands are in a better place and are already defined as plain objects. Two changes are needed: we need to standardize what we pass to command handlers, and we need to make certain flavors of command easier to create.

`CommandContext` will be another data/callback instance we pass to every command's `handler()` instead of what we do today:

- `args`: haven't decided if this will be one string or a token array, like `ToolContext`
- `harness`: the `Harness` instance reference since I think exposing every method by hand is a waste of time compared to just exposing the thing as-is
- `config`: `harness.config`
- `events`
  - `events.emit(e, d)`: wrapper around `Events.emit(e, d)`
- `hooks`
  - `hooks.emit(h, d)`: wrapper around `Hooks.emit(h, d)`
- `ui`
  - `ui.message(ls)`: wrapper around `harness.emitCommandMessage(ls)`
`CommandContext` deliberately stops at text output: no `choose`/`confirm`.
Asking the user stays `PluginContext`'s job for now — a command that needs a
decision should call back into the plugin's context, or declare a
`config`/`toggle` flavor instead.

Command specifications need to support 3 distinct flavors: bespoke, value lists, and toggles. We currently have hacky implementations of all of them, so they'll be standardized:

- All commands
  - `name`: required string, unique name for the command which becomes `/command-name` for the user
  - `hint`: string, description of what the command does or how it is used, shown alongside command name during completion
- Bespoke: these need a unique implementation
  - `handler`: required function `(ctx) => any` that implements the command's behavior
- Value list: displays and sets a config value based on a fixed set of options
  - `key`: required string, config key to get/set
  - `values`: required array of `o : { value, label }`
  - `coerce`: optional function `(x) => v` for coercing draft config value `x` into a final value `v` (e.g. reasoning effort uses "low" for any `reasoning_budget <= 512`, so just looking for a value of exactly 512 means 256 results in "no value"; coerce is how you fix that)
- Toggle: displays and toggles a config value between true and false
  - `key`: required string, config key to get/set

### Plugin storage

The `storage.get()` and `storage.set()` callbacks on the plugin context give plugins access to persistent storage. It is a simple KV store serialized as part of the session log.

- `set()` updates a value in memory and queues a write to the session log under a unique role with additional metadata about what plugin's data it is, and the content is the JSON-serialized value of the entire KV store
- KV store needs to have a total size limit per plugin
- Things that can't be serialized (circular refs, Sets, Maps) need to be refused or converted, I'm not sure which
- On resume, repopulate KV stores from the most-recent session log line; **must** be done before instantiating plugins so constructors can already look up data
- These lines are utterly invisible to the agent and should never ever be sent over the wire; their only purpose is to record plugin state checkpoints

Creating this may involve refactoring how/when we write the session log, we don't want every single "append this to the log" to instantly write to disk.

### Talking to the model: nudges and standing messages

Plugins get two injection helpers, both stamped with the plugin's name so
provenance stays auditable:

- `ctx.nudge(text)` queues an **ephemeral** reminder — batched with other
  pending nudges into one user message at the next iteration, wrapped in
  `<system-reminder>`, deduped against the last user message, and never
  persisted. For poking the model about something happening right now.
- `ctx.message(textOrMessage)` adds a **standing** message to the session
  context — persisted, survives compaction, replays in the transcript. For a
  plugin's ongoing contribution (a rule, a summary, a standing instruction).

Both stamp the originating plugin: nudges carry it as meta and the
amalgamated batch records the contributing plugins; standing messages get a
`plugin` field. That field is deliberately **not** a `WIRE_KEY`, so it is
metadata for auditing and future compaction layers — it never reaches the
model, and an untagged message would otherwise be indistinguishable on the
wire from user input.

### Configuration

- Plugin settings live under `$.plugins.<plugin>.<setting>`, reached through
  `ctx.settings` — a handle that reads and writes that namespace with the
  prefix removed, so `settings.get('create_threshold')` is
  `plugins.todo.create_threshold`. Defaults stay with the plugin.
- `ctx.config` is still the whole tree by full dot path, which is the answer
  to the scoping worry above: a plugin can read `context_window` (or anything
  else it doesn't own) without inventing a prefix for itself. Settings it
  *does* own go through `ctx.settings`, so a user editing their config sees
  one obvious namespace.
- The load gate is `$.plugins.<plugin>.disabled`, checked by the harness
  before activation — the inverse of the obvious spelling, and deliberate:
  the flag has to carry the meaning on its *absence*, because a plugin
  dropped into `~/.slopagate/plugins/` has no entry in the bundled defaults,
  so "no key" must mean "runs". `true`/`"true"` disables; anything else
  doesn't. On-the-fly flipping is a config edit plus `/reload`: the reload
  unregisters everything the plugin had registered, which costs a prompt
  cache rebuild — the user's call to make. Disabling hides a plugin; it
  doesn't forget one, so `ctx.storage` survives.
- A plugin's own optional switch reads `ctx.settings.get('disabled')` and
  declines to register, so the two keys mean the same thing everywhere.
- Command flavors (bespoke / value list / toggle) are still unbuilt.

## Extraction candidates

Parts of the current `slopagate` harness/client are already well-positioned to be extracted and turned into plugins; most of them don't really do anything crazy:

- NarrationPlugin is already a proto-plugin
- The todo system already involves a command, a tool, and needed the harness to work a specific way to preserve state bewteen sessions; turning this into a plugin would likely simplify things
- The memory system is also a combination of command, tools, and persistent state
- Commands `transcript` and `bug`, and maybe `context`, are only "core" commands because there hasn't been any other kind before

## Additional changes

- I think we might be using `./.slop` for the project-specific directory. That should be standardized to `.slopagate` like the user directory.
- Use an agent to identify what hooks we have, and what new ones we might want in the near future; we should normalize their naming patterns and document their functionality
