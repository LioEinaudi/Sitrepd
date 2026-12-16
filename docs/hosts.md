English | [简体中文](zh/hosts.md)

# Integrating Claude Code and Codex

Run the `sitrepd` service on your development machine (for example, a Linux dev host) and launch your host CLI on the same machine under the same local OS user. Each host spawns its own stdio MCP adapter, and all adapters submit events to the single local `sitrepd` HTTP service. Your browser connects to the read-only task canvas—see [README](../README.md) for SSH tunneling instructions.

## Configure the MCP Adapter

Follow the [README](../README.md) to install dependencies and run `npm run dev` so the TypeScript build succeeds (`dist/src/mcp.js` exists) and the service stays running. The examples below assume `sitrepd` is installed at `/opt/sitrepd`; replace that path with the absolute path on your machine. If your host cannot resolve `node` on `PATH`, set `command` to the absolute path of your Node.js binary.

Merge the sample configuration into the **target project being reported on**, preserving any existing entries if the config file already exists. Each example registers a single MCP server named `sitrepd` targeting port `4317` and the default data directory `~/.local/share/sitrepd`. The adapter reads `write.token` directly from that directory—never put the write token into config files, prompts, or tool arguments.

| Host | Config file in target project root | Copy [Skill](../skills/agent-report/SKILL.md) to | Invoke at session start |
|---|---|---|---|
| Claude Code | [`.mcp.json`](../examples/claude/.mcp.json) | `.claude/skills/agent-report/SKILL.md` | `/agent-report` |
| Codex CLI | [`.codex/config.toml`](../examples/codex/.codex/config.toml) | `.agents/skills/agent-report/SKILL.md` | `$agent-report` |

> **Note:** Both [`skills/agent-report/SKILL.md`](../skills/agent-report/SKILL.md) and [`examples/project-instructions.md`](../examples/project-instructions.md) are currently authored in Chinese. You can use them as-is or adapt their wording to match your team's reporting language while keeping the exact tool and field names intact.

When running with a custom `--data-dir` or `--temp`, pass the **absolute directory path** printed at service startup to the adapter environment, and keep the port in sync. Both values must be strings; do not rely on the host expanding `~`.

For **Claude Code**, update `env` inside `mcpServers.sitrepd`:

```json
{
  "SITREPD_PORT": "4517",
  "SITREPD_DATA_DIR": "/srv/sitrepd/data"
}
```

For **Codex CLI**, set both keys under `[mcp_servers.sitrepd.env]`:

```toml
SITREPD_PORT = "4517"
SITREPD_DATA_DIR = "/srv/sitrepd/data"
```

## Verify Project Configuration

Open a fresh session from the root of the target project. Inspect config files, launch commands, and paths before approving any project-level MCP configuration. Tool execution remains governed by host approvals and organizational policies.

- **Claude Code**: Review the workspace and project MCP server trust prompt in your interactive session. Run `/mcp` inside the session or `claude mcp get sitrepd` in your terminal to inspect the project source and connection state. If it reports `Pending approval`, switch back to the interactive session to approve it. See [Claude Code MCP](https://code.claude.com/docs/en/mcp#project-scope) and [Claude Code Skills](https://code.claude.com/docs/en/skills) for format and discovery details.
- **Codex CLI**: Project-level config loads only for trusted projects. Run `codex mcp get sitrepd` to verify `stdio`, the adapter path, and enabled state; inside a session, run `/mcp` to inspect MCP servers and `/skills` to verify the Skill. See [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) and [Codex Skills](https://learn.chatgpt.com/docs/build-skills).

Both hosts should discover `report_event` and `get_task`. Tool discovery only confirms that the host can launch the stdio adapter—to confirm end-to-end persistence, submit an event and read it back. If the adapter reports an unconfirmed delivery (`DELIVERY_UNCONFIRMED` / `"未送达"`), verify that the local service is running, that the port and data directory match, and that the adapter has permission to read the data directory. Never print `write.token` while troubleshooting.

## Enable Reporting Explicitly

Installing the Skill alone does not guarantee that a model will report proactively on every run. The live troubleshooting drill below uses a real model session—run it against an isolated demo data directory. For a deterministic replay without an LLM, see the [README](../README.md).

In Claude Code, submit the prompt below verbatim (in Codex CLI, replace `/agent-report` with `$agent-report`):

```text
/agent-report Enable reporting for this exercise using a fresh task_id and subtopic "Import Roster". Test the string ["Alice",] with a local strict JSON parser; the goal is to import only "Alice". When parsing fails, switch to subtopic "Fix Format": first try appending null after the trailing comma and check whether the result satisfies the goal, then try removing the trailing comma and re-test. Report both options, each outcome, and the final verification evidence. Do not modify any project files.
```

Inspect the canvas to verify the sub-topic frames and both branches:

- Both troubleshooting options should branch from the same `problem` node via `parent_id`, and each result should point to its own option via `parent_id`.
- Appending `null` introduces an extra array element, so that branch should be marked `outcome: "dropped"` and terminate cleanly with no outgoing edge.
- Removing the trailing comma satisfies the goal, so it should submit `resolve` with `ref` closing the original `problem` and re-test `evidence`. Click the `resolve` node to inspect the evidence and confirm that only the adopted path merges into the final `finish` node.

Use `ask` only when a human decision is genuinely required, and submit `answer` only after receiving a real reply in the **original host session**.

To practice cross-session resumption, note the `task_id` of an unfinished task, open a new session, invoke the Skill explicitly, and instruct the agent: `"Resume task <task_id>: call get_task first to sync version, open_problems, and next, then continue reporting with the current subtopic."`

For ongoing adoption, merge [`examples/project-instructions.md`](../examples/project-instructions.md) into your project's `CLAUDE.md` or `AGENTS.md`. To uninstall, remove only the added MCP entry, Skill file, and instruction section, then start a fresh session. Existing service data remains in your local data directory.

## Development Verification Scope

The table below records initial host integration checks. The canvas upgrade preserved the original stdio entry point; see [Verification Record](verification.md) for the current automated test suite.

Both sample configs were checked against the official host documentation linked above and verified locally on Windows using an isolated project and temporary user configuration (replacing the adapter absolute path, port, and data directory without touching global user settings).

| Check | Observation |
|---|---|
| Real MCP SDK client launching the adapter via both sample configs | Handshake and discovery of both tools succeeded; simulated first event returned `seq=1, duplicate=false`; `get_task` read back `running`, version `1`. |
| Claude Code 2.1.348 | `claude plugin validate .claude/skills` passed; `claude mcp get sitrepd` recognized the project config; enabling the server with session-scoped test settings showed `Connected`. Tool calls were not executed from a live Claude model session. |
| Codex CLI 0.178.0 | `codex mcp get sitrepd` recognized the project stdio config; [`app-server`](https://learn.chatgpt.com/docs/app-server) `skills/list` discovered the repo-level Skill; a temporary thread discovered and invoked both tools, writing and reading back version `1` without running an LLM turn. |

Live execution on a Linux host, autonomous Skill adherence by models in either host, and full human Q&A end-to-end flows were not exercised in this pass.
