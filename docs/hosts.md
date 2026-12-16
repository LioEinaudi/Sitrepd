English | [简体中文](zh/hosts.md)

# Integrating Claude Code and Codex

Run `sitrepd` on your development machine (such as a Linux dev host) and launch your host CLI on the same machine under the same local OS user. Both the main agent and sub-agents can report through either the `sitrepd` CLI or the stdio MCP adapter. Every client submits events to the single local `sitrepd` HTTP service authenticated via `write.token`, and only that service writes to SQLite. Your browser connects to the read-only task canvas. See [README](../README.md) for SSH tunneling instructions.

## Build and Start on Demand

Follow the [README](../README.md) to install dependencies with `npm ci` and build with `npm run build` on Node.js 22.19+ so `dist/src/cli.js` and `dist/src/mcp.js` exist. When running CLI commands from another repository without a global `sitrepd` binary on `PATH`, invoke `node /path/to/sitrepd/dist/src/cli.js` directly (such as `node /opt/sitrepd/dist/src/cli.js`). You can start or reuse the local service silently with `sitrepd up` (or let `sitrepd start <goal> --next <step>` start it automatically on demand), restart a verified managed daemon (or start when offline) with `sitrepd restart`, inspect active tasks with `sitrepd status`, and stop the managed instance cleanly with `sitrepd down`. If `up` or `status` detects a different or missing `version` from `/api/health`, it prompts you to run `sitrepd restart`.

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
- **Safe updates** — Prints `installed`, `updated`, or `up-to-date` for each target. Updating replaces only the same-named `SKILL.md` file and never touches other Skills or host config files.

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

## Enable Reporting Explicitly

Enable `sitrepd` only when you explicitly ask the agent to track a long task, or when an active `.sitrepd/current.json` pointer already exists in the workspace. Installing the Skill alone does not guarantee that a model will report proactively on every run.

In daily long tasks, both main agents and sub-agents can report via CLI (`sitrepd` or `node /path/to/sitrepd/dist/src/cli.js`) or MCP. `start` accepts optional `--project <name>` and `--parent-task <task_id>`, creates a new task by default when `--task` is omitted, writes `.sitrepd/current.json` (including `project` when set) at the repo root or `--workspace`, and inside a Git repository appends `/.sitrepd/` to local `.git/info/exclude` (requiring `git` to be available to verify `.sitrepd/` is ignored). `up`, `restart`, `down`, `start`, `mcp`, and `replay` never pick a service (port or data directory) from the pointer. Once the service is chosen, `start` inherits `project` from a workspace pointer matching the same port and data directory when `--project` is omitted (explicit `--project` always wins, and `--parent-task` is never inherited). `sitrepd use <task_id>` also records the bound task's `project` in the pointer, and follow-up reporting commands select the task from a matching pointer when `--task` is omitted. `parent_task` must point to an existing prerequisite task, and when both tasks specify `project` they must share the same project or the service returns HTTP `409` `INVALID_PARENT_TASK` (distinct from intra-task `--parent`, which targets an event in the same task). Tasks without a `project` appear under **Standalone**. On session handover, start by running `sitrepd resume` (alias `brief`, resolving explicit `task_id`, then a matching pointer, then the sole active task, or listing candidates, and showing `project` and `parent_task`) or calling MCP `get_task`. Keep reports anchored on five mandatory checkpoints — kickoff, after tests or benchmarks, blockers or falsified approaches marked `dropped`, sub-agent dispatch and collection, and final handoff.

The live troubleshooting drill below uses a real model session and runs against an isolated workspace, data directory, and port so it never alters your original repository's `.sitrepd/current.json` binding or production data. For a deterministic replay without an LLM, run `npm run demo:en` (equivalent to `sitrepd serve --temp --demo --seed --lang en`, loading the 24-event **Help Center Migration** project from `demo/project-en.ndjson`) or `npm run demo` (Chinese **帮助中心迁移** in a separate fresh temporary database), both opening directly on the L1 Project / Task Map with UI language toggled independently via `EN` / `中` (see the [README](../README.md)).

First, in a POSIX shell, create a unique temporary directory with a `ws` workspace subdirectory, print its actual path, and start the drill task with data stored under its `data` subdirectory (replace `/opt/sitrepd` with your local `sitrepd` path).

```sh
drill=$(mktemp -d) || exit 1
mkdir "$drill/ws"
printf '%s\n' "$drill"
node /opt/sitrepd/dist/src/cli.js start \
  'Import roster with only "Alice" using strict JSON parsing' \
  --next 'Test strict JSON parsing on ["Alice",]' \
  --subtopic "Import Roster" \
  --workspace "$drill/ws" \
  --data-dir "$drill/data" \
  --port 4318 \
  --open
```

Then, in Claude Code, replace `<DRILL_DIR>` with the unique temporary path printed above without assuming another session has the same environment variable, and submit the prompt below verbatim (adjusting `/opt/sitrepd` if installed elsewhere). In Codex CLI, replace `/agent-report` with `$agent-report`.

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

Use `ask` only when a human decision is genuinely required, and submit `answer` only after receiving a real reply in the **original host session**.

To practice cross-session resumption, bind or note the `task_id` of an unfinished task, open a new session, invoke the Skill explicitly, and ask the agent to run `sitrepd resume` first (which returns `project`, `parent_task`, `base_version`, grouped adopted stage outcomes, dropped paths, open problems, pending questions, and `next`)—or call `get_task` over MCP to read raw `project`, `parent_task`, `version`, `status`, `stage_count`, `problem_counts`, `open_problems`, `pending_ask`, `next`, and `events`—before continuing. When diagnosing `INVALID_PARENT_ID`, use `get_task` because `resume` omits undecided branches. When diagnosing `INVALID_PARENT_TASK`, verify that the prerequisite task exists and shares the same `project` if both specify one.

For ongoing adoption, merge [`examples/project-instructions.md`](../examples/project-instructions.md) into your project's `CLAUDE.md` or `AGENTS.md`. To uninstall, remove only the added MCP entry, installed Skill file (global or project), instruction section, and `.sitrepd/current.json` pointer, then start a fresh session. Existing service data remains in your local data directory.

## Development Verification Scope

The table below records initial host integration checks for the stdio MCP adapter. The current automated test record lives in [Verification Record](verification.md). Newly added CLI commands, daemon management, and opt-in MCP `--auto-start` were not part of this initial host verification pass.

Both sample configs were checked against the official host documentation linked above and verified locally on Windows using an isolated project and temporary user configuration (replacing the adapter absolute path, port, and data directory without touching global user settings).

| Check | Observation |
|---|---|
| Real MCP SDK client launching the adapter via both sample configs | Handshake and discovery of both tools succeeded. Simulated first event returned `seq=1, duplicate=false`, and `get_task` read back `running`, version `1`. |
| Claude Code 2.1.348 | `claude plugin validate .claude/skills` passed. `claude mcp get sitrepd` recognized the project config, and enabling the server with session-scoped test settings showed `Connected`. Tool calls were not executed from a live Claude model session. |
| Codex CLI 0.178.0 | `codex mcp get sitrepd` recognized the project stdio config. [`app-server`](https://learn.chatgpt.com/docs/app-server) `skills/list` discovered the repo-level Skill. A temporary thread discovered and invoked both tools, writing and reading back version `1` without running an LLM turn. |

Live execution on a Linux host, autonomous Skill adherence by models in either host, and full human Q&A end-to-end flows were not exercised in this pass.
