<div align="center">

# Sitrepd

**See what your coding agents tried, what failed, and what stuck.**

A local-first execution canvas and structured handoff CLI for Claude Code and Codex — shipped as a single binary.

[![Rust · Single Binary](https://img.shields.io/badge/Rust-Single%20Binary-95452a?style=flat-square&logo=rust)](rust/Cargo.toml)
[![MCP stdio](https://img.shields.io/badge/MCP-stdio-0F172A?style=flat-square)](docs/protocol.md)
![Local-Only · SQLite WAL](https://img.shields.io/badge/Local--Only-SQLite%20WAL-003B57?style=flat-square&logo=sqlite&logoColor=white)
[![MIT License](https://img.shields.io/badge/License-MIT-227645?style=flat-square)](LICENSE)

**English** | [简体中文](docs/zh/README.md)

[Quick Start](#quick-start) · [Supported Agents](#supported-agents) · [How It Works](#how-it-works) · [Documentation](#documentation)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/dashboard.png">
  <img alt="Sitrepd L2 Execution Canvas showing a 15-node task across 3 stages with dropped dead-end branches and parallel QA fan-in merges" src="docs/dashboard.png" width="100%">
</picture>

<p align="center">
  <em><strong>L2 · Execution Canvas</strong> — Follow stages, dead-end branches (<code>dropped</code>), and parallel sub-agent fan-in merges (<code>adopted</code>). Click any node to open the L3 Inspector for details and verification evidence.</em>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/project-map-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/project-map.png">
  <img alt="Sitrepd L1 Project Task Map showing a 4-task project tree with chained tasks and a cancelled experiment branch" src="docs/project-map.png" width="100%">
</picture>

<p align="center">
  <em><strong>L1 · Project Task Map</strong> — Track how chained tasks and cancelled experiments fit into a larger project. Click a card to zoom into its Execution Canvas.</em>
</p>

## Why Sitrepd?

Long-running coding agent sessions break down in predictable ways:

- **Progress disappears into scrollback.** After dozens of tool calls, telling what is done versus what is still broken means skimming raw transcripts.
- **Failed attempts are forgotten.** An agent hits a dead end and switches tactics, but the next session—or another agent—repeats the same mistake because the failure rationale was buried in chat history.
- **Session resets and agent switches are noisy.** Moving an ongoing task from Claude Code to Codex, or continuing in a fresh context window, usually requires manual recap or pasting logs.
- **Parallel sub-agents are hard to audit.** When multiple branches run checks or experiments concurrently, it is hard to see which branch succeeded, which was discarded, and what merged into the final outcome.

Sitrepd ships as a single Rust executable with an embedded web UI that turns explicit agent reports into a local execution graph. Agents report milestones, problems, decisions, and outcomes through the CLI or MCP stdio. Sitrepd never scrapes conversations, watches shell or Git activity for progress, calls an LLM, or sends telemetry.

## Key Features

- **Three-level visual history** — Zoom from the **L1 Project Task Map** (linked tasks) into the **L2 Execution Canvas** (stages, branches, merges) and open the **L3 Node Inspector** for details, self-reported file paths, and verification evidence.
- **Decision & dead-end tracking** — Branch competing approaches from a `problem` node. Discarded paths remain visible as `dropped`; verified fixes close the issue with `resolve` and re-test `evidence`.
- **Cross-session & cross-agent handoff** — Run `sitrepd resume --compact` in a new session or another agent to load a digest of stage summaries, recent adopted milestones, recent failed paths, open problems, and the next step.
- **Multi-agent branch visualization** — Pin a task with `--task` and label a branch with `--subagent`. Labeled reports can open or resolve problems, but cannot change the main actor, next step, or stage, or finish the task. The canvas shows where adopted branches rejoin the main flow.
- **Strictly agent-reported events** — Records only explicit structured events under a strict v1 schema over CLI or MCP stdio. No hidden background watchers or inferred status.
- **Local-first by design** — Binds exclusively to `127.0.0.1`, stores events in local SQLite (`WAL` + `FULL` sync), authenticates writes with a local `write.token`, keeps the browser strictly read-only, and sends zero telemetry.
- **Single native binary** — One self-contained Rust executable (~10.6 MiB on Windows x64) with the Web Canvas, demos, and `SKILL.md` embedded. No Node.js, npm, or Python runtime required.

<a name="quick-demo"></a>

## Quick Start

### 1. Install

The installers check release archives against `SHA256SUMS.txt`. Prebuilt binaries cover macOS (Apple Silicon and Intel), Linux (`x86_64` and ARM64), and Windows (`x86_64`).

**macOS / Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/LioEinaudi/Sitrepd/main/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/LioEinaudi/Sitrepd/main/install.ps1 | iex
```

**Homebrew (macOS / Linux)**

```sh
brew install LioEinaudi/tap/sitrepd
```

The scripts install to `~/.local/bin` on macOS and Linux or `%LOCALAPPDATA%\sitrepd\bin` on Windows by default. If your shell cannot find `sitrepd`, add the install directory to `PATH`.

You can also download archives manually from [Releases](https://github.com/LioEinaudi/Sitrepd/releases) or [build from source](CONTRIBUTING.md#build-and-run-locally).

### 2. Launch the Interactive Demo

```sh
sitrepd serve --temp --demo --seed --lang en
```

When you see `Replayed all 24 demo reports.`, open the URL printed by the server (default [`http://127.0.0.1:4317/`](http://127.0.0.1:4317/)). If the port is busy, append `--port 4318`. Use `--lang zh` for Chinese sample data. The UI opens in English unless you saved a language with the top-right `中 / EN` switch. Agent reports stay in their original language.

Three things to try in the demo:

1. **Open `docs-move`** on the L1 Project Task Map (`Help Center Migration`) to enter its 15-node Execution Canvas.
2. **Click `#3`** (`36 old URLs return 404`) to compare the discarded title-matching branch (`#5`, `dropped`) against the adopted article-ID fix (`#7`).
3. **Click `#8`** (`Run checks in parallel`) to see `Links` (`#10`) and `Images` (`#12`) merge into `#15` while `Search` (`#14`) stops as `dropped`. Fold and expand branches with the pill on `#3` or `#8`, or click the top-left breadcrumb to return to L1.

Press `Ctrl+C` to exit. See the [Step-by-Step Demo](demo/README.md) for incremental replay, silence alerts, and disconnect recovery.

## Supported Agents

**Claude Code** and **Codex CLI** can report to the same local service via the CLI or `sitrepd mcp` (stdio). The CLI can use a workspace pointer. MCP calls must supply `task_id` explicitly. See the [scope of host checks](docs/hosts.md#development-verification-scope).

Enable tracking once in your repository. The main agent can then start or resume tasks across sessions without a personal workflow. With Git available, preview the edits first.

```sh
sitrepd enable --dry-run
sitrepd enable --project my-app
# Example for the main agent when substantive work starts
sitrepd begin "Investigate a flaky test" --next "Reproduce locally" --actor codex --intent auto --json
```

`sitrepd enable` writes `.sitrepd/config.json`, adds `/.sitrepd/` to Git `info/exclude`, and updates fenced instructions in `AGENTS.md` and `CLAUDE.md` without starting the service or creating a task. Pass `--agents` or `--claude` to select one host, and add `--hooks` for an optional read-only `SessionStart` reminder.

Agents decide when to report. They should skip questions and chat, and may miss updates. Run `sitrepd disable` to opt out while keeping instructions, the service, and SQLite history intact.

See [Host Setup & Agent Workflow](docs/hosts.md) for `.mcp.json` / `.codex/config.toml` setup, custom ports, sub-agent reporting, and an isolated live drill.

## How It Works

```mermaid
flowchart LR
  Agents["Claude Code, Codex & Sub-agents"]
  Daemon["Local sitrepd (127.0.0.1)"]
  DB[("SQLite WAL")]
  Canvas["Read-Only Web Canvas (L1 / L2 / L3)"]

  Agents -->|"Report events"| Client["CLI / MCP stdio adapter"]
  Client -->|"HTTP POST + Bearer token"| Daemon
  Daemon <-->|"Read / write"| DB
  Canvas -->|"HTTP GET polling"| Daemon
  Daemon -.->|"Task history"| Client
  Client -.->|"CLI resume --compact"| Agents
```

Each data directory has one local HTTP service. It writes to SQLite (default `~/.local/share/sitrepd/sitrepd.sqlite`) and checks writes against `write.token`. The read-only canvas loads its assets locally. Other local processes can read task data without a token. For a remote host, use an SSH tunnel (`ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host`) and keep the service on loopback.

## Documentation

| Guide | Covers |
|---|---|
| [Host Setup & Agent Workflow](docs/hosts.md) | Claude Code & Codex MCP config, `install-skill`, `init`, handoff rules, reporting checkpoints, live drill |
| [CLI Reference](docs/cli.md) | All commands, server flags & env vars, workspace pointers, task pinning, retries, isolated CLI example |
| [Canvas Guide & Extensibility](docs/canvas.md) | L1/L2/L3 controls, keyboard shortcuts, stage layout, read cursors, adding read-only modules |
| [Daemon, Security & Storage](docs/operations.md) | Managed daemon (`up`/`restart`/`down`), SSH tunneling, upgrades, trust boundary, SQLite WAL, cold backup & restore |
| [Event Protocol v1](docs/protocol.md) | Event schemas, state machine, `report_event` / `get_task`, `resume` JSON formats, error codes, HTTP API |
| [Step-by-Step Demo](demo/README.md) | Incremental NDJSON replay, silence warnings, disconnect & recovery walkthrough |
| [Architecture & Rust Cutover](docs/rust-migration.md) | Single-binary design, request boundaries, and v0.2.0 → v0.3.0 upgrade notes |
| [Verification & Benchmarks](docs/verification.md) | Automated Rust/Node/Playwright test coverage and [historical v0.2.0 benchmarks](docs/benchmark.md) |

## Feedback & Contributing

Bug reports, feature ideas, workflow feedback, and pull requests are welcome in English or Chinese—including from first-time open-source contributors.

- [Report a bug](https://github.com/LioEinaudi/Sitrepd/issues/new?template=bug_report.yml) when something crashes or behaves unexpectedly.
- [Request a feature](https://github.com/LioEinaudi/Sitrepd/issues/new?template=feature_request.yml) with a concrete workflow or handoff scenario.
- [Share feedback in Issue #14](https://github.com/LioEinaudi/Sitrepd/issues/14) for first impressions, questions, or handoff notes.
- Read [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, tests, and PR guidelines ([Security Policy](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)).

## License

Sitrepd is released under the [MIT License](LICENSE).
