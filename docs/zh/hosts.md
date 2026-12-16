[English](../hosts.md) | 简体中文

# 在项目中接入 Claude Code 和 Codex

在 Linux 开发机上运行 sitrepd 服务，并在同一台机器、同一个本地用户下启动宿主 CLI。每个宿主自行拉起一个 stdio 适配器，所有适配器向同一服务提交简报。浏览器以只读画布展示任务，远程访问见 [README](./README.md)。

## 准备适配器

按 README 安装依赖，运行 `npm run dev` 完成构建并保持服务运行。确认有 `dist/src/mcp.js`。下面的路径示例假定本应用安装在 `/opt/sitrepd`，请改成你机器上的绝对路径。若宿主找不到 `node`，把 `command` 改成 Node 可执行文件的绝对路径。

在**需要汇报的那个项目**中合并配置。目标文件存在时保留原有条目。示例只配置一个名为 `sitrepd` 的服务，使用端口 `4317` 和默认数据目录 `~/.local/share/sitrepd`。适配器从该目录自行读取写入凭据。配置、提示词、工具参数里都不要填凭据。

| 宿主 | 项目根目录下的配置文件 | 复制 [Skill](../../skills/agent-report/SKILL.md) 到 | 在交互会话开头输入 |
|---|---|---|---|
| Claude Code | [`.mcp.json`](../../examples/claude/.mcp.json) | `.claude/skills/agent-report/SKILL.md` | `/agent-report` |
| Codex CLI | [`.codex/config.toml`](../../examples/codex/.codex/config.toml) | `.agents/skills/agent-report/SKILL.md` | `$agent-report` |

使用自定义目录或 `--temp` 时，将服务启动时显示的**绝对目录**填入适配器环境。端口改过也要同步。两个值都用字符串，不依赖宿主展开 `~`。

Claude Code 在 `mcpServers.sitrepd` 中替换 `env` 的值。

```json
{
  "SITREPD_PORT": "4517",
  "SITREPD_DATA_DIR": "/srv/sitrepd/data"
}
```

Codex CLI 在原有 `[mcp_servers.sitrepd.env]` 下设置这两项。

```toml
SITREPD_PORT = "4517"
SITREPD_DATA_DIR = "/srv/sitrepd/data"
```

## 验证项目配置

从目标项目根目录打开新会话。在启用任何项目配置前先检查文件、启动命令与路径。工具的正常使用仍受宿主审批和组织策略控制。

- **Claude Code** 在交互会话中审阅工作区和项目 MCP 服务的信任提示。用 `/mcp` 或终端的 `claude mcp get sitrepd` 检查项目来源与连接状态。看到 `Pending approval` 时回到交互会话处理。项目文件格式和 Skill 位置见 [Claude Code MCP](https://code.claude.com/docs/en/mcp#project-scope) 与 [Claude Code Skills](https://code.claude.com/docs/en/skills)。
- **Codex CLI** 只对受信任的项目加载项目级配置。用 `codex mcp get sitrepd` 检查 `stdio`、路径与启用状态，在会话中用 `/mcp` 查看服务，用 `/skills` 检查 Skill。项目配置和调用方式见 [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) 与 [Codex Skills](https://learn.chatgpt.com/docs/build-skills)。

应能发现 `report_event` 和 `get_task`。发现工具只说明宿主能加载适配器。要检查服务端读写，还需要实际提交并读回。若显示“未送达”，检查服务是否运行、路径和端口是否匹配、适配器能否访问服务的数据目录。不要把令牌打印出来排查。

## 显式启用汇报

仅安装 Skill 无法保证每次都会主动上报。下面的自主排障练习需要模型会话，建议用隔离的演示数据目录。无需模型的固定回放见 [README](./README.md)。

Claude Code 输入下列整行。Codex CLI 将开头的 `/agent-report` 换成 `$agent-report`。

```text
/agent-report 为这次练习启用汇报，使用全新任务 ID 和子主题“导入名单”。用本地严格 JSON 解析器测试字符串 ["小李",]，目标是只导入“小李”一人。若解析失败，切换到“修复格式”子主题，先在尾逗号后补 null，检查结果能否满足目标，再尝试去掉尾逗号并复测。分别汇报两个方案、各自的结果和最终依据。不要改项目文件。
```

核对画布中的子主题名称和两条方案。两个方案都应指向同一问题，各自的结果用 `parent_id` 指向对应方案。补 `null` 后数组多出一项，应标为 `dropped` 并在该处结束。去掉尾逗号后若复测符合目标，应提交 `resolve`，以 `ref` 关闭原问题。点击修复节点核对复测依据，确认只有成功路径合流至完成节点。

仅在确需用户决定时使用 `ask`，在**原宿主会话**收到真实答复后再提交 `answer`。

若要练习恢复，选一项尚未结案的任务并记下 `task_id`。在新会话显式调用 Skill，要求“续接任务 <任务 ID>，先调用 get_task，同步版本、未解决问题和下一步，再按当前工作阶段填写 subtopic”。

需要长期采用时，可将[项目指令](../../examples/project-instructions.md)合并到项目的 `CLAUDE.md` 或 `AGENTS.md`。卸载时只移除本次加入的条目、Skill 和指令，然后重开会话。服务数据保留在本机目录。

## 开发自测范围

下表为初版项目接入记录。画布升级保留原 stdio 入口，本次自动化验证范围见[开发自测记录](./verification.md)。

两份示例已对照以上官方文档核对。在 Windows 本机使用隔离项目和临时用户配置，替换了适配器绝对路径、端口和数据目录，未修改用户全局配置。

| 检查 | 观察 |
|---|---|
| 真实 MCP SDK 客户端分别按两份示例启动适配器 | 初始化和两工具发现成功，模拟首报回执 `seq=1, duplicate=false`，读取 `running`、版本 1 |
| Claude Code 2.1.348 | `claude plugin validate .claude/skills` 通过。`claude mcp get sitrepd` 识别项目配置。使用仅本次生效的测试设置启用该服务后显示 `Connected`，未通过 Claude 会话调用工具 |
| Codex CLI 0.178.0 | `codex mcp get sitrepd` 识别项目 stdio 配置。[app-server](https://learn.chatgpt.com/docs/app-server) 的 `skills/list` 识别到仓库级 Skill。临时线程已发现并调用两工具，成功写入并读回版本 1，未发起模型回合 |

Linux 宿主实机运行、两种宿主中由模型主动遵循 Skill 和真人问答的完整流程均未验证。
