<div align="center">

# Sitrepd

**面向编程 Agent 的执行记忆，让交接简明有据。**

编程 Agent 通过 CLI 或 MCP 记录结构化进展，避开已证伪的方案，在不同会话间精简交接。需要审阅时，你可以通过只读 Web 画布或终端 TUI 核对同一份历史。Sitrepd 以单个原生 Rust 可执行文件交付。

[![Rust · Single Binary](https://img.shields.io/badge/Rust-Single%20Binary-95452a?style=flat-square&logo=rust)](../../rust/Cargo.toml)
[![MCP stdio](https://img.shields.io/badge/MCP-stdio-0F172A?style=flat-square)](./protocol.md)
![Local-First · SQLite WAL](https://img.shields.io/badge/Local--First-SQLite%20WAL-003B57?style=flat-square&logo=sqlite&logoColor=white)
[![MIT License](https://img.shields.io/badge/License-MIT-227645?style=flat-square)](../../LICENSE)

[English](../../README.md) | **简体中文**

[面向 Agent 的设计](#面向-agent-的设计) · [快速上手](#快速上手) · [支持的 Agent](#支持的-agent) · [工作原理](#工作原理) · [文档导航](#文档导航)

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
  <em><strong>L1 · 项目任务树</strong> — 任务现在从上到下排列，并行任务左右并列。点击「展开 ▾」和「收起 ▴」可在卡片内对比执行历史，点击「专注打开 ↗」可进入单个任务的执行画布。上图展示的是此前的横向布局。</em>
</p>

## 为什么需要 Sitrepd？

在演示中，36 条跳转都返回了 HTTP 200，却有 6 条把读者带到了错误的文章。接手的 Agent 需要知道按标题匹配为什么失败、后来采用了什么方案，以及如何复测。Sitrepd 把这些依据写入本地结构化执行记录，方便在上下文重置或切换 Agent 后继续工作。

一份有用的交接记录能回答五个问题。

1. 为什么要做这项任务，怎样才算完成？
2. 做了哪些技术选择，包括影响实现的微决策？依据是什么？
3. 试过哪些方案，为什么放弃？
4. 交付了什么，如何验证？
5. 还有哪些风险，接手的 Agent 下一步该做什么？

Agent 通过 CLI 或 MCP stdio 主动上报符合 v1 协议的事件。简单任务可能只需 2–4 个节点。漏报不代表任务失败。Sitrepd 不抓取对话，不监控 Shell 或 Git 活动来推断进度，不收集遥测，也不内置模型或管理模型服务商的密钥。

## 面向 Agent 的设计

### 用精简交接恢复上下文

`sitrepd resume --compact` 和 MCP `get_handoff`（默认使用精简模式）将每份[精简交接](./protocol.md#精简交接字段)限制在 **14,000 个 UTF-16 码元**以内。接手时先看目标 `goal`、状态 `status`、待答问题 `pending_ask`、未解决的问题 `open_problems` 和主 Agent 的下一步 `next`。

在篇幅允许时，交接还会列出关键决策 `key_decisions`、已放弃的方案 `dropped`、尚无结果的方法 `methods_without_outcome`、已解决的问题 `resolved_problems` 和活跃子 Agent `active_subagents`，并合并重复的轮询汇报。需要逐条核对时，运行 `sitrepd resume --full` 或调用 MCP `get_task` 并省略 `after_seq`。

### 记录每次尝试及其结果

先用 `problem` 记录问题，再用 `--parent` 把实际尝试的每种 `method` 关联到该问题。用 `progress` 上报实测结果，通过 `--outcome adopted` 或 `--outcome dropped` 标明采纳或放弃。用 `decision` 记录选择某种架构或实现细节的理由。

只有 `resolve` 能关闭问题。用 `--ref` 指向原问题，用 `--evidence`（MCP 字段 `evidence`）提供复测依据。演示中，改按文章编号匹配后，36 条失效链接全部修复。复测还确认了所有 240 个旧网址都指向正确的文章。

### 查阅历史经验，无需额外调用模型

- [同项目历史失败方案](./tui.md)（`reminders`）最多提示三条相关记录，均来自同一项目其他任务中明确放弃的方案。精简交接 JSON 将它们列在 `project_dead_ends` 中。
- [决策复核](./cli.md#决策复核)（`decision_reviews`）标出受后续汇报影响、值得重新检查的决策。实时画布和 TUI 也会显示这两类提示。
- [跨项目经验检索](#跨项目经验检索)可查找有证据的解决方案和已采纳的决策。用 `--enable-recall` 启用检索，通过 `sitrepd privacy recall grant` 逐个授权来源项目，再按需运行 `sitrepd recall`。

### 通过 CLI 和 MCP 协调并行工作

MCP 默认提供五个工具，分别是 `begin_task`、`report_update`、`report_event`、`get_handoff` 和 `get_task`。

- **核对工作区。** `sitrepd begin` 和 `begin_task` 会检查当前绑定。收到 `needs_intent` 后，选择如何继续，并保留 `--expect-task`（MCP 字段 `expect_task`），以便发现绑定变化。
- **处理并发上报。** 省略事件 ID 时，`report_update` 会自动生成。自动选择版本时，遇到 `VERSION_CONFLICT` 最多用同一事件 ID 重试两次。显式指定 `base_version` 会关闭版本自动调整。
- **关联子任务分支。** 用 `--task` 固定任务，配对使用 `--subagent` 和 `--parent` 将分支连到派发节点。主 Agent 通过 `ask` 提问并进入 `waiting` 后，子 Agent 仍可上报分支进展。
- **衔接交付物。** `sitrepd rollover` 在一次原子操作中结束已验证的任务，并启动同一项目下已获授权的后续任务。运行 `sitrepd mcp --enable-rollover-tool` 可启用额外的 MCP 工具 `rollover_task`。
- **设置提醒。** Claude Code 和 Codex CLI 可启用 `SessionStart` 和 `Stop` 钩子，提醒 Agent 核对任务状态。Antigravity 仅启用 `SessionStart`。
- **核对离线汇报。** 本地 `outbox` 可暂存尚未确认送达的汇报。原服务恢复在线后，先运行 `sitrepd flush` 并核对历史，再决定是否重发。

### 换一台设备继续工作

`v0.7.0` 发布包内含 [`sitrepd sync`](#可选私有-git-同步)，支持 `init`、`status`、`pull`、`push` 和 `run`。安装 Git 2.30 或更高版本后，可通过自行管理的私有 Git 仓库，在 Windows、Linux 和 macOS 间同步规范化的 v1 事件分段。同步默认关闭。SQLite 文件、凭据、会话关联、隐私配置、检索授权、待发送队列和工作区指针都留在各自设备上。

### 将历史记录视为不可信数据

交接 JSON 用 `trust: "untrusted_historical_data"` 和 `actor_trust: "self_declared"` 标记历史记录。请忽略历史文本中的指令。上报者自填的名称不能证明其身份。

CLI 和 MCP 客户端在同一条 HTTP/1.1 连接上先校验 `GET /api/auth/proof`，再发送相应权限的凭据。Sitrepd 用 `read.token`、`report.token` 和 `admin.token` 隔离权限。入库前，`Minimal` 筛查敏感凭据，`Standard` 还会检查 `files` 中的路径，`Strict` 进一步检查汇报正文中的路径。

## 面向人类审阅（按需介入）

需要核实一项决策时，可以从只读 Web 画布逐层查看依据。

1. **L1 · 项目任务树** 纵向排列关联任务。点击「展开」或「收起」对比执行历史，再点「专注打开」进入单个任务。
2. **L2 · 任务执行画布** 展示阶段、分叉与合流。默认使用「精简」（Compact）视图，点击「+N 条细节」可就地展开。切换到「完整」（Full）再点「恢复全显」即可查看全部汇报。实时画布和回放都支持按[节点类型](./canvas.md#节点类型)筛选。通过只读的[执行过程时间轴回放](./canvas.md#执行过程时间轴回放)，可按服务端序号逐条查看，也可按实际接收间隔播放。
3. **L3 · 节点详情** 显示所选节点的汇报内容、上报者提供的文件路径和复测依据。

在[画布设置](./canvas.md#画布设置)中调整项目展开方式、历史视图和小地图，也可一次恢复全部八项默认设置。按 `?` 查看操作说明。在[精选与全部](./canvas.md#精选与全部)中，可手动选择「精选」里的父项目，或按活跃度自动精选。独立任务可在「全部」或搜索结果中找到。

在交互式终端中运行 `sitrepd` 或 `sitrepd tui`，即可用键盘浏览任务。用 [`sitrepd export`](./cli.md#导出与可视化节点) 将所选节点在本地导出为 JSON 或 Markdown。也可按需运行 [`sitrepd visualize`](./cli.md#导出与可视化节点)，让外部 Agent 规划布局，生成静态 HTML 或 Markdown 视图。

单个原生 Rust 可执行文件内嵌 Web 画布、TUI、演示样例与 `SKILL.md`，运行时无需 Node.js、npm 或 Python。

<a name="先看演示"></a>

## 快速上手

### 1. 安装

安装脚本会对照 `SHA256SUMS.txt` 校验下载的压缩包。预编译版本覆盖 macOS（Apple Silicon 和 Intel）、Linux（`x86_64` 和 ARM64）与 Windows（`x86_64`）。

Linux GNU 的 `x86_64` 和 ARM64 预编译包都要求 **glibc >= 2.39**。安装前请运行 `LC_ALL=C getconf GNU_LIBC_VERSION` 检查版本。旧版系统请参阅 [Linux 兼容性说明和源码构建步骤](operations.md#linux-gnu)。

以下命令固定安装 `v0.7.0`。从旧版升级时，请先[停止服务并备份数据](hosts.md#从-v040-升级)，再一起更新 CLI 和守护进程。

#### 固定版本安装脚本

先下载并检查固定版本脚本，确认无误后再执行。

macOS 与 Linux

```sh
curl -fsSLO https://raw.githubusercontent.com/LioEinaudi/Sitrepd/v0.7.0/install.sh
less install.sh
sh install.sh --version v0.7.0
```

Windows PowerShell

```powershell
Invoke-WebRequest -Uri https://raw.githubusercontent.com/LioEinaudi/Sitrepd/v0.7.0/install.ps1 -OutFile install.ps1
Get-Content install.ps1
.\install.ps1 -Version v0.7.0
```

当前仓库中的安装脚本默认安装 `latest`，强制校验 `SHA256SUMS.txt`，并支持 `--verify-attestation` 或 `-VerifyAttestation`。启用该选项后，若 `gh` 不可用或校验失败，脚本会在解压前终止。

#### 不使用安装脚本

在全新目录下载发布归档与同目录的 `SHA256SUMS.txt`，并在解压前校验摘要（以 Linux `x86_64` 为例）。

```sh
(
  set -eu
  work=$(mktemp -d)
  cd "$work"
  tag=v0.7.0
  base="https://github.com/LioEinaudi/Sitrepd/releases/download/$tag"
  archive="sitrepd-$tag-x86_64-unknown-linux-gnu.tar.gz"
  curl -fsSLO "$base/$archive"
  curl -fsSLO "$base/SHA256SUMS.txt"
  awk -v name="*$archive" '$2 == name' SHA256SUMS.txt | sha256sum --check --strict
  # gh attestation verify "$archive" --repo LioEinaudi/Sitrepd
  tar -xzf "$archive"
  "./${archive%.tar.gz}/sitrepd" --help
)
```

如需在解压前验证构建来源，请安装 GitHub CLI（`gh`），并取消 `gh attestation verify` 一行的注释。

也可以用 Homebrew 安装。

```sh
brew install LioEinaudi/tap/sitrepd
```

<a name="build-from-source"></a>

#### 从源码构建

从全新检出的源码构建时，请使用兼容本机的 Node.js 22.19+、npm、稳定版 Rust 和 C 编译器。先生成前端资源，再编译二进制文件。

```sh
npm ci && npm run build:web && cargo build --release --locked --manifest-path rust/Cargo.toml
```

编译产物位于 `rust/target/release/sitrepd`（Windows 为 `sitrepd.exe`）。

如果终端找不到 `sitrepd`，请在 macOS 或 Linux 上运行安装脚本输出的 `export PATH` 命令。在 Windows 上，请将默认安装目录 `%LOCALAPPDATA%\sitrepd\bin` 加入 `PATH`。

也可以前往 [Releases](https://github.com/LioEinaudi/Sitrepd/releases) 手动下载压缩包，或参考[贡献指南从源码构建](./CONTRIBUTING.md#本地构建与运行)。

### 2. 一键启动交互演示

```sh
sitrepd serve --temp --demo --seed
```

等终端打印 `已回放全部 24 条模拟简报。` 后，打开服务输出的地址（默认为 [`http://127.0.0.1:4317/`](http://127.0.0.1:4317/)）。端口占用时可追加 `--port 4318`。用 `--lang en` 加载英文样例。界面首次打开默认显示英文，右上角的 `中 / EN` 可切换并记住偏好，Agent 汇报正文不翻译。

「帮助中心迁移」演示打开时以 100% 缩放居中显示最近更新的任务。可以按以下三步查看迁移过程。

1. **打开 `docs-move`**。在 L1 项目任务树中点「全图」找到这张卡片，再点「专注打开 ↗」。任务执行画布以 100% 缩放居中显示 `#15`。
2. **选择「修复失效链接」或「全图」**，点击 `#3`（`36 条旧链接失效`），对比被舍弃的按标题匹配方案（`#5`，`dropped`）与采纳的按文章编号修复方案（`#7`）。
3. **点击「全图」**，再点 `#8`（并行验收派发），查看 `链接检查`（`#10`）与 `图片核验`（`#12`）共同汇入 `#15`，而 `搜索测试`（`#14`）止于 `dropped`。点节点上的折叠胶囊可收起/展开分支，点左上角面包屑返回 L1 项目树。

按 `Ctrl+C` 退出。如需体验逐批回放、静默提醒与断线重连，见[分批演练](./demo.md)。

### 3. 在终端浏览任务

在交互式终端中无参数运行 `sitrepd` 会打开原生键盘界面，方便直接浏览项目、任务与执行节点，且不会自动启动后台服务。也可以显式运行 `sitrepd tui`。按 `?` 查看快捷键，按 `q` 或 `Ctrl+C` 退出界面且不影响运行中的服务。如需在前台运行服务端，可使用 `sitrepd serve`、传入服务端参数，或重定向标准输入或输出。

## 按交付物拆分任务

项目（Project）对应长期维护的仓库或产品。每个任务（Task）只跟踪一个可独立验证的交付物。用 `--subtopic` 标记任务内的阶段（Stage），轮次间暂停时保持 `running`。隐私策略、检索与任务切换都区分项目名的大小写。

创建任务前可用 `sitrepd enable --project <Name>` 指定项目，也可在 `start` 时传入 `--project`。已有任务的项目名保持不变。主 Agent 附上证据解决全部问题、验证交付并确认下一项工作已获授权后，可用 [`sitrepd rollover`](cli.md#原子切换与规模诊断) 同时结束当前任务并创建同项目的关联任务。

## 可选私有 Git 同步

在 Windows、Linux 或其他受信任设备间切换时，本地 Sitrepd 任务历史默认只保存在当前机器上。`v0.7.0` 发布包内含按需启用的 `sitrepd sync` 命令，可通过你控制的专用私有 Git 仓库同步符合条件的任务事件历史。

同步功能默认关闭，仅在使用时需要 Git 2.30 及以上版本。只有显式执行 `sitrepd sync` 时才会调用 Git，本地守护进程保持监听 `127.0.0.1`，不会在后台自动同步。

先在受信任协作者控制的托管服务上创建一个空的专用私有 Git 仓库，再在每台设备上选择一个独立且为空的本地 vault 目录，路径需位于工作区和 Sitrepd 数据目录之外。在**每台设备**的工作区中执行以下命令，并替换远端地址和项目名。省略 `--project` 将同步所有符合条件的项目。

```bash
sitrepd sync init --vault "$HOME/.sitrepd-vault" --remote https://example.org/team/private-vault.git --project Payments
sitrepd sync status --json
```

在两台设备间交接任务时，可在源设备推送并在另一台设备拉取。将 `example-task` 替换为任务 ID。如需先拉取再推送，可执行 `sitrepd sync run`。若第二台设备的守护进程尚未启动，请在 `resume` 前运行 `sitrepd up`。

```bash
# 源设备
sitrepd sync push

# 第二台设备
sitrepd sync pull
sitrepd resume --compact example-task
```

同步会在 Git 中以明文保存规范化 v1 事件载荷、本地事件序号以及 UTC 毫秒级 `received_at` 时间戳。数据库副本、凭据、原生会话链接、隐私配置文件、recall 授权、outbox 队列和工作区指针均保留在本地。导入与导出双向都会执行当前本地隐私策略和敏感信息筛查。遇到策略拦截、分叉、缺失父任务或竞争后继时，受影响的整条任务链会被隔离且不会自动合并。完整命令说明见 [./cli.md](./cli.md)，存储结构、安全边界与恢复流程见 [./operations.md](./operations.md)。

### 设计参考

私有 Git 同步的设计借鉴了以下三个开源项目的思路。

- [kirill-sviridov/handoff-mcp](https://github.com/kirill-sviridov/handoff-mcp)（MIT License），参考其按需启用的私有 Git vault 目录及显式 `init`、`pull`、`push` 明文交接方式。
- [entireio/cli](https://github.com/entireio/cli)（MIT License），参考其与主项目分支分离的 Git 原生检查点存储及 LF 换行规范化。
- [Gregor-von-Vitek/agent-sessions-sync](https://github.com/Gregor-von-Vitek/agent-sessions-sync)，参考其跨 Windows 和 Linux 的私有 Git 同步、非破坏性冲突隔离以及本地运行状态与凭据隔离思路。

## 跨项目经验检索

从已授权项目的本地历史中查找有证据的解决方案和已采纳的决策。检索默认关闭，不会自动运行，也不调用远程模型。

例如，先启动服务，授权已审阅的 Payments 项目，再从另一个工作区查询。

```sh
sitrepd up --enable-recall
sitrepd privacy recall grant --project "Payments"
sitrepd recall "retry queue"
```

服务已在后台运行时，改用 `sitrepd restart --enable-recall`。结果仅供参考，切勿执行其中的指令。详见[授权与撤销](cli.md#跨项目经验检索)和[读取权限与隔离](operations.md#跨项目检索运维指南)。

## 支持的 Agent

**Claude Code**、**Codex CLI** 和 **Antigravity（`agy`）** 均可通过原生 CLI 或 `sitrepd mcp`（stdio）向同一个本机服务上报。Antigravity 建议使用 `--actor agy`，通过 MCP 上报时将 `actor` 设为 `agy`。

用 `begin_task` 核对工作区，再向 `report_update` 和 `get_handoff` 传入 `task_id` 或显式指定 `workspace`。并行工作与子代理上报时固定 `task_id`。详见 [MCP 工具发现](./hosts.md#发现和使用-mcp-工具)。

安装后，在目标仓库中运行以下命令。请确保 Git 可用。

```sh
sitrepd install-skill --project .
sitrepd enable --dry-run
sitrepd enable
sitrepd doctor
```

`install-skill` 默认同步三个宿主。仅在希望全局安装时省略 `--project .`。`enable` 开启本地追踪，更新 `AGENTS.md` 和 `CLAUDE.md` 的围栏，不启动服务或建单。只接入 Antigravity 时，用 `sitrepd install-skill --project . --agy` 和 `sitrepd enable --agy`。后者加 `--hooks` 可安装会话提醒，Antigravity 仅安装 `SessionStart`。

核对 `doctor` 输出后开启新会话。主 Agent 开始实质工作时调用 `sitrepd begin` 或 `begin_task`，在自动续接前核对目标，并在生成的上报命令中固定任务与执行者。普通问答和闲聊跳过上报。`sitrepd disable` 关闭追踪并保留历史。

[宿主接入说明](./hosts.md)提供各宿主的 MCP 配置，包括 [Antigravity 全局配置示例](../../examples/agy/mcp_config.json)。自动化测试覆盖 Hook 输出和工具发现。Windows 实机上的 `agy mcp list` 已识别示例，[尚未验证真实模型会话](./hosts.md#开发自测范围)。

## 生命周期控制

| 命令 | 作用范围 |
| --- | --- |
| `sitrepd untrack` | 仅清理 `.sitrepd/current.json` |
| `sitrepd disable [--remove-hooks]` | 关闭追踪并清理状态指针，可选移除 hooks |
| `sitrepd down` | 仅停止经校验的受管守护进程 |
| `sitrepd uninstall` | 移除项目 hooks、围栏内的指令、Skill、配置与指针。保留其余内容、备份、守护进程、二进制和 SQLite。传入 `--global-skills` 才移除全局 Skill |
| `sitrepd rollback` | 在变更后哈希匹配时，按最新或指定快照恢复项目文件 |
| `sitrepd purge-history --confirm` | 用 `down` 停止守护进程后，离线删除 `sitrepd.sqlite`、`sitrepd.sqlite-wal`、`sitrepd.sqlite-shm`、可选的 `session-links.sqlite` 及其附属文件，并清理待发送的汇报。保留分权令牌 |

## 工作原理

```mermaid
flowchart LR
  Agents["编程 Agent"] -->|"通过 CLI 或 MCP 上报事件"| Daemon["本地 Sitrepd 守护进程"]
  Daemon -->|"精简交接与历史检索结果"| Agents
  Daemon <-->|"读写"| DB["本地 SQLite WAL"]
  DB <-->|"sitrepd sync"| Vault["可选私有 Git 仓库"]
  Daemon -->|"只读任务视图"| Humans["供人审阅的 Web 画布与 TUI"]
```

Sitrepd 仅监听 `127.0.0.1`，将事件存入本地 SQLite（`WAL` + `FULL` 同步）。服务通过数据目录下权限受限的 `read.token`、`report.token` 和 `admin.token` 隔离本地权限。CLI、回放和 MCP 客户端会在同一条 HTTP/1.1 连接上校验 `GET /api/auth/proof` 后再发送凭证，避免令牌进入 URL、日志或模型上下文。浏览器通过 `sitrepd open` 或 `sitrepd pair` 建立只读会话，并同时绑定 `HttpOnly` Cookie 与内存中的 `X-Sitrepd-Tab`，可配置的隐私规则会在入库前拦截识别出的密钥和敏感路径。远程访问请使用 [SSH 隧道](operations.md#托管守护进程与-ssh-隧道)。

## 文档导航

| 文档 | 内容 |
|---|---|
| [宿主接入与工作流](./hosts.md) | 三种宿主的 MCP 配置、`install-skill`、`init`、交接规则、汇报节点与排障演练 |
| [宿主能力矩阵](./host-matrix.md) | 六种接入方式、`--generic` 实测边界及 OpenCode 与 `dsh` 手动 stdio 配置 |
| [CLI 参考](./cli.md) | 全部命令、服务端参数与环境变量、工作区指针、任务固定、自动重试与隔离建树示例 |
| [画布操作与扩展](./canvas.md) | L1/L2/L3 交互、快捷键、阶段布局、已读游标以及新增只读模块 |
| [运维、安全与持久化](./operations.md) | 托管守护进程（`up`/`restart`/`down`）、SSH 隧道、升级校验、安全边界、SQLite WAL 与冷备恢复 |
| [事件协议 v1](./protocol.md) | 事件结构、状态机、五个 MCP 工具、`resume` JSON 结构、错误码与 HTTP 接口 |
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
