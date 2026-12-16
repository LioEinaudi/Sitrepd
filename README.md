<div align="center">

# sitrepd

**A local-only, self-reported task canvas for long-running Claude Code & Codex agents.**

[![Node.js >=22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/download/release/v22.19.0/docs/api/sqlite.html)
[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![MCP stdio](https://img.shields.io/badge/MCP-stdio-0F172A?style=flat-square)](docs/protocol.md)
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20built--in-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://www.sqlite.org/wal.html#the_wal_file)
![Local-Only · Zero Telemetry](https://img.shields.io/badge/local--only-zero%20telemetry-2563EB?style=flat-square)

**English** | [简体中文](docs/zh/README.md)

[Light Canvas](docs/dashboard.png) · [Dark Canvas](docs/dashboard-dark.png) · [Host Setup & Skill](docs/hosts.md) · [Event Protocol](docs/protocol.md) · [Step-by-Step Demo](demo/README.md) · [Verification](docs/verification.md)

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/dashboard.png">
  <img alt="sitrepd full-screen task canvas (Chinese UI) showing the 15-node Help Center Migration demo across 3 sub-topic frames, dropped dead-end branches, and multi-subagent fan-in merges" src="docs/dashboard.png" width="100%">
</picture>

<p align="center">
  <em>Light and dark screenshots of the <code>docs-move</code> demo (captured in the Chinese UI). Click <code>#3</code> or <code>#8</code> to inspect troubleshooting and parallel branches, or use the top-right <code>EN / 中</code> toggle to switch the UI language while the sample content remains in Chinese.</em>
</p>

---

## Why `sitrepd`?

Long-running coding agents explore dead ends, retry fixes, and fan out parallel sub-agents, turning linear terminal logs into walls of noise. `sitrepd` turns those milestones into a readable, zoomable graph without spying on your session.

- **Strictly Self-Reported (Zero Scraping)** — `sitrepd` stores only structured events explicitly submitted by an agent via CLI or MCP. It never reads chat transcripts, terminals, or tool logs, never scans Git working trees or OS processes to infer progress (accessing only the local workspace binding `.sitrepd/current.json`, local Git exclude metadata, and its own managed daemon PID), never probes disk paths listed in reports, and never invokes an LLM, installs hooks, or executes references.
- **Series-Parallel DAG Canvas** — Dashed sub-topic frames (`subtopic`) group consecutive main-trunk phases only. Branch nodes stay inside their main-trunk node's frame while keeping their own original sub-topic. Non-overlapping branches reuse horizontal lanes, and frame height tightens to fit content.
- **Dead-Ends, Fan-In Merges & Rich Detail Cards** — Decisions connect directly to their execution outcomes. `dropped` paths terminate cleanly on the spot, while `adopted` paths and `resolve` fixes merge into the next milestone. Click any node to inspect its **Summary** (`text`), optional **Description** (`detail`), self-reported `files`, branch duration (`⏱`), and verification evidence.
- **Local-First, Read-Only & Installable Web UI** — Listens strictly on `127.0.0.1`, enforces Host/Origin/CSP/token guards, renders every report field as plain text, supports `/?task=<id>` deep links and standalone Chrome/Edge app-window installation via a local web manifest (without promising offline caching), and persists atomically to Node's built-in SQLite (`node:sqlite` in WAL + `FULL` sync mode).

## Quick Demo

Requires **Node.js 22.19+** and **npm**. Built with TypeScript, the official `@modelcontextprotocol/sdk`, and [Node.js built-in SQLite](https://nodejs.org/download/release/v22.19.0/docs/api/sqlite.html) (Node 22 may print an experimental SQLite API warning). Once dependencies are installed, the demo needs no API keys, host CLIs, or external services.

```sh
npm ci
npm run demo
```

Wait until the terminal prints `已回放全部 15 条模拟简报` (all briefings replayed), then open [`http://127.0.0.1:4317/`](http://127.0.0.1:4317/) or jump directly to [`http://127.0.0.1:4317/?task=docs-move`](http://127.0.0.1:4317/?task=docs-move). **The default demo loads all 15 self-reported `docs-move` nodes across 3 sub-topic frames right away, with every node pairing a short summary (`text`) and a 2–3 sentence description (`detail`).** Each run compiles the project, creates an isolated temporary data directory, and replays the [Help Center Migration sample](demo/fusion.ndjson) over real MCP stdio. Initial unread count is `15`.

Follow this 3-step tour inside the canvas.

1. **Inspect troubleshooting options (`#3`)** — Click `#3` (`36 条旧链接失效`, 36 broken legacy links) to open the option comparison list. Matching by title (`#4 → #5`) misrouted 6 duplicate-title links and stopped as `dropped`. Rebuilding redirects by article ID (`#6 → #7`) fixed all 36 broken links and merged into `#8`.
2. **Inspect parallel sub-agent fan-in (`#8`)** — Click `#8` to compare three parallel QA tracks. Link Check (`#10`, 862 references verified) and Image Audit (`#12`, 518 images matched) both fan into the final release node `#15`. Fuzzy search expansion (`#14`) introduced 8 false positives and stopped as `dropped`.
3. **Collapse & expand branches** — Click the branch toggle pill on `#3` (`2 options` / `2 个方案`) or `#8` (`3 lanes` / `3 条路径`) to fold branches back into a straight trunk (`#3 → #8`, `#8 → #15`), then expand again to trace where each option leads.

If port `4317` is in use, run `npm run demo -- --port 4318`. Existing browser tabs continue polling, so hard-refresh (`Ctrl+F5`) and confirm the startup URL. Pressing `Ctrl+C` stops the server while keeping the temporary directory intact. To step through incremental replay, silence warnings, and disconnect recovery, see [Step-by-Step Demo](demo/README.md).

## Daily Usage, Managed Daemon & SSH Tunneling

Build once with `npm ci` and `npm run build` to produce `dist/src/cli.js` (also exposed as the `sitrepd` bin when installed on `PATH`). You can manage the background local service silently on demand or run it in the foreground.

```sh
npm ci
npm run build
node dist/src/cli.js up --open
node dist/src/cli.js status
node dist/src/cli.js down
```

- **`sitrepd up [--port 4317] [--data-dir <path>] [--stale-seconds 1800] [--open|--no-open]`** — Starts the local service silently on demand or reuses an existing matching instance without opening a browser by default. Records runtime metadata in `daemon.json` and logs in `daemon.log`. Serves `GET /api/health` with `ok`, `pid`, `port`, `data_dir`, `instance`, `started_at`, and `version` (compatible with older responses omitting `version`). If `up` detects a different or missing `version`, it prompts you to run `sitrepd restart`.
- **`sitrepd restart [--port 4317] [--data-dir <path>] [--stale-seconds 1800] [--open|--no-open]`** — Starts the managed daemon directly when offline. When online, verifies managed instance identity before restarting only that managed daemon. Never stops a foreground `serve` instance.
- **`sitrepd status`** — Displays online daemon info, the active workspace task (when bound), and recent tasks. Prompts you to run `sitrepd restart` when `/api/health` reports a different or missing `version`.
- **`sitrepd down`** — Verifies managed instance identity via `daemon.json` and `/api/health` before stopping only the managed `sitrepd` process.
- **Foreground modes** — `npm run dev`, `npm start`, `npm run demo`, `sitrepd serve` (add `--temp --demo --seed` for the 15-node demo), and `sitrepd replay` remain supported.

The server binds exclusively to `127.0.0.1`. Neither `up`, `restart`, nor `start` opens a browser window by default. Pass `--open` to attempt opening the canvas on a desktop host. Inside SSH or a headless session without a desktop, `sitrepd` never pops up a browser window and always prints the port-forwarding command below.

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
| `--demo` | — | Marks the canvas with a simulated-data badge (`模拟数据`). Use a separate demo directory for manual replays. |
| `--seed` | — | Valid only with `--temp --demo`, replaying all 15 sample events automatically on startup. |
| `--auto-start` (`dist/src/cli.js mcp`) | `SITREPD_AUTO_START` | Disabled by default. Pass `--auto-start` to `sitrepd mcp` / `node dist/src/cli.js mcp`, or set `SITREPD_AUTO_START=1` when launching `dist/src/mcp.js` directly, to bootstrap the local service only if `report_event` hits connection refused. |

### Unified `sitrepd` CLI

All CLI reporting commands and MCP adapters communicate uniformly with the single local HTTP service using `write.token`. Direct invocation of `dist/src/main.js`, `dist/src/mcp.js`, and `dist/src/replay.js` remains supported.

| Command | Purpose |
|---|---|
| `sitrepd up` / `restart` / `down` / `status` | Start or reuse the managed daemon, restart a verified managed daemon (or start when offline), inspect status and version notices, or stop only the managed instance. |
| `sitrepd install-skill [--all\|--claude\|--codex] [--project <dir>]` | Sync the bundled `agent-report` `SKILL.md` for Claude Code and Codex globally (default `--all`) or into a project directory without modifying other Skills or host configs. |
| `sitrepd start <text> --next <step> [--task <id>] [--actor <name>] [--subtopic <name>] [--open]` | Start the service on demand, create a new task by default when `--task` is omitted, bind `.sitrepd/current.json`, and append `/.sitrepd/` to local `.git/info/exclude` (requiring `git` to verify it is ignored). |
| `sitrepd use <task_id>` | Bind the workspace pointer `.sitrepd/current.json` to an existing task. |
| `sitrepd resume [task_id] [--json]` (alias `brief`) | Print a structured handover briefing (`base_version`, grouped adopted stage outcomes, falsified paths, open problems, pending ask, and `next`, omitting undecided branches). Resolves explicit `task_id`, then a matching pointer, then the sole `running`/`waiting` task, and otherwise lists candidates. |
| `sitrepd progress\|problem\|decision\|ask <text> --next <step>` | Submit milestone, failure, decision, or human-question events. |
| `sitrepd resolve <text> --ref <id> --evidence <proof> --next <step>` | Close an open `problem` with re-test evidence. |
| `sitrepd answer <text> --ref <id> --next <step>` | Record a real reply received in the original host session for the pending `ask`. |
| `sitrepd finish <text> [--result done\|failed\|cancelled]` | End the task (omits `--next`, requires `--evidence` when `result` is `done`). |
| `sitrepd serve` / `replay` / `mcp` | Run the foreground HTTP service (add `--temp --demo --seed` for the 15-node demo, or use `npm run demo`), replay NDJSON over MCP stdio, or start the stdio MCP adapter (`--auto-start` opt-in). |

**Workspace Pointer & Automatic Versioning**

- **Workspace binding** — `start` creates a new task by default when `--task` is omitted. Both `start` and `use` write `.sitrepd/current.json` (`task_id`, `port`, `data_dir`, `actor`, `subtopic`) under the Git root or `--workspace`, append `/.sitrepd/` to local `.git/info/exclude` without modifying `.gitignore`, and require `git` to verify it is ignored.
- **Service & task resolution** — `up`, `restart`, `down`, `start`, `mcp`, and `replay` never read `port` or `data_dir` from the pointer. Follow-up reporting commands accept `--workspace`, `--data-dir`, and `--port`, and read `task_id` from the pointer only when `--task` is omitted and the pointer matches the target service. `resume` checks explicit `task_id`, then a matching pointer, then the sole `running`/`waiting` task, and otherwise lists candidates.
- **Event flags** — Reporting commands support `--parent`, `--subagent`, `--outcome adopted|dropped`, `--detail`, `--files a,b`, `--event-id`, `--base-version`, `--task`, `--actor`, and `--subtopic` within v1 event-type rules.
- **Automatic versioning** — By default, the CLI generates unique event IDs, tracks the current version, and performs bounded retries on `VERSION_CONFLICT`. Passing an explicit `--base-version` pins that version and disables automatic version swapping.

**Typical CLI Chain (Isolated Run)** — Run this POSIX `sh` example in a fresh temporary directory to try semantic reporting and `resume` handover without touching your main workspace or data directory. The last line prints the temporary directory path so you can inspect or handle it manually.

```sh
tmp=$(mktemp -d) || exit 1
mkdir "$tmp/ws" || exit 1
run_cli() {
  node dist/src/cli.js "$@" --workspace "$tmp/ws" --data-dir "$tmp/data" --port 4318
}
run_cli start "Fix CSV quoting" --next "Run parser tests" --subtopic "Triage"
run_cli problem "Quoted commas split fields" --next "Try RFC 4180 parser" --event-id p1
run_cli resolve "Switched to RFC 4180 parser" --ref p1 --evidence "12/12 tests pass" \
  --next "Run final check" --detail "Handled escaped quotes" --files src/csv.ts,test/csv.test.ts
run_cli resume
run_cli finish "CSV quoting fixed" --result done --evidence "12/12 tests pass"
node dist/src/cli.js down --data-dir "$tmp/data" --port 4318
printf '%s\n' "$tmp"
```

## Upgrading & Restarting the Daemon

The SQLite database and schema remain at `PRAGMA user_version = 1`. Existing data requires no manual migration.

```sh
git pull
npm ci && npm run build
sitrepd restart
sitrepd install-skill
```

After restarting, refresh your browser page to load the updated canvas UI. When running from the source directory without `sitrepd` on `PATH`, replace `sitrepd` with `node dist/src/cli.js` (running `node dist/src/cli.js restart` and `node dist/src/cli.js install-skill`).

- **`sitrepd restart`** — Starts the managed daemon directly when offline. When online, verifies managed daemon identity first and restarts only that managed service. It never stops a foreground `serve` instance and supports `--port`, `--data-dir`, `--stale-seconds`, and `--open` or `--no-open`.
- **Health version checks** — `GET /api/health` includes `version` while staying compatible with older responses that omit `version`. If `sitrepd up` or `sitrepd status` sees a different or missing `version`, it prompts you to run `sitrepd restart`.

## Host Integration & Agent Workflow (Claude Code & Codex)

Follow the [Host Integration Guide](docs/hosts.md) to configure [Claude Code](examples/claude/.mcp.json) or [Codex CLI](examples/codex/.codex/config.toml), sync [`skills/agent-report/SKILL.md`](skills/agent-report/SKILL.md) with `sitrepd install-skill` (defaults to `--all` for global `~/.claude/skills/agent-report/SKILL.md` and `~/.agents/skills/agent-report/SKILL.md`, or pass `--project <dir>` for project scope), and optionally merge [`examples/project-instructions.md`](examples/project-instructions.md) into `CLAUDE.md` or `AGENTS.md`. Installing the Skill alone does not guarantee that a model will report proactively on every run.

**Activation Rule** — Enable `sitrepd` reporting only when the user explicitly asks to track a long task with `sitrepd`, or when an active `.sitrepd/current.json` pointer already exists in the workspace.

**CLI or MCP for Main Agent & Sub-Agents** — Both the main agent and sub-agents can report via either `sitrepd` CLI commands or MCP (`report_event` and `get_task`). Prefer kicking off with `sitrepd start <goal> --next <step> --open`, and begin every handover or resumed session with `sitrepd resume` (grouped brief with `base_version`) or MCP `get_task` (raw `version` and `events`).

**Five Mandatory Reporting Checkpoints** — Keep reports concise and anchored on five concrete moments instead of narrating individual file reads or tool calls.

1. **Kickoff** — Submit `start` with the goal, acceptance criteria, and first step.
2. **After Tests or Benchmarks** — Report verifiable results and measurements, never claiming pass without evidence.
3. **Blockers or Falsified Approaches** — Report `problem`, branch options via `parent_id`, mark dead ends with `outcome="dropped"`, and close fixes with `resolve`, `ref`, and re-test `evidence`.
4. **Sub-Agent Dispatch & Collection** — Tag parallel branch starts and outcomes with a shared `subagent` label, marking adopted or dropped results before main-trunk fan-in.
5. **Final Handoff** — Submit `finish` with `done` (requiring `evidence`), `failed`, or `cancelled`.

Match the language of the user's current conversation (concise Chinese in Chinese conversations and concise English in English conversations). Keep `text` to a one-sentence canvas summary (10–25 Chinese characters or one short English conclusion sentence). For key milestones, problems, decisions, fixes, and final handoff, strongly prefer filling `detail` (up to 4,000 UTF-16 code units) with 2–4 sentences covering background, concrete changes, observed failures, or comparison data without exposing internal reasoning, raw logs, or private data. Use optional `files` (up to 20 non-whitespace self-reported paths, each up to 256 UTF-16 code units, pure text with zero disk probing) while staying within the 16 KiB event payload limit. Submit `ask` only when a human decision is genuinely required, and record `answer` with `ref` only after receiving a real reply in the original host session.

## Canvas Controls & Extensibility

| Surface | Interaction |
|---|---|
| **Canvas** | Drag blank space to pan, scroll wheel zooms around cursor, and two-finger pinch zooms on touchscreens (`22%–220%`). Double-click blank space to fit the full graph. |
| **Nodes & Detail Card** | Click to inspect **Summary** (`text`), optional **Description** (`detail`), self-reported `files` (rendered as plain text), duration, and `next`, or copy verification `evidence`. Inside a branching node's comparison list, click an option or sub-agent title to jump to its start or click its result to jump to the endpoint. |
| **Deep Links & Standalone Window** | Open `/?task=<id>` to jump directly to a task. A local web manifest lets Chrome and Edge install the canvas as a standalone desktop window without promising offline caching. |
| **Keyboard** | With the inspector open, press `←` / `→` to step sequentially by report sequence and `↑` / `↓` to jump across adjacent parallel lanes. Press `Esc` to close popovers or the inspector, and press `Esc` again to fit the full graph. |
| **Top-Left HUD** | Click the menu button or press `Ctrl+B` / `⌘B` to toggle the task drawer. Click the task title for full goal and last-report time, and click the unread badge (`+N new ✓` / `+N 新节点 ✓`) to mark rendered nodes read. |
| **Top-Right HUD** | Click `EN / 中` to switch UI language (follows browser language on first open, persists in `sitrepd:lang`, never translates agent text). Open **Problems** or **Decisions** and click any row to locate its node. Click the gear icon to reorder or toggle modules or enable **Q&A**. Light/dark theme follows the OS by default and remembers manual toggles per browser. |
| **Bottom-Left HUD** | Click `sitrepd` to open the built-in shortcut guide. |
| **Bottom-Right HUD** | Navigate overflowing sub-topic rails with the mouse wheel, horizontal drag, or left and right arrows, and click a phase to frame it. Toggle **Focus** to highlight troubleshooting & decisions. Click the zoom percentage to reset to `100%`, click **Fit** to reframe everything, or click the rightmost arrow to collapse camera controls. |
| **Minimap** | Click to jump or drag the viewport box to pan. Toggle with the map button (collapsed by default below `640 px` viewport width). |

- **Sub-Topics & Durations** — Sub-topic frames group consecutive main-trunk phases only (falling back to legacy `session` or the default topic). Branch nodes stay inside their main-trunk node's frame while preserving their own original `subtopic`. Non-overlapping branches reuse horizontal lanes, and frame height tightens to fit content. Timestamps show server receipt time in the browser's timezone (adding the year when spanning calendar years, down to seconds in the inspector). `⏱` measures elapsed time from a `problem` or dispatch node to its `resolve` or latest branch event (fast replays typically show `<1s`).
- **Read Cursors & Live Polling** — Marking read commits only the version currently rendered on screen, so in-flight arrivals remain unread. Cursors are scoped per origin, `task_id`, and `started_at` (automatically reconciling if an older backup is restored). Inspecting nodes, switching tasks, or refreshing never advances the read cursor. The canvas polls `/api/tasks` every ~2 seconds, fetches incremental events via `after_seq`, keeps the last rendered graph visible while reconnecting after disconnects, and displays a silence banner (`状态未知`) when a `running` or `waiting` task exceeds `--stale-seconds` without mutating the last self-reported status.
- **Adding a Custom Read-Only Module** — Follow [`web/decisions.ts`](web/decisions.ts) using `defineModule` (`id`, `title`, `icon`, `select`, `render`), register it in [`web/registry.ts`](web/registry.ts) with default `visible`, render report strings via text nodes only, then run `npm run build` and refresh. Hiding a module never deletes stored history.

## Protocol, Security & Persistence

### Protocol v1 & Bounded Retries

See [Agent Self-Report Protocol v1](docs/protocol.md) for schemas, strict allow-lists (including optional `detail` and `files` within the 16 KiB limit), state-machine rules, error codes, and HTTP mappings (`GET /api/health`, `GET /api/tasks`, `GET /api/tasks/{task_id}`, `POST /api/events`, and managed-only `POST /api/shutdown`). Both MCP tools return serialized JSON in `content` and structured JSON in `structuredContent`, while adapter `stdout` carries MCP protocol frames exclusively.

- **`report_event`** — Append-only with caller-generated IDs (`actor` and `subagent` are display-only). Inside a transaction, `(task_id, event_id)` is checked before version and state rules, so identical retries are safely idempotent.
- **`get_task`** — Returns current state, raw `version`, and raw `events` (filtered by optional `after_seq`, and unlike `sitrepd resume` it includes undecided branches, so always use `get_task` when verifying `INVALID_PARENT_ID`). Always read before writing after a `VERSION_CONFLICT` instead of blindly overwriting.
- **Retry Policy** — On unconfirmed deliveries (timeout, disconnect, dropped receipt), the stdio adapter performs up to **3 attempts** (`2 s` HTTP timeout per attempt, `150 ms` and `450 ms` backoff). If delivery still cannot be confirmed, it returns `DELIVERY_UNCONFIRMED` (`"未送达或未能确认回执"`). Resend with the exact original `event_id` and payload once the service recovers. Deterministic `4xx` rejections surface immediately.

### Security & Trust Boundary

On first start, `sitrepd` initializes the data directory, `write.token` (32 random hex-encoded bytes), and `sitrepd.sqlite` (plus `daemon.json` and `daemon.log` when managed via `up`). On Linux, new directories are created with mode `0700` and new tokens with `0600` (keep pre-existing directories restricted to your user, while Windows relies on directory ACLs). CLI commands and MCP adapters read `write.token` from disk on every write and send it in `Authorization: Bearer <token>`. Never embed the token in configs, CLI flags, URLs, logs, events, or Git. Rotate the token by stopping the service, removing `write.token`, and restarting.

The browser UI is strictly read-only. The HTTP service validates `Host`, `Origin`, `Sec-Fetch-Site`, and the Bearer token, loads zero external assets (strict `Content-Security-Policy`), and renders every report field as plain text. Any other local process on the same host able to reach the loopback port can read task reports, so `sitrepd` is designed for trusted single-user development machines. Write authentication does not verify report truthfulness or human identity, so never submit secrets, personal data, or sensitive paths.

### SQLite WAL Storage & Upgrades

SQLite runs in `WAL` journal mode with `synchronous = FULL`. Every write executes inside a single `BEGIN IMMEDIATE` transaction (1-second `busy_timeout`) that checks idempotency and version, appends the event, and updates the task snapshot atomically before returning a receipt. Only **one** foreground or managed HTTP service is allowed per data directory at a time—`sitrepd` enforces this via a SQLite exclusive lock on local disk (do not share a data directory across hosts on network storage), and the service must be shut down cleanly before taking a cold backup. History is retained until manually archived, and opening a task loads its full event history (suited for concise milestone briefings).

Schema versioning uses `PRAGMA user_version` (currently `1`, where empty databases initialize to `1` and unknown versions refuse to start). Updates that remain on `PRAGMA user_version = 1` need no manual migration and can follow [Upgrading & Restarting the Daemon](#upgrading--restarting-the-daemon). Before a major upgrade or future schema change, stop the service, back up the database files, verify the new build against a **copy** of your data directory, and roll back using the previous build and pre-upgrade backup if incompatible.

### Cold Backup & Restore

Stop incoming writes, shut down `sitrepd` cleanly (`sitrepd down` for a managed daemon or `Ctrl+C` in foreground mode), and verify the process has exited. If it crashed earlier, start once against the same directory and shut down cleanly first. Always copy the database together with any companion `-wal` and `-shm` files rather than copying only the main file while live. See the [SQLite WAL documentation](https://www.sqlite.org/wal.html#the_wal_file).

```sh
# Linux — adjust `data` to your actual data directory.
# Both backup and restore use fresh private directories (mode 0700).
umask 077
data="$HOME/.local/share/sitrepd"
backup=$(mktemp -d "$HOME/sitrepd-backup.XXXXXX")
cp -p "$data"/sitrepd.sqlite* "$backup/"
restored=$(mktemp -d "$HOME/sitrepd-restore.XXXXXX")
cp -p "$backup"/sitrepd.sqlite* "$restored/"
npm start -- --data-dir "$restored" --port 4318
```

Starting against a restored directory generates a fresh `write.token`. Verify task versions, latest events, and history on the restore port before pointing host adapters or workspace pointers at the restored directory and port. Read cursors, UI language (`sitrepd:lang`), and module preferences live in browser storage.

## Automated Verification

```sh
npm test
npm run test:browser
```

The browser suite uses Playwright's Chromium by default, falling back to a local Chrome installation if Playwright Chromium is absent. If neither is installed, run `npx playwright install chromium` (or force Chrome via `SITREPD_BROWSER=chrome`).

Both suites compile TypeScript and run against isolated temporary databases on random loopback ports. See [Verification Record](docs/verification.md) for the recorded test pass and scope boundaries, and [Host Verification Scope](docs/hosts.md#development-verification-scope) for host CLI configuration checks. Automated client integration proves the protocol path, while autonomous model reporting, real human replies, and 30-second human readability require separate live evaluation.
