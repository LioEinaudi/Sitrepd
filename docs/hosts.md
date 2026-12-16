English | [简体中文](zh/hosts.md)

# Integrating Claude Code and Codex

Run `sitrepd` on your development machine (such as a Linux dev host) and launch your host CLI on the same machine under the same local OS user. Both the main agent and sub-agents can report through either the `sitrepd` CLI or the stdio MCP adapter. Every client submits events to the single local `sitrepd` HTTP service authenticated via `write.token`, and only that service writes to SQLite. Your browser connects to the read-only task canvas. See [README](../README.md) for SSH tunneling instructions.

## Build and Start on Demand

Follow the [README](../README.md) to install dependencies with `npm ci` and build with `npm run build` on Node.js 22.19+ so `dist/src/cli.js` and `dist/src/mcp.js` exist. When running CLI commands from another repository without a global `sitrepd` binary on `PATH`, invoke `node /path/to/sitrepd/dist/src/cli.js` directly (such as `node /opt/sitrepd/dist/src/cli.js`). You can start or reuse the local service silently with `sitrepd up` (or let `sitrepd start <goal> --next <step>` start it automatically on demand), restart a verified managed daemon (or start when offline) with `sitrepd restart`, inspect active tasks with `sitrepd status`, and stop the managed instance cleanly with `sitrepd down`. `/api/health` returns `build` alongside `version` (a 12-character lowercase hex SHA-256 fingerprint computed at startup from core build artifacts and package metadata, with no Git dependency). Both `up` and `status` display the version and build fingerprint while staying compatible with older services. If either value is missing or does not match, they prompt you to run `sitrepd restart` with the same port and data directory.

Neither `up`, `restart`, nor `start` opens a browser window by default. Pass `--open` to attempt opening the canvas on a desktop host. Inside SSH or a headless session without a desktop, `sitrepd` never pops up a browser window and always prints the tunnel command `ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host`.

## Configure the MCP Adapter

The examples below assume `sitrepd` is installed at `/opt/sitrepd`. Replace that path with the absolute path on your machine. If your host cannot resolve `node` on `PATH`, set `command` to the absolute path of your Node.js binary.

Merge the sample configuration into the **target project being reported on**, preserving any existing entries if the config file already exists. Each example registers a single MCP server named `sitrepd` targeting port `4317` and the default data directory `~/.local/share/sitrepd`. The adapter reads `write.token` directly from that directory. Never put the write token into config files, prompts, or tool arguments.

### Install or Sync the `agent-report` Skill

Use `sitrepd install-skill` (or `node /opt/sitrepd/dist/src/cli.js install-skill` when `sitrepd` is not on `PATH`) to sync the global `agent-report` `SKILL.md` for both hosts.

```sh
sitrepd install-skill
```

- **Host selection** — Defaults to `--all` (syncing both Claude Code and Codex). Pass `--claude` to sync Claude Code only, or `--codex` to sync Codex only.
- **Global paths (default)** — Writes to `~/.claude/skills/agent-report/SKILL.md` for Claude Code and `~/.agents/skills/agent-report/SKILL.md` for Codex.
- **Project scope** — Pass `--project <dir>` to write to `<dir>/.claude/skills/agent-report/SKILL.md` and `<dir>/.agents/skills/agent-report/SKILL.md` instead. Note that `install-skill --project <dir>` takes a target directory path, whereas `sitrepd start --project <name>` sets a logical project name for grouping tasks on the L1 Project / Task Map.
- **Safe updates** — Prints `installed`, `updated`, or `up-to-date` for each target. `install-skill` installs or updates only the same-named `SKILL.md` file; it never modifies other Skills, host configs, or project instructions (`AGENTS.md` / `CLAUDE.md`), and does not start tracking.

| Host | Config file in target project root | Global [Skill](../skills/agent-report/SKILL.md) path (`install-skill`) | Invoke at session start |
|---|---|---|---|
| Claude Code | [`.mcp.json`](../examples/claude/.mcp.json) | `~/.claude/skills/agent-report/SKILL.md` | `/agent-report` |
| Codex CLI | [`.codex/config.toml`](../examples/codex/.codex/config.toml) | `~/.agents/skills/agent-report/SKILL.md` | `$agent-report` |

> Both [`skills/agent-report/SKILL.md`](../skills/agent-report/SKILL.md) and [`examples/project-instructions.md`](../examples/project-instructions.md) instruct agents to match the user's current conversation language (concise Chinese in Chinese conversations and concise English in English conversations). Keep the exact CLI commands, tool names, and field names intact if you adapt them.

When running with a custom `--data-dir` or `--temp`, pass the **absolute directory path** printed at service startup to the adapter environment, and keep the port in sync. Both values must be strings, and you should not rely on the host expanding `~`.

MCP auto-start is **disabled by default**. If you want the stdio adapter to bootstrap the local service automatically when `report_event` hits connection refused, pass `--auto-start` to `node /opt/sitrepd/dist/src/cli.js mcp` (or `sitrepd mcp`). When launching the direct `dist/src/mcp.js` entry point (as in the sample host configs), set `SITREPD_AUTO_START` to `"1"` instead.

For **Claude Code**, update `env` inside `mcpServers.sitrepd`.

```json
{
  "SITREPD_PORT": "4517",
  "SITREPD_DATA_DIR": "/srv/sitrepd/data",
  "SITREPD_AUTO_START": "1"
}
```

For **Codex CLI**, set keys under `[mcp_servers.sitrepd.env]`.

```toml
SITREPD_PORT = "4517"
SITREPD_DATA_DIR = "/srv/sitrepd/data"
SITREPD_AUTO_START = "1"
```

Omit `SITREPD_AUTO_START` whenever you prefer starting and stopping the local service explicitly.

## Verify Project Configuration

Open a fresh session from the root of the target project. Inspect config files, launch commands, and paths before approving any project-level MCP configuration. Tool execution remains governed by host approvals and organizational policies.

- **Claude Code** — Review the workspace and project MCP server trust prompt in your interactive session. Run `/mcp` inside the session or `claude mcp get sitrepd` in your terminal to inspect the project source and connection state. If it reports `Pending approval`, switch back to the interactive session to approve it. See [Claude Code MCP](https://code.claude.com/docs/en/mcp#project-scope) and [Claude Code Skills](https://code.claude.com/docs/en/skills) for format and discovery details.
- **Codex CLI** — Project-level config loads only for trusted projects. Run `codex mcp get sitrepd` to verify `stdio`, the adapter path, and enabled state. Inside a session, run `/mcp` to inspect MCP servers and `/skills` to verify the Skill. See [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) and [Codex Skills](https://learn.chatgpt.com/docs/build-skills).

Both hosts should discover `report_event` and `get_task`. Tool discovery only confirms that the host can launch the stdio adapter. To confirm end-to-end persistence, submit an event and read it back. If the adapter reports an unconfirmed delivery (`DELIVERY_UNCONFIRMED` or `"未送达"`), verify that the local service is running (or enable `SITREPD_AUTO_START=1` for `dist/src/mcp.js`, or `--auto-start` for `dist/src/cli.js mcp`), that the port and data directory match, and that the client has permission to read the data directory. Never print `write.token` while troubleshooting.

## Continuous Tracking & Cross-Agent Handoff

> [!NOTE]
> `sitrepd init` writes or updates a short fenced instruction block in the current target project's `AGENTS.md` and `CLAUDE.md`, delimited by `<!-- sitrepd:begin -->` and `<!-- sitrepd:end -->`. Use `sitrepd init --dry-run` to preview target paths and content without writing to disk, pass `--agents` or `--claude` to target a single file, or copy the snippet manually from [`examples/project-instructions.md`](../examples/project-instructions.md).

Because `SKILL.md` is loaded on demand, multi-turn work or switching between hosts can easily drop reporting. Codex and Claude Code automatically read `AGENTS.md` and `CLAUDE.md`, prompting supported agents to check `.sitrepd/current.json` at the start of a new session and keep reporting continuously while a workspace pointer is present. This relies on agents following instructions—there is no log scanning, hooks, automatic execution, or unconditional guarantee. If no `.sitrepd/current.json` pointer exists and the user has not explicitly asked to track with `sitrepd`, agents must not start tracking.

### Initialize Project Instructions (`sitrepd init`)

```sh
sitrepd init [--workspace <dir>] [--agents] [--claude] [--dry-run]
```

- **Target resolution** — Walks upward from `--workspace <dir>` (or the current directory) to the nearest Git root; if no Git repository is found, uses the selected directory.
- **In-place fenced updates** — Creates, appends to, or updates in place the `<!-- sitrepd:begin -->` … `<!-- sitrepd:end -->` block in both `AGENTS.md` and `CLAUDE.md` by default, skips files already up to date, and preserves all other project rules. Use `--agents` or `--claude` to select one file, and `--dry-run` to inspect paths and content without writing.
- **Boundaries & Git** — `AGENTS.md` and `CLAUDE.md` are regular project files; you decide whether to commit them. `init` never creates `.sitrepd/current.json` or starts tracking, and `install-skill` installs only the Skill.

### Handoff, Shared Service, Follow-Up Chaining & Untracking

Both main agents and sub-agents can report via CLI (`sitrepd` or `node /path/to/sitrepd/dist/src/cli.js`) or MCP. Follow-up CLI reporting resolves task IDs in order from explicit `--task`, then process `SITREPD_TASK` (erroring only when actually used with an invalid value), then the matching-service workspace pointer. Follow-up reports pinned with explicit `--task` or `SITREPD_TASK` never inherit `port`, `data_dir`, `actor`, or stage from the pointer, while unpinned follow-ups keep the original workspace binding. To target a custom service, pass `--port` / `--data-dir` or set `SITREPD_PORT` / `SITREPD_DATA_DIR`, where CLI flags take precedence over environment variables and then system defaults. `start` accepts optional `--project <name>` and `--parent-task <task_id>`, always ignores `SITREPD_TASK`, uses only an explicit `--task` when provided, and otherwise always generates a new task ID (never selecting a service or reusing a task ID from the pointer). Even an invalid `SITREPD_TASK` never blocks `start`. If `SITREPD_TASK` differs from the new task ID, `start` prints a reminder because `SITREPD_TASK` still affects later reporting and `resume`, so subsequent commands must update `SITREPD_TASK` or pass an explicit `--task` or positional ID. `start` writes `.sitrepd/current.json` (including `project` when set) at the repo root or `--workspace`, and inside a Git repository appends `/.sitrepd/` to local `.git/info/exclude` (requiring `git` to verify `.sitrepd/` is ignored). A workspace pointer lock is automatically reclaimed if its holder exits or the lock file is older than 15 seconds. To start a parallel task without replacing the main binding, use `start --no-bind` with a new `--task`. A normal `start` that rebinds away from another `running`/`waiting` task warns with the previous ID. For CLI reporting, pin follow-up reports per session with `--task=<id>` or a per-session `SITREPD_TASK=<id>` (`SITREPD_TASK` applies to CLI only, not MCP). Chaining a follow-up task with `start` never requires running `unset` first, though later reporting and `resume` still need an updated `SITREPD_TASK` or an explicit `--task` or positional ID. `sitrepd use <task_id>` also records the bound task's `project` in the pointer. Explicit main-trunk `--subtopic` updates sync the pointer only when the service port, data directory, and task ID all match, and subsequent reports omitting `--subtopic` prefer the server-side stage. For a non-`start` retry with an explicit `--event-id`, omitting `--actor`, `--subtopic`, or `--base-version` reuses the original event's values, while explicit changes still return `409 EVENT_ID_CONFLICT`. `parent_task` must reference an existing prerequisite task and share the same `project` when both specify one (otherwise HTTP `409` `INVALID_PARENT_TASK`, distinct from intra-task `--parent`, which targets an event). Tasks without a `project` appear under **Standalone**.

- **Resume first & share one `running` task** — `sitrepd resume` (alias `brief`) resolves the target from explicit positional `<task_id>`, then `SITREPD_TASK`, then the matching-service workspace pointer. When pinned via positional `<task_id>` or `SITREPD_TASK`, `resume`/`brief` selects its service independently instead of reading `port` or `data_dir` from the pointer. When no target is resolved, it automatically selects the sole active (`running`/`waiting`) task, and otherwise lists candidates. When `.sitrepd/current.json` exists, start every new session with `sitrepd resume` to inspect main-track `actor`, `project`, `parent_task`, `base_version`, grouped adopted milestones and `dropped` paths (preserving `actor`/`seq`, full `detail` for the 5 most recent milestones, and up to 240 characters plus an ellipsis for older ones), open problems, pending ask, and `next`. Codex, Claude Code, and other CLI/MCP-capable agents share the same local service and workspace binding and continue reporting to the same `running` task with their own `--actor codex` or `--actor claude-code`. Over MCP, pass `actor` on `report_event`. `get_task` preserves its raw fields (`project`, `parent_task`, `version`, `status`, `stage_count`, `problem_counts`, `open_problems`, `pending_ask`, `next`, optional `subagent_states` keyed by branch name with `event_id`/`seq`/`actor`/`text`/`next`/`outcome?`/`updated_at`, and `events`) and MCP never manages the workspace pointer. Still use `get_task` to inspect parent nodes when diagnosing `INVALID_PARENT_ID`, because `resume` lists active subagents separately, excludes unadopted subagent progress from the adopted section, and does not contain the full raw history.
- **Sub-agent reporting boundaries** — Passing `--subagent` requires explicit `--task` or `SITREPD_TASK` and never infers an ID from the shared workspace pointer. Sub-agents may only submit `progress`, `problem`, `decision`, or `resolve`. Attaching `subagent` to `ask`, `answer`, or `finish` returns `403 SUBAGENT_FORBIDDEN` consistently across HTTP, CLI, and MCP without changing task state or version (a declared-field constraint, not identity authentication). Only the main agent manages pending asks or closure while sub-agents report branch progress for the main agent to summarize. Sub-agent events do not overwrite main-track `actor`, `next`, or `subtopic`, but still advance task `version`, `last_event`/`updated_at`, and problem state (unresolved problems still block `done`). A sub-agent `resolve` without `outcome` defaults to `adopted` and does not reappear as an active branch.
- **`waiting` state** — Use `ask` only when a human decision is genuinely required. While a task is `waiting`, wait for a real reply in the **original host session** and submit `answer --ref <id>`; never fabricate a reply or jump directly to `progress`.
- **Ended bound task (`done` / `failed` / `cancelled`)** — When `resume` detects a workspace-bound ended task and there is substantial new work, the taking-over agent follows the prompt and automatically chains a new task via `sitrepd start "<new goal>" --project "<original project>" --parent-task "<previous_task_id>" --actor "<your-agent>" --next "<first step>"` (omitting `--project` if the original task had none). Because `start` always ignores `SITREPD_TASK`, no `unset` step is needed, though later reporting and `resume` still need an updated `SITREPD_TASK` or an explicit `--task` or positional ID. Suggested handoff, follow-up, and untrack command templates automatically include non-default `--port` / `--data-dir` and explicit non-local `--workspace`, using placeholders for unsafe paths or special-character values while raw values stay in JSON. When targeting the same service you can also omit `--project` to inherit it from the matching pointer. `up`, `restart`, `down`, `start`, `mcp`, `replay`, pinned follow-ups, and pinned `resume`/`brief` never select a service from the pointer, and `start` never reuses a task ID from the pointer. Once the service is chosen, `start` can inherit `project` from a matching pointer when `--project` is omitted, while `--parent-task` is never inherited.
- **Read-only `resume` & `--json` fields** — `resume` is strictly read-only and never creates a task. Inspecting history by explicit positional `task_id` (`sitrepd resume <task_id>`) does not prompt for a follow-up. In `--json` mode, `resume` includes `recent` (the 5 most recent non-`start` full summaries), `active_subagents` (still-open branches, excluding `adopted`/`dropped` branches and sub-agent `resolve` events omitting `outcome`, which default to `adopted`), `handoff_command`, `ended` (boolean), and `follow_up_hint` (`{ parent_task, project, command, untrack_command }`, with `project` set to `null` if Standalone), which is returned **only** when implicitly selecting a workspace-bound ended task and is `null` in all other cases.
- **Ongoing `progress` vs. `finish`** — During ongoing iteration, a single reply, stage delivery, or commit submits `progress` with `--detail` verification results and `--next`, keeping the task `running` (never opening a new task per turn). Submit `finish` (`done` requires `--evidence`, `failed`, or `cancelled`) only when the user explicitly confirms closure, acceptance wrap-up, or starting the next independent major phase.
- **Stop auto-reporting anytime (`sitrepd untrack`)** — `sitrepd untrack [--workspace <dir>] [--port <port>] [--data-dir <dir>]` supports verifying the binding against the port and data directory while still removing only the validated `.sitrepd/current.json` pointer. It does not delete `AGENTS.md`/`CLAUDE.md`, service data, or task history, and does not end the task; subsequent ordinary conversations simply stop auto-reporting.

### Recommended Phased Command Flow

Run each stage separately as needed so you do not accidentally clear your workspace binding right after starting:

1. **One-time setup** (sync Skill and add fenced project instructions):

```sh
sitrepd install-skill
sitrepd init --dry-run
sitrepd init
```

2. **Start tracking a task** (starts the local service on demand and writes `.sitrepd/current.json`):

```sh
sitrepd start "Migrate auth tokens to short-lived JWTs" --project "Auth" --next "Audit refresh token flow" --open
```

3. **Resume and hand off the same `running` task across agents**

```sh
# Start of a resumed or handed-off session
sitrepd resume

# Continue the same running task across Codex and Claude Code
sitrepd progress "Refresh flow audited" --actor "codex" --detail "Verified token rotation in 14 auth integration tests." --next "Implement short-lived signing"
sitrepd progress "Short-lived JWT signing complete" --actor "claude-code" --detail "Auth suite 28/28 passed with 15m TTL." --next "Wait for rollout review"
```

Run the separate follow-up command below only after the bound task has already ended (`done`, `failed`, or `cancelled`) and substantial new work begins. Replace `"<previous_task_id>"` with the actual previous task ID, and do not copy-paste it together with the `running` commands above so you do not create a new task by mistake. `start` ignores `SITREPD_TASK` and creates a new task directly without `unset`, while later reporting and `resume` still need an updated `SITREPD_TASK` or an explicit `--task` or positional ID if that variable is set.

```sh
# Ended bound task only (done/failed/cancelled)
sitrepd start "Add token revocation endpoint" --project "Auth" --parent-task "<previous_task_id>" --actor "claude-code" --next "Design revocation store"
```

4. **Stop auto-reporting anytime** (removes only `.sitrepd/current.json` without ending the task):

```sh
sitrepd untrack
```

## Isolated Live Troubleshooting Drill

The live troubleshooting drill below uses a real model session and runs against an isolated workspace, data directory, and port so it never alters your original repository's `.sitrepd/current.json` binding or production data. For a deterministic replay without an LLM, run `npm run demo:en` (equivalent to `sitrepd serve --temp --demo --seed --lang en`, loading the 24-event **Help Center Migration** project from `demo/project-en.ndjson`) or `npm run demo` (Chinese **帮助中心迁移** in a separate fresh temporary database), both opening directly on the L1 Project / Task Map with UI language toggled independently via `EN` / `中` (see the [README](../README.md)).

First, in a POSIX shell, create a unique temporary directory with a `ws` workspace subdirectory, print its actual path, and start the drill task with data stored under its `data` subdirectory (replace `/opt/sitrepd` with your local `sitrepd` path).

```sh
drill=$(mktemp -d) || exit 1
mkdir "$drill/ws"
printf '%s\n' "$drill"
node /opt/sitrepd/dist/src/cli.js start \
  "Import roster with only \"Alice\" using strict JSON parsing" \
  --next "Test strict JSON parsing on [\"Alice\",]" \
  --subtopic "Import Roster" \
  --workspace "$drill/ws" \
  --data-dir "$drill/data" \
  --port 4318 \
  --open
```

Then, in Claude Code, replace `<DRILL_DIR>` with the unique temporary path printed above without assuming another session has the same environment variable, and submit the prompt below verbatim (adjusting `/opt/sitrepd` if installed elsewhere). In Codex CLI, replace `/agent-report` with `$agent-report`. Because this is a self-contained drill, the prompt explicitly asks the agent to close the drill task once verified.

```text
/agent-report Continue the isolated sitrepd drill already started in workspace <DRILL_DIR>/ws (data dir <DRILL_DIR>/data, port 4318) using node /opt/sitrepd/dist/src/cli.js with --workspace "<DRILL_DIR>/ws" --data-dir "<DRILL_DIR>/data" --port 4318 on every command. Do not modify any project files or the current repository's .sitrepd/current.json binding. First run resume against that isolated workspace, then test the string ["Alice",] with a local strict JSON parser where the goal is to import only "Alice". When parsing fails, switch to stage "Fix Format" (--subtopic "Fix Format"), first try appending null after the trailing comma and check whether the result satisfies the goal, then try removing the trailing comma and re-test. Report both options, each outcome, and the final verification evidence, then finish the task.
```

Inspect the L2 Execution Canvas at [`http://127.0.0.1:4318/`](http://127.0.0.1:4318/) to verify the Stage frames (each displaying only the stage name and time with a tight dashed outline around its nodes) and both branches. The drill task has no `project`, so it appears under **Standalone** in the project-grouped drawer (click a project title to open the L1 Project / Task Map, or a task row to enter L2 directly). On L1, click a project card to open L2, or use the eye button or right-click to preview a summary. From L2, click the top-left project breadcrumb to return to L1, press `Esc` to close popovers, fit the view, then return to L1, or open `?project=<name>`, `?project=<name>&task=<id>`, or legacy `?task=<id>` directly (`task` takes precedence).

- Both troubleshooting options should branch from the same `problem` node via `parent_id`, and each result should point to its own option via `parent_id`.
- Appending `null` introduces an extra array element, so that branch should be marked `outcome: "dropped"` and terminate cleanly with no outgoing edge.
- Removing the trailing comma satisfies the goal, so it should submit `resolve` with `ref` closing the original `problem` and re-test `evidence`. Click the `resolve` node to inspect the evidence and any optional `detail` or `files` in the L3 Node Inspector, and confirm that only the adopted path merges into the final `finish` node.

When finished with the drill, run `down` in the original shell using the same `drill` variable to stop the isolated daemon, then keep or manually clean up that unique temporary path as needed.

```sh
node /opt/sitrepd/dist/src/cli.js down --data-dir "$drill/data" --port 4318
```

To pause automatic reporting without uninstalling, run `sitrepd untrack`. To fully uninstall, remove only the added MCP entry, installed Skill file (global or project), fenced `<!-- sitrepd:begin -->` … `<!-- sitrepd:end -->` instruction block, and `.sitrepd/current.json` pointer, then start a fresh session. Existing service data remains in your local data directory.

## Development Verification Scope

The table below records initial host integration checks for the stdio MCP adapter. The current automated test record lives in [Verification Record](verification.md). Newly added CLI commands, daemon management, and opt-in MCP `--auto-start` were not part of this initial host verification pass.

Both sample configs were checked against the official host documentation linked above and verified locally on Windows using an isolated project and temporary user configuration (replacing the adapter absolute path, port, and data directory without touching global user settings).

| Check | Observation |
|---|---|
| Real MCP SDK client launching the adapter via both sample configs | Handshake and discovery of both tools succeeded. Simulated first event returned `seq=1, duplicate=false`, and `get_task` read back `running`, version `1`. |
| Claude Code 2.1.348 | `claude plugin validate .claude/skills` passed. `claude mcp get sitrepd` recognized the project config, and enabling the server with session-scoped test settings showed `Connected`. Tool calls were not executed from a live Claude model session. |
| Codex CLI 0.178.0 | `codex mcp get sitrepd` recognized the project stdio config. [`app-server`](https://learn.chatgpt.com/docs/app-server) `skills/list` discovered the repo-level Skill. A temporary thread discovered and invoked both tools, writing and reading back version `1` without running an LLM turn. |

Live execution on a Linux host, autonomous Skill adherence by models in either host, and full human Q&A end-to-end flows were not exercised in this pass.
