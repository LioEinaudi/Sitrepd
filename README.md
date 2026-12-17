<div align="center">

# Sitrepd

**A local-only, self-reported project task map and execution canvas for long-running Claude Code & Codex agents.**

[![Rust · Single Binary · Zero Runtime Deps](https://img.shields.io/badge/Rust-Single%20Binary%20%C2%B7%20Zero%20Runtime%20Deps-95452a?style=flat-square&logo=rust)](rust/Cargo.toml)
[![TypeScript Web Canvas](https://img.shields.io/badge/TypeScript-Web%20Canvas-3178C6?style=flat-square&logo=typescript&logoColor=white)](web/)
[![MCP stdio](https://img.shields.io/badge/MCP-stdio-0F172A?style=flat-square)](docs/protocol.md)
[![SQLite WAL (bundled)](https://img.shields.io/badge/SQLite-WAL%20%28bundled%29-003B57?style=flat-square&logo=sqlite&logoColor=white)](rust/src/store.rs)
![Local-Only · Zero Telemetry](https://img.shields.io/badge/local--only-zero%20telemetry-2563EB?style=flat-square)

**English** | [简体中文](docs/zh/README.md)

[Architecture & Rust Cutover Notes](docs/rust-migration.md) · [Performance Benchmark](docs/benchmark.md)

[Project Map (Light)](docs/project-map.png) · [Project Map (Dark)](docs/project-map-dark.png) · [Execution Canvas (Light)](docs/dashboard.png) · [Execution Canvas (Dark)](docs/dashboard-dark.png) · [Host Setup & Skill](docs/hosts.md) · [Event Protocol](docs/protocol.md) · [Step-by-Step Demo](demo/README.md) · [Verification](docs/verification.md)

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/project-map-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/project-map.png">
  <img alt="Sitrepd L1 Project Task Map showing the 4-task Help Center Migration project tree with docs-move, docs-index, docs-localize, and the cancelled docs-suggest branch" src="docs/project-map.png" width="100%">
</picture>

<p align="center">
  <em><strong>L1 · Project Task Map</strong> — Light and dark views of the <code>Help Center Migration</code> demo. Click any task card to enter its Execution Canvas, or click the eye button or right-click a card to preview its summary.</em>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/dashboard.png">
  <img alt="Sitrepd L2 Execution Canvas showing the 15-node docs-move task across 3 stage frames with dropped dead-end branches and parallel QA fan-in merges" src="docs/dashboard.png" width="100%">
</picture>

<p align="center">
  <em><strong>L2 · Execution Canvas</strong> — Light and dark views of <code>docs-move</code> across 3 stages. Click <code>#3</code> or <code>#8</code> to open the L3 Node Inspector, use the top-left project breadcrumb to return to the task map, or click <code>EN / 中</code> to switch the UI language.</em>
</p>

---

## Why Sitrepd?

Long-running coding agents explore dead ends, retry fixes, fan out parallel sub-agents, and span multiple linked tasks, turning linear terminal logs into walls of noise. Sitrepd organizes those milestones into a three-level view—**L1 Project Task Map**, **L2 Execution Canvas**, and **L3 Node Inspector**—without spying on your session.

- **Strictly Self-Reported (Zero Scraping)** — Sitrepd stores only structured events explicitly submitted by an agent via CLI or MCP. It never reads chat transcripts, terminals, or tool logs, and never scans Git working trees or OS processes to infer progress (it accesses only the local workspace binding `.sitrepd/current.json`, local Git exclude metadata, and its own managed daemon PID, plus reading and writing the target project instruction files `AGENTS.md` and `CLAUDE.md` when you explicitly run `sitrepd init`, without scanning the working tree to infer progress). It never probes disk paths listed in reports, and never invokes an LLM, installs hooks, or executes references.
- **L1 Project Task Map & L2 Stage-Grouped Execution Canvas** — Related tasks link into a project tree via `project` and `parent_task`, while untagged or legacy tasks stay under **Standalone**. Inside each task's **Execution Canvas**, **Stage** frames (`subtopic`) group consecutive main-trunk phases only, with headers showing just the stage name and time range and compact SVG dashed borders wrapping nodes tightly. Branch nodes and parentless `subagent` events stay inside their current main-trunk stage frame while preserving their own original `subtopic` without splitting the frame, and non-overlapping branches reuse horizontal lanes.
- **Dead-Ends, Fan-In Merges & L3 Node Inspector** — Decisions connect directly to their execution outcomes. `dropped` paths terminate cleanly on the spot, while `adopted` paths and `resolve` fixes merge into the next milestone. Click any node to open the **Node Inspector** for its **Summary** (`text`), optional **Description** (`detail`), self-reported `files`, branch duration (`⏱`), and verification evidence.
- **Local-First, Read-Only & Installable Web UI** — Listens strictly on `127.0.0.1`, enforces Host/Origin/CSP/token guards, renders every report field as plain text, supports `/?project=<name>`, `/?project=<name>&task=<id>`, and legacy `/?task=<id>` deep links (with `task` taking precedence), supports standalone Chrome/Edge app-window installation via a local web manifest (without promising offline caching), and persists atomically to bundled SQLite (WAL with `FULL` synchronization).

## Quick Demo

### Standalone binary (recommended)

Sitrepd runs from one Rust executable with bundled SQLite and an embedded TypeScript Web canvas. Download the archive for your platform from [Releases](https://github.com/LioEinaudi/Sitrepd/releases) when available, verify it against `SHA256SUMS.txt`, then extract and copy `sitrepd` (`sitrepd.exe` on Windows) to a directory on PATH. You can also copy a locally built binary. Running it requires no Node.js, npm, Python or Rust installation. Git is used to protect local workspace bindings in Git repositories.

```sh
sitrepd serve --temp --demo --seed --lang en
```

Wait until the terminal prints `Replayed all 24 demo reports. Open docs-move in Help Center Migration to explore 15 nodes across 3 stages.`, then open [`http://127.0.0.1:4317/`](http://127.0.0.1:4317/). **Opening the root URL lands on the `Help Center Migration` L1 Project Task Map by default**, or you can jump directly to `docs-move`'s L2 Execution Canvas at [`http://127.0.0.1:4317/?task=docs-move`](http://127.0.0.1:4317/?task=docs-move).

The executable creates a fresh temporary data directory and replays all 24 self-reported events from [`demo/project-en.ndjson`](demo/project-en.ndjson) over real MCP stdio across 4 tasks: `docs-move` (15 nodes across 3 stages, `done`) → `docs-index` (`done`) → `docs-localize` (`running`), plus the cancelled experiment `docs-suggest` branching off `docs-move`. To try the Chinese demo project (**帮助中心迁移**, 15 events from [`demo/fusion.ndjson`](demo/fusion.ndjson) plus 9 from [`demo/project-zh.ndjson`](demo/project-zh.ndjson)), run `sitrepd serve --temp --demo --seed --lang zh`. Each demo uses its own fresh temporary store so datasets never mix. Sample data language and UI language are independent: the UI defaults to your browser language or saved preference (`sitrepd:lang`) and can be switched anytime with the top-right `EN / 中` button.

Follow this 3-step tour through L1, L2, and L3.

1. **Explore the Project Task Map (L1)** — Review the main chain (`docs-move` → `docs-index` → `docs-localize`) and the cancelled `docs-suggest` branch. Click the eye button or right-click any task card to preview its summary, then click `docs-move` to open its Execution Canvas (initial unread count is `15`).
2. **Inspect troubleshooting options (`#3`)** — Click `#3` (`36 old URLs return 404`) in the **Node Inspector** (L3) to compare options. Matching by title (`#4 → #5`) sent 6 links to wrong pages and stopped as `dropped`. Matching by article ID (`#6 → #7`) fixed all 36 broken links and merged into `#8`.
3. **Inspect parallel QA fan-in (`#8`) & navigate back** — Click `#8` (`Run checks in parallel`) to compare three parallel QA tracks. `Links` (`#10`, all 862 links work) and `Images` (`#12`, all 518 images match) both fan into `#15` (`240 articles published`), while `Search` (`#14`, 8 wrong top results) stopped as `dropped`. Click the branch toggle pill on `#3` (`2 options`) or `#8` (`3 lanes`) to fold and expand branches, and click the top-left `Help Center Migration` breadcrumb (or press `Esc` up to three times) to return to the Project Task Map.

If port `4317` is in use, run `sitrepd serve --temp --demo --seed --lang en --port 4318`. Existing browser tabs continue polling, so hard-refresh (`Ctrl+F5`) and confirm the startup URL. Pressing `Ctrl+C` stops the server while keeping the temporary directory intact. To step through incremental replay, silence warnings, and disconnect recovery, see [Step-by-Step Demo](demo/README.md).

### Build from source

Install Rust stable, a native C toolchain for bundled SQLite, and Node.js 22.19+ with npm. Run these commands at the repository root.

```sh
npm ci
npm run build
```

This compiles Web assets and tests and produces `rust/target/release/sitrepd` (`.exe` on Windows). Use `npm run build:rust` to omit the test compilation. To install on your Cargo PATH, run `npm run build:web` then `cargo install --path rust --locked`. The source shortcuts `npm run demo:en` and `npm run demo` build and launch the English and Chinese demos respectively.

## Daily Usage, Managed Daemon & SSH Tunneling

Stop the foreground demo with Ctrl+C before reusing its port. Use the installed command below or substitute the path to the built executable.

```sh
sitrepd up --open
sitrepd status
sitrepd down
```

- **`sitrepd up [--port 4317] [--data-dir <path>] [--stale-seconds 1800] [--open|--no-open]`** — Starts the local service silently on demand or reuses an existing matching instance without opening a browser by default. Records runtime metadata in `daemon.json` and logs in `daemon.log`. Serves `GET /api/health` with `ok`, `pid`, `port`, `data_dir`, `instance`, `started_at`, `version`, and `build` (a 12-character lowercase hex SHA-256 fingerprint embedded at compile time from the Rust sources, build inputs and Web assets, compatible with older services omitting `version` or `build`). `up` displays both version and build fingerprint and prompts you to run `sitrepd restart` with the same port and data directory if either is missing or mismatches.
- **`sitrepd restart [--port 4317] [--data-dir <path>] [--stale-seconds 1800] [--open|--no-open]`** — Starts the managed daemon directly when offline. When online, verifies managed instance identity before restarting only that managed daemon. Never stops a foreground `serve` instance.
- **`sitrepd status`** — Displays online daemon info (including version and build fingerprint), the active workspace task (when bound), and recent tasks. Prompts you to run `sitrepd restart` with the same port and data directory when `/api/health` reports a missing or mismatched `version` or `build`.
- **`sitrepd down`** — Verifies managed instance identity via `daemon.json` and `/api/health` before stopping only the managed Sitrepd process.
- **Foreground mode** — Run `sitrepd serve` for a foreground service. `sitrepd replay` sends events to an existing service.

The server binds exclusively to `127.0.0.1`. Neither `up`, `restart`, nor `start` opens a browser window by default. Pass `--open` to attempt opening the canvas on a desktop host. Inside SSH or a headless session without a desktop, Sitrepd never pops up a browser window and always prints the port-forwarding command below.

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host
```

Replace `user@host` with your SSH target and visit [`http://127.0.0.1:4317/`](http://127.0.0.1:4317/) locally. If you change the port, update **both** the local and remote port in the tunnel command because the service validates the port in the HTTP `Host` header. No inbound cloud ports are required.

### Server Flags & Environment Variables

| Flag | Env Var | Default & Behavior |
|---|---|---|
| `--port` | `SITREPD_PORT` | `4317` (valid range `1–65535`) |
| `--data-dir` | `SITREPD_DATA_DIR` | `~/.local/share/sitrepd` (dedicated local persistent directory) |
| `--temp` | — | Creates a fresh temp directory for `serve` (mutually exclusive with `--data-dir`). Pass the printed path to replay or adapters. |
| `--stale-seconds` | — | `1800` (positive integer). Controls the agent-silence notice only. |
| `--open` / `--no-open` | — | Off by default (`up`, `restart`, and `start` do not open a browser). Pass `--open` to attempt opening the canvas on desktop hosts (`--no-open` forces off). SSH and headless sessions always print the port-forwarding hint without opening a browser. |
| `--demo` | — | Marks the canvas with a simulated-data badge (`Demo` / `模拟数据`). Use a separate demo directory for manual replays. |
| `--seed` | — | Valid only with `--temp --demo`, replaying all 24 sample events automatically on startup. |
| `--lang` | — | Valid only with `--seed` (`zh` default or `en`). Selects the demo sample language only, separate from the UI language toggle. |
| `--task` | `SITREPD_TASK` | Target task ID for CLI follow-up commands only (`--task` > `SITREPD_TASK` > workspace pointer, while MCP always passes `task_id` in JSON). Explicit `--task` takes precedence, and an invalid `SITREPD_TASK` errors only when that variable is actually used. Pinning a follow-up with `--task` or `SITREPD_TASK` never inherits `port`, `data_dir`, `actor`, or stage from the pointer. `start` always ignores `SITREPD_TASK` (even if invalid), using only an explicit `--task` or generating a new ID otherwise. If `SITREPD_TASK` differs, `start` prints a reminder because subsequent reporting and `resume` still read it unless updated or overridden with `--task` or a positional ID. |
| `--auto-start` (`sitrepd mcp`) | `SITREPD_AUTO_START` | Off by default. Pass the flag or set the variable to `1` to start the service on demand when a write encounters a refused connection. |

### Unified Sitrepd CLI

The CLI and MCP adapter submit reports to the same local HTTP service. Both read the credential from `write.token`.

| Command | Purpose |
|---|---|
| `sitrepd up` / `restart` / `down` / `status` | Start or reuse the managed daemon, restart a verified managed daemon (or start when offline), inspect status with version and build notices, or stop only the managed instance. |
| `sitrepd install-skill [--all\|--claude\|--codex] [--project <dir>]` | Sync only the bundled `agent-report` `SKILL.md` for Claude Code and Codex globally (default `--all`) or into a project directory path (`--project <dir>`, distinct from `start --project <name>`) without modifying other Skills, host configs, or project instructions. |
| `sitrepd init [--workspace <dir>] [--agents] [--claude] [--dry-run]` | Create, append, or update in place the fenced Sitrepd tracking block in `AGENTS.md` and `CLAUDE.md` at the nearest Git root (or selected dir if no Git). Supports `--agents`/`--claude` and `--dry-run`, never creates a pointer or starts tracking, and updates existing fences when re-run. |
| `sitrepd start <text> --next <step> [--task <id>] [--project <name>] [--parent-task <task_id>] [--actor <name>] [--subtopic <stage>] [--no-bind] [--open]` | Start the service on demand, ignore `SITREPD_TASK` and generate a new task ID unless `--task` is given, optionally attach `--project` / `--parent-task`, and bind `.sitrepd/current.json`. Pass `--no-bind` with a new `--task` for parallel tasks. |
| `sitrepd use <task_id>` | Bind the workspace pointer `.sitrepd/current.json` to an existing task and remember its `project`. |
| `sitrepd untrack [--workspace <dir>] [--port <port>] [--data-dir <path>]` | Verify the binding against `--port` and `--data-dir` (when given) and remove only the validated `.sitrepd/current.json` pointer; keeps project rules, service data, history, and task state intact. |
| `sitrepd resume [task_id] [--compact\|--full] [--recent <1-20>] [--json]` (alias `brief`) | Read-only handover briefing that never creates a task. Use `--compact` (recommended for multi-turn handoff, also implied by `--recent`) for a bounded digest and one copy-ready command block, default `resume` for the original stage briefing, or `--full` for all adopted stages and failed paths without truncating older details. |
| `sitrepd progress\|problem\|decision\|ask <text> --next <step>` | Submit milestone, failure, decision, or human-question events (`--subagent` is allowed only on `progress`, `problem`, `decision`, and `resolve`). |
| `sitrepd resolve <text> --ref <id> --evidence <proof> --next <step>` | Close an open `problem` with re-test evidence. |
| `sitrepd answer <text> --ref <id> --next <step>` | Record a real reply received in the original host session for the pending `ask`. |
| `sitrepd finish <text> [--result done\|failed\|cancelled]` | End the task only on explicit user closure, acceptance wrap-up, or starting the next independent major phase (omits `--next`; requires `--evidence` when `result` is `done`). |
| `sitrepd serve` / `replay` / `mcp` | Run the foreground HTTP service (add `--temp --demo --seed [--lang zh\|en]`, or use `npm run demo` / `npm run demo:en`), replay NDJSON over MCP stdio, or start the stdio MCP adapter (`--auto-start` opt-in). |

**Workspace Pointer, Project Trees & Automatic Versioning**

- **Project & task links** — `start` accepts optional `--project <name>` and `--parent-task <task_id>` (distinct from `install-skill --project <dir>`, which takes a filesystem directory). `--parent-task` must point to an existing task, and if both tasks specify a project they must match (`409 INVALID_PARENT_TASK` otherwise). Tasks without a project belong to **Standalone**. Use `--parent <event_id>` on follow-up commands for in-task branches (`parent_id`), never for task-to-task links.
- **Workspace binding & parallel tasks**
  - **Pointer file** — `start` (without `--no-bind`) and `use` write `.sitrepd/current.json` (`task_id`, `port`, `data_dir`, `actor`, `subtopic`, `project`) under the Git root or `--workspace`. Inside a Git repo, they append `/.sitrepd/` to local `.git/info/exclude` without touching `.gitignore` and require `git` to verify it is ignored. A stale pointer lock whose owner process has exited or whose lock file is older than 15 seconds is automatically reclaimed.
  - **New vs. parallel tasks** — `start` always ignores `SITREPD_TASK` (even if invalid) and creates a new task ID unless `--task` is explicitly given. If `SITREPD_TASK` differs from the new task ID, `start` prints a reminder that it still affects subsequent reporting and `resume` unless updated or overridden with `--task` or a positional ID. It never picks a service or reuses a task ID from the pointer. Use `start --no-bind --task <new-id>` to run a parallel task without replacing the main binding. Normal `start` prints the previous task ID when rebinding away from another `running`/`waiting` task.
  - **Stage sync** — Explicitly switching the main-trunk stage via `--subtopic` updates the pointer only when the service port, data directory, and task ID all match. Later commands omitting `--subtopic` prefer the server's current stage.
  - **Stopping tracking** — `sitrepd init` never creates a pointer or starts tracking. `sitrepd untrack [--workspace <dir>] [--port <port>] [--data-dir <path>]` verifies the binding against `--port` and `--data-dir` (when given) and removes only the validated `.sitrepd/current.json`, leaving project instructions, service data, history, and task status untouched.
- **Service & task ID resolution**
  - **Service selection** — `up`, `restart`, `down`, `start`, `mcp`, `replay`, pinned follow-up reports (`--task` or `SITREPD_TASK`), and pinned `resume`/`brief` (positional `task_id` or `SITREPD_TASK`) never pick `port` or `data_dir` from the pointer. For a custom service, pass `--port` / `--data-dir` or set `SITREPD_PORT` / `SITREPD_DATA_DIR`. CLI flags take precedence over environment variables, then system defaults. Unpinned follow-ups keep the original workspace binding.
  - **Project inheritance** — After selecting its target service, `start` inherits `project` from a pointer matching that exact `port` and `data_dir` (explicit `--project` takes precedence). `--parent-task` is never inherited.
  - **Task precedence** — Follow-up CLI reporting commands resolve task IDs as explicit `--task` > `SITREPD_TASK` > matching-service pointer. Explicit `--task` takes precedence, and an invalid `SITREPD_TASK` errors only when that variable is actually used. `start` always ignores `SITREPD_TASK`.
  - **Pinning & CLI-only scope** — Pin follow-up or parallel CLI reports with `--task=<id>` or a per-session `SITREPD_TASK=<id>`. When a follow-up report is pinned with `--task` or `SITREPD_TASK`, it never inherits `port`, `data_dir`, `actor`, or stage from the pointer. `SITREPD_TASK` applies to CLI only (MCP always passes `task_id` in JSON). Starting a follow-up task does not require clearing `SITREPD_TASK` first, though subsequent reports and `resume` still need an updated `SITREPD_TASK` or an explicit `--task` or positional ID if an old value remains set.
  - **Sub-agent requirement** — CLI commands with `--subagent` require an explicit `--task` or `SITREPD_TASK` and never infer a task ID from the shared pointer.
- **Handover briefing (`resume`) & command templates**
  - **Read-only target & service isolation** — `sitrepd resume` (alias `brief`) never creates a task. It resolves explicit positional `task_id` > `SITREPD_TASK` > matching-service pointer, then falls back to the sole `running`/`waiting` task or lists candidates. Pinned lookups (positional `task_id` or `SITREPD_TASK`) select their service independently without reading `port` or `data_dir` from the pointer. Explicit positional `task_id` takes precedence (an invalid `SITREPD_TASK` errors only when used) and never prompts a follow-up.
  - **`sitrepd resume` (default)** — Keeps the original stage briefing with `project`, `parent_task`, main-trunk `actor`, grouped adopted outcomes (excluding unadopted sub-agent progress), and `dropped` paths with `actor`/`seq`. Keeps full `detail` for the 5 latest milestones, caps older details at 240 characters plus `…`, and shows a notice above 30 events.
  - **`sitrepd resume --compact` (recommended for cross-agent handoff)** — Recommended read-only entry for cross-agent handoff, multi-turn work, project instructions, and the bundled skill. Outputs one-line stage summaries, the globally latest 5 adopted `progress`/`decision`/`resolve`/`finish` milestones, up to 8 latest failed paths (`detail` capped at 160 characters), open problems and pending ask (`detail` capped at 300 characters), active sub-agents, main-trunk `next`, and one copy-ready command block.
  - **`sitrepd resume --recent N`** — Sets how many recent adopted milestones compact mode returns (`1–20`, default `5`). Using `--recent` alone implies `--compact`, and both flags are mutually exclusive with `--full`.
  - **`sitrepd resume --full`** — Expands all adopted stage details and every failed path without truncating older details. Use `get_task` to inspect raw events or parent nodes.
  - **`--json` (default & `--full`)** — Adds `recent` (latest 5 non-`start` full summaries), `active_subagents` (open branches excluding `adopted`/`dropped` and sub-agent `resolve` omitting `outcome`, which defaults to `adopted`), `handoff_command`, `ended`, `follow_up_hint`, and `notice` (above 30 events in default mode).
  - **`--compact --json`** — Adds `mode` (`"compact"`), `stage_summary` (one row per stage counting progress, resolved items, and latest conclusion), `recent` (latest 5 or `N` adopted milestones with `actor`, full `detail`, `evidence`, and `files`), `omitted_adopted`, and `omitted_dropped`, plus bounded failed paths, open problems, pending ask, `active_subagents`, and `follow_up_hint`.
  - **`follow_up_hint` JSON object** — Shape `{ parent_task, project, command, untrack_command }` (`project` is `null` for Standalone), populated only when implicitly selecting a workspace-bound ended task and `null` otherwise.
  - **Single command block** — For a single task, `--compact` outputs one copy-ready command block. It prints `progress` while `running`, `answer --ref` while `waiting` (after a real reply), `follow_up_hint.command` (`start --parent-task`, preserving project, service, and workspace) when a bound task has ended and new work begins, or read-only `sitrepd resume --full` when explicitly querying an ended task.
  - **`--prompt` & script mode** — Follow-up write commands pin `--task` and include `--prompt` to read your own `actor`, real content (progress, reply, or new goal), and next step line by line from stdin, refusing blank or incomplete input. Scripts can omit `--prompt` and supply text, `--actor`, and `--next` directly while keeping the remaining CLI-provided flags.
  - **Service pinning & `-b64` flags** — Commands generated by `--compact` pin `--port` and `--data-dir` and preserve explicit `--workspace`. When paths or project names contain shell special characters, they use `-b64` encoded parameters that should be kept verbatim. Non-compact templates include non-default `--port` / `--data-dir` and explicit cross-workspace `--workspace`, replacing unsafe paths or special-character project names with placeholders while keeping raw `project` in JSON (`follow_up_hint.project`).
- **Event flags & sub-agent rules**
  - **Supported flags** — Reporting commands accept `--parent`, `--subagent`, `--outcome adopted|dropped`, `--detail`, `--files a,b`, `--event-id`, `--base-version`, `--task`, `--actor`, and `--subtopic` within v1 event-type rules.
  - **Sub-agent scope** — `subagent` is allowed only on `progress`, `problem`, `decision`, and `resolve`. Passing `subagent` on `ask`, `answer`, or `finish` returns `403 SUBAGENT_FORBIDDEN` consistently across HTTP, CLI, and MCP without changing task state or version (a declared-field constraint, not identity authentication).
  - **Main-trunk isolation** — Only the main agent manages `ask`/`answer` and `finish`. Sub-agent branches report findings for main-agent rollup. Sub-agent events do not change main-trunk `actor`, `next`, or `subtopic`, but still advance `version`, `last_event`/`updated_at`, and problem state (unresolved branch problems still block `done`), updating optional snapshot `subagent_states` keyed by branch name (`event_id`, `seq`, `actor`, `text`, `next`, optional `outcome`, `updated_at`). A sub-agent `resolve` omitting `outcome` defaults to `adopted` and does not reappear as an active branch.
- **Automatic versioning & explicit `--event-id` retries** — By default, the CLI generates unique event IDs, tracks the current version, and performs bounded retries on `VERSION_CONFLICT`. Passing an explicit `--base-version` pins that version and disables automatic version swapping. For a non-`start` retry with an explicit `--event-id`, omitting `--actor`, `--subtopic`, or `--base-version` reuses the original event's values, while explicit changes still return `409 EVENT_ID_CONFLICT`.

**CLI Project Tree Example (Isolated Run)** — Run this POSIX `sh` snippet in a fresh temporary directory to build a two-task project tree, inspect `resume`, and leave your main workspace and data directory untouched. The second `start` links to `csv-fix` via `--parent-task` and inherits `project` from the matching workspace pointer.

```sh
tmp=$(mktemp -d) || exit 1
mkdir "$tmp/ws" || exit 1
run_cli() {
  sitrepd "$@" --workspace "$tmp/ws" --data-dir "$tmp/data" --port 4318
}
run_cli start "Fix CSV quoting" --task csv-fix --project "CSV Import" --next "Run parser tests" --subtopic "Triage"
run_cli problem "Quoted commas split fields" --next "Try RFC 4180 parser" --event-id p1
run_cli resolve "Switched to RFC 4180 parser" --ref p1 --evidence "12/12 tests pass" \
  --next "Run final check" --detail "Handled escaped quotes" --files src/csv.ts,test/csv.test.ts
run_cli resume --compact
run_cli finish "CSV quoting fixed" --result done --evidence "12/12 tests pass"
run_cli start "Verify CSV export" --task csv-verify --parent-task csv-fix --next "Run round-trip checks" --subtopic "Checks"
run_cli finish "Round-trip checks pass" --result done --evidence "20/20 export checks pass"
sitrepd down --data-dir "$tmp/data" --port 4318
printf '%s\n' "$tmp"
```

## Upgrading & Restarting the Daemon

Version 0.3.0 reuses the v0.2.0 SQLite database at `~/.local/share/sitrepd/sitrepd.sqlite`, `write.token` and existing `.sitrepd/current.json` bindings in place. The schema stays at `PRAGMA user_version = 1`. Keep a [cold backup](#cold-backup--restore) before upgrading. Stop a foreground service in its terminal. If Windows locks the old executable, run the old `sitrepd down` before replacing it.

Install the new binary and update any MCP host that used a Node entry point to [run the native adapter](docs/hosts.md). For a managed daemon use the same `--port` and `--data-dir` as before if customized.

```sh
sitrepd restart
sitrepd status
sitrepd install-skill --all
```

Run `sitrepd init` in each tracked repository to refresh the instruction block. Restart the host session and refresh the browser to load the new adapter and UI.

- **`sitrepd restart`** — Starts the managed daemon directly when offline. When online, verifies managed daemon identity first and restarts only that managed service. It never stops a foreground `serve` instance and supports `--port`, `--data-dir`, `--stale-seconds`, and `--open` or `--no-open`.
- **Health version & build checks** — `GET /api/health` includes both `version` and `build` (a 12-character lowercase hex SHA-256 fingerprint embedded at compile time from the Rust sources, build inputs and Web assets) while staying compatible with older services that omit either field. `sitrepd up` and `sitrepd status` display both values and prompt you to run `sitrepd restart` with the same port and data directory if either is missing or mismatches.

## Host Integration & Agent Workflow (Claude Code & Codex)

Follow the [Host Integration Guide](docs/hosts.md) to configure [Claude Code](examples/claude/.mcp.json) or [Codex CLI](examples/codex/.codex/config.toml), sync [`skills/agent-report/SKILL.md`](skills/agent-report/SKILL.md) with `sitrepd install-skill` (defaults to `--all` for global `~/.claude/skills/agent-report/SKILL.md` and `~/.agents/skills/agent-report/SKILL.md`, or `--project <dir>` for a project directory), and initialize fenced project instructions with `sitrepd init`. `install-skill` installs only the Skill, and `init` does not create a workspace pointer or start tracking.

### Continuous Tracking & Cross-Agent Handoff

> [!NOTE]
> `sitrepd init` writes or updates a short fenced instruction block inside `AGENTS.md` and `CLAUDE.md` in the current target project, delimited by `<!-- sitrepd:begin -->` and `<!-- sitrepd:end -->`. Projects with an existing fence must re-run `sitrepd init` to update it. Run `sitrepd init --dry-run` first to preview target paths and content without writing to disk, pass `--agents` or `--claude` to update only one file, or copy the rules manually from [`examples/project-instructions.md`](examples/project-instructions.md).

- **Why `init` + pointer** — `SKILL.md` is loaded on demand, so multi-turn work or host switches can easily drop reporting. Codex and Claude Code automatically read `AGENTS.md` and `CLAUDE.md`. The fence only triggers tracking when `.sitrepd/current.json` exists, directs agents to run `sitrepd resume --compact` and follow the single CLI command to continue or open a linked follow-up, and restricts `finish` to explicit user closure or starting a new major phase. This does not depend on UI hooks, log scanning, or models. Without a pointer and without an explicit user request, agents must not start tracking.
- **How `sitrepd init` writes files** — `sitrepd init [--workspace <dir>] [--agents] [--claude] [--dry-run]` searches upward from `--workspace <dir>` (or the current directory) for the nearest Git root, falling back to the selected directory if none exists. By default it creates, appends to, or updates in place the `<!-- sitrepd:begin -->` … `<!-- sitrepd:end -->` block in both `AGENTS.md` and `CLAUDE.md`, skips files already up to date, and preserves all other content. Re-run `sitrepd init` whenever you upgrade an existing fence. Because these are regular project files, you decide whether to commit them to Git.
- **Resume & cross-agent handoff**
  - **Start every bound session with `--compact`** — When `.sitrepd/current.json` exists, run `sitrepd resume --compact` (alias `brief`) first and follow the single CLI command it prints. Use `sitrepd resume --full` when you need full adopted stage details and all failed paths, and `get_task` when inspecting raw events (see [Unified Sitrepd CLI](#unified-sitrepd-cli) for modes, `--json`, and `--prompt` details).
  - **Continue the same `running` task across hosts** — Codex, Claude Code, and other CLI/MCP-capable agents share the same local service and workspace pointer. Keep reporting to the same task with your own `--actor` (such as `codex` or `claude-code`), keeping the task `running` across iterations.
  - **Parallel tasks & sub-agent branches** — Start parallel tasks with `sitrepd start --no-bind --task <new-id>` and pin CLI reports with `--task=<id>` or a per-session `SITREPD_TASK=<id>`. Sub-agent CLI commands (`--subagent`) must pass `--task` or `SITREPD_TASK` and may only submit `progress`, `problem`, `decision`, or `resolve` (`ask`/`answer`/`finish` return `403 SUBAGENT_FORBIDDEN`), leaving main-trunk state intact for main-agent rollup.
  - **CLI vs. MCP** — Both main agents and sub-agents can use CLI or MCP (`report_event` and `get_task`). Over MCP, pass `task_id` and `actor` explicitly. Unlike CLI `resume`, MCP `get_task` returns raw snapshot fields (including optional `subagent_states`) and full raw `events` without pointer resolution, handover hints, or command templates.
- **`waiting`, ended follow-up & stopping**
  - **When `waiting`** — Only the main agent waits for a real reply in the original host session and records it with the `answer --ref` command from `sitrepd resume --compact`. Never fabricate a reply or submit `progress` directly.
  - **When bound task ended (`done` / `failed` / `cancelled`)** — When substantial new work starts, run the linked `start --parent-task` command printed by `sitrepd resume --compact` (via `follow_up_hint.command`), which preserves project, service, and workspace. `start` ignores any old `SITREPD_TASK`, so follow the CLI reminder to update `SITREPD_TASK` or pin `--task` on later commands. Explicitly querying an ended task by positional `task_id` is read-only and prints only `--full`.
  - **Close only on explicit request & stop anytime** — Submit `finish` on the main agent only when the user explicitly confirms closure, acceptance wrap-up, or starting the next independent major phase (`done` requires `--evidence` and zero unresolved problems). Run `sitrepd untrack` anytime (with `--workspace`, `--port`, or `--data-dir` for non-default bindings) to clear only `.sitrepd/current.json` without changing project rules, task status, or history.

Run each stage separately as needed so Stage 4 does not immediately clear the workspace binding.

1. **One-time setup** — Install the Skill and initialize fenced project instructions.

```sh
sitrepd install-skill
sitrepd init --dry-run
sitrepd init
```

2. **Start tracking a long task** — Create a task and bind `.sitrepd/current.json`.

```sh
sitrepd start "Refactor billing webhook retries" --project "Billing" --next "Audit retry idempotency" --open
```

3. **Resume and hand off the same `running` task across agents**

```sh
# New session in Codex or Claude Code — read the compact briefing first
sitrepd resume --compact
# Optional — expand all adopted stages and failed paths
sitrepd resume --full

# Continue the same running task from Codex, then from Claude Code
sitrepd progress "Added idempotency keys" --actor "codex" --detail "Unit tests 18/18 passed for duplicate deliveries." --next "Run staging replay check"
sitrepd progress "Staging replay verified" --actor "claude-code" --detail "Replayed 50 webhook events with zero duplicate charges." --next "Wait for user review"

# Optional — report from a sub-agent branch via CLI (pass explicit --task or CLI-only SITREPD_TASK)
sitrepd progress "Replay load check passed" --task "<task_id>" --parent "<dispatch_event_id>" --subagent "qa-replay" --actor "codex" --outcome adopted --detail "500 parallel webhook deliveries produced zero duplicate charges." --next "Return result to main agent"

# Optional — start a parallel task without overwriting the main workspace binding
sitrepd start "Audit invoice PDF layout" --task "invoice-pdf" --no-bind --project "Billing" --actor "claude-code" --next "Check table pagination"
sitrepd progress "Fixed page-break overlap" --task "invoice-pdf" --actor "claude-code" --next "Re-render sample PDFs"
```

Run the linked follow-up command printed by `sitrepd resume --compact` only after the bound task has ended (`done`, `failed`, or `cancelled`) and substantial new work begins. Replace `"<previous_task_id>"` with the actual previous task ID, and keep it separate from the `running` commands above. `start` ignores any old `SITREPD_TASK`, so follow the CLI reminder to update it or pin `--task` on later commands.

```sh
# Ended bound task only (done/failed/cancelled)
sitrepd start "Add dead-letter alert rules" --project "Billing" --parent-task "<previous_task_id>" --actor "claude-code" --next "Define alert thresholds"
```

4. **Stop auto-reporting anytime** — Clear only `.sitrepd/current.json` while keeping the task and history intact.

```sh
sitrepd untrack
```

**Five Mandatory Reporting Checkpoints** — Keep reports concise and anchored on five concrete moments instead of narrating individual file reads or tool calls.

1. **Kickoff (new task or linked follow-up)** — Submit `start` once per tracked task (or via `--parent-task` when substantial new work follows an ended bound task), never opening a new task on every turn.
2. **After Tests, Benchmarks, Stage Deliveries, or Commits** — Submit `progress` with verifiable `--detail` results and `--next` while keeping the task `running`; never claim pass without evidence.
3. **Blockers or Falsified Approaches** — Report `problem`, branch options via `parent_id`, mark dead ends with `outcome="dropped"`, and close fixes with `resolve`, `ref`, and re-test `evidence`.
4. **Sub-Agent Dispatch & Collection** — Tag parallel branch starts and outcomes with a shared `subagent` label (for CLI commands, always pass explicit `--task` or CLI-only `SITREPD_TASK`; MCP passes `task_id` in JSON). Branches may submit only `progress`, `problem`, `decision`, or `resolve` (`ask`/`answer`/`finish` belong strictly to the main agent and return `403 SUBAGENT_FORBIDDEN`), marking adopted or dropped results before main-trunk fan-in.
5. **Final Closure** — Submit `finish` on the main agent (`done` requiring `--evidence` and zero unresolved problems, `failed`, or `cancelled`) only when the user explicitly confirms closure, acceptance wrap-up, or starting the next independent major phase—never for a single reply or intermediate milestone.

Match the language of the user's current conversation (concise Chinese in Chinese conversations and concise English in English conversations). Keep `text` to a one-sentence canvas summary (10–25 Chinese characters or one short English conclusion sentence). For key milestones, problems, decisions, fixes, and final handoff, strongly prefer filling `detail` (up to 4,000 UTF-16 code units) with 2–4 sentences covering background, concrete changes, observed failures, or comparison data without exposing internal reasoning, raw logs, or private data. Use optional `files` (up to 20 non-whitespace self-reported paths, each up to 256 UTF-16 code units, pure text with zero disk probing) while staying within the 16 KiB event payload limit. Submit `ask` only when a human decision is genuinely required, and record `answer` with `ref` only after receiving a real reply in the original host session.

## Canvas Controls & Extensibility

| Surface | Interaction |
|---|---|
| **Project Task Map (L1)** | Click any task card to enter its **Execution Canvas** (L2). Click the eye button or right-click a card to preview its goal, parent task, stage and node counts, issue counts, next step, or evidence. |
| **Execution Canvas (L2)** | Drag blank space to pan, scroll wheel zooms around cursor, and two-finger pinch zooms on touchscreens (`22%–220%`). Double-click blank space to fit the full graph. |
| **Nodes & Node Inspector (L3)** | Click a node to inspect **Summary** (`text`), optional **Description** (`detail`), self-reported `files` (rendered as plain text), duration, and `next`, or copy verification `evidence`. Inside a branching node's comparison list, click an option or sub-agent title to jump to its start or click its result to jump to the endpoint. |
| **Deep Links & Standalone Window** | Use `/?project=<name>` for a Project Task Map, `/?project=<name>&task=<id>` for a task canvas, or legacy `/?task=<id>` (`task` always takes precedence, and tasks without a project belong to **Standalone**). A local web manifest lets Chrome and Edge install the app as a standalone desktop window without promising offline caching. |
| **Keyboard** | With the **Node Inspector** open, press `←` / `→` to step sequentially by report sequence and `↑` / `↓` to jump across adjacent parallel lanes. Press `Esc` once to close popovers, drawer, or the Node Inspector, press `Esc` again to fit the full graph, and press `Esc` a third time to return to the Project Task Map. |
| **Top-Left HUD** | Click the menu button or press `Ctrl+B` / `⌘B` to toggle the **Projects & tasks** drawer (expand or collapse by project, click a project title for its task map, click a task row directly for its canvas, with legacy and ungrouped tasks under **Standalone**). In L2, click the project breadcrumb to return to the Project Task Map. Click the title for overview details, and click the unread badge (`+N new ✓`) to mark rendered nodes read. |
| **Top-Right HUD** | Click `EN / 中` to switch UI language (follows browser language on first open, persists in `sitrepd:lang`, never translates agent text). In L2, open **Problems** or **Decisions** and click any row to locate its node. Click the gear icon to reorder or toggle modules or enable **Q&A**. Light/dark theme follows the OS by default and remembers manual toggles per browser. |
| **Bottom-Left HUD** | Click Sitrepd to open the built-in shortcut guide. |
| **Bottom-Right HUD** | Navigate overflowing stage rails with the mouse wheel, horizontal drag, or left and right arrows, and click a stage to frame it. Toggle **Focus** to highlight troubleshooting & decisions. Click the zoom percentage to reset to `100%`, click **Fit** to reframe everything, or click the rightmost arrow to collapse camera controls. |
| **Minimap** | Click to jump or drag the viewport box to pan. Toggle with the map button (collapsed by default below `640 px` viewport width). |

- **Stages & Durations** — Stage frames group consecutive main-trunk phases by `subtopic` (falling back to legacy `session` or the default stage). Each stage header shows only the stage name and time range, with a compact SVG dashed outline wrapping its nodes tightly. Branch nodes and parentless `subagent` events stay inside their current main-trunk stage frame while preserving their own original `subtopic` without splitting the frame, and non-overlapping branches reuse horizontal lanes. Timestamps show server receipt time in the browser's timezone (adding the year when spanning calendar years, down to seconds in the Node Inspector). `⏱` measures elapsed time from a `problem` or dispatch node to its `resolve` or latest branch event (fast replays typically show `<1s`).
- **Read Cursors & Live Polling** — Marking read commits only the version currently rendered on screen, so in-flight arrivals remain unread. Cursors are scoped per origin, `task_id`, and `started_at` (automatically reconciling if an older backup is restored). Inspecting nodes, switching tasks, or refreshing never advances the read cursor. The UI polls `/api/tasks` every ~2 seconds, fetches incremental events via `after_seq`, keeps the last rendered graph visible while reconnecting after disconnects, and displays a silence banner when a `running` or `waiting` task exceeds `--stale-seconds` without mutating the last self-reported status.
- **Adding a read-only module** — Follow [`web/decisions.ts`](web/decisions.ts), register the module in [`web/registry.ts`](web/registry.ts) with its default visibility, and render user content with text nodes. Add its filename without the extension to `scripts!` in [`rust/src/assets.rs`](rust/src/assets.rs). Run `npm run build:rust`, replace the executable, restart the service and refresh the browser. Hiding a module leaves its history intact.

## Protocol, Security & Persistence

### Protocol v1 & Bounded Retries

See [Agent Self-Report Protocol v1](docs/protocol.md) for schemas, strict allow-lists (including optional `project`, `parent_task`, `detail`, and `files` within the 16 KiB limit), state-machine rules, error codes (such as `403 SUBAGENT_FORBIDDEN` and `409 INVALID_PARENT_TASK`), and HTTP mappings (`GET /api/health`, `GET /api/tasks`, `GET /api/tasks/{task_id}`, `POST /api/events`, and managed-only `POST /api/shutdown`). Both MCP tools return serialized JSON in `content` and structured JSON in `structuredContent`, while adapter `stdout` carries MCP protocol frames exclusively.

- **`report_event`** — Append-only with caller-generated IDs. Main-trunk `actor` records the most recent main-trunk reporter (not identity authentication), while `subagent` enforces declared-field rules (not identity authentication): it is allowed only on `progress`, `problem`, `decision`, and `resolve` (rejecting `ask`, `answer`, and `finish` with `403 SUBAGENT_FORBIDDEN` without changing state or version) and leaves main-trunk `actor`, `next`, and `subtopic` untouched while still advancing `version`, `last_event`/`updated_at`, and problem status (unresolved problems still block `done`). Inside a transaction, `(task_id, event_id)` is checked before version and state rules, so identical retries are safely idempotent.
- **`get_task`** — Returns raw task snapshot (including optional `subagent_states` keyed by branch name with `event_id`, `seq`, `actor`, `text`, `next`, optional `outcome`, and `updated_at`), raw `version`, and raw `events` (filtered by optional `after_seq`). Unlike CLI `sitrepd resume` (including `--compact` and `--full`, which summarize stages rather than returning raw event arrays), `get_task` returns the full raw events without CLI pointer resolution, handover hints, or command templates, so still use `get_task` to inspect raw events or parent nodes when verifying `INVALID_PARENT_ID`. Always read before writing after a `VERSION_CONFLICT` instead of blindly overwriting.
- **Retry Policy** — On unconfirmed deliveries (timeout, disconnect, dropped receipt), the stdio adapter performs up to **3 attempts** (`2 s` HTTP timeout per attempt, `150 ms` and `450 ms` backoff). If delivery still cannot be confirmed, it returns `DELIVERY_UNCONFIRMED`. Resend with the exact original `event_id` and payload once the service recovers. Deterministic `4xx` rejections surface immediately.

### Security & Trust Boundary

On first start, Sitrepd initializes the data directory, `write.token` (32 random hex-encoded bytes), and `sitrepd.sqlite` (plus `daemon.json` and `daemon.log` when managed via `up`). On Linux, new directories are created with mode `0700` and new tokens with `0600` (keep pre-existing directories restricted to your user, while Windows relies on directory ACLs). CLI commands and MCP adapters read `write.token` from disk on every write and send it in `Authorization: Bearer <token>`. Never embed the token in configs, CLI flags, URLs, logs, events, or Git. Rotate the token by stopping the service, removing `write.token`, and restarting.

The browser UI is strictly read-only. The HTTP service validates `Host`, `Origin`, `Sec-Fetch-Site`, and the Bearer token, loads zero external assets (strict `Content-Security-Policy`), and renders every report field as plain text. Any other local process on the same host able to reach the loopback port can read task reports, so Sitrepd is designed for trusted single-user development machines. Write authentication does not verify report truthfulness or human identity, so never submit secrets, personal data, or sensitive paths.

### SQLite WAL Storage & Upgrades

SQLite runs in `WAL` journal mode with `synchronous = FULL`. Every write executes inside a single `BEGIN IMMEDIATE` transaction (1-second `busy_timeout`) that checks idempotency and version, appends the event, and updates the task snapshot atomically before returning a receipt. Only **one** foreground or managed HTTP service is allowed per data directory at a time—Sitrepd enforces this via a SQLite exclusive lock on local disk (do not share a data directory across hosts on network storage), and the service must be shut down cleanly before taking a cold backup. History is retained until manually archived, and opening a task loads its full event history (suited for concise milestone briefings).

Schema versioning uses `PRAGMA user_version` (currently `1`, where empty databases initialize to `1` and unknown versions refuse to start). Updates that remain on `PRAGMA user_version = 1` need no manual migration and can follow [Upgrading & Restarting the Daemon](#upgrading--restarting-the-daemon). Before a major upgrade or future schema change, stop the service, back up the database files, verify the new build against a **copy** of your data directory, and roll back using the previous build and pre-upgrade backup if incompatible.

### Cold Backup & Restore

Stop incoming writes, shut down Sitrepd cleanly (`sitrepd down` for a managed daemon or `Ctrl+C` in foreground mode), and verify the process has exited. If it crashed earlier, start once against the same directory and shut down cleanly first. Always copy the database together with any companion `-wal` and `-shm` files rather than copying only the main file while live. See the [SQLite WAL documentation](https://www.sqlite.org/wal.html#the_wal_file).

```sh
# Linux — adjust `data` to your actual data directory.
# Both backup and restore use fresh private directories (mode 0700).
umask 077
data="$HOME/.local/share/sitrepd"
backup=$(mktemp -d "$HOME/sitrepd-backup.XXXXXX")
cp -p "$data"/sitrepd.sqlite* "$backup/"
restored=$(mktemp -d "$HOME/sitrepd-restore.XXXXXX")
cp -p "$backup"/sitrepd.sqlite* "$restored/"
sitrepd serve --data-dir "$restored" --port 4318
```

Starting against a restored directory generates a fresh `write.token`. Verify task versions, latest events, and history on the restore port before pointing host adapters or workspace pointers at the restored directory and port. Read cursors, UI language (`sitrepd:lang`), and module preferences live in browser storage.

## Automated Verification

```sh
npm test
npm run test:browser
```

The browser suite uses Playwright's Chromium by default, falling back to a local Chrome installation if Playwright Chromium is absent. If neither is installed, run `npx playwright install chromium` (or force Chrome via `SITREPD_BROWSER=chrome`).

Both commands build the Rust binary with the compiled Web assets. The suites run against isolated temporary databases on random loopback ports. The Node SDK is a test client only. See [Verification Record](docs/verification.md) for the recorded test pass and scope boundaries, and [Host Verification Scope](docs/hosts.md#development-verification-scope) for host CLI configuration checks. Automated client integration proves the protocol path, while autonomous model reporting, real human replies, and 30-second human readability require separate live evaluation.
