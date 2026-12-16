English | [简体中文](zh/verification.md)

# Canvas & Service Verification Record

The latest Phase 2.5 full pass was verified on **2026-12-16** on **Windows** in the following environment.

- Node.js `22.19.0` · npm `10.9.3` · SQLite `3.50.4`
- `@modelcontextprotocol/sdk` `1.32.2`
- Playwright `1.66.0` · local Chrome `158.0.8127.108`

Both test suites compile TypeScript first and run in temporary directories with isolated `HOME`/`USERPROFILE`, temporary SQLite databases, and random loopback ports. Node 22 prints an experimental API warning for `node:sqlite`.

| Command | Result | Focus |
|---|---|---|
| `npm test` | **69/69 passed**, 0 skipped, 0 failed | Daemon lifecycle (including restart), skill installation/updates, semantic CLI, handoff, MCP auto-start, protocol validation, HTTP guards, SQLite WAL, concurrency, event tree, timing, layout coordinates, and SVG edges |
| `npm run test:browser` | **23/23 passed**, 0 skipped, 0 failed | Real-browser verification of the 15-node DAG topology, sanitized 25-event 4-way interleaved layout, 4-way keyboard navigation, wheel/drag/both-end arrows, camera preservation, light/dark themes, language switching, Summary/Description, unread race conditions, failure recovery, XSS, detail views, deep links, health checks, manifest, icons, and installability checks |

## Default Demo Verification

Both [`dashboard.png`](dashboard.png) (light) and [`dashboard-dark.png`](dashboard-dark.png) (dark) were recaptured in this pass at the same `2880 × 1800` PNG dimensions (`1440 × 900` viewport with `2×` device pixel ratio) in Chrome. The run used the `serve --temp --demo --seed` path behind `npm run demo` on a random local port in a clean Chinese browser context after all [15 simulated events](../demo/fusion.ndjson) finished replaying. Initial state is `done` with `15` unread nodes. Timestamps come from server receipts, and during fast replay branch durations typically register under 1 second.

| Sub-Topic | Expanded Paths | Collapsed Trunk |
|---|---|---|
| Migration Prep (`迁移准备`) | `#1 → #2 → #3` | Trunk preserved |
| Fix Broken Links (`修复失效链接`) | `#3 → #4 → #5` (`dropped`), and `#3 → #6 → #7` (`resolve`) merging into `#8` | `#3 → #8` |
| Parallel QA & Release (`并行验收与发布`) | Link Check (`#10`) and Image Audit (`#12`) dispatched from `#8` merge into `#15`, while Fuzzy Search terminates at `#14` (`dropped`) | `#8 → #15` |

All original pre-screenshot assertions were re-checked and verified the items below.

- 3 sub-topic frames, 15 nodes, 6 sub-agent badges, 15 SVG edges, and 15 minimap tiles
- 0 outgoing edges from both `dropped` dead-end nodes (`#5`, `#14`), and 3 fan-in merge edges from adopted results
- No inspector or module popover obstructing the default full-canvas view
- All Help Center migration counts and verification metrics are simulated self-reports

## Automated Coverage

- **Daemon ([`tests/daemon.test.ts`](../tests/daemon.test.ts))** — Covers `up`/`status`/`down`, online and offline `restart`, version prompts, old PID reuse, port conflicts, concurrent startup, single-database exclusivity, cold backup restore, and simulated SSH suppressing browser auto-open.
- **Skill Installation ([`tests/skill.test.ts`](../tests/skill.test.ts))** — Covers global, project-level, and single-host installation, updates, and repeated execution.
- **Semantic CLI & Concurrency ([`tests/commands.test.ts`](../tests/commands.test.ts))** — Covers 8 semantic CLI commands, workspace pointer handling, and `resume`/`brief`. Three processes read the same version to force conflicts with zero data loss. Fixed-version conflicts and retry idempotency are also verified.
- **Handoff & Worktrees ([`tests/handoff.test.ts`](../tests/handoff.test.ts))** — Covers Git worktree exclude handling, Markdown and JSON handoff reports, and dead ends.
- **MCP Auto-Start & Protocol ([`tests/mcp.test.ts`](../tests/mcp.test.ts))** — Covers opt-in auto-start and default no-auto-start behavior alongside protocol checks.
- **Layout ([`tests/layout.test.ts`](../tests/layout.test.ts))** — Verifies sibling branch start alignment, horizontal intra-branch links, merge placement right of all branch endpoints, and separate arrow landing ports. Also covers interleaved reporting, cross-sub-topic edges, nested branches, multi-branch collapse, unresolved branches without a winner, and a 16,000-level single-child chain (algorithmic verification only).
- **Interleaved Layout ([`tests/interleaved.ts`](../tests/interleaved.ts))** — Verifies a sanitized 25-event, 4-way interleaved fixture with 8 trunk phase frames, 7 single-row frames each `268px` on desktop, and zero node overlap.
- **Browser & Web ([`tests/browser.ts`](../tests/browser.ts))** — Validates SVG edge endpoints against rendered DOM bounding boxes. Checks zero node overlap across viewport widths `320, 390, 461, 540, 560, 561, 639, 640, 768, 1024, 1440 px`. Covers incremental replay from `#14` to `#15`, sub-topic navigation, branch collapse/expand, inspector jump links, 4-way keyboard roaming, drag pan, touch gestures, wheel zoom, spotlight filter, and a 56-node minimap. Playwright also covers wheel interactions, drag panning, both-end arrows, language switching and persistence, selection and collapse with camera preservation, as well as `Summary` and optional `Description`. Web checks cover XSS escaping, detail views, deep links, health checks, manifest, and icons. Chrome installability checks reported no errors, without performing actual installation.
- **Timing, Themes & Escaping ([`tests/timing.test.ts`](../tests/timing.test.ts))** — Verifies cross-year timestamps and branch durations using mocked receipts. Checks system-preference and manual theme switching plus persistence. Intercepts Clipboard API arguments to verify evidence copy text without mutating the OS clipboard. Confirms HTML markup and file paths render strictly as plain text.
- **Read Cursors & Fault Handling** — Delays the version-9 detail response and clicks mark-read on the version-8 view so node `#9` stays unread. Verifies cross-browser cursor isolation, cold backup restore, and same-sequence diverged history. Distinguishes service disconnect from agent silence and suppresses silence warnings on terminal tasks.
- **CLI & MCP Integration ([`tests/cli.test.ts`](../tests/cli.test.ts), [`tests/integration.test.ts`](../tests/integration.test.ts))** — Verifies full default replay and ranged incremental replay. Checks all 15 receipts, extended v1 fields, restart resilience, version/ID conflicts, idempotency, and final QA state. [`tests/fixtures/legacy.ndjson`](../tests/fixtures/legacy.ndjson) validates backward compatibility with legacy `ask`/`answer` events omitting extended fields.
- **Load, HTTP & Storage ([`tests/load.test.ts`](../tests/load.test.ts), [`tests/http.test.ts`](../tests/http.test.ts), [`tests/store.test.ts`](../tests/store.test.ts))** — Two clients interleave writes across 10 tasks × 100 events with **1,000 successes, 0 failures, 0 extra POSTs**. Read-back verifies contiguous sequences per task. Additional tests cover strict schema validation, invalid `parent_id`, `failed`/`cancelled` closures, dropped HTTP receipts, bounded retries, transaction rollback, SQLite lock wait, and cold backup restore.

## Not Tested in This Pass

Linux and macOS runtimes, live SSH connections and tunnels, Microsoft Edge, and actual standalone-window installation were not tested in this pass. Live autonomous model execution, real human replies, and 30-second human comprehension studies were also not tested. See [Host Integration Verification Scope](hosts.md#development-verification-scope) for host CLI configuration and connection checks.
