# LOC Reduction Report

> **Historical snapshot (2026-12-21):** This report describes the tree as of that date, not current HEAD. File counts, LOC, and test totals below are not current measurements. For current verification run `npm run check`.

Snapshot verification (2026-12-21; historical): `npm run check` passed (tsc clean, eslint clean, 426/426 tests).

## 1. Baseline and final size

Measurement: physical LOC over tracked production sources (`*.ts`, `*.js`, `*.mjs`, `*.css`, `*.html`, including `client.d.ts`), excluding `node_modules`, `.git`, docs, package/config files, and test files. The two `tests/` helper modules (`tests/isolate.ts`, `tests/mock-terminal.ts`, 63 LOC) are reported separately to match the baseline table. Tests are counted separately below.

| area | baseline files | final files | baseline LOC | final LOC | delta | % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| root shared | 18 | 18 | 2731 | 2283 | -448 | -16.4% |
| agents | 7 | 7 | 1253 | 1122 | -131 | -10.5% |
| flex code (backend + web client/server/types) | 37 | 30 | 6337 | 4620 | -1717 | -27.1% |
| piutify | 25 | 12 | 2678 | 1982 | -696 | -26.0% |
| qol | 14 | 10 | 1772 | 1254 | -518 | -29.2% |
| settings | 1 | 1 | 60 | 57 | -3 | -5.0% |
| system-prompt code | 9 | 9 | 2115 | 1760 | -355 | -16.8% |
| tui | 3 | 3 | 352 | 236 | -116 | -33.0% |
| tests helpers | 2 | 2 | 63 | 63 | 0 | 0.0% |
| **production code** | **116** | **92** | **17361** | **13377** | **-3984** | **-22.9%** |
| production markup (flex + system-prompt CSS/HTML) | 4 | 4 | 2250 | 2182 | -68 | -3.0% |
| **production total (code + markup)** | **120** | **96** | **19611** | **15559** | **-4052** | **-20.7%** |

Flex breakdown: backend `3421 -> 2440` (-981, -28.7%), web code `2916 -> 2180` (-736, -25.2%), flex markup `1466 -> 1398` (-68; HTML restored to HEAD-compatible 429, CSS `1037 -> 969`).

Test code: **49 files, 13136 -> 13134 LOC** (-2 lines). Only internal import paths changed in 8 test files; no assertions or coverage were removed. `npm run check`: **426/426 pass**.
Dependencies: unchanged (`package.json` / `package-lock.json` untouched; 5 peer + 6 dev dependencies). Themes JSON and README/docs untouched.

Logical/structural reduction is larger than physical LOC because readable formatting, blank lines and comments were restored after structural edits. Consistent TypeScript-AST statement counts (`ts.isStatement && !ts.isBlock`) over code files:

| area | AST statements baseline -> final | % |
| --- | ---: | ---: |
| root shared | 1601 -> 1254 | -21.7% |
| agents | 893 -> 708 | -20.7% |
| flex code | 3632 -> 2608 | -28.2% |
| piutify | 1726 -> 1218 | -29.4% |
| qol | 1258 -> 794 | -36.9% |
| system-prompt code | 1643 -> 1064 | -35.2% |
| tui | 252 -> 147 | -41.7% |
| settings | 52 -> 52 | 0.0% |

**Result: 50% code removal (<= 8680 LOC) and 50% total removal (<= 9805 LOC) were not reached.** Final is -22.9% production code and -20.7% production total under the no-golfing/no-behavior-change contract. Section 6 records measured floors per directory and Section 5 lists what a human decision would unlock.

## 2. Removed by category

| category | net LOC effect | evidence / examples |
| --- | ---: | --- |
| Flex backend service/layer folding and rewrites | -981 | Deleted `panel-controller.ts` (60), `presence-service.ts` (97), `usage-worker.ts` (12), `widget-service.ts` (113); folded presence/widget/panel lifecycle into coordinator; single-pass parser/aggregator/session-stats; shared root lock/storage/fs/project helpers; data-driven variable/period/command tables. |
| Flex web code folding and data-driven UI | -736 | Deleted `client/pages/{presence,sessions,usage}.js` (244) and folded lifecycle into feature modules; shared DOM/format/period/breakdown/ink helpers; deleted dead client exports/return keys; page bundle cache; explicit client types. |
| System-prompt client/engine rewrite | -355 | Shared DOM/listener/attribute/cache/validation/request/redaction helpers; event table and data-driven inspector/source/variable/tool/profile renderers; unified profile/config parsing and model/operation state; CLI/server routes preserved. |
| Root shared dedupe | -448 | `host.ts` patching/layout traversal consolidation; `web.ts` auth/cookie/asset/route path consolidation; `session-facts`/`session`/`prompt`/`config`/`storage`/`lock` single-pass helpers; removed extra exports introduced in interim rounds. |
| Piutify module consolidation (25 -> 12 files) | -696 | Deleted 14 internal service/module files (`actions`, `canvas`, `commands`, `context`, `editor-service`, `footer`, `project-history`, `project-model`, `project-recovery`, `project-store`, `sidebar-service`, `terminal-service`, `terminal`, `tracker`), added one small `support.ts`; folded projects/cache/recovery, session/controller, sidebar viewer, tools preview and terminal canvas; shared guard helpers. |
| QoL module consolidation (14 -> 10 files) | -518 | Deleted 4 re-export modules (`jobs`, `proc`, `progress`, `repeats`) and updated internal test imports; unified streaming line/progress/repeat state; centralized `/proc` verification/group scanning; table-driven config toggles and shell recognizers; shared output pipeline. |
| Agents / tui rewriting | -247 | `agents`: -131 (lifecycle reducer/restore, unified child paths, persona/capability parser cleanup, window/transcript rendering dedupe); `tui`: -116 (streaming control stripper DFA fast path, transcript/chrome compaction). |
| Markup structural cleanup | -68 | Flex CSS dead/duplicate rule merge and global `[hidden]` replacement for six per-component rules; both HTML pages retain exact HEAD DOM/tag/attribute/comment content. |
| Later readability restoration (adds back lines, not logic) | +~2300 | Round-3 aggressive compression was deliberately reverted to HEAD-density formatting: wrapped all newly added >200-char lines, restored normal blank-line separation, restored HEAD-multiline types/objects, and preserved all why-comments. No statements were joined and no CSS/HTML was minified. |

Deleted production files: 25 (7 flex/web, 14 piutify, 4 qol); added: 1 (`piutify/support.ts`); net production files `120 -> 96` including markup. Detailed per-wave evidence lives in `/tmp/loc-audit/audit-*.md` and `/tmp/loc-audit/impl-*-{1..5}.md`.

## 3. Public surface diff

Preserved package/public entry surface:
- `index.ts` default extension entry unchanged; `pi.extensions` (`./index.ts`) and `piutify/themes/*.json` unchanged.
- All HTTP routes and methods unchanged: flex `GET/HEAD /`, `/index.html`, `/api/state`, `POST /api/config`, `/api/source`, `/api/widget`, `/api/reconnect`; widget `GET/HEAD /api/widget.json?key=`; system-prompt `GET /`, `/api/state`, `POST /api/config`, `GET /api/history`. CSP/auth/headers/public paths unchanged.
- Commands `/gr`, `/golden-ratio`, `/persona`, `/subagents`, `/jobs`, `/system-prompt`; shortcut `ctrl+shift+b`; config sections `agents`, `flex`, `piutify`, `qol`, `system-prompt` and keys unchanged.
- Exact error strings, wire payloads, cache formats (`CACHE_VERSION = 10`), file formats, ANSI output, DOM IDs/classes/text/ARIA/datasets, CSS pinned selectors/animations, and all 426 tests pass unchanged.

Internal module-path/export changes (no package-level API change):
- Removed internal module files and moved their used exports to retained modules:
  - `flex/{panel-controller,presence-service,usage-worker,widget-service}.ts` folded into `activity-service.ts`/`panel-state.ts`/`usage.ts`/`widget.ts`; `flex/web/client/pages/{presence,sessions,usage}.js` folded into `presence.js`/`sessions.js`/`charts.js`.
  - 14 `piutify/*` modules folded into `projects.ts`, `session-service.ts`, `sidebar.ts`, `thinking.ts`, `tools.ts`, `user.ts`, `dock.ts`, `editor.ts`, `conversation.ts`, with new helper module `piutify/support.ts`. Moved test-visible exports include `PiutifyActions`/`ActionOptions`/`PiutifyActionDeps`, `TerminalCanvas`, `openProjectTerminal`, `footerLine`/`footerShimmer`, `sidebarContext`/`contextLabel`; `piutify/index.ts` still re-exports `PiutifyConfig`, `footerLine`, `footerShimmer` plus default/subsystem.
  - `qol/{jobs,proc,progress,repeats}.ts` folded into `bash-process.ts` and `output.ts`.
  - 8 test files updated import paths only (`piutify/{actions,index,sidebar,terminal}.test.ts`, `qol/{bash-process,jobs,progress,repeats}.test.ts`; 9 insertions/11 deletions, no assertion changes).
- Removed current-tree module exports that were unreferenced internally or replaced by explicit types: `BashqolOperationsOptions`, `BreakdownRow`, `EditorService`, `FooterData`, `FooterDependencies`, `FooterView`, `HistoryBootstrapOptions`, `PRUNE_INTERVAL_MS`, `PanelController`, `PanelControllerDeps`, `PanelStats`, `PanelWidgetState`, `PanelWindowRow`, `PiutifyCommandDeps`, `PresenceLock`, `PresencePlan`, `PresenceService`, `PresenceServiceDeps`, `ProcessStat`, `ProgressCleaner`, `ProjectAckStore`, `ProjectMaintenance`, `ProjectMetadata`, `ProjectRecordStore`, `RESULT_TTL`, `RepeatFolder`, `STALE_RECORD_MS`, `SessionServiceDeps`, `SessionTracker`, `ShellOutput`, `SidebarService`, `SidebarServiceDeps`, `SidebarState`, `SurvivingProcess`, `TerminalService`, `WidgetService`, `WidgetServiceDeps`, `ackName`, `bootstrapHistory`, `contextUsage`, `createFooter`, `createPresence`, `createSessions`, `directoryPath`, `flexConfigSchema`, `flexStateDir`, `hash`, `isProjectMetadata`, `isSessionRecord`, `piutifyRoot`, `processesDir`, `readProcessCommand`, `recordName`, `registerPiutifySettings`, `text`. (`system-prompt/index.ts` default export was restored as named `function systemPrompt` so default export name is preserved.)
- New internal helper exports added (module-internal, not package entry): `BreakdownColumn`, `BreakdownItem`, `PageContext`, `Store`, `Ui`, `attempt`, `bestEffort`, `bestEfforts`, `columns`, `isSameLiveProcess`, `killQuietly`, `processGroupMembers`, `rescue`, `withShellOutput`.
- If internal module paths must be treated as a strict public contract, restoring re-export shims for the 25 deleted internal files would cost roughly 60-90 lines (see Section 5).

## 4. Deliberately left alone

- No minification, statement joining, comma-chained declarations, blank-line stripping, comment deletion, CSS rule minification, or HTML tag packing in the final state. Newly added lines are kept <=200 chars except unchanged HEAD literals/HTML; optional CSS/HTML compaction was explicitly rejected.
- No behavior changes or bug fixes to preserve the contract; all error strings, edge cases, wire shapes, timings, shell/process semantics, ANSI frames, mouse geometry, cache identities, and native patch restore paths were left untouched.
- No test assertions added/removed/weakened; test suite remains 49 files / 13,134 LOC and 426/426 pass. Test helpers and fixtures untouched.
- No dependencies, package metadata, lockfile, themes, README/docs, or build pipeline changes. Repo still serves raw ES modules; no bundler/minifier was introduced.
- CSS/HTML were not compacted beyond verified safe cleanup: both HTML pages are byte-identical to HEAD (`flex/web/page.html` 429, `system-prompt/page.html` 122); system-prompt CSS is byte-identical HEAD (662); flex CSS only merged dead/duplicate rules and replaced repeated `[hidden]` rules (`1037 -> 969`). CSS cascade/specificity and pinned selectors (`.chart.ready .bar i`, reduced-motion media, `.slide-ink`) preserved.
- Test files were not trimmed even though the audit found ~650-1,200 possible test LOC reductions; production target only.

## 5. Ranked needs-human-decision list

1. **Allow CSS/HTML compaction (violates readability/no-golfing only).** Estimated **~1,300 lines** saved with zero runtime behavior change: flex CSS 969 -> ~385 (-584), system CSS 662 -> ~230 (-432), flex HTML 429 -> ~150 (-279), system HTML 122 -> ~110 (-12), based on round-1 verified token/selector parity. Preserves DOM/selectors/declarations but packs rules/tags onto fewer lines. This is the largest safe physical-LOC lever and was rejected only because the task forbids minification/golfing.
2. **Allow dense JS/TS formatting and blank-line removal (violates no-golfing).** Round-1 packed representation reached **9,346 code LOC** vs final 13,377 (**~4,000-line** formatting/packing difference; real structural content was already folded). Dense one-line objects/types/calls and stripped blank lines would hit near-50% physical code while tests stay green, but readability and reviewability drop sharply. Not recommended; included so the number is explicit.
3. **Relax behavior contract on test-pinned features (needed to reach genuine 50% structural cut).** Remaining code is not dead boilerplate; candidates ranked by lines/risk:
   - Delete/replace legacy edge-case logic in `qol/shell-edits.ts` (282 LOC, pinned by 219 assertion lines): generic recognizer or dropping shell edit summaries saves ~70-120 LOC, changes shell-edit accuracy/edge cases.
   - Simplify/drop cross-process project cache/recovery/watcher stack in `piutify/projects.ts` (325 LOC, pinned by 596 lines of exact IO-count/recovery tests): saves ~100-150 LOC, changes crash-recovery/cache semantics.
   - Fold/remove parts of flex dashboard pages/features (JS 2050 + CSS 969 + HTML 429) or system-prompt editor conflict/undo/profile-migration paths; each requires changing tested UI/DOM/feature behavior (hundreds of LOC, high regression risk).
   - Move single-consumer root `host.ts` adapters into consumers or shrink `SessionSnapshot` fields: ~20-35 LOC, changes internal type/export shape.
4. **Declare internal module paths a public contract.** If external code imports deleted internal modules (not package entry), add re-export shims for 25 deleted files: costs ~60-90 LOC, restores every module path/export but moves LOC in the wrong direction. Current contract interpretation: only package entry, runtime behavior, and test-pinned module exports are public; internal test imports updated.
5. **Introduce a build/minifier pipeline / move browser source to generated assets.** Would cut served/deployed LOC dramatically but is an architecture change (repo intentionally serves raw ES modules through `web.ts`), forbidden by task rules; requires human decision and changes debugging/wire asset paths.
6. **Reduce test LOC (not production target).** Table-driven test parametrization could remove ~650-1,200 test LOC without dropping cases; separate decision if test size matters.

## 6. Per-directory shortfall evidence (why <50%)

All areas are below 50%. Floors below are measured/audited lower bounds while preserving exact behavior, readable HEAD-density formatting, comments, and exports.

| area | baseline -> final | % | structural AST stmts | primary blocking floor |
| --- | ---: | ---: | ---: | --- |
| root shared | 2731 -> 2283 | -16.4% | -21.7% | 18 shared modules expose verified exports/types; security/auth/event/lock/prompt lifecycle pinned by tests; largest remaining `host.ts` 437, `session-facts.ts` 319, `session.ts` 274, `web.ts` 261, `prompt.ts` 256. Honest floor ~2,150-2,250. |
| agents | 1253 -> 1122 | -10.5% | -20.7% | Parser/frontmatter/capability edge cases, fail-closed persona state, subagent lifecycle/timers/restore, exact TUI layout/colors/clipboard pinned; remaining `subagents.ts` 291, `window.ts` 284, `index.ts` 236. Floor ~1,050-1,100. |
| tui | 352 -> 236 | -33.0% | -41.7% | Control-byte sanitizer DFA, transcript caching/malformed-entry containment, exact chrome geometry pinned by tests. Floor ~220-235. |
| settings | 60 -> 57 | -5.0% | 0.0% | Tiny menu/alias/completion router; every branch asserted; no logic removed (3 formatting lines only). |
| flex backend | 3421 -> 2440 | -28.7% | flex code total -28.2% | Exact panel wire shape, cache/FileRecord versioning, process/lock/timer semantics, Discord IPC parser, usage aggregation, 51 tests pin payloads/timings; remaining `activity-service.ts` 492, `presence.ts` 265, `usage-aggregate.ts` 230, `session-stats.ts` 216, `usage-parser.ts` 211. Floor ~2,200-2,350. |
| flex web code | 2916 -> 2180 | -25.2% | (included in flex code above) | 12-module client graph preserved; exact DOM IDs/classes/text/ARIA/datasets/node reuse/animations/reduced-motion/API/auth headers pinned by browser/server/integration tests; remaining `charts.js` 561, `sessions.js` 360, `ui.js` 281. Floor ~2,050-2,150. |
| flex markup | 1466 -> 1398 | -4.6% | n/a | HTML 429 is exact HEAD tag/attribute/comment stream (one block tag per line; packing is golfing). CSS 969 has 369 leaf rules/350 unique bodies; only 12 duplicate-body groups (19 extra selectors) are safely mergeable without cascade risk; round-3 dead/duplicate cleanup already removed 68 lines. Floor ~1,350 unless compaction allowed. |
| piutify | 2678 -> 1982 | -26.0% | -29.4% | 172 tests pin ANSI frames/styles/copy, mouse geometry, cache identity, project watcher/ack/recovery, timers, native prototype restore; remaining `session-service.ts` 595, `projects.ts` 325, `sidebar.ts` 311, `tools.ts` 249 are essential state machines/IO/rendering. Floor ~1,800-1,900. |
| qol | 1772 -> 1254 | -29.2% | -36.9% | Exact shell-edit recognizers (282 + 219 test assertion lines), bash timeout/process-group/grace semantics, progress/repeat streaming, history file format pinned by 109 qol tests; `bash-process.ts` 352 dominates. Floor ~1,100-1,200. |
| system-prompt code | 2115 -> 1760 | -16.8% | -35.2% | 78 tests pin validation error order/strings, undo/conflict/recovery, CSP/auth, routes, exact DOM; client.js 870 / engine.js 386 remain after helper/data-driven rewrite; forced readability wrapping adds physical lines over round-3 packed 1099. Floor ~1,650-1,750. |
| system-prompt markup | 784 -> 784 | 0.0% | n/a | `page.html` 122 and `styles.css` 662 are exact HEAD (DOM/comment/cascade contract). CSS has 242 rules/220 unique bodies, only 13 duplicate-body groups (22 extra selectors); compaction to one-line rules would save ~430 but is explicitly forbidden golfing. |
| tests helpers | 63 -> 63 | 0.0% | n/a | Two tiny fixtures used by full suite; untouched. |

Overall measured floors sum to roughly **13.5k-14.5k production LOC** with readable formatting and unchanged behavior. Reaching the 50% target (<=9,805 total / <=8,680 code) requires either (a) the markup/JS compaction exception (~5,300 lines including formatting packing) or (b) deleting ~3,500-5,000 lines of test-pinned feature behavior. Under the stated contract the delivered **15,559 total / 13,377 code** is the maximum verified readable behavior-preserving result from three implementation waves plus final integration.
