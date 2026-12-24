# Tool Call TUI refactor

## Objective

The current approach slopagate uses to show users tool calls during an agent's turn is both convoluted from a code perspective, and deeply unintuitive for complex operations. This project's goal is to correct that by making the code more-sensible and easier to work with, to make the existing in-turn TUI behavior better and more-flexible for the user, and to expand the user's ability to police agents by exposing a new way of seeing full tool calls.

## Background & current behavior

Currently there are 2 tool call display modes with differing behaviors. In both cases, we group tools by tool (so Read combines with Read, but not Bash), we apply the mode to all tools globally, and we reset groupings when the agent sends the user a human-readable message or the turn ends. Within a contiguous stretch of tool calls, the two modes are aggregated and minimal:

1. "Aggregated" mode behaves differently for standalone and grouped tool calls:
   - One tool call on its own displays its description as a header, and a snippet of its output as the body
   - Many calls to one tool turn the header into a count like "edited 3 files," and the body shows the grouped calls' descriptions as a newline-separated list
   - In both cases we show a status indicator: it blinks when the tool call group has a member in-progress, it is steady green when the calls succeed, and steady red when the most-recent call failed/errored
2. "Minimal" mode simply groups all calls into a single comma-separated list with counts by tool, like "read 2 files, ran 1 command, searched 4 patterns" 

## Specification

### New verbosity settings

The new approach will use 5 possible output modes; from least- to most-verbose:

1. "Coalesce" is the current "minimal" behavior, where calls to one tool are grouped into a count ("read 3 files") and adjacent "coalesce" groups are combined into one comma-separated line ("read 3 files, ran 5 commands"). There is no body or status indicator.
2. "Summary" is the per-tool grouping portion of "coalesce" without the ability to combine different tools ("read 3 files" and "ran 5 commands" would remain separate).
3. "Adaptive" is the current "aggregated" behavior, where we show one standalone call's description & output while multiple calls get grouped and we show a count & list of descriptions.
4. "List" is only the grouped behavior of "adaptive," so even a standalone call displays only a count and a one-item list of that call's description; additional members of this group would simply be appended to the list as usual.
5. "Barrier" forces the tool to never be grouped and always show the single-call version of "adaptive" (description for header, output snippet for body); even adjacent calls to the same tool display separately. It also *resets all other groupings* like an agent message or turn end would, so groups before a "barrier" call remain as-is and further tool calls would create new groups after the barrier call.

### Configuration settings

Users will be able to customize their tool call viewing experience on a global and per-tool level via `config.json`, using a new object property `toolOutput`:

```
{
    "toolOutput": {
        "default": { "mode": "adaptive" }, // global verbosity mode
        "tools": {
            "bash": { "mode": "barrier" },
            "read": { "mode": "coalesce" },
            "search": { "mode": "coalesce" }
        }
    }
}
```

Like other user configuration options, their settings will override the harness defaults. Any tool whose mode is not specified falls back to the "default" settings.

In some cases the harness will force-ignore all user preferences and set a different global mode (e.g. for replays while resuming a session). In standard interactive sessions, the harness will only apply a global default of "adaptive" and allow the user's settings to override on a global or per-tool basis.

Later we can add more configuration options to both the global and per-tool settings, like max output lines for standalone calls.

### Scroller

With the ability to now heavily customize (and primarily *summarize*) tool calls, users need a way to see the details of calls. In order to allow this without having to do extensive TUI re-rendering that would obliterate terminal scrollback, we'll implement a new scroller to show this expanded transcript.

This will be, essentially, a stripped-down version of `less` and similar tools. We will utilize only ANSI escape sequences like the rest of the TUI, taking advantage of the alternative terminal buffer to let us take over the whole visible terminal without actually clobbering the real session, shell, and scrollback.

When the user runs a command or whacks a certain key chord (e.g. the Claude Code harness uses `^O` to toggle its extended transcript mode on/off), we will show this new scroller, and it will display the entire session transcript with all tool calls rendered in the "barrier" verbosity mode:

1. Render the transcript from the context into a line array (also potentially pause the agent loop), forcing the "barrier" verbosity mode for every tool call.
2. Enter the alternate screen buffer with `smcup` (ANSI: `\x1b[?1049h`) and add a SIGINT hook to print `rmcup` (so we sanely reset if our process dies), then move the cursor to the top-left corner of the terminal. Maybe hide the cursor if necessary.
3. Determine how big our visible region of the terminal is and use that as the "window" of lines we'll be showing; there's no point in drawing any more because the alternate buffer has no scrollback. Set the window to the end of the lines array so the user sees their most-recent messages first and older messages are above (earlier in the terminal).
4. Listen for user input so they can scroll around like `less` (vi keys, arrow keys, maybe some readline chords?); the "toggle scroller" key chord and/or Escape are the user's way to quit and return to their regular session.
5. Exit the alternate screen buffer with `rmcup` (ANSI: `\x1b[?1049l`), remove the SIGINT hook, and let the terminal emulator restore the main TUI and all scrollback.

### Broader implementation details

- We need a standardized ways to reach into nested `config.json` data, right now we don't have one as far as I know. We can load the data, but accessing e.g. `$.toolOutput.default.mode` to determine the user's preferred global verbosity is not possible via our config interface
- We need to refactor how/when we group tools to allow us to, essentially, just feed tool calls to some function and get back whatever data we need to render those calls appropriately; this would be shared logic we use for rendering the TUI during a session, rendering a replay for resumed sessions, and for populating the detailed history scroller. Something like `f : ([...messages], verbosity_opts) -> [...grouped]`, but I'm not sure how we'll incorporate non-tool-calls into the result just yet. It's an idea, not a spec.
  - Gemini suggested only needing 2 "accumulators" per turn: a coalesce list, and an open groups list; both reset when a barrier arrives
- We need to finally write a default, bundled `config.json` instead of defaulting config values piecemeal throughout source code.
- The current error state handling is pretty bad ("aggregated" mode just shows the most-recent state, I think; "fail" if any fail sucks and so does "succeed" if any succeed). We might want to force all errored tool calls to be shown as "barrier" or something.

## Implementation approach

There are, essentially, three large chunks to this implementation: refactoring tool call handling, adding support for user configuration, and then the transcript scroller. I believe they should be implemented in that order since that puts the base implementation first, then gives the user new tools, and finally gives them a new nice-to-have feature:

1. Tool call handling needs to support the core feature of per-tool formatting/grouping/coalescence; essentially porting our current visuals to a new system under-the-hood, nothing changes for the user yet.
2. Config values and overrides, which simply give the user control over the work we did in step 1.
3. The scroller component and then having it show the user a transcript with the most-verbose tool call mode courtesy of the work we did in step 1.
