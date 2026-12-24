English | [简体中文](zh/verification.md)

# Sitrepd Canvas & Service Verification

## Featured project picker

The [sidebar](../tests/sidebar.test.ts), [preferences](../tests/preferences.test.ts) and [Canvas Settings](../tests/canvas-settings.test.ts) tests check that standalone tasks generate no Featured fingerprints and that all 21 selected projects appear with an automatic limit of 1. They cover validation before migration, rejection at capacity without eviction, storage failures and cross-tab changes. Applying a draft writes the Featured preference at most once. Cancelling leaves it untouched.

[Chromium tests](../tests/browser.ts) check direct selection, restoring automatic selection, keyboard focus and scroll positions during polling and project reordering. English and Simplified Chinese layouts at desktop size and 320 × 568 keep long name suffixes and whitespace visible. Locking the tab or receiving HTTP 401 clears the picker. A delayed response cannot restore old entries after unlock.

## Canvas Settings and Quick guide

The [canvas settings](../tests/canvas-settings.test.ts) and [project slot](../tests/project-slots.test.ts) tests cover migration, record validation, failed storage deletes, cross-tab merging and minimap modes.

[Browser tests](../tests/browser.ts) check draft edits, reset scope, live history and replay isolation, entry framing, keyboard focus, reminder cancellation and request counts, lock cleanup and the bilingual guide. Layout checks run in English and Simplified Chinese with five buttons, three modules and a decision warning at widths from 320 px (320 × 568) to 2000 px.

Run the full suite from the repository root.

```sh
npm test
npm run test:browser
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --all-targets --locked -- -D warnings
node benchmarks/scripts/bench.mjs --smoke
```

## Inline task histories on the project map

The [project layout](../tests/project-layout.test.ts) and [expanded task](../tests/project-slots.test.ts) tests cover 1,000 side branches, cycles, recovery links, obstacle avoidance, header placement and stored preferences. [Chromium tests](../tests/browser.ts) sample a 101-node task frame by frame. They check retained layers, progressive clipping, camera transforms, delayed responses, reversal and SVG endpoints. The suite also covers 1440 px and 320 × 568 layouts, a partially visible card versus an empty viewport after collapse, rollback, duplicate event IDs and lock cleanup. The default map fetches one history and the summary-only view fetches none.

## Sitrepd v0.4.0 verification

In a local Windows x64 verification run for v0.4.0 on 2026-12-19, `cargo fmt` and strict all-target Clippy passed, `npm test` passed 56 Rust unit tests, 3 lifecycle tests, and 178 Node tests, `npm run test:browser` passed all 34 Playwright tests, and `node benchmarks/scripts/bench.mjs --smoke` passed. Earlier [v0.3.1](#sitrepd-v031-verification), [v0.3.0](#sitrepd-v030-verification), and Phase 3 numbers below are retained as historical records.

## Sitrepd v0.3.1 verification

In a local Windows x64 verification run for v0.3.1 on 2026-12-17, `npm test` passed 40 Rust unit tests, 3 lifecycle tests, and 140 Node tests. `npm run test:browser` passed all 27 browser tests. Earlier [v0.3.0](#sitrepd-v030-verification) and Phase 3 numbers below are retained as historical records.

## [Sitrepd v0.3.0 verification](rust-migration.md#verification-commands)

Local run on Windows x64, 2026-12-17. Tests used temporary data directories and non-default loopback ports. No test was skipped.

| Command | Result |
|---|---|
| `npm run build` | Rust Release executable with embedded Web modules, demos and Skill |
| `cargo fmt` and all-target Clippy | Passed with warnings denied |
| `npm test` | 34 native unit tests, 3 lifecycle tests and 130 Node tests passed |
| `npm run test:browser` | 27 Playwright tests passed against the embedded UI (uses Playwright Chromium, falls back to local Chrome; force Chrome via `SITREPD_BROWSER=chrome`) |
| `node benchmarks/scripts/bench.mjs --smoke` | Passed, including readback checks on shared and independent tasks |

The [compatibility tests](../rust/tests/compat.test.mjs) use synthetic v0.2.0 fixtures for cold handovers, historical snapshots, idempotency, payload bytes and error contracts. The [standalone check](../rust/tests/standalone.test.mjs) copies just the executable, limits PATH to its temporary directory and compares all Web assets and the installed Skill. The concurrent startup regression passed 30 consecutive repetitions. The [CI matrix](../.github/workflows/ci.yml) defines three operating systems. These results cover only the local Windows run.

The archived dual-backend campaign on 2026-12-16 used separate suites. Its post-branding run passed 125 TypeScript tests and 27 browser tests, plus 28 Rust unit, 3 lifecycle, 63 black-box and 27 Rust-hosted browser tests.

## Historical Phase 3 results

The Phase 3 pass was verified on **2026-12-16** on **Windows** in the following environment.

- Node.js `22.19.0` · npm `10.9.3` · SQLite `3.50.4`
- `@modelcontextprotocol/sdk` `1.32.2`
- Playwright `1.66.0` · local Chrome `158.0.8127.108`

Both test suites compile TypeScript first and run in temporary directories with isolated `HOME`/`USERPROFILE`, temporary SQLite databases, and random loopback ports. Node 22 prints an experimental API warning for `node:sqlite`.

| Command | Result | Focus |
|---|---|---|
| `npm test` | **83/83 passed**, 0 skipped, 0 failed | Daemon lifecycle (including restart), skill installation/updates, semantic CLI (`start` `project`/`parent_task`, pointer reuse, `resume`), handoff, MCP auto-start, protocol validation (`409 INVALID_PARENT_TASK`), HTTP guards, SQLite WAL & unmigrated `user_version=1` legacy snapshots, concurrency, project/task & stage/node layout, demo/docs checks, timing, and SVG edges |
| `npm run test:browser` | **26/26 passed**, 0 skipped, 0 failed | Real-browser verification of the L1 Project Task Map (task summary loads with zero detail requests, preview, drawer, search, breadcrumb, double `Esc`, Standalone deep links, late responses), L2 15-node stage canvas, sanitized 25-event 4-way interleaved layout, L3 Node Inspector, 4-way keyboard navigation, wheel/drag/both-end arrows, camera preservation, light/dark themes, language switching, Summary/Description, unread race conditions, failure recovery, XSS, deep links, health checks, manifest, icons, and installability checks |

## Default Demo Verification

Both independent demos contain **4 tasks** and **24 reports**: the English demo (`npm run demo:en`) replays [`demo/project-en.ndjson`](../demo/project-en.ndjson), and the Chinese demo (`npm run demo`) replays the original 15 events from [`demo/fusion.ndjson`](../demo/fusion.ndjson) plus 9 events from [`demo/project-zh.ndjson`](../demo/project-zh.ndjson).

All 8 screenshots across English and Chinese (4 per language) were captured in Chrome at `2880 × 1800` PNG (`1440 × 900` viewport, `2×` DPR), each using the matching UI language, sample dataset, and demo script flags. For this English record, [`project-map.png`](project-map.png) (light), [`project-map-dark.png`](project-map-dark.png) (dark), [`dashboard.png`](dashboard.png) (light), and [`dashboard-dark.png`](dashboard-dark.png) (dark) were captured against the `serve --temp --demo --seed --lang en` path behind `npm run demo:en` on a random local port in a clean English browser context.

- **L1 Project Task Map** — 4 tasks and 3 edges, including one cancelled experiment: main chain `docs-move → docs-index → docs-localize` and cancelled branch `docs-move → docs-suggest`.
- **L2 Execution Canvas (`docs-move`) & L3 Node Inspector** — Opening `docs-move` enters L2 with initial state `done` and `15` unread nodes. Verified 3 SVG dashed stage frames (`Preparation`, `Link repair`, `QA and release`), 15 nodes, 6 sub-agent badges, 15 SVG edges including 3 fan-in merge edges, and 0 outgoing edges from both `dropped` dead-end nodes (`#5`, `#14`). Clicking a node opens the L3 Node Inspector. Timestamps come from server receipts, and during fast replay branch durations typically register under 1 second. All Help Center Migration counts and verification metrics are simulated self-reports.

| Stage | Expanded Paths | Collapsed Trunk |
|---|---|---|
| Preparation | `#1 → #2 → #3` | Trunk preserved |
| Link repair | `#3 → #4 → #5` (`dropped`), and `#3 → #6 → #7` (`resolve`) merging into `#8` | `#3 → #8` |
| QA and release | `Links` (`#10`) and `Images` (`#12`) dispatched from `#8` merge into `#15`, while `Search` terminates at `#14` (`dropped`) | `#8 → #15` |

## Automated Coverage

- **Daemon ([`tests/daemon.test.ts`](../tests/daemon.test.ts))** — Covers `up`/`status`/`down`, online and offline `restart`, version prompts, old PID reuse, port conflicts, concurrent startup, single-database exclusivity, cold backup restore, and simulated SSH suppressing browser auto-open.
- **Skill Installation ([`tests/skill.test.ts`](../tests/skill.test.ts))** — Covers global, project-level, and single-host installation, updates, and repeated execution.
- **Semantic CLI & Concurrency ([`tests/commands.test.ts`](../tests/commands.test.ts))** — Covers 8 semantic CLI commands including `start` with `project` and `parent_task`, cross-project or missing parent rejection (`409 INVALID_PARENT_TASK`), workspace pointer reuse, and `resume`/`brief`. Three processes read the same version to force conflicts with zero data loss. Fixed-version conflicts and retry idempotency are also verified.
- **Handoff & Worktrees ([`tests/handoff.test.ts`](../tests/handoff.test.ts))** — Covers Git worktree exclude handling, Markdown and JSON handoff reports (`resume`), and dead ends.
- **MCP Auto-Start & Protocol ([`tests/mcp.test.ts`](../tests/mcp.test.ts))** — Covers opt-in auto-start and default no-auto-start behavior alongside protocol checks.
- **Project Layout ([`tests/project-layout.test.ts`](../tests/project-layout.test.ts))** — Covers L1 Project Task Map layout for project and task trees.
- **Demo & Docs** — [`tests/demo-docs.test.ts`](../tests/demo-docs.test.ts) checks package metadata, each protocol example against the first demo event, and both READMEs’ light and dark screenshots and dimensions. [`tests/cli.test.ts`](../tests/cli.test.ts) checks both 4-task, 24-report replays.
- **Task Stage & Node Layout ([`tests/layout.test.ts`](../tests/layout.test.ts))** — Verifies sibling branch start alignment, horizontal intra-branch links, merge placement right of all branch endpoints, and separate arrow landing ports. Also covers interleaved reporting, cross-stage edges, nested branches, multi-branch collapse, unresolved branches without a winner, and a 16,000-level single-child chain (algorithmic verification only).
- **Interleaved Layout** — [`tests/browser.ts`](../tests/browser.ts) checks the [25-event, four-way fixture](../tests/interleaved.ts) across 8 stage frames. The 7 single-row frames measure `230px` at `1440px` and `176px` at `390px` viewport width (unscaled), single-node frame height is under one-third of multi-row frames, and node overlap is zero.
- **Browser & Web ([`tests/browser.ts`](../tests/browser.ts))** — Verifies L1 Project Task Map loading task summaries with zero detail requests, task preview, Projects & tasks drawer, search, project breadcrumb, double `Esc`, Standalone task deep links, and late responses. Validates SVG edge endpoints against rendered DOM bounding boxes and zero node overlap across viewport widths `320, 390, 461, 540, 560, 561, 639, 640, 768, 1024, 1440 px`. Covers incremental replay from `#14` to `#15`, stage navigation, branch collapse/expand, Node Inspector jump links, 4-way keyboard roaming, drag pan, touch gestures, wheel zoom, spotlight filter, and a 56-node minimap. Playwright also covers wheel interactions, drag panning, both-end arrows, language switching and persistence, selection and collapse with camera preservation, as well as `Summary` and optional `Description`. Web checks cover XSS escaping, detail views, deep links, health checks, manifest, and icons. Chrome installability checks reported no errors, without performing actual installation.
- **Timing, themes, and escaping** — [`tests/timing.test.ts`](../tests/timing.test.ts) checks cross-year timestamps and branch durations. [`tests/browser.ts`](../tests/browser.ts) also tests theme changes and persistence, intercepts Clipboard API calls to check copied evidence, and verifies that markup and file paths render as text.
- **Read Cursors & Fault Handling** — Delays the version-9 detail response and clicks mark-read on the version-8 view so node `#9` stays unread. Verifies cross-browser cursor isolation, cold backup restore, and same-sequence diverged history. Distinguishes service disconnect from agent silence and suppresses silence warnings on terminal tasks.
- **CLI & MCP Integration ([`tests/cli.test.ts`](../tests/cli.test.ts), [`tests/integration.test.ts`](../tests/integration.test.ts))** — Verifies full default replay and ranged incremental replay, receipts, extended v1 fields, restart resilience, version/ID conflicts, idempotency, and final QA state. [`tests/fixtures/legacy.ndjson`](../tests/fixtures/legacy.ndjson) validates backward compatibility with legacy `ask`/`answer` events omitting extended fields.
- **Load, HTTP & Storage ([`tests/load.test.ts`](../tests/load.test.ts), [`tests/http.test.ts`](../tests/http.test.ts), [`tests/store.test.ts`](../tests/store.test.ts))** — Two clients interleave writes across 10 tasks × 100 events with **1,000 successes, 0 failures, 0 extra POSTs**. Read-back verifies contiguous sequences per task. Additional tests cover strict schema validation, `start` `project`/`parent_task` validation (`409 INVALID_PARENT_TASK` for cross-project or missing parent tasks), unmigrated `user_version=1` legacy snapshots, invalid `parent_id`, `failed`/`cancelled` closures, dropped HTTP receipts, bounded retries, transaction rollback, SQLite lock wait, and cold backup restore.

## Rollover and Diagnostics Verification

- `rust/src/store/rollover/tests.rs` verifies `EXPLAIN QUERY PLAN` indexed reads on 500 tasks and 10,000 events, second-write rollback in `sitrepd.sqlite`, privacy rechecks after revocation and on occupied targets, project mismatch before other mutations, and partial pairs.
- `rust/src/session/storage.rs` verifies second-write rollback in `session-links.sqlite`.
- `rust/src/outbox.rs` verifies first queue creation under lock and ambiguous duplicate-key outbox records.
- `rust/tests/rollover.test.mjs` checks embedded runs of 64 hex characters, port reuse by another directory (`503 SERVICE_UNAVAILABLE`), database replacement and raw HTTP pin mismatch (`409 DATABASE_CHANGED`). It also covers same-ID `ENDPOINT_MISMATCH`, a dangling successor pointer (`409 BINDING_CHANGED`), cold restart after successor progress, crashes before and after saving pointers to same-version tasks, corrupt queues and refusal after a lost receipt.
- `rust/tests/rollover-concurrency.test.mjs` verifies identical concurrent retries, version contention, cross-turn session recovery, and reserved single-event links. Single-event session links for `ro-fin-*` and `ro-st-*` return `409 SESSION_LINK_CONFLICT`.
- `tests/boundary.test.ts` verifies 49/50 events, 23/24 stages, privacy-filtered project casing, and forwarding-server diagnostic request counts confirming no task list request on `begin`, `begin_task`, `report_update`, or CLI updates while full `doctor` reuses one existing list and recall-only makes one full health read.
- `tests/init.test.ts`, `tests/lifecycle-config.test.ts`, and `rust/src/skill.rs` verify LF, CRLF, and BOM upgrade paths alongside user edit conflicts.
- `tests/browser.ts` verifies rejected transitions and durable linked tasks.

Run the indexed history query-plan check to verify `EXPLAIN QUERY PLAN` against 500 tasks and 10,000 events.

```sh
cargo test --manifest-path rust/Cargo.toml indexed_large_history -- --nocapture
```

Run the full unit, integration, and browser suites with the standard repository commands.

```sh
npm test
npm run test:browser
```

## Recall Verification

Focused checks cover Rust recall queries, auth scopes, paired browser rejection, workspace and policy changes, database replacement, staleness suppression, malicious responses, MCP tool combinations, and concurrency.

Build the project and run the focused recall suites.

```sh
npm run build
node --test rust/tests/recall*.test.mjs dist/tests/privacy.test.js
cargo test --manifest-path rust/Cargo.toml --locked --release --bin sitrepd store::recall -- --nocapture
```

The 50,000-receipt fixture exercises the bounded read window and checks 5,761 physical event rows.

Full verification commands are `npm test` and `npm run test:browser`.

## Scope of the Local Runs

Linux and macOS runtimes, live SSH connections and tunnels, Microsoft Edge, and actual standalone-window installation were not tested in these local runs. Live autonomous model execution, real human replies, and 30-second human comprehension studies were also not tested. See [Host Integration Verification Scope](hosts.md#development-verification-scope) for host CLI configuration and connection checks.
