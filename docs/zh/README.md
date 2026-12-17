<div align="center">

# Sitrepd

**看清 Coding Agent 试过什么、踩过什么坑、最后落了什么方案。**

面向 Claude Code 与 Codex 的本地执行画布与结构化交接工具，单个原生可执行文件开箱即用。

[![Rust · Single Binary](https://img.shields.io/badge/Rust-Single%20Binary-95452a?style=flat-square&logo=rust)](../../rust/Cargo.toml)
[![MCP stdio](https://img.shields.io/badge/MCP-stdio-0F172A?style=flat-square)](./protocol.md)
![Local-Only · SQLite WAL](https://img.shields.io/badge/Local--Only-SQLite%20WAL-003B57?style=flat-square&logo=sqlite&logoColor=white)
[![MIT License](https://img.shields.io/badge/License-MIT-227645?style=flat-square)](../../LICENSE)

[English](../../README.md) | **简体中文**

[快速上手](#快速上手) · [支持的 Agent](#支持的-agent) · [工作原理](#工作原理) · [文档导航](#文档导航)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="dashboard-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="dashboard.png">
  <img alt="Sitrepd 中文界面下的 L2 任务执行画布，展示 3 个阶段 15 个节点、已舍弃的失败路线以及并行验收的采纳合流" src="dashboard.png" width="100%">
</picture>

<p align="center">
  <em><strong>L2 · 任务执行画布</strong> — 按阶段追踪进展、已舍弃的尝试（<code>dropped</code>）以及并行子代理的采纳合流（<code>adopted</code>）。点击任意节点在 L3 详情面板核对描述与复测依据。</em>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="project-map-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="project-map.png">
  <img alt="Sitrepd 中文界面下的 L1 项目任务树，展示关联任务链条与取消实验分支" src="project-map.png" width="100%">
</picture>

<p align="center">
  <em><strong>L1 · 项目任务树</strong> — 串联多阶段任务与中止实验，理清大项目的整体演进。点击任意卡片进入对应的执行画布。</em>
</p>

## 为什么需要 Sitrepd？

用 Coding Agent 跑长任务时，经常会撞上这几个问题：

- **长会话进度不透明。** 跑了几十轮工具调用后，想知道做到哪了、还有什么坑没填，只能从头翻聊天记录和终端日志。
- **失败路线容易丢失。** Agent 试了方案 A 报错转去试方案 B，隔天开新会话或者换个 Agent 接手，很容易因为看不到当初为什么放弃而重新踩坑。
- **换会话、换 Agent 交接成本高。** 把做到一半的任务从 Claude Code 交给 Codex，或在上下文满了之后重开新窗口，往往要人工整理背景或贴一大段日志。
- **并行子代理难以看清各自产出。** 同时派出多个分支跑检查或实验时，很难一眼分清哪路跑通、哪路被舍弃、最终合入了什么结果。

Sitrepd 以单个 Rust 可执行文件交付，内置 Web 界面，可将 Agent 主动上报的内容整理为本地执行图。Agent 通过 CLI 或 MCP stdio 汇报里程碑、问题、决策与结果。Sitrepd 不会抓取对话记录或监控终端和 Git 活动来推断进度，也不会调用大语言模型或发送遥测数据。

## 核心特性

- **三层可视化执行历史** — 从 **L1 项目任务树**（多任务关联）下钻到 **L2 任务执行画布**（阶段、分叉与合流），点击节点进入 **L3 节点详情** 查看背景描述、自报路径和复测依据。
- **决策与失败路线留痕** — 从任意 `problem` 节点分叉对比多个方案。证伪的路径以 `dropped` 停留在原处；验证通过的修复通过 `resolve` 附复测 `evidence` 关闭原问题。
- **跨会话与跨 Agent 交接** — 在新会话或另一个 Agent 中运行 `sitrepd resume --compact`，即可拉取结构化简报（阶段摘要、近期已采纳里程碑、近期失败路线、未解问题与下一步），不必重读原始对话。
- **多 Agent 并行可视化** — 用 `--task` 固定任务，`--subagent` 标记分支。带分支标记的上报可以提出和解决问题，但不能修改主干的执行者、下一步或阶段，也不能结案。画布会标出已采纳分支的合流位置。
- **纯 Agent 主动结构化上报** — 通过 CLI 或 MCP stdio 提交严格符合 v1 协议的事件，没有隐藏后台监控，也不猜测状态。
- **本地优先架构** — 仅监听 `127.0.0.1`，数据存于本地 SQLite（`WAL` + `FULL` 同步），通过本地 `write.token` 校验写入，浏览器端严格只读，零遥测。
- **轻量单文件原生部署** — 单个 Rust 可执行文件（Windows x64 约 10.6 MiB），内嵌 Web 画布、演示样例与 `SKILL.md`，运行无需 Node.js、npm 或 Python。

<a name="先看演示"></a>

## 快速上手

### 1. 安装

安装脚本会对照 `SHA256SUMS.txt` 校验下载的压缩包。预编译版本覆盖 macOS（Apple Silicon 和 Intel）、Linux（`x86_64` 和 ARM64）与 Windows（`x86_64`）。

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

安装脚本在 macOS 和 Linux 上默认写入 `~/.local/bin`，在 Windows 上默认写入 `%LOCALAPPDATA%\sitrepd\bin`。如果终端找不到 `sitrepd`，请将安装目录加入 `PATH`。

也可以前往 [Releases](https://github.com/LioEinaudi/Sitrepd/releases) 手动下载压缩包，或参考[贡献指南从源码构建](./CONTRIBUTING.md#本地构建与运行)。

### 2. 一键启动交互演示

```sh
sitrepd serve --temp --demo --seed
```

等终端打印 `已回放全部 24 条模拟简报。` 后，打开服务输出的地址（默认为 [`http://127.0.0.1:4317/`](http://127.0.0.1:4317/)）。端口占用时可追加 `--port 4318`。用 `--lang en` 加载英文样例。界面首次打开默认显示英文，右上角的 `中 / EN` 可切换并记住偏好，Agent 汇报正文不翻译。

打开后可以试试这三步：

1. **打开 `docs-move`** — 在 L1 项目任务树（「帮助中心迁移」）中点击 `docs-move`，进入包含 3 个阶段、15 个节点的执行画布。
2. **点击 `#3`**（`36 条旧链接失效`）— 对比被舍弃的按标题匹配方案（`#5`，`dropped`）与采纳的按文章编号修复方案（`#7`）。
3. **点击 `#8`**（并行验收派发）— 查看 `链接检查`（`#10`）与 `图片核验`（`#12`）共同汇入 `#15`，而 `搜索测试`（`#14`）止于 `dropped`。点节点上的折叠胶囊可收起/展开分支，点左上角面包屑返回 L1 项目树。

按 `Ctrl+C` 退出。如需体验逐批回放、静默提醒与断线重连，见[分批演练](./demo.md)。

## 支持的 Agent

**Claude Code** 和 **Codex CLI** 均可通过 CLI 或 `sitrepd mcp`（stdio）向同一个本机服务上报。CLI 可读取工作区指针，MCP 调用必须显式传入 `task_id`。详见[宿主验证范围](./hosts.md#开发自测范围)。

在目标仓库中启用一次，后续会话就能按项目指令创建或续接任务，无需安装个人工作流。请确保 Git 可用，先预览配置改动。

```sh
sitrepd enable --dry-run
sitrepd enable --project my-app
# 以下是主 Agent 在开始实质工作时执行的示例
sitrepd begin "排查间歇性测试失败" --next "在本地复现" --actor codex --intent auto --json
```

`sitrepd enable` 会写入 `.sitrepd/config.json`，向 Git `info/exclude` 写入 `/.sitrepd/`，并更新 `AGENTS.md` 与 `CLAUDE.md` 中的围栏规则，不会启动服务或创建任务。可通过 `--agents` 或 `--claude` 单独指定宿主，附加 `--hooks` 可安装可选的只读 `SessionStart` 提醒。Sitrepd 不抓取对话、不发送隐藏遥测、不调用模型，也不从静默推断进度。是否属于实质工作由Agent自行判断，普通问答和闲聊会被跳过，因此无法保证不漏报。如需退出项目追踪，执行 `sitrepd disable`，原有规则、服务与 SQLite 历史记录都会保留。

完整的 `.mcp.json` / `.codex/config.toml` 配置、自定义端口、子代理上报与独立排障演练见[宿主接入说明](./hosts.md)。

## 工作原理

```mermaid
flowchart LR
  Agents["Claude Code / Codex / 子代理"]
  Daemon["本机 sitrepd (127.0.0.1)"]
  DB[("SQLite WAL")]
  Canvas["只读 Web 画布 (L1 / L2 / L3)"]

  Agents -->|"上报事件"| Client["CLI / MCP stdio 适配器"]
  Client -->|"HTTP POST + Bearer 令牌"| Daemon
  Daemon <-->|"读写"| DB
  Canvas -->|"HTTP GET 轮询"| Daemon
  Daemon -.->|"任务历史"| Client
  Client -.->|"CLI resume --compact"| Agents
```

每个数据目录由一个本机 HTTP 服务管理。服务将数据写入 SQLite（默认路径 `~/.local/share/sitrepd/sitrepd.sqlite`），通过 `write.token` 校验写入请求。只读画布从本机加载资源，其他本机进程无需令牌即可读取任务数据。使用远程开发机时，通过 SSH 隧道访问（`ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host`），服务仍只监听回环地址。

## 文档导航

| 文档 | 内容 |
|---|---|
| [宿主接入与工作流](./hosts.md) | Claude Code / Codex MCP 配置、`install-skill`、`init`、交接规则、汇报节点与排障演练 |
| [CLI 参考](./cli.md) | 全部命令、服务端参数与环境变量、工作区指针、任务固定、自动重试与隔离建树示例 |
| [画布操作与扩展](./canvas.md) | L1/L2/L3 交互、快捷键、阶段布局、已读游标以及新增只读模块 |
| [运维、安全与持久化](./operations.md) | 托管守护进程（`up`/`restart`/`down`）、SSH 隧道、升级校验、安全边界、SQLite WAL 与冷备恢复 |
| [事件协议 v1](./protocol.md) | 事件结构、状态机、`report_event` / `get_task`、`resume` JSON 结构、错误码与 HTTP 接口 |
| [分批演练](./demo.md) | 分批 NDJSON 回放、静默提醒与断线恢复演练 |
| [架构与 Rust 切换说明](../rust-migration.md) | 单文件原生架构设计及 v0.2.0 → v0.3.0 升级说明（英文） |
| [验证记录与性能基准](./verification.md) | Rust / Node / Playwright 自动化覆盖范围与[历史 v0.2.0 基准测试](../benchmark.md) |

## 反馈与贡献

欢迎通过中文或英文提交 Bug 报告、功能建议、使用体验或 Pull Request，也非常欢迎首次参与开源的开发者。

- 遇到崩溃或异常行为，请填写[问题报告表单](https://github.com/LioEinaudi/Sitrepd/issues/new?template=bug_report.yml)。
- 有工作流改进或新功能想法，请填写[功能建议表单](https://github.com/LioEinaudi/Sitrepd/issues/new?template=feature_request.yml)。
- 想分享初次体验、交流交接实践或提个简短问题，欢迎在 [Issue #14](https://github.com/LioEinaudi/Sitrepd/issues/14) 留言。
- 本地构建、测试与 PR 规范见[贡献指南](./CONTRIBUTING.md)（[安全策略](../../SECURITY.md) · [行为准则](../../CODE_OF_CONDUCT.md)）。

## License

Sitrepd 基于 [MIT 许可证](../../LICENSE) 开源。
