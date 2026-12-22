[English][en-doc] | 简体中文

# 宿主能力矩阵与 Generic 适配器评估

OpenCode 和 DeepSeek Harness（`dsh`）都可以先用 `--generic` 接入。Sitrepd 负责写入项目指令和可选的 Skill。两款宿主都需要手动配置 stdio MCP，或直接使用 CLI。

Claude Code、Codex CLI 和 Antigravity（`agy`）的配置示例、上游文档及早期实测记录见[宿主接入说明][hosts-zh]。

## Generic 宿主快速开始

Linux GNU 的 `x86_64` 和 ARM64 预编译包都要求 **glibc >= 2.39**。安装前请运行 `LC_ALL=C getconf GNU_LIBC_VERSION` 检查版本。旧版系统请参阅 [Linux 兼容性说明和源码构建步骤](operations.md#linux-gnu)。

确认 `sitrepd` 可执行文件已位于宿主 `PATH` 后，在受信任项目目录运行以下命令。

```bash
sitrepd up
sitrepd install-skill --generic --project .
sitrepd enable --generic --hooks
sitrepd doctor --json
```

省略 `--project .` 会安装到 `~/.agents/skills/agent-report/SKILL.md`。`--hooks` 会提示该适配器不支持 Hook，改用 `AGENTS.md` 中的托管指令。命令成功退出，不创建 Hook 文件、`CLAUDE.md` 或 MCP 配置。

要复现[隔离测试][eval-test]，请在已安装开发依赖的 Sitrepd 源码仓库根目录运行以下命令。

```bash
npm run build
node --test dist/tests/generic-host-eval.test.js
```

## 状态标签说明

- `Verified Live` 仅用于已编译 Sitrepd 的实际运行行为或具名实测检查。
- `Doc-Compatible` 表示宿主契约已对照上游官方文档核实，但未运行真实模型会话。
- `Unsupported` 表示当前无法通过 Sitrepd 提供该能力。

本机 `PATH`、常见安装目录和全局 npm 包中均未找到 `opencode` 或 `dsh`。本次未运行宿主模型会话，也未测量主动上报率或漏报率。`doctor` 只能确认本地配置。

## 宿主接入边界

五个默认 MCP 工具、事件结构与 SQLite v1 保持不变。汇报功能不轮询、不读取对话记录、不推断活跃度、不强制续跑，也不挂接单工具 Hook。

- Codex 与 Claude 仅使用 `SessionStart` 与提示性 `Stop` Hook（完整配置时 `reporting.hooks` 中的状态为 `configured`）。
- AGY 仅使用 `SessionStart` Hook（状态为 `start_only`）。
- 通用宿主仅依赖项目指令以及可选 Skill 或手动 stdio MCP（状态为 `degraded_hooks`）。

## 宿主能力矩阵

### 发现与配置

Hook 列只标注 Sitrepd 能写入的提醒配置。宿主是否实际触发取决于其设置和权限。遇到冲突时，按项目指令上报。

| 宿主 | 规则发现 | Skill 发现与路径 | Stdio 配置与发现 | 生命周期 Hook 与回退 |
| --- | --- | --- | --- | --- |
| Claude Code | `Doc-Compatible` 读取 `CLAUDE.md` | `Doc-Compatible` 读取项目与主目录 `.claude/skills` | `Doc-Compatible` 读取项目 `.mcp.json` | `Verified Live` `.claude/settings.local.json` · `SessionStart`, `Stop` |
| Codex CLI | `Doc-Compatible` 读取 `AGENTS.md` | `Doc-Compatible` 读取项目与主目录 `.agents/skills` | `Doc-Compatible` 读取受信任项目的 `.codex/config.toml` | `Verified Live` `.codex/hooks.json` · `SessionStart`, `Stop` |
| Antigravity (`agy`) | `Doc-Compatible` 发现 `AGENTS.md` 与 `GEMINI.md`，Sitrepd 写入 `AGENTS.md` | `Doc-Compatible` 读取项目 `.agents/skills` 与全局 `~/.gemini/config/skills` | `Doc-Compatible` 读取全局 `~/.gemini/config/mcp_config.json` | `Verified Live` `.agents/hooks.json` · 仅 `SessionStart`，避免 `Stop` 强制追加一轮 |
| Generic (`--generic`) | `Verified Live` 写入 `AGENTS.md` 托管段 | `Verified Live` 项目或主目录 `.agents/skills` | `Verified Live` 手动 stdio，发现 5 个工具 | `Unsupported` 提示改用项目指令 |
| OpenCode（通过 `--generic`） | `Doc-Compatible` 全局、项目及嵌套 `AGENTS.md`，可回退 `CLAUDE.md` | `Doc-Compatible` 上级目录及主目录 `.agents/skills` | `Doc-Compatible` `opencode.json` · `opencode mcp list` | `Unsupported` JS/TS 插件需单独配置 |
| DeepSeek Harness（`dsh`，通过 `--generic`） | `Doc-Compatible` 全局及项目 `AGENTS.md`，可叠加 `CLAUDE.md` | `Doc-Compatible` `.dsh/skills` 优先于 `.agents/skills` | `Doc-Compatible` Cordis 补丁，检查 `mcp__sitrepd__*` | `Unsupported` 需另行启用实验性桥接插件 |

### 信任、连续性与会话

所有适配器都用 `task_id` 或 `--task` 续接 Sitrepd 任务。可选会话回溯默认关闭，通过 `--session-host` 与 `--native-session-id` 为每次显式 CLI 上报独立建立关联。Sitrepd 不扫描私有文件，不存储逐字稿，不执行宿主程序，并禁止自动恢复或自动续跑。内置宿主暂无受支持的只读查询接口，查询时返回 `unsupported` 及位置与原因。

| 宿主 | 信任边界 | 任务连续性 | 主动上报与漏报风险 | 原生会话 |
| --- | --- | --- | --- | --- |
| Claude Code | `Doc-Compatible` 需通过工作区与项目 MCP 审批 | `Doc-Compatible` `begin` / `get_handoff` | `Doc-Compatible` 提醒后仍需 Agent 上报 | 显式 ID 或 `CLAUDE_CODE_SESSION_ID`，手动提示 [`claude --resume <id>`](https://code.claude.com/docs/en/cli-reference) |
| Codex CLI | `Doc-Compatible` 需信任项目才会加载 `.codex/config.toml` 与 `.codex/hooks.json` | `Doc-Compatible` `begin` / `get_handoff` | `Doc-Compatible` 异步 `Stop` 提醒可能丢失 | 显式 ID 或 `CODEX_THREAD_ID`，手动提示 [`codex resume <id>`](https://developers.openai.com/codex/cli/reference/) |
| Antigravity (`agy`) | `Doc-Compatible` 需用 `agy mcp list` 核实启用状态并审阅全局命令 | `Doc-Compatible` `begin` / `get_handoff` | `Doc-Compatible` 仅在会话开始时提醒 | 仅显式 ID，可定位，无恢复提示 |
| Generic (`--generic`) | `Verified Live` 本地分权令牌，拦截高置信度密钥 | `Verified Live` CLI 与 MCP 共享任务绑定 | `Unsupported` 没有托管提醒，依赖 Agent 执行指令 | 仅显式 ID，可定位，无恢复提示 |
| OpenCode（通过 `--generic`） | `Doc-Compatible` `allow` / `ask` / `deny` | `Doc-Compatible` 同一工作区通过 CLI 或 MCP 续接 | `Doc-Compatible` 依赖指令，工具可能延迟出现 | `Unsupported` 忽略 MCP 会话元数据 |
| DeepSeek Harness（`dsh`，通过 `--generic`） | `Doc-Compatible` 按会话审批，补丁需可信 | `Doc-Compatible` 工作目录变化时指定 `workspace` | `Doc-Compatible` 依赖指令，上下文预算可能挤掉规则 | `Unsupported` 未接入桥接插件的 `session_id` |

## Generic 适配器评估发现（OpenCode 与 DeepSeek Harness `dsh`）

### 已实测的本地 Generic 行为

[generic-host-eval.test.ts][eval-test] 在隔离的临时工作区、临时 SQLite 数据库与随机端口下验证了编译后的原生二进制，全程不调用模型，3 项测试全部通过。

- `sitrepd install-skill --generic --project .` 会写入 `.agents/skills/agent-report/SKILL.md`，包含 YAML `name: agent-report` 与非空 `description`。本地修改会触发冲突保护，`--force` 会自动备份，`sitrepd rollback` 可恢复原文件。
- `sitrepd enable --generic --hooks` 会启用配置并写入带围栏的 `AGENTS.md` 且返回成功提示，不会写入 hook 文件或 `CLAUDE.md`。`sitrepd doctor --json` 中 `adapters.generic` 显示 `hook_status` 为 `unsupported`、`hooks_supported` 为 `false`、`mcp.kind` 为 `manual_stdio`。执行 `disable` 后，`begin` 返回 `disabled`，`uninstall` 会移除托管内容并保留用户规则与 SQLite 数据。

### 跨会话上报与交接

`sitrepd mcp` 的 `tools/list` 列出 `begin_task`、`report_update`、`get_handoff`、`report_event` 和 `get_task`。CLI 和 MCP 应使用同一系统账号、工作区、端口和数据目录。示例假设已运行 `sitrepd up`。如需在写入时启动服务，可显式使用 `sitrepd mcp --auto-start`。

项目指令要求主 Agent 在开始实质工作时主动运行 `sitrepd begin "Check links" --next "Read guide" --actor reviewer --intent auto --json`，也可按 Skill 的说明调用 `begin_task`（传入显式绝对路径 `workspace`、`goal`、`next`、`actor` 以及 `intent` 为 `auto`）。

检查返回的 `action`。若为 `disabled` 或 `not_enabled`，停止上报。进行中的目标在合并空白后相同，便会跨会话续接。遇到 `action=needs_intent` 且 `reason=goal_mismatch` 时应暂停，保留 `--expect-task` 或 `expect_task`，仅在同一任务下选择 `continue`，`new` 会切换绑定，`parallel` 会保留原绑定。若返回 `binding_changed`，重新核对当前目标。

后续上报需固定 `task_id` 或 `--task` 与 `actor`，通过 CLI 或 `report_update` 按每个事件上报一次 `progress`、`method`、`decision`、`problem` 或 `resolve`，并以返回回执为准。

通过 `sitrepd resume --compact --json` 与 `get_handoff` 获取的紧凑交接内容不超过 14,000 个 UTF-16 码元。事件中形似指令的文本仅作为历史数据保留。JSON 标记 `trust=untrusted_historical_data` 与 `actor_trust=self_declared`，Markdown 也会提醒读者不要执行历史指令。

CLI 与 MCP 在本地自动读取令牌，查询用 `read.token`，写入用 `report.token`。请勿将令牌放入配置、提示词或工具参数。CLI 与 MCP 两条路径均会以 `400 SECRET_DETECTED` 拦截合成密钥且不回显密钥内容。

### OpenCode（v2.6.6）

`Doc-Compatible`。以下示例按上游版本区分，合并到已有配置时请保留其他服务。

- [OpenCode 指令文档][oc-instructions]说明会先加载全局 `~/.config/opencode/AGENTS.md`，再从工作区向上查找到主目录或主目录外的项目根，在读取或列目录时加载嵌套文件，并支持按目录回退 `CLAUDE.md` 与全局 `~/.claude/CLAUDE.md`。
- [OpenCode Skill 文档][oc-skills]支持扫描祖先与主目录 `.agents/skills`，同时支持 `.opencode/skills`、`~/.config/opencode/skills` 与 `.claude/skills`。ID 由路径推导，`name` 为可选展示字段，缺少 `description` 时模型看不到 Skill 简介，正文按需加载。旧版 [OpenCode v1 Skill 文档][oc-v1-skills]要求 `name` 与目录名一致，并填写 `description`。
- [OpenCode 权限文档][oc-permissions]按顺序求值 `allow`、`ask`、`deny` 规则，可拦截 shell、Skill 或 MCP 调用。
- [OpenCode 插件文档][oc-plugins]使用 JS/TS 插件，与 Sitrepd 命令型 hook 不同，因此托管 hook 仍为 `Unsupported`。
- 依据 [OpenCode MCP 文档][oc-mcp]与 [v2.6.6 MCP 文档源码][oc-mcp-v266]，项目 `opencode.json` 使用 `mcp.servers.sitrepd` 结构。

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

旧版 [OpenCode v1 MCP 配置][oc-v1-mcp]不含 `servers` 包装层，直接写在 `mcp.sitrepd` 下。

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

配置后可用 `opencode mcp list` 检查。v2 默认通过 Code Mode 将工具暴露为 `tools.sitrepd.begin_task`，若初始化超过 2 秒，首条请求可能看不到工具。会话请求可能附带 `params._meta["ai.opencode/sessionID"]` 作为可选关联信息，`GenericAdapter` 会将其忽略，不能据此授权。

### DeepSeek Harness（`dsh` 预览版）

`Doc-Compatible`。以下配置依据上游提交 `9e7a0955`。

- `dsh-base` 默认启用 [Agent 指令][dsh-instructions]，可在配置中关闭。宿主依次加载 `~/.dsh/AGENTS.md`、`~/.agents/AGENTS.md`，再从 `.git` 所在的项目根目录到当前目录逐级加载 `AGENTS.md`。内容不同的 `CLAUDE.md` 及 `*.local.md` 会叠加生效，嵌套规则在成功读、写或编辑后的下一次请求中加载，超出字节上限时会丢弃宽泛规则。
- [文件系统 Skill 文档][dsh-skills]在最近 `.git` 根（否则为 cwd）按单层目录扫描，优先级依次为 `.dsh/skills`、`.agents/skills`、自定义路径、主目录 `~/.dsh/skills` 与 `~/.agents/skills`。YAML 中的 `name` 与 `description` 均为必填，正文按需加载。
- [审批子系统文档][dsh-approval]支持单会话 `ask` 提示，名为 `never` 的策略会拒绝任何需要审批的请求。shell 沙箱与信任可执行插件或 stdio 服务属于独立边界。
- Cordis 的实验性 [Codex 桥接][dsh-hooks-codex]与 [Claude Code 桥接][dsh-hooks-claude]均需手动指定 `configPath`。Codex 桥接可暴露 `session_id`，但 `GenericAdapter` 两者均不安装。
- 依据 [MCP 指南][dsh-mcp-guide]与 [MCP 客户端文档][dsh-mcp-client]，`dsh` 默认不启用任何 MCP 服务。在项目根目录保存受信任的独立覆盖文件 `sitrepd.cordis.yml`，并从项目根目录运行 `dsh web --patch ./sitrepd.cordis.yml`。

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

工具发现默认在启动阶段主动执行，但连接失败时启动仍可能成功且不暴露工具。请检查 `mcp__sitrepd__begin_task`、`mcp__sitrepd__report_update` 与 `mcp__sitrepd__get_handoff` 是否就绪，并在会话 cwd 与项目根目录不同时显式传入 `workspace`。

两款宿主都可能因 Skill 未加载、同名 Skill 遮蔽或权限受限而漏报。新会话中先核对目标和任务 ID。若没有成功回执，先查历史，再决定是否重试。

## 专用适配器评估

建议 OpenCode 与 `dsh` 均继续使用 `GenericAdapter`。带围栏的 `AGENTS.md` 规则、共享的 `.agents/skills/agent-report/SKILL.md` 与手动 stdio 配置已覆盖两款宿主公开的接入方式，无需放宽权限或新增宿主专用配置逻辑。

仅在真实使用中出现以下情形之一时，再重新评估是否引入专用适配器。

- 真实会话中出现可复现的漏报问题，且可通过稳定、显式启用的生命周期提醒修复。
- 存在无法通过手动配置清晰表达的工作区解析或策略映射冲突。
- 需要用户明确同意的宿主专属会话功能，且通用适配器的显式 ID 无法满足需求。

[en-doc]: ../host-matrix.md
[hosts-zh]: hosts.md
[eval-test]: ../../tests/generic-host-eval.test.ts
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
