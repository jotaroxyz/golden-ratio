# golden-ratio

pi extension bundle.

## install

```sh
pi install git:github.com/gyatstian/golden-ratio
```

Run `/reload` in an open pi session. `/gr` opens the settings menu.

## update

```sh
pi update --extensions
```

Run `/reload` afterward.

## local development

On Windows, run `install.bat` from this repository. It registers this checkout as a local pi package, then removes the GitHub registration after the local install succeeds. If registration fails, the existing installation is left in place. User settings stay untouched.

## subsystems

Each subsystem entry module exports a `subsystem` descriptor (`id`, `init`) alongside its default `init(pi)` function. `subsystems.ts` initializes the manifest in declaration order.

To add a subsystem, export its descriptor from its entry module and add it to `SUBSYSTEMS` in `subsystems.ts`. `npm run check` discovers `*.test.ts` files under the repository automatically.

## commands

| command | action |
| --- | --- |
| `/gr`, `/golden-ratio` | settings menu. `/gr piutify` opens one group; `/gr piutify.sidebar off` acts directly. tab completes item ids and their arguments. |
| `/persona` | select the main-agent persona; `/persona <name>` applies one, `none` clears it |
| `/subagents` | view, resume, or interrupt subagents |
| `/jobs` | list background jobs; `/jobs kill [pid]` terminates them |
| `/copy` | choose a previous user or assistant message and copy it to the clipboard |
| `/continue` | resume the last run without adding a user message |
| `/system-prompt` | open the system prompt workbench |
| `ctrl+shift+b` | focus or unfocus the piutify sidebar, enabling it if needed |

## settings

Ids used by `/gr`. Values live under the matching section in `~/.pi/agent/golden-ratio/config.json`.

agents:

- `agents.persona` — persona for the main agent
- `agents.default` — persona applied at session start
- `agents.directory` — agent-files directory, default `<agent dir>/agents`

piutify:

- `piutify.sidebar` — sidebar on/off
- `piutify.center` — center conversation
- `piutify.width` — conversation width
- `piutify.projects` — project picker
- `piutify.prompt` — minimal prompt
- `piutify.previews` — tool previews

qol:

- `qol.history` — persistent prompt history
- `qol.shellEdits` — shell edit counts
- `qol.bashqol` — shell argument aliases, 300s default timeout, ANSI stripping, progress cleanup, repeated-line folding, and PowerShell parity on Windows. Background jobs are preserved on timeout and tracked by `/jobs` on Linux only; on other platforms `/jobs` stays empty and timeouts kill the whole command instead of preserving background jobs
- `qol.repeatGuard` — block an identical retry of the last failed tool call until new input or a successful tool result (off by default)
- `qol.autoResume` — automatically resume a failed session and failed subagent runs, without a retry cap (off by default)

flex:

- `flex` — usage dashboard and Discord presence (`/gr flex usage`, `on`, `off`, `status`, `reconnect`, `refresh`, `widget`); see [flex/README.md](flex/README.md)

system prompt:

- `system-prompt` — open the workbench, which edits prompt profiles in a browser with a live preview; each profile can disable individual tools

## personas and subagents

Personas are markdown files in the agent-files directory with frontmatter (`description`, `mode`, `tools`). `mode: agent` is selectable with `/persona`, `mode: subagent` is available to the model-only `delegate` tool, `all` reaches both.

A selected persona replaces the active tool set and its prompt joins the system prompt. `delegate` runs child agents in parallel, keyed by id; reuse an id to resume it. `/subagents` shows the same agents with keys to resume and interrupt.

Child sessions inherit host extensions except golden-ratio's own entry modules. `subagentComposition` in `agents/policy.ts` is the single child composition rule: it filters synthetic wake messages, applies qol shell tweaks, layers the child persona, delegation block, and active system-prompt profile (prompt and disabled tools) through the shared prompt pipeline, and declares the tools excluded from children.

## themes

`piutify-dark` and `piutify-light` ship in `piutify/themes/`. Select them under **Theme** in `/settings`.
