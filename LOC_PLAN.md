# LOC Reduction Plan

> **Historical snapshot (2026-12-21):** The figures and test results below describe the tree at that date, not current HEAD. The current tree is larger and has more tests. For current verification run `npm run check`; do not treat these numbers as current measurements.

## Baseline (green: `npm run check` -> tsc + eslint clean, 426/426 tests pass)

Production code (TS/JS/MJS; excludes tests):

| area | files | LOC |
| --- | ---: | ---: |
| root shared | 18 | 2731 |
| agents | 7 | 1253 |
| flex (backend + web/server + web/client JS + client.d.ts) | 37 | 6337 |
| piutify | 25 | 2678 |
| qol | 14 | 1772 |
| settings | 1 | 60 |
| system-prompt (TS + client.js + engine.js) | 9 | 2115 |
| tui | 3 | 352 |
| tests helpers | 2 | 63 |
| **production code total** | **116** | **17361** |
| production markup (flex + system-prompt HTML/CSS) | 4 | 2250 |
| **production total (code + markup)** | **120** | **19611** |

Test code: 49 files, 13136 LOC. Dependencies: 5 peer dependencies, 7 dev dependencies.

Baseline public surface snapshot: `/tmp/loc-audit/baseline-exports.txt` (602 lines).
Routes: flex panel `GET /`, `/index.html`, `/api/state`, `POST /api/config`, `/api/source`, `/api/widget`, `/api/reconnect`; widget `GET/HEAD /api/widget.json?key=`; system-prompt `GET /api/state`, `POST /api/config`, `GET /api/history`, `/api/preview`, `/api/profile`.
Commands: `/gr`, `/golden-ratio`, `/persona`, `/subagents`, `/jobs`, `/system-prompt`; shortcut `ctrl+shift+b`.

## Target

At least 50% production code removed (<= 8680 code LOC, <= 9805 total incl markup); stretch 70%.
No golfing/minification/one-line statement packing, no moving logic to other languages/templates/excluded paths, no deleting explanatory comments, no behavior changes.

## Ranked plan (lines removable / risk)

1. **flex web client + server + markup** (4382 total): collapse pages pass-through wrappers, shared DOM builders for tables/cards/legends/period buttons, chart/render data-driven rewrite, CSS duplicate/dead rule merge, HTML dead cleanup. Target -45-55%. Medium.
2. **flex backend** (3421): fold `PresenceService`/`WidgetService`/`PanelController` into coordinator, revert git cache, dedupe sessions/root helpers, data-drive variables/commands/panel-state, rewrite usage parser/aggregate/session-stats as shared passes, simplify presence IPC state machine. Target -45-55%. Medium-high.
3. **system-prompt** (2115 code + 784 markup): consolidate client.js/engine.js shared validation/formatting, prune unused types/options, tighten DOM renderers, CSS/HTML dead cleanup. Target -45-55%. Medium-high.
4. **root shared** (2731): collapse host.ts patch/registry/layout machinery, slim session-facts/session/prompt/web/storage/config/lock, inline dead types and single-consumer wrappers, share file-stamp helpers. Target -45-55%. Medium.
5. **piutify** (2678): fold internal services into controller, merge project persistence stack, rewrite tools header/preview path, single-pass sidebar layout, tighten panels/dock/conversation. Target -45-55%. High.
6. **qol** (1772): collapse streaming state in progress/repeats, share proc helpers, table-drive config/toggles/bashqol, simplify shell-edit recognizers, tail read, aliases. Target -40-50%. Medium-high.
7. **agents + tui + settings** (1665): inline Transcript, collapse lifecycle/save duplication, DFA/regex text stripper compaction, trim transcript options, state reducer, parser cleanup, shared modal frame. Target -40-50%. Medium-high.
8. **Integration pass**: re-run duplication/dead-code checks, cross-module shared helpers, full `npm run check`, public surface diff, final LOC_REPORT.md.

## Status log

- Baseline recorded; audits complete in `/tmp/loc-audit/`.
- Wave 1 implementation: all modules in parallel (disjoint file ownership).

- Round 2: first batch rejected for line-packing/golfing; all modules re-run with readability constraints. Reached ~20.2k total with honest formatting but over-expanded CSS/HTML/types.
- Round 3: aggressive structural rewrites per module (data-driven renderers, service/layer folding, parser/aggregator rewrites, module consolidation): 13,590 total, 11,473 code, but introduced long packed lines and stripped blanks.
- Round 4: readability verification pass: wrapped all new >200-char lines, restored HEAD-density blank lines/types/comments while preserving structural cuts; over-expansion in system-prompt identified.
- Round 5: system-prompt density correction to HEAD-like formatting (2,542 -> 2,489 total); default `systemPrompt` function name restored.
- Final integration (2026-12-21 snapshot): fixed a `sessionMetrics` shared-tool-window regression caught by the full suite (parallel tools now share one window end); verified tsc/eslint clean and 426/426 tests pass.
- Snapshot measured (2026-12-21): production code 17,361 -> 13,377 (-22.9%); production markup 2,250 -> 2,182 (-3.0%); production total 19,611 -> 15,559 (-20.7%); production files 120 -> 96; tests 49 files / 13,134 LOC unchanged in assertions.
- Target status: 50% target not met under no-golfing/no-behavior-change constraints. Final report with per-category removals, public-surface diff, needs-human-decision list, and per-directory floor evidence is in `LOC_REPORT.md`.
