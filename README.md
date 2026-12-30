# golden-ratio

A pi extension bundle for personas and delegated subagents, terminal UI customization, shell and session tools, usage tracking, and a system prompt workbench.

## install

```sh
pi install git:github.com/jotaroxyz/golden-ratio
```

Run `/reload` in an open pi session. `/gr` opens the settings menu.

## update

```sh
pi update --extensions
```

Run `/reload` afterward.

## local development

On Windows, run `install.bat` from this repository. It runs `pi install` on this checkout, which updates pi's local package registration, then removes the GitHub registration after the local install succeeds. If registration fails, the existing registration is left in place; other pi settings are untouched.

Run `node piutify/native-check.mjs <pi-package-directory> [agent-directory]` for native UI checks; an optional agent directory also checks its saved system theme and removed theme copies.

## subsystems

Each subsystem entry module exports a `subsystem` descriptor (`id`, `init`) alongside its default `init(pi)` function. `subsystems.ts` initializes the manifest in declaration order.

To add a subsystem, export its descriptor from its entry module and add it to `SUBSYSTEMS` in `subsystems.ts`. `npm run check` discovers `*.test.ts` files under the repository automatically.

## commands

| command | action |
| --- | --- |
| `/gr`, `/golden-ratio` | settings menu. `/gr piutify` opens one group; `/gr piutify.sidebar off` acts directly. tab completes groups, ids, and arguments. |
| `/persona` | select the main-agent persona; `/persona <name>` applies one, `none` clears it |
| `/subagents` | view, resume, or interrupt subagents |
| `/jobs` | list background jobs; `/jobs kill [pid]` terminates them |
| `/copy` | choose a previous user or assistant message and copy it to the clipboard |
| `/continue` | resume the last run without adding a user message |
| `/system-prompt` | start the system prompt workbench and show its URL |
| `ctrl+shift+b` | focus or unfocus the piutify sidebar, enabling it if needed |

## settings

Ids used by `/gr`; config-backed entries write the listed key under their section in `~/.pi/agent/golden-ratio/config.json`. Some action ids have no config key.

agents:

- `agents.persona` — choose the main-agent persona for this session only (no config key)
- `agents.default` — default persona applied at session start (writes `agents.persona`)
- `agents.directory` — agent-files directory (writes `agents.directory`, default `<agent dir>/agents`)

piutify:

- `piutify.sidebar` — sidebar on/off (writes `piutify.sidebar`, default false)
- `piutify.center` — center conversation (writes `piutify.centerConversation`, default false)
- `piutify.width` — conversation width (writes `piutify.conversationWidth`, default 100)
- `piutify.projects` — open the project picker (no config key)
- `piutify.prompt` — minimal prompt (writes `piutify.minimalPrompt`, default true)
- `piutify.previews` — tool previews (writes `piutify.toolPreviews`, default true)

qol:

- `qol.history` — persistent prompt history (writes `qol.history`, default true)
- `qol.shellEdits` — show inferred edit counts instead of the shell command (writes `qol.shellEdits`, default false)
- `qol.bashqol` — shell argument aliases, 300s default timeout, ANSI stripping, progress cleanup, repeated-line folding, and PowerShell parity on Windows. Background jobs are preserved on timeout and tracked by `/jobs` on Linux only; on other platforms `/jobs` stays empty and timeouts kill the whole command instead of preserving background jobs (writes `qol.bashqol`, default true)
- `qol.repeatGuard` — block an identical retry of the last failed tool call until new input or a successful tool result (writes `qol.repeatGuard`, default false)
- `qol.autoResume` — automatically resume a failed session and failed subagent runs, without a retry cap (writes `qol.autoResume`, default false)

flex:

- `flex` — usage dashboard and Discord presence (`/gr flex usage`, `on`, `off`, `status`, `reconnect`, `refresh`, `widget`); see [flex/README.md](flex/README.md)

system prompt:

- `system-prompt` — start the workbench and show its URL; it edits prompt profiles in a browser with a live preview, and each profile can disable individual tools

## personas and subagents

Personas are markdown files in the agent-files directory with frontmatter (`description`, `mode`, `tools`, `model`, `thinking`). `mode: agent` is selectable with `/persona`, `mode: subagent` is available to the model-only `delegate` tool, `all` reaches both. `model` accepts a model id or `provider/model`; `thinking` accepts a pi thinking level.

A selected persona replaces the active tool set and its prompt joins the system prompt; its `model` and `thinking` override the main agent, and clearing or switching it restores the prior values. `delegate` runs child agents in parallel, keyed by id; reuse an id to resume it. Tasks accept optional `model` and `thinking` overrides; otherwise children use the subagent persona's values or inherit the parent's. `/subagents` shows the same agents with keys to resume and interrupt.

Child sessions inherit host extensions except golden-ratio's own entry modules. `subagentComposition` in `agents/policy.ts` is the single child composition rule: it filters synthetic wake messages, applies qol shell tweaks, layers the child persona, delegation block, and active system-prompt profile (prompt and disabled tools) through the shared prompt pipeline, and declares the tools excluded from children.

## themes

piutify uses pi's active theme; pi owns theme selection and terminal colors, with no bundled theme copies or OSC terminal color overrides. Choose themes in pi's `/settings`.
