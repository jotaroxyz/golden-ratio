# flex

usage statistics, share cards, and Discord rich presence. included in the golden-ratio bundle; install from the [bundle instructions](../README.md).

## commands

`/gr` → `flex` opens the action menu. `/golden-ratio` accepts the same arguments.

| command | action |
| --- | --- |
| `/gr flex` | start the dashboard and show its URL (`open`, `panel`, `web`) |
| `/gr flex usage` | show usage totals in the terminal (`stats`) |
| `/gr flex on` / `/gr flex off` | enable or disable Discord presence |
| `/gr flex status` | show presence status and usage totals |
| `/gr flex reconnect` | reconnect to Discord |
| `/gr flex refresh` | rescan session files and refresh the widget snapshot |
| `/gr flex widget on|off|key` | enable/disable the widget endpoint, or rotate its key |
| `/gr flex help` | list the subcommands |

`open` starts the dashboard and notifies its authenticated URL in tui/rpc mode without launching a browser; outside those modes it shows a text summary. the dashboard binds to `127.0.0.1` on a random port, requires its URL token, and closes after 30 minutes without requests. it includes period totals, charts, model and project breakdowns, a sessions review page, a downloadable share card, window selection, and the presence editor.

## usage

totals come from saved session usage, including compaction and standalone usage records. cost is the recorded `usage.cost.total`. copied fork history and replayed subagent usage are excluded from the ledger; live session totals include delegated usage.

today is the local calendar day; 7-day and 30-day periods end today. scans include pi's `sessions/`, golden-ratio's `golden-ratio/subagents/`, the active session directory, and `flex.usage.extraSessionDirs`. overlapping paths are deduplicated. each session file counts as a session, including forks.

## Discord presence

create an application at <https://discord.com/developers/applications> and enter its application ID in the dashboard. the application's name supplies the first line. keep the Discord desktop app running.

presence is enabled by default and connects once an application ID is configured. it uses local Discord IPC without dependencies. interactive windows sharing an agent directory coordinate so one of them owns the single Discord connection and rotates round-robin every `presence.sessionSwitchIntervalSec` seconds (default 5). `source` still selects which window the dashboard preview and widget endpoint show:

- `latest`: the window where you last submitted input.
- `longest`: the window with the most session tokens.

print/JSON runs and delegated agents publish no window snapshots and open no Discord connections. snapshots refresh every 15 seconds. presence updates follow the configured interval, with usage scans at most every two minutes. Discord sends are throttled and unchanged cards are skipped. on the Discord card, `{{cachehitpercent}}` is scoped to the current session; all-time and global stats stay global, and the widget `cacheHitRate` metric remains all-time.

## config

settings live under `flex` in `~/.pi/agent/golden-ratio/config.json`. dashboard saves send field-level patches applied inside one locked config transaction, preserving untouched leaves from concurrent edits and other extensions' settings; full-section payloads remain accepted. `PI_CODING_AGENT_DIR` overrides the agent directory. runtime state remains under `<agent dir>/golden-ratio/flex/`.

```json
{
  "flex": {
    "source": "latest",
    "presence": {
      "enabled": true,
      "clientId": "",
      "details": "All Time Usage: {{alltimeusage}}",
      "state": "Using model: {{model}}",
      "activityType": 0,
      "showElapsed": true,
      "largeImage": "",
      "largeText": "",
      "smallImage": "",
      "smallText": "",
      "buttons": [],
      "updateIntervalSec": 20,
      "sessionSwitchIntervalSec": 5
    },
    "widget": { "enabled": false, "port": 8787, "key": "" },
    "usage": { "extraSessionDirs": [] }
  }
}
```

activity types: `0` playing, `2` listening, `3` watching, `5` competing. details and state are capped at 128 rendered characters; empty or single-character lines are omitted. images accept application asset keys or URLs. buttons accept a label and http(s) URL, up to two; Discord shows buttons to other users. refresh intervals are clamped to 15–3600 seconds; session switching is clamped to 5–3600 seconds. the widget endpoint is off by default; enabling it without a key generates one and saves it here.

fields accept `{{variable}}` or `{{variable|fallback}}`. an unknown variable renders its fallback, or nothing without one. the dashboard lists current values and inserts variables on click; see [variables.ts](variables.ts) for the supported names.

## Discord widget endpoint

some Discord widget sites import stats from a public https JSON endpoint instead of static text. flex can serve that JSON: enable it in dashboard section 05 (presence page) or with `/gr flex widget on`, and flex listens on `127.0.0.1` at the configured port (default 8787) at `/api/widget.json`. the site requires a public host, so tunnel the port yourself — `cloudflared tunnel --url http://127.0.0.1:8787` or `ngrok http 8787` — then paste the tunnel's https URL with the same path and `?key=…` into the site and hit Test.

the payload carries everything presence can render: the flat presence variables from [variables.ts](variables.ts) (`{{alltimeusage}}`, `{{model}}`, `{{streak}}`, …; `{{cachehitpercent}}` is all-time for the widget, while presence scopes it to the current session) plus raw numbers for the same data (`stats.allTime.total`, `stats.today.cost`, `sessionTotals.total`, `streaks.current`, `context.percent`, `cacheHitRate`, `updatedAt`) so the site can format them itself. the snapshot rebuilds on the presence refresh cadence (the configured update interval, with usage scans throttled to two minutes as presence already does) and only in the selected window; requests serve the last snapshot and never trigger a scan, so responses stay small and fast.

the key in the URL is the only auth: anyone who has the full tunnel URL can read these stats, so treat it like a password and rotate it with dashboard section 05 or `/gr flex widget key`. only the selected window serves the endpoint; during a window handoff the new owner retries a transient port collision instead of reporting an error, while a collision with an unrelated process is reported. the endpoint only answers while this pc is on and pi is running in the selected window — when either stops, the site's fetch fails and what it renders then is the site's own behaviour. `/gr flex refresh` and dashboard saves rebuild the snapshot promptly.

## development

run `npm run check` from `golden-ratio/`. checks use isolated directories and require neither Discord nor model access.
