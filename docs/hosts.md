English | [简体中文](zh/hosts.md)

# Using Sitrepd with Claude Code and Codex

Run Sitrepd and the host CLI on the same development machine under the same OS account. The main agent and sub-agents can report through the CLI or MCP over stdio. Both send explicit reports to the same HTTP service on `127.0.0.1`. The service authenticates writes using `write.token` and is the only writer to SQLite. The embedded Web canvas is read-only. Anyone with local access to the service can read reports, so keep secrets out of them.

## Build and Start on Demand

Use the native `sitrepd` executable for Linux or macOS, or `sitrepd.exe` for Windows. It includes the Rust service, CLI, MCP adapter, Web canvas, demos and Skill. Running the binary requires no Node.js, npm or Rust toolchain. Git is needed when binding a workspace inside a Git repository to verify that the local pointer is ignored.

- **Run from any project.** Put the executable on the host's `PATH` so generated handoff commands and project instructions work in every repository. Otherwise, replace the leading `sitrepd` in each command with the absolute path, for example `/opt/bin/sitrepd status` or `& 'C:\Tools\sitrepd.exe' status` in PowerShell. Run project commands from the repository you want to track.
- **Build from source.** With stable Rust, a native C compiler, Node.js 22.19+ and npm, run `npm ci` and then `npm run build` in the Sitrepd checkout. The build compiles the TypeScript canvas and embeds it in `rust/target/release/sitrepd` (add `.exe` on Windows). See the [README](../README.md) for installation options.

| Goal | Command | Behavior |
|---|---|---|
| Start or reuse the service | `sitrepd up` | Reuses a matching service or launches a managed daemon. |
| Start work | `sitrepd start "<goal>" --next "<step>"` | Starts the service if needed and binds a new task unless you add `--no-bind`. |
| Inspect the service | `sitrepd status` | Shows the endpoint, online state and, when available, the workspace binding and recent tasks. |
| Run in the foreground | `sitrepd serve` | Keeps the terminal attached. Stop it with `Ctrl+C` in that terminal. |
| Restart or stop a daemon | `sitrepd restart` or `sitrepd down` | Verifies the managed instance before stopping it. Neither command stops a foreground server. `restart` also starts the service when offline. |

### Upgrading from v0.2.0

Keep the existing data directory, `sitrepd.sqlite` (schema v1), `write.token` and project pointers in `.sitrepd/current.json`. The native service can use them in place. Only one instance may open the database at a time. If you use a custom endpoint, pass its original `--port` and absolute `--data-dir` to each management command.

1. Install the new binary. If the OS locks the running executable, stop the managed service with `sitrepd down` first and close the host's adapter processes before replacing it.
2. Run `sitrepd restart` with the new binary to replace an older managed daemon. For an existing foreground `serve`, stop it manually first, then run the new `sitrepd serve` or `sitrepd up`.
3. Check `sitrepd status`. Both `up` and `status` display the `version` and `build` reported by `/api/health`. The native `build` is a 12-character lowercase hexadecimal SHA-256 fingerprint embedded at compile time. A missing or mismatched value triggers a restart hint.
4. Update the MCP launch command below, run `sitrepd install-skill --all` and refresh existing instruction blocks with `sitrepd init` in each tracked repository. Start a new host session and refresh any open canvas.

### Desktop and SSH access

`up`, `restart` and `start` leave the browser closed by default. Use `--open` on a desktop. When Sitrepd detects SSH or a headless Linux session, it prints a tunnel command instead. Run it on your **local machine**, replacing `user@host` with your development host.

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host
```

Open [the local canvas](http://127.0.0.1:4317/) while the tunnel is active. If you changed the service port, use it on both sides of the tunnel and in the browser URL so the HTTP `Host` check succeeds.

## Configure the MCP Adapter

Merge the [Claude Code example](../examples/claude/.mcp.json) or [Codex example](../examples/codex/.codex/config.toml) into the **project you want to track**, preserving existing entries. Use the server key `sitrepd`, set `command` to `sitrepd` and set `args` to `["mcp"]`. If the host has a different `PATH` from your terminal, use the absolute executable path as `command`, such as `/opt/bin/sitrepd` or `C:/Tools/sitrepd.exe`. Keep each argument separate.

The host launches `sitrepd mcp` and maintains the stdio connection. Omitting `mcp` starts the foreground HTTP service instead. The adapter defaults to port `4317` and `~/.local/share/sitrepd`. It reads `write.token` from the service directory for each write. Never put the token into a config file, prompt or tool argument.

**Automatic startup is opt-in.** Set `args` to `["mcp", "--auto-start"]` or set `SITREPD_AUTO_START` to `"1"` to let `report_event` start a managed service when offline, including the first write before a token exists. Discovery and `get_task` never start the service. For manual control, leave both options unset and run `sitrepd up` yourself.

### Custom endpoints

Match the daemon's port and absolute data directory. For a foreground `--temp` service, use the directory printed at startup. Pass values as strings without relying on `~` expansion. You can supply `--port` and `--data-dir` after `mcp` in the argument list or use the environment settings below. Command-line values take precedence. These examples enable on-demand writes at a custom endpoint.

**Claude Code** · Update the `mcpServers.sitrepd` entry in `.mcp.json`, preserving any other servers.

```json
{
  "mcpServers": {
    "sitrepd": {
      "type": "stdio",
      "command": "sitrepd",
      "args": ["mcp"],
      "env": {
        "SITREPD_PORT": "4517",
        "SITREPD_DATA_DIR": "/srv/sitrepd/data",
        "SITREPD_AUTO_START": "1"
      }
    }
  }
}
```

**Codex CLI** · Update the `sitrepd` tables in `.codex/config.toml` in place if they already exist.

```toml
[mcp_servers.sitrepd]
command = "sitrepd"
args = ["mcp"]

[mcp_servers.sitrepd.env]
SITREPD_PORT = "4517"
SITREPD_DATA_DIR = "/srv/sitrepd/data"
SITREPD_AUTO_START = "1"
```

### Install or Sync the `agent-report` Skill

The executable includes the `agent-report` Skill. Sync the bundled `SKILL.md` for both hosts from any directory.

```sh
sitrepd install-skill --all
```

- **Host selection** — Defaults to `--all` (syncing both Claude Code and Codex). Pass `--claude` to sync Claude Code only, or `--codex` to sync Codex only.
- **Global paths (default)** — Writes to `~/.claude/skills/agent-report/SKILL.md` for Claude Code and `~/.agents/skills/agent-report/SKILL.md` for Codex.
- **Project scope** — Pass `--project <dir>` to write to `<dir>/.claude/skills/agent-report/SKILL.md` and `<dir>/.agents/skills/agent-report/SKILL.md` instead. Note that `install-skill --project <dir>` takes a target directory path, whereas `sitrepd start --project <name>` sets a logical project name for grouping tasks on the L1 Project / Task Map.
- **Safe updates** — Prints `installed`, `updated`, or `up-to-date` for each target. `install-skill` installs or updates only the same-named `SKILL.md` file. It never modifies other Skills, host configs, or project instructions (`AGENTS.md` / `CLAUDE.md`), and does not start tracking.

| Host | Config file in target project root | Global [Skill](../skills/agent-report/SKILL.md) path (`install-skill`) | Invoke at session start |
|---|---|---|---|
| Claude Code | [`.mcp.json`](../examples/claude/.mcp.json) | `~/.claude/skills/agent-report/SKILL.md` | `/agent-report` |
| Codex CLI | [`.codex/config.toml`](../examples/codex/.codex/config.toml) | `~/.agents/skills/agent-report/SKILL.md` | `$agent-report` |

> Both [`skills/agent-report/SKILL.md`](../skills/agent-report/SKILL.md) and [`examples/project-instructions.md`](../examples/project-instructions.md) instruct agents to match the user's current conversation language (concise Chinese in Chinese conversations and concise English in English conversations). Keep the exact CLI commands, tool names, and field names intact if you adapt them.

## Verify Project Configuration

Open a fresh session from the root of the target project. Inspect config files, launch commands, and paths before approving any project-level MCP configuration. Tool execution remains governed by host approvals and organizational policies.

- **Claude Code** — Review the workspace and project MCP server trust prompt in your interactive session. Run `/mcp` inside the session or `claude mcp get sitrepd` in your terminal to inspect the project source and connection state. If it reports `Pending approval`, switch back to the interactive session to approve it. See [Claude Code MCP](https://code.claude.com/docs/en/mcp#project-scope) and [Claude Code Skills](https://code.claude.com/docs/en/skills) for format and discovery details.
- **Codex CLI** — Project-level config loads only for trusted projects. Run `codex mcp get sitrepd` to verify `stdio`, the adapter path, and enabled state. Inside a session, run `/mcp` to inspect MCP servers and `/skills` to verify the Skill. See [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) and [Codex Skills](https://learn.chatgpt.com/docs/build-skills).

Both hosts should discover `report_event` and `get_task`. To verify persistence, submit a test event to an isolated service and read it back with `get_task`. Discovery alone only verifies the adapter. If a write returns `DELIVERY_UNCONFIRMED` or `未送达`, check `sitrepd status` at the same endpoint, the auto-start settings and read access to the data directory. After restoring connectivity, retry with the **same task ID, event ID and payload** in case the first write committed. Never print `write.token` while troubleshooting.

## Continuous Tracking & Cross-Agent Handoff

> [!NOTE]
> `sitrepd init` writes or updates a short fenced instruction block in the current target project's `AGENTS.md` and `CLAUDE.md`, delimited by `<!-- sitrepd:begin -->` and `<!-- sitrepd:end -->`. The fenced block only triggers tracking with `sitrepd resume --compact`, tells agents to follow the single command returned by the CLI, and restricts `finish` to explicit user closure or a new major phase. Repositories with an existing fenced block must re-run `sitrepd init` to update it. Use `sitrepd init --dry-run` to preview target paths and content without writing to disk, pass `--agents` or `--claude` to target a single file, or copy the snippet manually from [`examples/project-instructions.md`](../examples/project-instructions.md).

Because `SKILL.md` is loaded on demand, multi-turn work or switching between hosts can easily drop reporting. Codex and Claude Code automatically read `AGENTS.md` and `CLAUDE.md`, prompting supported agents to check `.sitrepd/current.json` at the start of a new session and keep reporting continuously while a workspace pointer is present. This relies on agents following instructions—there is no log scanning, hooks, automatic execution, or unconditional guarantee. If no `.sitrepd/current.json` pointer exists and the user has not explicitly asked to track with Sitrepd, agents must not start tracking.

### Initialize Project Instructions (`sitrepd init`)

```sh
sitrepd init [--workspace <dir>] [--agents] [--claude] [--dry-run]
```

- **Target resolution** — Walks upward from `--workspace <dir>` (or the current directory) to the nearest Git root. If no Git repository is found, uses the selected directory.
- **In-place fenced updates** — Creates, appends to, or updates in place the `<!-- sitrepd:begin -->` … `<!-- sitrepd:end -->` block in both `AGENTS.md` and `CLAUDE.md` by default. Re-run `sitrepd init` in repositories with an existing fenced block to update it to the slim compact-entry rules. It skips files already up to date and preserves all other project rules. Use `--agents` or `--claude` to select one file, and `--dry-run` to inspect paths and content without writing.
- **Boundaries & Git** — `AGENTS.md` and `CLAUDE.md` are regular project files. You decide whether to commit them. `init` never creates `.sitrepd/current.json` or starts tracking, and `install-skill` installs only the Skill.

### Handoff, Shared Service, Follow-Up Chaining & Untracking

- **Channels & target resolution** — Main agents and sub-agents can report via CLI (`sitrepd` or the absolute executable path) or MCP. Follow-up CLI reporting resolves task IDs in order from explicit `--task`, then process `SITREPD_TASK` (erroring only when actually used with an invalid value), then the matching-service workspace pointer. Follow-up reports pinned with explicit `--task` or `SITREPD_TASK` never inherit `port`, `data_dir`, `actor`, or stage from the pointer, while unpinned follow-ups keep the original workspace binding. Pin parallel or multi-session CLI reporting with `--task=<id>` or a per-session `SITREPD_TASK=<id>` (`SITREPD_TASK` applies to CLI only, not MCP).
- **Service selection, stage sync & retries** — `up`, `restart`, `down`, `start`, `mcp`, `replay`, pinned follow-ups, and pinned `resume`/`brief` never select a service from `.sitrepd/current.json`. To target a custom service, pass `--port` / `--data-dir` or set `SITREPD_PORT` / `SITREPD_DATA_DIR`, where CLI flags take precedence over environment variables and then system defaults. Explicit main-trunk `--subtopic` updates sync the pointer only when the service port, data directory, and task ID all match, and subsequent reports omitting `--subtopic` prefer the server-side stage. For a non-`start` retry with an explicit `--event-id`, omitting `--actor`, `--subtopic`, or `--base-version` reuses the original event's values, while explicit changes still return `409 EVENT_ID_CONFLICT`.
- **Starting & chaining (`start`)** — `start` accepts optional `--project <name>` and `--parent-task <task_id>`, always ignores `SITREPD_TASK`, uses only an explicit `--task` when provided, and otherwise always generates a new task ID without reusing one from the pointer. Even an invalid `SITREPD_TASK` never blocks `start`, so chaining never requires running `unset` first. If `SITREPD_TASK` differs from the new task ID, `start` prints a reminder so later reporting and `resume` update `SITREPD_TASK` or pass an explicit `--task` or positional ID. Once the service is chosen, `start` inherits `project` from a matching-service pointer when `--project` is omitted, while `--parent-task` is never inherited. `parent_task` must reference an existing prerequisite task and share the same `project` when both specify one (otherwise HTTP `409` `INVALID_PARENT_TASK`, distinct from intra-task `--parent`, which targets an event), and tasks without a `project` appear under **Standalone**.
- **Workspace pointer & parallel binding (`start` / `use`)** — `start` and `use` write `.sitrepd/current.json` (including `project` when set) at the nearest Git root found by walking up from the current directory or `--workspace`. Outside a repository they use the selected directory itself. Inside a repository they add `/.sitrepd/` to the local `.git/info/exclude` if missing and verify the ignore rule with Git. Writers hold an exclusive OS lock on `.sitrepd/current.json.guard` until the pointer update and cleanup finish. The guard file remains in place. Only a writer holding that lock can reclaim `current.json.lock` after its owner exits or the file ages past 15 seconds. Use `start --no-bind` with a new `--task` to start a parallel task without replacing the main binding, while a normal `start` rebinding away from another `running`/`waiting` task warns with the previous ID. `sitrepd use <task_id>` also records the bound task's `project` in the pointer.
- **Read-only `sitrepd resume --compact`, `--full` & `get_task`** — `sitrepd resume --compact` (equivalently `sitrepd brief --compact`) is the recommended read-only entry for multi-turn handoff and never creates a task. Target resolution follows explicit positional `<task_id>`, then `SITREPD_TASK`, then the matching-service workspace pointer, picking the sole active (`running`/`waiting`) task or listing candidates when no target is resolved. Plain `sitrepd resume` stays compatible with the original stage brief, truncating earlier milestone details to 240 characters plus an ellipsis and adding a `notice` field in JSON when a task exceeds 30 events. Use `sitrepd resume --full` to review all adopted stage details and all `dropped` failure paths without truncating older details. It does not return the full raw event history. Pass `--recent N` (1–20, default 5) to control the recent milestone count. Using `--recent` alone implies `--compact`, and both are mutually exclusive with `--full`. `get_task` preserves raw fields (`project`, `parent_task`, `version`, `status`, `stage_count`, `problem_counts`, `open_problems`, `pending_ask`, `next`, optional `subagent_states`, and `events`) without managing the pointer, and remains the tool for inspecting raw events or diagnosing `INVALID_PARENT_ID`.
- **Compact single command, parameters & `--prompt`** — For a single task, `sitrepd resume --compact` outputs one command block. It gives `progress` when `running`, `answer --ref` when `waiting` (send only after a real reply), `follow_up_hint.command` (`start --parent-task`) for an ended bound task (use only for substantial new work), and read-only `sitrepd resume --full` when explicitly querying an ended task by positional ID. Write commands pin the service port and data directory, pin `--task` on follow-ups, and keep an explicit `--workspace` when present. Paths and project names containing shell special characters generate `-b64`-encoded options, which must be kept verbatim. Copied write commands use `--prompt` to read three lines from stdin (your own `actor`, real content, and `next`), aborting on blank or incomplete input. Scripts and agents may remove `--prompt`, provide explicit text, `--actor`, and `--next`, and keep all other CLI options verbatim. Only non-compact handoff, follow-up, and `untrack` templates include non-default `--port` / `--data-dir` and explicit non-local `--workspace` with placeholders for unsafe paths or special-character values while keeping raw values in JSON.
- **Compact `--json` fields** — In `--compact --json`, output includes `mode=compact`, `stage_summary` (one line per stage summarizing progress count, resolutions, and latest conclusion), `recent` (by default, the latest 5 adopted `progress`/`decision`/`resolve`/`finish` milestones with `actor`, full `detail`, `evidence`, and `files`), `omitted_adopted`, and `omitted_dropped`. Compact output keeps only the latest 8 `dropped` paths (with `detail` capped at 160 characters) and preserves open problems, pending ask (each `detail` capped at 300 characters), and main-trunk `next`. JSON output also includes `active_subagents` (open branches, excluding `adopted`/`dropped` branches and sub-agent `resolve` events omitting `outcome`), `handoff_command`, `ended`, and `follow_up_hint` (`{ parent_task, project, command, untrack_command }`, returned only for an implicitly selected workspace-bound ended task and `null` otherwise).
- **Share one `running` task** — Codex, Claude Code, and other CLI/MCP-capable agents share the same local service and workspace binding and continue reporting to the same `running` task with their own `--actor codex` or `--actor claude-code` (or `actor` on MCP `report_event`).
- **Sub-agent reporting boundaries** — Passing `--subagent` requires explicit `--task` or `SITREPD_TASK` and never infers an ID from the shared workspace pointer. Sub-agents may only submit `progress`, `problem`, `decision`, or `resolve`. Attaching `subagent` to `ask`, `answer`, or `finish` returns `403 SUBAGENT_FORBIDDEN` consistently across HTTP, CLI, and MCP without changing task state or version (a declared-field constraint, not identity authentication). Only the main agent manages pending asks or closure while sub-agents report branch progress for the main agent to summarize. Sub-agent events do not overwrite main-track `actor`, `next`, or `subtopic`, but still advance task `version`, `last_event`/`updated_at`, and problem state (unresolved problems still block `done`). A sub-agent `resolve` without `outcome` defaults to `adopted` and does not reappear as an active branch.
- **`waiting` state** — Use `ask` only when a human decision is genuinely required. While a task is `waiting`, wait for a real reply in the **original host session** and submit `answer --ref <id>`. Never fabricate a reply or jump directly to `progress`.
- **Ongoing `progress` vs. `finish`** — During ongoing iteration, a single reply, stage delivery, or commit submits `progress` with `--detail` verification results and `--next`, keeping the task `running` (never opening a new task per turn). Submit `finish` (`done` requires `--evidence`, `failed`, or `cancelled`) only when the user explicitly confirms closure, acceptance wrap-up, or starting the next independent major phase.
- **Stop auto-reporting anytime (`sitrepd untrack`)** — `sitrepd untrack [--workspace <dir>] [--port <port>] [--data-dir <dir>]` supports verifying the binding against the port and data directory while still removing only the validated `.sitrepd/current.json` pointer. It does not delete `AGENTS.md`/`CLAUDE.md`, service data, or task history, and does not end the task. Subsequent ordinary conversations simply stop auto-reporting.

### Recommended Phased Command Flow

Run each stage separately. Running the last step immediately after setup would remove the workspace binding.

1. **One-time setup** (sync the Skill and add or update fenced project instructions)

```sh
sitrepd install-skill --all
sitrepd init --dry-run
sitrepd init
```

2. **Start tracking a task** (starts the local service on demand and writes `.sitrepd/current.json`)

```sh
sitrepd start "Migrate auth tokens to short-lived JWTs" --project "Auth" --next "Audit refresh token flow" --open
```

3. **Resume and hand off the same `running` task across agents**

```sh
# Start of a resumed or handed-off session (use sitrepd resume --full for all adopted stage details and dropped paths)
sitrepd resume --compact

# Continue the same running task across Codex and Claude Code
sitrepd progress "Refresh flow audited" --actor "codex" --detail "Verified token rotation in 14 auth integration tests." --next "Implement short-lived signing"
sitrepd progress "Short-lived JWT signing complete" --actor "claude-code" --detail "Auth suite 28/28 passed with 15m TTL." --next "Wait for rollout review"
```

Run the separate follow-up command below only after the bound task has already ended (`done`, `failed`, or `cancelled`) and substantial new work begins. Replace `"<previous_task_id>"` with the actual previous task ID, and do not copy-paste it together with the `running` commands above so you do not create a new task by mistake. `start` ignores `SITREPD_TASK` and creates a new task directly without `unset`, while later reporting and `resume` still need an updated `SITREPD_TASK` or an explicit `--task` or positional ID if that variable is set.

```sh
# Ended bound task only (done/failed/cancelled)
sitrepd start "Add token revocation endpoint" --project "Auth" --parent-task "<previous_task_id>" --actor "claude-code" --next "Design revocation store"
```

4. **Stop auto-reporting anytime** (removes only `.sitrepd/current.json` without ending the task)

```sh
sitrepd untrack
```

## Isolated Live Troubleshooting Drill

For a fixed replay without a model, run `sitrepd serve --temp --demo --seed --lang en --port 4418` and visit [the demo canvas](http://127.0.0.1:4418/). The English **Help Center Migration** demo includes 24 reports from `demo/project-en.ndjson`. Use `--lang zh` for **帮助中心迁移**, with 15 reports from `demo/fusion.ndjson` and 9 from `demo/project-zh.ndjson`. Each run uses a fresh database. The root opens the L1 Project / Task Map. Switch the UI language independently with `EN` / `中`.

The live drill below uses a real model session, a separate workspace and data directory, and a dedicated port. Choose an unused port and replace `4318` throughout if needed. In a POSIX shell, create the temporary directories and start the drill. Keep this shell open for cleanup.

```sh
drill=$(mktemp -d) || exit 1
mkdir "$drill/ws"
printf '%s\n' "$drill"
sitrepd start \
  "Import roster with only \"Alice\" using strict JSON parsing" \
  --task roster-drill \
  --next "Test strict JSON parsing on [\"Alice\",]" \
  --subtopic "Import Roster" \
  --workspace "$drill/ws" \
  --data-dir "$drill/data" \
  --port 4318 \
  --open
```

In Claude Code, replace `<DRILL_DIR>` in the prompt with the printed path. If necessary, replace `sitrepd` with the absolute path to the same binary. In Codex CLI, replace `/agent-report` with `$agent-report`. This self-contained drill explicitly authorizes the agent to close the test task after verification.

```text
/agent-report Continue the isolated Sitrepd drill already started in workspace <DRILL_DIR>/ws (data dir <DRILL_DIR>/data, port 4318) using the Sitrepd CLI with --workspace "<DRILL_DIR>/ws" --data-dir "<DRILL_DIR>/data" --port 4318 on every command. Pin each write with --task roster-drill. Do not modify any project files or the current repository's .sitrepd/current.json binding. First run sitrepd resume roster-drill --compact against that isolated workspace, then test the string ["Alice",] with a local strict JSON parser where the goal is to import only "Alice". When parsing fails, switch to stage "Fix Format" (--subtopic "Fix Format"), first try appending null after the trailing comma and check whether the result satisfies the goal, then try removing the trailing comma and re-test. Report both options, each outcome, and the final verification evidence, then finish the task.
```

Inspect the L2 Execution Canvas at [`http://127.0.0.1:4318/?task=roster-drill`](http://127.0.0.1:4318/?task=roster-drill) to verify the Stage frames (each displaying only the stage name and time with a tight dashed outline around its nodes) and both branches. The drill task has no `project`, so it appears under **Standalone** in the project-grouped drawer (click a project title to open the L1 Project / Task Map, or a task row to enter L2 directly). On L1, click a project card to open L2, or use the eye button or right-click to preview a summary. From L2, click the top-left project breadcrumb to return to L1, press `Esc` to close popovers, fit the view, then return to L1, or open `?project=<name>`, `?project=<name>&task=<id>`, or legacy `?task=<id>` directly (`task` takes precedence).

- Both troubleshooting options should branch from the same `problem` node via `parent_id`, and each result should point to its own option via `parent_id`.
- Appending `null` introduces an extra array element, so that branch should be marked `outcome: "dropped"` and terminate cleanly with no outgoing edge.
- Removing the trailing comma satisfies the goal, so it should submit `resolve` with `ref` closing the original `problem` and re-test `evidence`. Click the `resolve` node to inspect the evidence and any optional `detail` or `files` in the L3 Node Inspector, and confirm that only the adopted path merges into the final `finish` node.

When finished with the drill, run `down` in the original shell using the same `drill` variable to stop the isolated daemon, then keep or manually clean up that unique temporary path as needed.

```sh
sitrepd down --data-dir "$drill/data" --port 4318
```

To pause automatic reporting in a tracked project, run `sitrepd untrack` in that project. To remove the integration, remove the added MCP entry, installed Skill file (global or project), fenced `<!-- sitrepd:begin -->` … `<!-- sitrepd:end -->` block and workspace pointer, then start a fresh session. Existing service data stays in its local directory.

## Development Verification Scope

These historical observations cover the original stdio adapter and the sample configurations available at the time. They predate the native v0.3.0 launch command, semantic CLI, daemon management and opt-in MCP `--auto-start`. See the [Verification Record](verification.md) for current automated coverage.

The original configurations were checked against the host documentation linked above and exercised locally on Windows in an isolated project. Temporary settings supplied the adapter path, port and data directory without changing global user settings.

| Check | Observation |
|---|---|
| Real MCP SDK client launching the adapter via both sample configs | Handshake and discovery of both tools succeeded. Simulated first event returned `seq=1, duplicate=false`, and `get_task` read back `running`, version `1`. |
| Claude Code 2.1.348 | `claude plugin validate .claude/skills` passed. `claude mcp get sitrepd` recognized the project config, and enabling the server with session-scoped test settings showed `Connected`. Tool calls were not executed from a live Claude model session. |
| Codex CLI 0.178.0 | `codex mcp get sitrepd` recognized the project stdio config. [`app-server`](https://learn.chatgpt.com/docs/app-server) `skills/list` discovered the repo-level Skill. A temporary thread discovered and invoked both tools, writing and reading back version `1` without running an LLM turn. |

Live execution on a Linux host, autonomous Skill adherence by models in either host, and full human Q&A end-to-end flows were not exercised in this pass.
