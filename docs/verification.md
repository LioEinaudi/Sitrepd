English | [简体中文](zh/verification.md)

# Canvas & Service Verification Record

Verified on **2026-12-16** on **Windows** with:

- Node.js `22.19.0` · npm `10.9.3` · SQLite `3.50.4`
- `@modelcontextprotocol/sdk` `1.32.2`
- Playwright `1.66.0` · Chrome `158.0.8127.108`

Both test suites compile TypeScript first and run against loopback addresses with isolated temporary SQLite databases. Node 22 prints an experimental API warning for `node:sqlite`.

| Command | Result | Focus |
|---|---|---|
| `npm test` | **43/43 passed**, 0 skipped | CLI, protocol validation, HTTP guards, MCP stdio, SQLite WAL, concurrency, event tree, timing, layout coordinates, and SVG edges |
| `npm run test:browser` | **18/18 passed**, 0 skipped | Real-browser verification of the 15-node DAG topology, 4-way keyboard navigation, light/dark themes, unread race conditions, and failure recovery |

## Default Demo Verification

Both [`dashboard.png`](dashboard.png) (light) and [`dashboard-dark.png`](dashboard-dark.png) (dark) were captured in Chrome at a `1440 × 900` viewport with `2×` device pixel ratio (`2880 × 1800` PNG), launched via the `serve --temp --demo --seed` path behind `npm run demo` in a clean browser context after all [15 simulated events](../demo/fusion.ndjson) finished replaying. Initial state is `done` with `15` unread nodes. Timestamps come from server receipts; during fast replay, branch durations typically register under 1 second.

| Sub-Topic | Expanded Paths | Collapsed Trunk |
|---|---|---|
| Migration Prep (`迁移准备`) | `#1 → #2 → #3` | Trunk preserved |
| Fix Broken Links (`修复失效链接`) | `#3 → #4 → #5` (`dropped`); `#3 → #6 → #7` (`resolve`) merging into `#8` | `#3 → #8` |
| Parallel QA & Release (`并行验收与发布`) | Link Check (`#10`) and Image Audit (`#12`) dispatched from `#8` merge into `#15`; Fuzzy Search terminates at `#14` (`dropped`) | `#8 → #15` |

Pre-screenshot assertions verified:

- 3 sub-topic frames, 15 nodes, 6 sub-agent badges, 15 SVG edges, and 15 minimap tiles
- 0 outgoing edges from both `dropped` dead-end nodes (`#5`, `#14`), and 3 fan-in merge edges from adopted results
- No inspector or module popover obstructing the default full-canvas view
- All Help Center migration counts and verification metrics are simulated self-reports

## Automated Coverage

- **Layout ([`tests/layout.test.ts`](../tests/layout.test.ts))**: Verifies sibling branch start alignment, horizontal intra-branch links, merge node placement strictly right of all branch endpoints, separate arrow landing ports, interleaved reporting, cross-sub-topic edges, nested branches, multi-branch collapse, unresolved branches without a winner, and a 16,000-level single-child deep chain (algorithmic verification only).
- **Browser ([`tests/browser.ts`](../tests/browser.ts))**: Validates SVG edge endpoints directly against rendered DOM bounding boxes. Checks zero node overlap across viewport widths `320, 390, 461, 540, 560, 561, 639, 640, 768, 1024, 1440 px`. Covers incremental replay from `#14` to `#15`, sub-topic navigation, branch collapse/expand, inspector option/result jump links, 4-way keyboard roaming, drag pan, touch gestures, wheel zoom, spotlight filter, and a 56-node minimap.
- **Timing, Themes & Escaping ([`tests/timing.test.ts`](../tests/timing.test.ts))**: Verifies cross-year timestamps and branch durations using mocked receipts; checks system-preference and manual theme switching plus persistence; intercepts browser Clipboard API arguments to verify evidence copy text without mutating the OS clipboard; confirms HTML markup and file paths render strictly as plain text.
- **Read Cursors & Fault Handling**: Delays the version-9 detail response and clicks mark-read on the version-8 view to confirm node `#9` remains unread. Verifies cross-browser cursor isolation, cold backup restore and same-sequence diverged history, distinction between service disconnect and agent silence, and suppression of silence warnings on terminal tasks.
- **CLI & MCP Integration ([`tests/cli.test.ts`](../tests/cli.test.ts), [`tests/integration.test.ts`](../tests/integration.test.ts))**: Verifies full default replay and ranged incremental replay, all 15 receipts, extended v1 fields, restart resilience, version/ID conflicts, idempotency, and final QA state. [`tests/fixtures/legacy.ndjson`](../tests/fixtures/legacy.ndjson) validates backward compatibility with legacy `ask`/`answer` events omitting extended fields.
- **Load, HTTP, MCP & Storage ([`tests/load.test.ts`](../tests/load.test.ts), [`tests/http.test.ts`](../tests/http.test.ts), [`tests/mcp.test.ts`](../tests/mcp.test.ts), [`tests/store.test.ts`](../tests/store.test.ts))**: Two clients interleaved writes across 10 tasks × 100 events = **1,000 successes, 0 failures, 0 extra POSTs**, verified by reading back contiguous sequences per task. Additional tests cover strict schema validation, invalid `parent_id`, `failed`/`cancelled` closures, dropped HTTP receipts and bounded retries, transaction rollback, SQLite lock wait, and cold backup restore.

## Not Tested in This Pass

Linux runtime, SSH port-forwarding tunnels, live autonomous model execution, real human replies, and 30-second human comprehension studies were not tested in this verification run. See [Host Integration Verification Scope](hosts.md#development-verification-scope) for host CLI configuration and connection checks.
