English | [简体中文][zh-doc]

# Host Matrix and Generic Adapter Evaluation

For OpenCode and DeepSeek Harness (`dsh`), start with `--generic`. Sitrepd writes project instructions and an optional skill. Use the CLI directly or configure stdio MCP manually in either host.

See [host setup][hosts-en] for Claude Code, Codex CLI and Antigravity (`agy`) examples, upstream references and earlier runtime checks.

## Quick Start for Generic Hosts

Prebuilt Linux GNU binaries require **glibc >= 2.39** on both `x86_64` and ARM64. Check with `LC_ALL=C getconf GNU_LIBC_VERSION` before installing. For older hosts, see the [Linux compatibility notes and source build steps](operations.md#linux-gnu).

Run these commands in a trusted project directory after ensuring the `sitrepd` binary is on your host `PATH`.

```bash
sitrepd up
sitrepd install-skill --generic --project .
sitrepd enable --generic --hooks
sitrepd doctor --json
```

Omit `--project .` to install `~/.agents/skills/agent-report/SKILL.md`. With `--hooks`, Generic prints a fallback notice, writes a managed block in `AGENTS.md` and exits successfully. It creates no hook files, `CLAUDE.md` or MCP configuration.

To reproduce the [isolated tests][eval-test] without a model, run these commands in a Sitrepd checkout with development dependencies installed.

```bash
npm run build
node --test dist/tests/generic-host-eval.test.js
```

## Status Legend

- `Verified Live` applies only to actual compiled Sitrepd behavior or a named live runtime check.
- `Doc-Compatible` means the host contract was checked against upstream documentation with no live model session.
- `Unsupported` means the capability is unavailable via Sitrepd today.

Neither `opencode` nor `dsh` was found on `PATH`, in the common installation directories checked or in global npm packages. This evaluation ran no host model sessions and measured no reporting or drop-off rates. `doctor` can confirm local configuration only.

## Host Integration Boundaries

The five default MCP tools, event schema, and SQLite v1 remain unchanged. Reporting adds no polling, transcript access, inferred activity, forced continuation, or per-tool hooks.

- Codex and Claude use `SessionStart` and informational `Stop` hooks only (`configured` when complete).
- AGY uses `SessionStart` only (`start_only`).
- Generic hosts rely on project instructions plus optional Skill or manual stdio MCP (`degraded_hooks`).

## Host Capability Matrix

### Discovery and Configuration

The hook column covers reminder configuration written by Sitrepd. Actual dispatch depends on host settings and permissions. Follow project instructions if hooks conflict or are unavailable.

| Host | Rules discovery | Skill discovery and path | Stdio config and discovery | Lifecycle hooks and fallback |
| --- | --- | --- | --- | --- |
| Claude Code | `Doc-Compatible` Reads `CLAUDE.md` | `Doc-Compatible` Reads `.claude/skills` in project and home | `Doc-Compatible` Reads project `.mcp.json` | `Verified Live` `.claude/settings.local.json` · `SessionStart`, `Stop` |
| Codex CLI | `Doc-Compatible` Reads `AGENTS.md` | `Doc-Compatible` Reads `.agents/skills` in project and home | `Doc-Compatible` Reads trusted project `.codex/config.toml` | `Verified Live` `.codex/hooks.json` · `SessionStart`, `Stop` |
| Antigravity (`agy`) | `Doc-Compatible` Reads `AGENTS.md` and `GEMINI.md` while Sitrepd writes `AGENTS.md` | `Doc-Compatible` Reads project `.agents/skills` and global `~/.gemini/config/skills` | `Doc-Compatible` Reads global `~/.gemini/config/mcp_config.json` | `Verified Live` `.agents/hooks.json` · `SessionStart` only to avoid a forced turn on `Stop` |
| Generic (`--generic`) | `Verified Live` Writes fenced `AGENTS.md` | `Verified Live` Writes project or home `.agents/skills` | `Verified Live` Manual stdio, five tools listed | `Unsupported` Notice and fallback to project rules |
| OpenCode (via `--generic`) | `Doc-Compatible` Global, project and nested `AGENTS.md` with `CLAUDE.md` fallback | `Doc-Compatible` Ancestor and home `.agents/skills` | `Doc-Compatible` `opencode.json` · `opencode mcp list` | `Unsupported` JS/TS plugins require separate setup |
| DeepSeek Harness (`dsh`, via `--generic`) | `Doc-Compatible` Global and project `AGENTS.md` plus distinct `CLAUDE.md` | `Doc-Compatible` `.dsh/skills` precedes `.agents/skills` | `Doc-Compatible` Cordis patch, check `mcp__sitrepd__*` | `Unsupported` Experimental bridges are opt-in |

### Trust, Continuity, and Sessions

All adapters use `task_id` or `--task` for Sitrepd handoff. Optional session traceability is off by default and links explicit CLI reports independently via `--session-host` and `--native-session-id`. Sitrepd performs no private file scanning, transcript storage, or host execution, and forbids automatic resume or continuation. Built-in hosts currently have no supported read-only query API and return `unsupported` with location and reason.

| Host | Trust | Continuity | Unprompted reporting and gaps | Native sessions |
| --- | --- | --- | --- | --- |
| Claude Code | `Doc-Compatible` Requires workspace and project MCP approval | `Doc-Compatible` `begin` / `get_handoff` | `Doc-Compatible` Reminders still require agent action | Explicit ID or `CLAUDE_CODE_SESSION_ID`, manual [`claude --resume <id>`](https://code.claude.com/docs/en/cli-reference) |
| Codex CLI | `Doc-Compatible` Requires a trusted project for `.codex/config.toml` and `.codex/hooks.json` | `Doc-Compatible` `begin` / `get_handoff` | `Doc-Compatible` Async `Stop` reminder can be lost | Explicit ID or `CODEX_THREAD_ID`, manual [`codex resume <id>`](https://developers.openai.com/codex/cli/reference/) |
| Antigravity (`agy`) | `Doc-Compatible` Verify enabled server with `agy mcp list` and review the global command | `Doc-Compatible` `begin` / `get_handoff` | `Doc-Compatible` Start reminder only | Locate by explicit ID only. No resume hint. |
| Generic (`--generic`) | `Verified Live` Local scoped tokens and high-confidence secret rejection | `Verified Live` CLI and MCP share a task binding | `Unsupported` No managed reminder, relies on rules | Locate by explicit ID only. No resume hint. |
| OpenCode (via `--generic`) | `Doc-Compatible` `allow` / `ask` / `deny` | `Doc-Compatible` CLI or MCP in the same workspace | `Doc-Compatible` Rules only, tools may arrive late | `Unsupported` MCP session metadata ignored |
| DeepSeek Harness (`dsh`, via `--generic`) | `Doc-Compatible` Per-session approvals, trusted patch required | `Doc-Compatible` Pass `workspace` when directories differ | `Doc-Compatible` Rules only, byte limits can omit them | `Unsupported` Bridge `session_id` unused |

## Generic Adapter Evaluation Findings (OpenCode & DeepSeek Harness `dsh`)

### Verified Local Generic Behavior

The compiled native binary was tested in [generic-host-eval.test.ts][eval-test] using an isolated temporary workspace, temporary SQLite database, and ephemeral port with no model calls. All 3 tests passed.

- `sitrepd install-skill --generic --project .` writes `.agents/skills/agent-report/SKILL.md` with YAML `name: agent-report` and a nonempty `description`. Local edits trigger a conflict. `--force` backs up the file and `sitrepd rollback` recovers it.
- `sitrepd enable --generic --hooks` enables config and writes fenced `AGENTS.md` instructions with a success notice, without writing hook files or `CLAUDE.md`. `sitrepd doctor --json` reports `adapters.generic` with `hook_status` set to `unsupported`, `hooks_supported` set to `false`, and `mcp.kind` set to `manual_stdio`. After `disable`, `begin` returns `disabled`. `uninstall` removes managed pieces while keeping user rules and SQLite data.

### Reporting across sessions

`tools/list` on `sitrepd mcp` exposes `begin_task`, `report_update`, `get_handoff`, `report_event` and `get_task`. Use the same OS account, workspace, port and data directory for CLI and MCP. The examples assume you ran `sitrepd up`. To allow writes to start the service, use `sitrepd mcp --auto-start`.

The fenced rules tell the main agent to begin substantive work without waiting for a user reminder. Run `sitrepd begin "Check links" --next "Read guide" --actor reviewer --intent auto --json` or use the skill’s `begin_task` alternative with explicit absolute `workspace`, `goal`, `next`, `actor`, and `intent` set to `auto`.

Inspect `action` and stop on `disabled` or `not_enabled`. A matching running goal after whitespace normalization resumes across sessions. On `action=needs_intent` with `reason=goal_mismatch`, stop, keep `--expect-task` or `expect_task`, choose `continue` only for the same task, `new` to switch, or `parallel` to preserve the binding. If `binding_changed` is returned, verify the current goal again.

Pin `task_id` or `--task` along with `actor`, report `progress`, `method`, `decision`, `problem`, and `resolve` once per event via CLI or `report_update`, and rely on returned receipts.

Compact handoff via `sitrepd resume --compact --json` and `get_handoff` stays within 14,000 UTF-16 code units. Instruction-like event text remains historical data. JSON carries `trust=untrusted_historical_data` and `actor_trust=self_declared`, and Markdown warns against following instructions in past reports.

The CLI and MCP read `read.token` for queries and `report.token` for writes. Keep both out of configuration, prompts and tool arguments. Synthetic secrets are rejected with `400 SECRET_DETECTED` without echoing the secret on either channel.

### OpenCode (v2.6.6)

`Doc-Compatible`. Select the example for your version and merge it into the existing configuration, preserving other servers.

- [OpenCode instructions][oc-instructions] load global `~/.config/opencode/AGENTS.md` first, then search upward from the workspace to home or project root outside home, load nested files on read or list, and support per-directory `CLAUDE.md` and global `~/.claude/CLAUDE.md` fallbacks.
- [OpenCode skills][oc-skills] discover `.agents/skills` across ancestors and home alongside `.opencode/skills`, `~/.config/opencode/skills`, and `.claude/skills`. Skill IDs derive from the path, `name` is optional display metadata, `description` is required to advertise the skill, and the body loads on demand. Legacy [OpenCode v1 skills][oc-v1-skills] require a `name` matching the directory and a nonempty `description`.
- [OpenCode permissions][oc-permissions] evaluate ordered `allow`, `ask`, and `deny` rules that can block shell commands, skills, or MCP calls.
- [OpenCode plugins][oc-plugins] use JavaScript or TypeScript, so Sitrepd’s managed JSON command hooks remain `Unsupported`.
- [OpenCode MCP servers][oc-mcp] and the [v2.6.6 MCP source][oc-mcp-v266] define project `opencode.json` with `mcp.servers.sitrepd`.

```json
{
  "mcp": {
    "servers": {
      "sitrepd": {
        "type": "local",
        "command": ["sitrepd", "mcp"]
      }
    }
  }
}
```

Legacy [OpenCode v1 MCP configuration][oc-v1-mcp] omits the `servers` wrapper and uses `mcp.sitrepd` instead.

```json
{
  "mcp": {
    "sitrepd": {
      "type": "local",
      "command": ["sitrepd", "mcp"]
    }
  }
}
```

Verify registration with `opencode mcp list`. In v2 with the default Code Mode, tools are exposed as `tools.sitrepd.begin_task`, and the first request may miss tools if server startup exceeds 2 seconds. Session requests may include `params._meta["ai.opencode/sessionID"]` as optional correlation metadata, which `GenericAdapter` ignores. It grants no authority.

### DeepSeek Harness (`dsh` preview)

`Doc-Compatible` against upstream preview commit `9e7a0955`.

- `dsh-base` enables [agent instructions][dsh-instructions] by default. Profiles may disable them. The host loads `~/.dsh/AGENTS.md`, then `~/.agents/AGENTS.md`, then `AGENTS.md` files from the `.git` root down to the current working directory. Distinct `CLAUDE.md` content and `*.local.md` overlays are additive. Nested rules load on the next request after a successful read, write or edit. Byte limits can drop broader rules.
- [Filesystem skills][dsh-skills] scan one level deep under the nearest `.git` root (or cwd) where `.dsh/skills` outranks `.agents/skills`, followed by custom paths, then home `~/.dsh/skills` and `~/.agents/skills`. Both YAML `name` and `description` are required, and the skill body loads on demand.
- [Approval policy][dsh-approval] allows per-session `ask` prompts, while the policy named `never` rejects any request requiring approval. The shell sandbox is distinct from trusting executable plugins or stdio servers.
- Optional experimental Cordis hook bridges for [Codex][dsh-hooks-codex] and [Claude Code][dsh-hooks-claude] require an explicit `configPath`. The Codex bridge can expose `session_id`, but `GenericAdapter` installs neither bridge.
- Per [MCP memory guide][dsh-mcp-guide] and [MCP client README][dsh-mcp-client], `dsh` ships with no MCP servers enabled by default. Save a trusted standalone `sitrepd.cordis.yml` overlay in the project root and run `dsh web --patch ./sitrepd.cordis.yml` there.

```yaml
- insert:
    - id: mcp-sitrepd
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: sitrepd
        transport: stdio
        command: sitrepd
        args: [mcp]
        cwd: !!js process.cwd()
```

Discovery is eager by default, though startup may still succeed without tools if the connection fails. Check that `mcp__sitrepd__begin_task`, `mcp__sitrepd__report_update`, and `mcp__sitrepd__get_handoff` appear, and pass an explicit `workspace` argument if the session cwd differs from the project root.

In either host, a skipped or shadowed skill or a denied tool call can cause a missed report. Recheck the goal and task ID in a fresh session. If a receipt is missing, inspect history before retrying.

## Dedicated Adapter Assessment

Keep `GenericAdapter` for both OpenCode and `dsh`. Fenced `AGENTS.md` rules, the shared `.agents/skills/agent-report/SKILL.md` skill, and manual stdio configuration cover the documented contracts without broadening host permissions or adding host-specific configuration code.

Revisit a dedicated adapter only when one of three conditions is demonstrated in live use.

- Reproducible missed reports in live sessions that a stable, opt-in lifecycle reminder can fix.
- Workspace or permission conflicts that manual configuration cannot resolve.
- A need for host-specific session support beyond explicit Generic IDs, with user consent.

[zh-doc]: zh/host-matrix.md
[hosts-en]: hosts.md
[eval-test]: ../tests/generic-host-eval.test.ts
[oc-instructions]: https://opencode.ai/docs/instructions/
[oc-skills]: https://opencode.ai/docs/skills/
[oc-v1-skills]: https://opencode.ai/v1/docs/skills/
[oc-permissions]: https://opencode.ai/docs/permissions/
[oc-plugins]: https://opencode.ai/docs/plugins/
[oc-mcp]: https://opencode.ai/docs/mcp-servers/
[oc-mcp-v266]: https://github.com/anomalyco/opencode/blob/v2.6.6/services/site/src/docs/content/mcp-servers.mdx
[oc-v1-mcp]: https://opencode.ai/v1/docs/mcp-servers/
[dsh-instructions]: https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/context/agent-instructions/README.md
[dsh-skills]: https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/skill/skill-filesystem/README.md
[dsh-approval]: https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/docs/subsystems/approval.md
[dsh-hooks-codex]: https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/experimental/hooks-codex/README.md
[dsh-hooks-claude]: https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/experimental/hooks-claude-code/README.md
[dsh-mcp-guide]: https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/docs/user/guide/mcp-memory.md#bring-another-mcp-server
[dsh-mcp-client]: https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/mcp/mcp-client/README.md
