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
  <img alt="sitrepd full-screen task canvas showing the 15-node Help Center Migration demo across three sub-topic frames, dropped dead-end branches, and multi-subagent fan-in merges" src="docs/dashboard.png" width="100%">
</picture>

<p align="center">
  <em>Full-screen canvas for the 15-node <code>docs-move</code> demo: dashed sub-topic phase frames, dead-end branches (<code>#5</code>, <code>#14</code>) ending cleanly with no outgoing edges, and adopted troubleshooting/sub-agent paths (<code>#7</code>, <code>#10</code>, <code>#12</code>) fanning back into the main trunk. (The current UI labels and sample dataset are in Chinese.)</em>
</p>

---

## Why `sitrepd`?

Long-running coding agents explore dead ends, retry fixes, and fan out parallel sub-agents—turning linear terminal logs into walls of noise. `sitrepd` turns those milestones into a readable, zoomable graph without spying on your session.

- **Strictly Self-Reported (Zero Scraping)**: `sitrepd` only stores structured events explicitly submitted by the agent over MCP. It never reads chat transcripts, terminals, tool logs, Git working trees, or OS processes, and never invokes an LLM, installs hooks, or executes references mentioned in reports.
- **Series-Parallel DAG Canvas**: Dashed sub-topic frames (`subtopic`) group consecutive work phases while placing every troubleshooting option and parallel sub-agent on its own horizontal lane.
- **Dead-Ends & Fan-In Merges**: Decisions connect directly to their execution outcomes. `dropped` paths terminate cleanly on the spot, while `adopted` paths and `resolve` fixes merge into the next milestone. Click any node to inspect raw self-reported text, branch duration (`⏱`), and verification evidence.
- **Local-First & Read-Only Web UI**: Listens strictly on `127.0.0.1`, enforces Host/Origin/CSP/token guards, renders every report as plain text, and persists atomically to Node's built-in SQLite (`node:sqlite` in WAL + `FULL` sync mode).

## Quick Demo

Requires **Node.js 22.19+** and **npm**. Built with TypeScript, the official `@modelcontextprotocol/sdk`, and [Node.js built-in SQLite](https://nodejs.org/download/release/v22.19.0/docs/api/sqlite.html) (Node 22 may print an experimental SQLite API warning). Once dependencies are installed, the demo needs no API keys, host CLIs, or external services.

```sh
npm ci
npm run demo
```

Wait until the terminal prints `已回放全部 15 条模拟简报` (all 15 simulated briefings replayed), then open [`http://127.0.0.1:4317/`](http://127.0.0.1:4317/). **The default demo loads all 15 nodes and 3 sub-topic frames immediately—no extra commands needed.** Each run compiles the project, creates an isolated temporary data directory, and replays the [Help Center Migration sample](demo/fusion.ndjson) over real MCP stdio. Initial unread count is `15`.

**Guided 3-step tour:**

1. **Inspect troubleshooting options (`#3`)**: Click `#3` (`36 条旧链接失效` — 36 broken legacy links) to open the option comparison list. Matching by title (`#4 → #5`) misrouted 6 duplicate-title links and stopped as `dropped`. Rebuilding redirects by article ID (`#6 → #7`) fixed all 36 broken links and merged into `#8`.
2. **Inspect parallel sub-agent fan-in (`#8`)**: Click `#8` to compare three parallel QA tracks. Link Check (`#10`, 862 references verified) and Image Audit (`#12`, 518 images matched) both fan into the final release node `#15`. Fuzzy search expansion (`#14`) introduced 8 false positives and stopped as `dropped`.
3. **Collapse & expand branches**: Click `2 个方案` on `#3` or `3 条路径` on `#8` to fold branches back into a straight trunk (`#3 → #8`, `#8 → #15`), then expand again to trace where each option leads.

If port `4317` is in use, run `npm run demo -- --port 4318`. Existing browser tabs continue polling, so hard-refresh (`Ctrl+F5`) and confirm the startup URL. Pressing `Ctrl+C` stops the server while keeping the temporary directory intact. To step through incremental replay, silence warnings, and disconnect recovery, see [Step-by-Step Demo](demo/README.md).

## Daily Usage & SSH Tunneling

```sh
npm run dev
```

`npm run dev` builds TypeScript and starts the local service, resuming any existing data directory. After building, restart anytime with `npm start`. The server binds exclusively to `127.0.0.1`. When running on a remote Linux dev host, open an SSH tunnel from your laptop and visit [`http://127.0.0.1:4317/`](http://127.0.0.1:4317/) locally:

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@dev-host
```

Replace `user@dev-host` with your SSH target. If you change the port, update **both** the local and remote port in the tunnel command—the service validates the port in the HTTP `Host` header. No inbound cloud ports are required.

### Server Flags & Environment Variables

| Flag | Env Var | Default & Behavior |
|---|---|---|
| `--port` | `SITREPD_PORT` | `4317` (valid range `1–65535`) |
| `--data-dir` | `SITREPD_DATA_DIR` | `~/.local/share/sitrepd` (dedicated local persistent directory) |
| `--temp` | — | Creates a fresh temp directory (mutually exclusive with `--data-dir`). Pass the printed path to replay/adapters. |
| `--stale-seconds` | — | `1800` (positive integer). Controls the agent-silence notice only. |
| `--demo` | — | Marks the canvas with a simulated-data badge (`模拟数据`). Use a separate demo directory for manual replays. |
| `--seed` | — | Valid only with `--temp --demo`; replays all 15 sample events automatically on startup. |

### Unified `sitrepd` CLI

`npm run build` outputs `dist/src/cli.js`. Run `node dist/src/cli.js --help` inside the repository, or use `sitrepd` directly if the package bin is on your `PATH`.

| Command | Purpose |
|---|---|
| `sitrepd` or `sitrepd serve` | Start the local HTTP & SQLite service (accepts all server flags above). |
| `sitrepd mcp` | Launch the stdio MCP adapter for a host CLI (`stdout` carries MCP protocol messages only). |
| `sitrepd replay demo/fusion.ndjson --from 1 --to 15` | Replay NDJSON events line by line through MCP stdio, then verify state via `get_task`. Use an isolated demo directory. |

All three subcommands accept `--port` and `--data-dir` (or `SITREPD_PORT` and `SITREPD_DATA_DIR`). Direct invocation of `dist/src/main.js`, `dist/src/mcp.js`, and `dist/src/replay.js` remains supported.

## Host Integration (Claude Code & Codex)

Follow the [Host Integration Guide](docs/hosts.md) to merge either the [Claude Code config](examples/claude/.mcp.json) or the [Codex CLI config](examples/codex/.codex/config.toml) into the **project being reported on**. Update the adapter argument to the absolute path of your built `dist/src/mcp.js` and keep the port and data directory aligned with your running service. Each host spawns its own stdio adapter; only the single local HTTP service writes to SQLite.

Copy [`skills/agent-report/SKILL.md`](skills/agent-report/SKILL.md) into the host's project-level skill directory (`.claude/skills/agent-report/SKILL.md` for Claude Code, or `.agents/skills/agent-report/SKILL.md` for Codex). Invoke `/agent-report` (Claude Code) or `$agent-report` (Codex) before stating the task goal and acceptance criteria. For recurring workflows, merge [`examples/project-instructions.md`](examples/project-instructions.md) into `CLAUDE.md` or `AGENTS.md`. Installing the Skill alone does not guarantee that a model will report proactively on every run.

**Reporting model at a glance:**

- Set `subtopic` to the current logical work stage so consecutive events group into a dashed frame.
- Link troubleshooting options to the originating `problem` via `parent_id`, and link each execution outcome to its option. Close every fixed `problem` with `resolve` + `ref` + re-test `evidence`.
- Tag parallel sub-tasks and their outcomes with a shared `subagent` label, marking branch outcomes as `adopted` or `dropped`.
- On cross-session resumption, call `get_task` first to sync `version`, `open_problems`, and `next`.
- Submit `ask` only when a human decision is genuinely required, and record `answer` (with `ref`) only after receiving a real reply in the original host session.

## Canvas Controls & Extensibility

| Surface | Interaction |
|---|---|
| **Canvas** | Drag blank space to pan; scroll wheel zooms around cursor; two-finger pinch zooms on touchscreens (`22%–220%`). Double-click blank space to fit the full graph. |
| **Nodes** | Click to inspect full raw text, duration, and `next`, or copy verification `evidence`. Inside a branching node's comparison list, click an option/sub-agent title to jump to its start or click its result to jump to the endpoint. |
| **Keyboard** | With the inspector open, press `←` / `→` to step sequentially by commit number and `↑` / `↓` to jump across adjacent parallel lanes. Press `Esc` to close popovers/inspector, and press `Esc` again to fit the full graph. |
| **Top-Left HUD** | Click the menu button or press `Ctrl+B` / `⌘B` to toggle the task drawer. Click the task title for full goal and last-report time; click `+N 新节点 ✓` to mark rendered nodes read. |
| **Top-Right HUD** | Open **问题** (Problems) or **决策记录** (Decisions) and click any row to locate its node. Click the gear icon to reorder/toggle modules or enable **问答** (Q&A). Light/dark theme follows the OS by default and remembers manual toggles per browser. |
| **Bottom-Left HUD** | Click `sitrepd` to open the built-in shortcut guide. |
| **Bottom-Right HUD** | Scroll the sub-topic rail and click a phase to frame it. Toggle **排障与决策** (Spotlight) to highlight troubleshooting & decisions. Click the zoom percentage to reset to `100%`, click **全图** (Fit All) to reframe everything, or click the rightmost arrow to collapse camera controls. |
| **Minimap** | Click to jump or drag the viewport box to pan. Toggle with the map button; collapsed by default below `640 px` viewport width. |

- **Sub-Topics & Durations**: Consecutive events sharing a `subtopic` form one frame (falling back to legacy `session` or the default topic). Timestamps show server receipt time in the browser's timezone (adding the year when spanning calendar years, down to seconds in the inspector). `⏱` measures elapsed time from a `problem` or dispatch node to its `resolve` or latest branch event (fast replays typically show `<1s`).
- **Read Cursors & Live Polling**: Marking read commits only the version currently rendered on screen, so in-flight arrivals remain unread. Cursors are scoped per origin, `task_id`, and `started_at` (automatically reconciling if an older backup is restored). Inspecting nodes, switching tasks, or refreshing never advances the read cursor. The canvas polls `/api/tasks` every ~2 seconds, fetches incremental events via `after_seq`, keeps the last rendered graph visible while reconnecting after disconnects, and displays a silence banner (`状态未知`) when a `running` or `waiting` task exceeds `--stale-seconds` without mutating the last self-reported status.
- **Adding a Custom Read-Only Module**: Follow [`web/decisions.ts`](web/decisions.ts) using `defineModule` (`id`, `title`, `icon`, `select`, `render`), register it in [`web/registry.ts`](web/registry.ts) with default `visible`, render report strings via text nodes only, then run `npm run build` and refresh. Hiding a module never deletes stored history.

## Protocol, Security & Persistence

### MCP Protocol & Bounded Retries

See [Agent Self-Report Protocol v1](docs/protocol.md) for schemas, strict allow-lists, state-machine rules, error codes, and HTTP mappings. Both MCP tools return both serialized JSON in `content` and structured JSON in `structuredContent`; adapter `stdout` carries MCP protocol frames exclusively.

- **`report_event`**: Append-only with caller-generated IDs (`actor` and `subagent` are display-only). Inside a transaction, `(task_id, event_id)` is checked before version and state rules, so identical retries are safely idempotent.
- **`get_task`**: Fetches current state, version, and history (filtered by optional `after_seq`). Always read before writing after a `VERSION_CONFLICT`—never blindly overwrite.
- **Retry Policy**: On unconfirmed deliveries (timeout, disconnect, dropped receipt), the stdio adapter performs up to **3 attempts** (`2 s` HTTP timeout per attempt, `150 ms` and `450 ms` backoff). If delivery still cannot be confirmed, it returns `DELIVERY_UNCONFIRMED` (`"未送达或未能确认回执"`); resend with the exact original `event_id` and payload once the service recovers. Deterministic `4xx` rejections surface immediately.

### Security & Trust Boundary

On first start, `sitrepd` initializes the data directory, `write.token` (32 random hex-encoded bytes), and `sitrepd.sqlite`. On Linux, new directories are created with mode `0700` and new tokens with `0600` (keep pre-existing directories restricted to your user; Windows relies on directory ACLs). The adapter reads `write.token` from disk on every write and sends it in `Authorization: Bearer <token>`—never embed the token in configs, CLI flags, URLs, logs, events, or Git. Rotate the token by stopping the service, removing `write.token`, and restarting.

The browser UI is strictly read-only: the HTTP service validates `Host`, `Origin`, `Sec-Fetch-Site`, and the Bearer token, loads zero external assets (strict `Content-Security-Policy`), and renders every report field as plain text. **Caveat:** Any other local process on the same host able to reach the loopback port can read task reports. `sitrepd` is designed for trusted single-user development machines. Write authentication does not verify report truthfulness or human identity—never submit secrets, personal data, or sensitive paths.

### SQLite WAL Storage & Upgrades

SQLite runs in `WAL` journal mode with `synchronous = FULL`. Every write executes inside a single `BEGIN IMMEDIATE` transaction (1-second `busy_timeout`) that checks idempotency/version, appends the event, and updates the task snapshot atomically before returning a receipt. Run a single service per local data directory on local disk—do not share a data directory across hosts on network storage. History is retained until manually archived, and opening a task loads its full event history (suited for concise milestone briefings).

Schema versioning uses `PRAGMA user_version` (currently `1`; empty databases initialize to `1`, and unknown versions refuse to start). Before upgrading: stop the service, back up the database files, update code, run `npm ci && npm run build`, verify the upgrade against a **copy** of your data directory, and only then cut over. Roll back using the previous build and pre-upgrade backup if incompatible.

### Cold Backup & Restore

Stop incoming writes, shut down `sitrepd` cleanly with `Ctrl+C`, and verify the process has exited (if it crashed earlier, start once against the same directory and shut down cleanly first). Always copy the database together with any companion `-wal`/`-shm` files—never copy only the main file while live. See the [SQLite WAL documentation](https://www.sqlite.org/wal.html#the_wal_file).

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

Starting against a restored directory generates a fresh `write.token`. Verify task versions, latest events, and history on the restore port before pointing host adapters at the restored directory and port. Read cursors and module preferences live in browser storage.

## Automated Verification

```sh
npm test
npm run test:browser
```

The browser suite uses Playwright's Chromium by default, falling back to a local Chrome installation if Playwright Chromium is absent. If neither is installed, run `npx playwright install chromium` (or force Chrome via `SITREPD_BROWSER=chrome`).

Both suites compile TypeScript and run against isolated temporary databases on random loopback ports:

- **`npm test`**: Covers the unified CLI, real MCP stdio 15-event replay, legacy 8-event compatibility, causal tree construction, dropped HTTP receipts and bounded retries, concurrency conflicts, service restart recovery, transaction rollback, SQLite lock contention, cold backup restore, 10-task × 100-event (`1,000` writes) concurrent load testing, and HTTP security boundaries.
- **`npm run test:browser`**: Verifies the full-screen DAG canvas, parallel branching, dropped dead ends, multi-path fan-in merges, cross-year dates and branch durations, light/dark themes, pan/zoom gestures, inspector jumps and 4-way keyboard navigation, spotlight filter and minimap, unread race conditions, silence vs. disconnect banners, narrow viewports, and plain-text HTML escaping.

See [Verification Record](docs/verification.md) for detailed test results and [Host Verification Scope](docs/hosts.md#development-verification-scope) for host CLI configuration checks. Automated client integration proves the protocol path; autonomous model reporting, real human replies, and 30-second human readability require separate live evaluation.
