[English](../../README.md) | 简体中文

# Sitrepd · 项目任务树与执行画布

**在本机追踪 Claude Code 与 Codex 的长任务，查看每个决策、失败尝试和修复结果。**

[![Rust · Single Binary · Zero Runtime Deps](https://img.shields.io/badge/Rust-Single%20Binary%20%C2%B7%20Zero%20Runtime%20Deps-95452a?style=flat-square&logo=rust)](../../rust/Cargo.toml)
[![TypeScript Web Canvas](https://img.shields.io/badge/TypeScript-Web%20Canvas-3178C6?style=flat-square&logo=typescript&logoColor=white)](../../web/)
[![MCP stdio](https://img.shields.io/badge/MCP-stdio-0F172A?style=flat-square)](./protocol.md)
[![SQLite WAL (bundled)](https://img.shields.io/badge/SQLite-WAL%20%28bundled%29-003B57?style=flat-square&logo=sqlite&logoColor=white)](../../rust/src/store.rs)
![Local-Only · Zero Telemetry](https://img.shields.io/badge/local--only-zero%20telemetry-2563EB?style=flat-square)
[![MIT License](https://img.shields.io/badge/License-MIT-227645?style=flat-square)](../../LICENSE)

[先看演示](#先看演示) · [从源码构建](#从源码构建) · [架构与 Rust 切换说明](../rust-migration.md) · [性能基准](../benchmark.md)

[项目任务树（亮色）](project-map.png) · [项目任务树（暗夜）](project-map-dark.png) · [执行画布（亮色）](dashboard.png) · [执行画布（暗夜）](dashboard-dark.png) · [宿主配置与 Skill](./hosts.md) · [事件协议](./protocol.md) · [分批回放](./demo.md) · [验证记录](./verification.md)

[报告问题](https://github.com/LioEinaudi/Sitrepd/issues/new?template=bug_report.yml) · [功能建议](https://github.com/LioEinaudi/Sitrepd/issues/new?template=feature_request.yml) · [分享反馈](https://github.com/LioEinaudi/Sitrepd/issues/14) · [参与贡献](CONTRIBUTING.md)

## 为什么用 Sitrepd？

日志按时间记录发生过的事，待办清单列出还没做的事。Sitrepd 把每个决策和结果连起来。以帮助中心迁移为例，接手的 Agent 可以看到，按标题匹配时有 6 条链接跳错页面，改用文章编号后，36 条失效链接全部修复。

- **进度全由 Agent 自报。** Sitrepd 只记录通过 CLI 或 MCP 主动提交的事件。不读取聊天记录、终端输出或工具日志，不扫描 Git 工作树或系统进程来推断进度，不安装钩子，也不调用大模型。
- **三层视图追溯决策。** 在 **L1 项目任务树**中选择任务，到 **L2 任务执行画布**按阶段查看进展，点开 **L3 节点详情**核对证据。放弃的尝试（`dropped`）保留在原处，并行子代理的已采纳结果（`adopted`）汇入下一步。
- **跨会话接力。** Claude Code 和 Codex 可用 `sitrepd resume --compact` 节省上下文，简报保留最近 5 条已采纳里程碑、最多 8 条失败路线、未解问题和下一步。子代理显式指定任务 ID，工作区切换任务时也能继续向原任务汇报。
- **一个原生可执行文件。** Windows x64 版本约 10.6 MiB，内嵌 Web 界面、演示数据和 `SKILL.md`。服务只监听 `127.0.0.1`，用本地 SQLite 的 WAL 模式保存事件。运行时无需安装 Node.js、npm、Python 或 Rust。

## 先看演示

### 推荐：一键安装原生可执行文件

一行命令安装经过 `SHA256SUMS.txt` 校验的原生单文件二进制（支持 macOS Apple Silicon / Intel、Linux x86_64 / ARM64 与 Windows x86_64，运行时无需 Node.js、npm 或 Python）：

**macOS / Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/LioEinaudi/Sitrepd/main/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/LioEinaudi/Sitrepd/main/install.ps1 | iex
```

**macOS / Linux (Homebrew)**

```sh
brew install LioEinaudi/tap/sitrepd
```

也可以直接从 [Releases](https://github.com/LioEinaudi/Sitrepd/releases) 手动下载压缩包并对照 `SHA256SUMS.txt` 核验后解压，将 `sitrepd`（Windows 为 `sitrepd.exe`）放入 `PATH`，或使用[从源码构建](#从源码构建)的产物。

启动内置交互演示：

```sh
sitrepd serve --temp --demo --seed
```

等终端显示 `已回放全部 24 条模拟简报。在「帮助中心迁移」项目树中打开 docs-move，查看 3 个阶段和 15 个节点。`，打开[本机项目树](http://127.0.0.1:4317/)。若端口已占用，在命令末尾加 `--port 4318`，用启动时打印的地址打开演示。

每次演示都会创建独立临时库，通过 MCP stdio 回放 [15 条迁移简报](../../demo/fusion.ndjson) 和 [9 条关联简报](../../demo/project-zh.ndjson)。可以直接进入 [`docs-move` 执行画布](http://127.0.0.1:4317/?task=docs-move)，也可以在项目树上浏览全部 4 个任务。追加 `--lang en` 可加载[英文样例](../../demo/project-en.ndjson)。右上角的 `EN / 中` 按钮可以独立切换界面语言。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="project-map-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="project-map.png">
  <img alt="Sitrepd 中文界面下的帮助中心迁移 L1 项目任务树，包含 docs-move、docs-index、docs-localize 与取消实验 docs-suggest" src="project-map.png" width="100%">
</picture>

<p align="center">
  <em><strong>L1 · 项目任务树</strong> —「帮助中心迁移」演示的亮色与暗夜截图。点击任务卡片进入执行画布，点击眼睛按钮或右键可预览任务摘要。</em>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="dashboard-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="dashboard.png">
  <img alt="Sitrepd 中文界面下的 docs-move L2 任务执行画布，包含 3 个阶段与 15 个节点、两个修复方案中采纳一个、三项并行验收中采纳两项" src="dashboard.png" width="100%">
</picture>

<p align="center">
  <em><strong>L2 · 任务执行画布</strong> — <code>docs-move</code> 演示的亮色与暗夜截图。点击 <code>#3</code>、<code>#8</code> 打开 L3 节点详情，点左上角项目面包屑返回项目任务树，右上角 <code>EN / 中</code> 切换界面语言。</em>
</p>

1. **浏览项目任务树（L1）** — 查看 `docs-move` → `docs-index` → `docs-localize` 主线和取消实验 `docs-suggest`。点卡片上的眼睛按钮或右键预览任务摘要，再点 `docs-move` 卡片进入 L2 任务执行画布。
2. **查看排障方案（`#3`）** — 点 `#3`（`36 条旧链接失效`）在 L3 **节点详情**查看“排障方案对比”。按标题匹配时 6 条同名链接跳错页面，路径止于 `#5`（`dropped`）。改按文章编号重建跳转表后，`#7` 修复全部 36 条失效链接并汇入 `#8`。
3. **查看并行合流（`#8`）并返回项目树** — 点 `#8` 查看“并行路径对比”。`链接检查` `#10`（862 处站内引用可达）和 `图片核验` `#12`（518 张图片校验一致）共同汇入发布节点 `#15`，`搜索测试` `#14`（8 个关键词误匹配）止于 `dropped`。点 `#3` 的“2 个方案”或 `#8` 的“3 条路径”可收起或展开分支，点左上角“帮助中心迁移”面包屑或连续按 `Esc` 返回项目任务树。

按 `Ctrl+C` 停止演示，临时目录会保留。若要观察逐批更新、静默提醒和断线重连，参见[分批演练](./demo.md)。

### 从源码构建

准备 Rust 稳定版、编译内嵌 SQLite 所需的 C 工具链和带 npm 的 Node.js 22.19+，在仓库根目录执行以下命令。

```sh
npm ci
npm run build
```

构建会编译 Web 资源和测试，生成 `rust/target/release/sitrepd`（Windows 加 `.exe`）。仅构建应用可用 `npm run build:rust`。也可先执行 `npm run build:web`，再用 `cargo install --path rust --locked` 安装到 Cargo 的可执行目录。源码快捷命令 `npm run demo` 和 `npm run demo:en` 分别构建并启动中文和英文演示。

## 日常启动、托管守护与 SSH 隧道

复用端口前，先按 Ctrl+C 停止前台演示。下面的 `sitrepd` 可以替换为已构建文件的完整路径。

```sh
sitrepd up --open
sitrepd status
sitrepd down
```

- **`sitrepd up [--port 4317] [--data-dir <路径>] [--stale-seconds 1800] [--open|--no-open]`** — 按需静默启动或复用匹配的本地实例（默认不弹窗），在数据目录维护 `daemon.json` 与 `daemon.log`。`GET /api/health` 返回 `ok`、`pid`、`port`、`data_dir`、`instance`、`started_at`、`version` 与 `build`（编译时根据 Rust 源码、构建输入与 Web 资源生成的 12 位小写 hex SHA-256 指纹，无 Git 依赖，兼容省略 `version` 或 `build` 的旧服务）。`up` 同时展示版本和构建指纹，任一缺失或不匹配时会提示使用相同端口和目录执行 `sitrepd restart`。
- **`sitrepd restart [--port 4317] [--data-dir <路径>] [--stale-seconds 1800] [--open|--no-open]`** — 离线时直接启动托管服务。在线时先核验身份，只重启对应的托管服务，不停止前台 `serve` 进程。
- **`sitrepd status`** — 显示在线服务信息（含版本和构建指纹）、当前工作区绑定任务以及近期任务。发现 `/api/health` 的 `version` 或 `build` 缺失或不匹配时，提示使用相同端口和目录执行 `sitrepd restart`。
- **`sitrepd down`** — 通过 `daemon.json` 和 `/api/health` 核对身份后，只停止对应的托管 Sitrepd 实例。
- **前台运行** — `sitrepd serve` 启动前台服务，`sitrepd replay` 向已启动的服务回放事件。

服务固定监听 `127.0.0.1`。`up`、`restart` 与 `start` 默认不弹窗，显式加 `--open` 才尝试在桌面环境打开画布。在 SSH 或无桌面环境中始终不弹窗，并始终打印下面的端口转发命令。

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host
```

将 `user@host` 改成自己的 SSH 目标，然后在本地浏览器访问上述地址。若更换端口，请同时改本地和远端的端口号，服务会校验 Host 中的端口。不需要开放云端入站端口。

| 服务参数 | 环境变量 | 默认与说明 |
|---|---|---|
| `--port` | `SITREPD_PORT` | 4317，范围 1–65535 |
| `--data-dir` | `SITREPD_DATA_DIR` | `~/.local/share/sitrepd`，使用专属本机持久目录 |
| `--temp` | — | 为 `serve` 新建临时目录，与 `--data-dir` 互斥。回放和适配器要使用打印出的实际路径 |
| `--stale-seconds` | — | 1800，正整数，只影响静默提示 |
| `--open` / `--no-open` | — | 默认关闭（`up`、`restart` 与 `start` 默认不弹窗）。加 `--open` 才尝试在桌面环境打开画布（`--no-open` 强制关闭）。SSH 或无桌面环境始终打印端口转发提示且不弹窗 |
| `--demo` | — | 给本次画布加“模拟数据”标记，手动回放时使用单独的演示目录 |
| `--seed` | — | 仅与 `--temp --demo` 合用，自动回放全部 24 条演示简报 |
| `--lang` | — | 仅与 `--seed` 合用，可选 `zh`（默认）或 `en`，只控制演示样例语言，与界面语言无关 |
| `--task` | `SITREPD_TASK` | 仅用于 CLI 后续命令的目标任务 ID，优先级依次为 `--task`、`SITREPD_TASK` 和工作区指针，MCP 则直接在参数中传 `task_id`。显式 `--task` 优先，仅在实际采用无效 `SITREPD_TASK` 时才报错。后续上报用 `--task` 或 `SITREPD_TASK` 固定任务时绝不从指针继承 `port`、`data_dir`、`actor` 或阶段。`start` 永远忽略 `SITREPD_TASK`（即使值无效也不阻止），仅显式 `--task` 指定 ID，否则总是新建。若 `SITREPD_TASK` 不同，`start` 会输出提醒，说明它仅影响后续上报与 `resume`，后续仍须更新 `SITREPD_TASK` 或显式传 `--task` 或位置 ID |
| `--auto-start`（`sitrepd mcp`） | `SITREPD_AUTO_START` | 默认关闭。传入该选项或将环境变量设为 `1`，可在写入遇到连接拒绝时按需启动服务。 |

### 统一 CLI

CLI 和 MCP 适配器通过同一个本地 HTTP 服务上报，写入凭据都从 `write.token` 读取。

| 命令 | 用途 |
|---|---|
| `sitrepd up` / `restart` / `down` / `status` | 按需启动或复用托管服务、离线直接启动或在线重启核验后的托管实例、查看状态与版本指纹提示、核对身份后停止托管实例 |
| `sitrepd install-skill [--all\|--claude\|--codex] [--project <目录>]` | 仅安装或同步 `agent-report` `SKILL.md` 到 Claude Code 和 Codex 全局目录（默认 `--all`）或指定项目目录路径（注意区分 `start --project <项目名>`），不改动其他 Skill、宿主配置或项目指令 |
| `sitrepd init [--workspace <目录>] [--agents] [--claude] [--dry-run]` | 在最近 Git 根（无 Git 则用所选目录）创建、追加或原地更新 `AGENTS.md` 和 `CLAUDE.md` 的围栏追踪指令，跳过已最新内容并保留其余规则。支持 `--agents` / `--claude` 与 `--dry-run`，不创建指针也不启动追踪，已有围栏需重新运行更新 |
| `sitrepd start <文本> --next <步骤> [--task <id>] [--project <项目名>] [--parent-task <父任务ID>] [--actor <名>] [--subtopic <阶段>] [--no-bind] [--open]` | 按需拉起服务，永远忽略 `SITREPD_TASK`，仅显式传 `--task` 时指定 ID，否则总是新建，可选归入项目或关联前置任务，并绑定 `.sitrepd/current.json`。并行任务传 `--no-bind` 与新 `--task` 保留主绑定 |
| `sitrepd use <task_id>` | 将工作区指针 `.sitrepd/current.json` 绑定到已有任务，同时记住所属 `project` |
| `sitrepd untrack [--workspace <目录>] [--port <端口>] [--data-dir <路径>]` | 按给定 `--port`、`--data-dir` 核对绑定，仅删除校验通过的 `.sitrepd/current.json`，保留项目规则、服务数据、历史与任务状态 |
| `sitrepd resume [task_id] [--compact\|--full] [--recent <1-20>] [--json]`（别名 `brief`） | 只读输出交接简报，从不建单。推荐用 `--compact`（单用 `--recent` 隐含此模式）获取精简摘要与单一可执行命令，普通 `resume` 兼容原阶段简报，`--full` 展开全部已采纳阶段与失败路线 |
| `sitrepd progress\|problem\|decision\|ask <文本> --next <步骤>` | 提交阶段成果、关键问题、关键决策或人工提问（`--subagent` 仅允许用于 `progress`/`problem`/`decision`/`resolve`） |
| `sitrepd resolve <文本> --ref <问题ID> --evidence <依据> --next <步骤>` | 带复测依据关闭未解决的问题 |
| `sitrepd answer <文本> --ref <提问ID> --next <步骤>` | 记录原会话中收到的真实答复 |
| `sitrepd finish <文本> [--result done\|failed\|cancelled]` | 仅在用户明确确认结案、验收收尾或开启下个独立大阶段时结束任务（省略 `--next`，`done` 必须提供 `--evidence`） |
| `sitrepd serve` / `replay` / `mcp` | 前台启动服务（加 `--temp --demo --seed [--lang zh\|en]`，或直接执行 `npm run demo` / `npm run demo:en`）、通过 MCP stdio 逐行回放 NDJSON，或启动 stdio MCP 适配器（`--auto-start` 默认关闭） |

**工作区指针、项目建树与自动版本管理**

- **项目与前置任务** — `start` 可选传入 `--project <项目名>` 和 `--parent-task <任务ID>`（注意区分指定目录的 `install-skill --project <目录>`）。`--parent-task` 必须指向已存在的任务，双方都填项目时须一致，否则返回 `409 INVALID_PARENT_TASK`。未设项目的任务归入**独立任务**。任务内事件分叉用后续命令的 `--parent`（协议字段 `parent_id`），不要与 `--parent-task` 混用。
- **工作区绑定与并行任务**
  - **指针文件** — 未加 `--no-bind` 的 `start` 以及 `use` 会在 Git 根或 `--workspace` 下写入 `.sitrepd/current.json`（含 `task_id`、`port`、`data_dir`、`actor`、`subtopic`、`project`）。在 Git 仓库中会向本地 `.git/info/exclude` 追加 `/.sitrepd/`，不改 `.gitignore`，并依赖 `git` 校验已忽略。
  - **并发更新** — Sitrepd 在修改指针前，先对 `.sitrepd/current.json.guard` 加系统级独占锁。释放锁后仍保留该文件。持锁期间，若 `current.json.lock` 的持有进程已退出或锁文件已超过 15 秒，Sitrepd 会自动回收该锁文件。
  - **新任务与并行任务** — `start` 永远忽略 `SITREPD_TASK`（即使旧值无效也不阻止），仅显式传 `--task` 时指定 ID，否则总是新建。若 `SITREPD_TASK` 与本次任务不同，`start` 会输出提醒，说明它仅影响后续上报与 `resume`，后续仍须更新 `SITREPD_TASK` 或显式传 `--task` 或位置 ID。`start` 绝不按指针选服务或复用旧 ID。开并行任务时用 `start --no-bind --task <new-id>`，保留原有主绑定。普通 `start` 若从另一个 `running`/`waiting` 任务改绑，会打印原任务 ID。
  - **阶段同步** — 主干显式传 `--subtopic` 切换阶段时，仅当服务端口、数据目录和任务 ID 全都匹配时才同步指针。续报优先沿用服务端最近一次命名的主干阶段。若主干事件没有 `subtopic`，则用旧版 `session` 作为阶段名。CLI 只会将不超过 64 个 UTF-16 码元的名称写入 `subtopic`。未命名事件和子代理汇报均不改变交接阶段。
  - **停止追踪** — `sitrepd init` 不创建指针、不开启追踪。`sitrepd untrack [--workspace <目录>] [--port <端口>] [--data-dir <路径>]` 按端口与数据目录核对绑定，仅删除校验通过的 `.sitrepd/current.json`，不改动项目规则、服务数据、历史或任务状态。
- **服务与任务 ID 解析**
  - **服务选择** — `up`、`restart`、`down`、`start`、`mcp`、`replay`、固定目标的后续上报（`--task` 或 `SITREPD_TASK`）以及固定目标的 `resume`/`brief`（位置 ID 或 `SITREPD_TASK`）均独立选择服务，绝不从指针继承 `port` 或 `data_dir`。自定义服务需传 `--port` / `--data-dir` 或设置 `SITREPD_PORT` / `SITREPD_DATA_DIR`，命令行优先于环境变量，再到系统默认。未固定的续报保持原工作区绑定。
  - **项目沿用** — `start` 确定目标服务后，若指针的端口与数据目录完全匹配，会沿用其中的 `project`（显式 `--project` 优先）。`--parent-task` 从不自动沿用。
  - **任务 ID 优先级** — CLI 后续上报按 `显式 --task` > `SITREPD_TASK` > `同服务工作区指针` 解析。显式 `--task` 优先，仅在实际采用 `SITREPD_TASK` 且值无效时才报错。`start` 永远忽略 `SITREPD_TASK`。
  - **固定目标与作用范围** — 并行或续报场景建议用 `--task=<id>` 或为当前会话单独设置 `SITREPD_TASK=<id>`。后续上报显式传 `--task` 或设 `SITREPD_TASK` 固定任务时，绝不从指针继承 `port`、`data_dir`、`actor` 或阶段。`SITREPD_TASK` 仅对 CLI 生效，MCP 始终在 JSON 参数中传 `task_id`。续单时无需先清除旧 `SITREPD_TASK`，但若保留旧值，后续上报与 `resume` 仍须更新该变量或显式传 `--task` 或位置 ID。
  - **子代理必填目标** — CLI 命令携带 `--subagent` 时必须显式提供 `--task` 或 `SITREPD_TASK`，不得从共享指针推断任务 ID。
- **交接简报（`resume`）与命令模板**
  - **只读定位与服务隔离** — `sitrepd resume`（别名 `brief`）只读且不建单，依次按显式位置 `task_id` > `SITREPD_TASK` > 同服务工作区指针定位，仍未命中时自动选中唯一 `running`/`waiting` 任务或列出候选。传位置 ID 或设 `SITREPD_TASK` 固定目标时独立选择服务，不从指针继承 `port` 或 `data_dir`。显式位置 `task_id` 优先（仅在实际采用无效 `SITREPD_TASK` 时报错），且查已结案任务时不提示续单。
  - **普通 `sitrepd resume`** — 兼容原阶段简报，展示 `project`、`parent_task`、主干 `actor`、按阶段归类的采纳成果（不含未采纳子代理进展）与 `dropped` 路径（附 `actor`/`seq`）。最近 5 条里程碑保留完整 `detail`，较早详情截断至 240 字加 `…`，超过 30 条事件时给出提示。
  - **`sitrepd resume --compact`（跨 Agent 推荐）** — 跨 Agent 接力、多轮交接、项目指令与 Skill 的推荐只读入口。每阶段输出一行汇总，展示全局最近 5 条已采纳 `progress`/`decision`/`resolve`/`finish` 里程碑、最新 8 条失败路线（`detail` 限 160 字）、未解问题与待答（详情均限 300 字）、活跃分支、主干 `next` 与唯一可复制命令块。
  - **`sitrepd resume --recent N`** — 指定精简模式展示的近期已采纳里程碑数量（`1–20`，默认 `5`）。单用 `--recent` 隐含 `--compact`，两者均与 `--full` 互斥。
  - **`sitrepd resume --full`** — 展开全部已采纳阶段明细与全部失败路线，旧详情不截短。核查原始事件或父节点仍用 `get_task`。
  - **`--json`（普通与 `--full`）** — 附带 `recent`（最近 5 条非 `start` 完整摘要）、`active_subagents`（仍活跃分支，排除已标 `adopted`/`dropped` 与未写 `outcome` 默认已采纳的子代理 `resolve`）、`handoff_command`、`ended`、`follow_up_hint`，普通模式超过 30 条事件时含 `notice` 字段。
  - **`--compact --json`** — 输出 `mode`（`"compact"`）、`stage_summary`（每阶段一行，统计进展、闭环与最近结论）、`recent`（全局最近 5 条或 `N` 条已采纳里程碑，含 `actor`、完整 `detail`、`evidence` 与 `files`）、`omitted_adopted` 与 `omitted_dropped`，并保留限长后的失败路线、未解问题、待答、`active_subagents` 与 `follow_up_hint`。
  - **`follow_up_hint` 字段结构** — 结构为 `{ parent_task, project, command, untrack_command }`（独立任务时 `project` 为 `null`），仅自动选中工作区绑定的终态任务时返回，其余情况为 `null`。
  - **单一命令块** — 单任务下 `--compact` 只输出唯一命令块。运行中给 `progress`，待答给 `answer --ref`（收到真实答复后使用），绑定终态且有新工作时按 `follow_up_hint.command` 给 `start --parent-task` 续单并保留项目、服务与工作区，显式查询已结案任务只给只读 `sitrepd resume --full`。
  - **`--prompt` 与脚本用法** — 续报写入命令固定 `--task` 并附带 `--prompt`，从标准输入逐行读取自己的 `actor`、真实内容（进展、答复或新目标）与下一步，空白或不完整不提交。脚本可去掉 `--prompt`，显式传入正文、`--actor` 与 `--next` 并保留其余 CLI 参数。
  - **服务参数与 `-b64` 编码** — `--compact` 生成的命令会固定 `--port` 和 `--data-dir` 并保留显式 `--workspace`，路径和项目名含 shell 特殊字符时会使用 `-b64` 编码参数，须按原样保留。非 compact 模板自动补齐非默认 `--port`、`--data-dir` 与显式异地 `--workspace`，遇到不安全路径或含特殊字符的项目名时在模板中改用占位符，同时在 JSON（`follow_up_hint.project`）保留原始项目名。
- **事件参数与子代理规则**
  - **支持的参数** — 上报命令按 v1 事件类型规则支持 `--parent`、`--subagent`、`--outcome adopted|dropped`、`--detail`、`--files a,b`、`--event-id`、`--base-version`、`--task`、`--actor` 与 `--subtopic`。
  - **子代理权限边界** — `subagent` 仅允许用于 `progress`、`problem`、`decision`、`resolve`。给 `ask`、`answer`、`finish` 携带 `subagent` 会在 HTTP、CLI、MCP 中一致返回 `403 SUBAGENT_FORBIDDEN`，不改动任务状态与版本（属于声明字段校验，而非身份认证）。
  - **主干隔离与快照** — 待答与结案只由主 Agent 负责，子代理分支先上报进展再由主 Agent 汇总。子代理事件不改变主干 `actor`、`next` 与 `subtopic`，但照常推进 `version`、`last_event`/`updated_at` 与问题状态（分支留下的未解问题同样阻止 `done`），并按分支名更新快照可选字段 `subagent_states`（含 `event_id`、`seq`、`actor`、`text`、`next`、可选 `outcome` 与 `updated_at`）。子代理 `resolve` 没写 `outcome` 时默认已采纳，不会在活跃分支中重复出现。
- **自动版本管理与显式 `--event-id` 重试** — CLI 默认生成唯一事件 ID、跟踪当前版本并在 `VERSION_CONFLICT` 时有界重试，显式传入 `--base-version` 则固定版本且不自动换版本。显式传 `--event-id` 重试非 `start` 事件时，未提供 `actor`、阶段或基准版本会沿用原事件值，显式改动仍报 `409 EVENT_ID_CONFLICT`。

**CLI 项目建树简例（隔离目录）**　在新建的唯一临时目录中运行这段 POSIX `sh` 示例，体验语义上报、`resume` 交接与两任务项目树构建，不改动原工作区与正式数据目录。第二次 `start` 通过 `--parent-task` 衔接前置任务 `csv-fix`，并沿用同服务指针里的项目名。

```sh
tmp=$(mktemp -d) || exit 1
mkdir "$tmp/ws" || exit 1
run_cli() {
  sitrepd "$@" --workspace "$tmp/ws" --data-dir "$tmp/data" --port 4318
}
run_cli start "修复 CSV 引号解析" --task csv-fix --project "CSV 导入" --next "运行解析测试" --subtopic "排查"
run_cli problem "引号内逗号被错误拆列" --next "改用 RFC 4180 解析" --event-id p1
run_cli resolve "已切换 RFC 4180 解析" --ref p1 --evidence "12/12 项解析测试通过" \
  --next "复核边界用例" --detail "兼容双引号转义" --files src/csv.ts,test/csv.test.ts
run_cli resume --compact
run_cli finish "CSV 引号解析已修复并验收" --result done --evidence "12/12 项解析测试通过"
run_cli start "核验 CSV 导出回环" --task csv-verify --parent-task csv-fix --next "运行往返导出测试" --subtopic "验收"
run_cli finish "CSV 导出往返校验通过" --result done --evidence "20/20 项导出测试通过"
sitrepd down --data-dir "$tmp/data" --port 4318
printf '%s\n' "$tmp"
```

## 升级与重启后台服务

v0.3.x 原地复用 v0.2.0 的 `~/.local/share/sitrepd/sitrepd.sqlite`、`write.token` 和工作区 `.sitrepd/current.json`，保持 `PRAGMA user_version = 1`。升级前请保留[停机备份](#停机备份与恢复)。前台服务须先在原终端停止。若 Windows 锁定旧程序，先用原来的 `sitrepd down` 停服再替换。

重新运行一键安装脚本（`install.sh` / `install.ps1`）、执行 `brew upgrade sitrepd` 或手动替换新版压缩包，并将原来通过 Node 启动 MCP 的宿主改为[直接调用原生程序](./hosts.md)。托管服务如使用自定义端口或目录，重启和查询时沿用相同的 `--port` 与 `--data-dir`。

```sh
sitrepd restart
sitrepd status
sitrepd install-skill --all
```

在每个已追踪仓库里运行 `sitrepd init` 更新指令围栏，重启宿主会话并刷新浏览器。

- **`sitrepd restart`** — 离线时直接启动托管服务。在线时先核验托管实例身份，只重启对应的托管服务，不停止前台 `serve` 进程。支持 `--port`、`--data-dir`、`--stale-seconds` 以及 `--open` 或 `--no-open`。
- **健康检查版本与指纹校验** — `GET /api/health` 同时包含 `version` 和 `build`（编译时根据 Rust 源码、构建输入与 Web 资源生成的 12 位小写 hex SHA-256 指纹，无 Git 依赖），兼容省略任一字段的旧服务。`sitrepd up` 和 `sitrepd status` 会同时展示版本和指纹，发现任一缺失或不匹配时，提示使用相同端口和目录执行 `sitrepd restart`。

## 接入主 Agent 与子 Agent

按[宿主接入说明](./hosts.md)配置 [Claude Code](../../examples/claude/.mcp.json) 或 [Codex](../../examples/codex/.codex/config.toml)，执行 `sitrepd install-skill` 同步 [SKILL.md](../../skills/agent-report/SKILL.md)（默认 `--all` 写入全局目录，传入 `--project <目录>` 可安装到项目目录），再在目标项目运行 `sitrepd init` 写入围栏追踪指令。`install-skill` 仅安装 Skill，`init` 不会创建指针或开始追踪。

### 持续防断报追踪与跨 Agent 接力

> [!NOTE]
> 执行 `sitrepd init` 会向当前目标项目的 `AGENTS.md` 和 `CLAUDE.md` 写入或原地更新一段带围栏的简短追踪指令，围栏标记为 `<!-- sitrepd:begin -->` 与 `<!-- sitrepd:end -->`。已有围栏的项目须重新运行 `sitrepd init` 更新。可先执行 `sitrepd init --dry-run` 预览目标路径和内容而不写盘，用 `--agents` 或 `--claude` 单选其一，也可直接从 [examples/project-instructions.md](../../examples/project-instructions.md) 手动复制。

- **为什么配合 `init` 与指针** — `SKILL.md` 按需加载，多轮对话或切换宿主时容易漏报。Codex 和 Claude Code 会自动读取 `AGENTS.md` 与 `CLAUDE.md`。围栏只在存在 `.sitrepd/current.json` 时触发追踪，引导 Agent 运行 `sitrepd resume --compact`，按 CLI 给出的单一命令继续或续单，且仅在用户明确结案或换大阶段时执行 `finish`。整套机制不依赖 UI Hook、日志扫描或模型。若无指针且用户未明确要求，不得自行启动追踪。
- **`sitrepd init` 的写入范围** — `sitrepd init [--workspace <目录>] [--agents] [--claude] [--dry-run]` 从指定目录或当前目录向上查找最近的 Git 根（无 Git 仓库时使用所选目录），默认创建、追加或原地更新 `AGENTS.md` 和 `CLAUDE.md` 中 `<!-- sitrepd:begin -->` 到 `<!-- sitrepd:end -->` 围栏内的指令，跳过已最新内容并保留其余规则。升级后须重新运行 `sitrepd init` 更新已有围栏。这两个文件属于项目文件，是否提交由用户决定。
- **接力与跨 Agent 协作**
  - **新会话先读 `--compact` 简报** — 存在 `.sitrepd/current.json` 时，先运行 `sitrepd resume --compact`（别名 `brief`），按 CLI 给出的单一命令继续。需要展开全部已采纳阶段明细与失败路线时用 `sitrepd resume --full`，核查原始事件仍用 `get_task`（完整模式、`--json` 与 `--prompt` 规则见上方[统一 CLI](#统一-cli)）。
  - **跨宿主续报同一 `running` 任务** — Codex、Claude Code 及其他支持 CLI/MCP 的 Agent 共享同一本地服务和工作区绑定，迭代期间继续用自己的 `--actor`（如 `codex`、`claude-code`）向同一任务上报。
  - **并行任务与子代理分工** — 并行任务用 `sitrepd start --no-bind --task <new-id>` 启动，并用 `--task=<id>` 或会话级 `SITREPD_TASK=<id>` 固定后续 CLI 上报。带 `--subagent` 的 CLI 命令须指定 `--task` 或 `SITREPD_TASK`，仅可提交 `progress`/`problem`/`decision`/`resolve`（`ask`/`answer`/`finish` 返回 `403 SUBAGENT_FORBIDDEN`），不改动主干状态，由主 Agent 汇总。
  - **CLI 与 MCP 分工** — 主 Agent 与子 Agent 均可通过 CLI 或 MCP（`report_event`、`get_task`）上报。MCP 需显式传 `task_id` 和 `actor`。不同于 CLI `resume`，MCP `get_task` 直接返回原始快照（含可选 `subagent_states`）与完整原始 `events`，不处理指针，也不生成交接提示或命令模板。
- **`waiting`、终态续单与停报**
  - **任务处于 `waiting`** — 仅由主 Agent 等待用户在原宿主会话给出真实答复，再按 `sitrepd resume --compact` 给出的 `answer --ref` 命令记录，不得虚构答复或直接提 `progress`。
  - **绑定任务已终态（`done` / `failed` / `cancelled`）** — 有实质新工作时，按 `sitrepd resume --compact` 输出的 `follow_up_hint.command` 执行 `start --parent-task` 续单，自动保留项目、服务与工作区。`start` 忽略旧 `SITREPD_TASK`，后续按 CLI 提示更新该变量或显式固定 `--task`。显式按位置 `task_id` 查询已结案任务为只读，仅给出 `--full`。
  - **明确结案与随时停报** — 仅在用户明确确认结案、验收收尾或开启下个独立大阶段时由主 Agent 提交 `finish`（`done` 须提供 `--evidence` 且无未解问题）。随时可运行 `sitrepd untrack`（非默认绑定可加 `--workspace`、`--port`、`--data-dir`）仅移除 `.sitrepd/current.json`，不影响项目规则、任务状态与历史。

请按阶段分开执行，避免把第 4 步和前面命令一起运行导致立即清除指针。

1. **一次性准备** — 安装 Skill 并初始化围栏项目指令。

```sh
sitrepd install-skill
sitrepd init --dry-run
sitrepd init
```

2. **开启长任务追踪** — 创建任务并写入 `.sitrepd/current.json`。

```sh
sitrepd start "重构支付回调重试机制" --project "支付系统" --next "排查幂等键覆盖范围" --open
```

3. **读取接力简报并跨 Agent 续报同一 `running` 任务**

```sh
# Codex 或 Claude Code 新会话开头先读精简简报
sitrepd resume --compact
# 按需展开全部已采纳阶段与失败路线
sitrepd resume --full

# 不同 Agent 续报同一个 running 任务
sitrepd progress "补齐回调幂等键校验" --actor "codex" --detail "重复投递单元测试 18/18 通过" --next "执行预发回放核验"
sitrepd progress "完成预发 50 条回调回放" --actor "claude-code" --detail "50 条重复回调零重复入账" --next "等待用户验收"

# 可选 — 子代理分支 CLI 上报（须显式传 --task 或设置仅用于 CLI 的 SITREPD_TASK）
sitrepd progress "并发回放压测通过" --task "<task_id>" --parent "<dispatch_event_id>" --subagent "qa-replay" --actor "codex" --outcome adopted --detail "500 次并发回调零重复入账" --next "交由主 Agent 汇总"

# 可选 — 启动并行任务并保留主工作区绑定
sitrepd start "排查对账单 PDF 分页" --task "invoice-pdf" --no-bind --project "支付系统" --actor "claude-code" --next "检查分页边界"
sitrepd progress "修复表格分页重叠" --task "invoice-pdf" --actor "claude-code" --next "重新导出样例核验"
```

下面这条续单命令仅在绑定任务已终态（`done`、`failed` 或 `cancelled`）且有实质新工作时按 `sitrepd resume --compact` 提示单独执行。请将 `"<previous_task_id>"` 替换为上一任务 ID，不要与上面的 `running` 命令整块复制运行。`start` 忽略旧 `SITREPD_TASK`，后续按 CLI 提示更新该变量或显式固定 `--task`。

```sh
# 仅限绑定任务已终态（done/failed/cancelled）时关联续单
sitrepd start "补充死信告警规则" --project "支付系统" --parent-task "<previous_task_id>" --actor "claude-code" --next "梳理告警阈值"
```

4. **随时停止自动上报** — 仅移除 `.sitrepd/current.json`，保留任务状态、历史与项目规则。

```sh
sitrepd untrack
```

**五个刚性汇报节点**　跳过逐文件、逐工具刷屏，稳定覆盖以下五个关键节点。

1. **开工或结案后续单** — 每个长任务仅在首次开启时提交一次 `start`（或在上个绑定任务终态后有实质新工作时用 `--parent-task` 续单），不要每轮对话开新任务。
2. **测试、基准、阶段交付或提交后** — 用 `progress` 汇报实测增量、`--detail` 验证结果与 `--next`，保持任务 `running`，未验证不得宣称通过。
3. **遇坑或推翻方案** — 报告 `problem`，按 `parent_id` 分叉排查，被证伪的路径标 `outcome="dropped"`，修复后用 `resolve`、`ref` 和复测 `evidence` 关闭原问题。
4. **派发或回收子代理** — 并行分支的起点和结果填写统一的 `subagent`（CLI 必须显式指定 `--task` 或仅用于 CLI 的 `SITREPD_TASK`，MCP 直接传 `task_id`）；分支仅提交 `progress`/`problem`/`decision`/`resolve`（`ask`/`answer`/`finish` 仅由主 Agent 提交，带 `subagent` 会触发 `403 SUBAGENT_FORBIDDEN`），回收时标 `adopted` 或 `dropped`，主干汇总省略 `parent_id`。
5. **明确结案** — 仅在用户明确确认结案、验收收尾或开启下个独立大阶段时由主 Agent 提交 `finish`（`done` 必须附真实 `--evidence` 且无未解问题），不要在单次回复或阶段交付时提前 `finish`。

汇报语言应与用户当前对话保持一致（中文对话写简明中文，英文对话写简明英文）。`text` 写成画布一句话总结（建议中文 10–25 字或英语一句简短结论）。关键里程碑、问题、方案决策、修复与结案强烈推荐通过 `detail`（上限 4000 UTF-16）填 2–4 句详细描述，交代背景、具体改动、观察到的失败或对比数据，不暴露内部推理、日志或隐私。所有事件均可选附 `files`（最多 20 个、每个最长 256 UTF-16 的非空白自报路径，纯文本不探测磁盘），单条事件仍受 16 KiB 总上限约束。仅在确需用户决定时提交 `ask`，收到原会话真实答复后再用 `answer` 和 `ref` 记录。

## 操作画布

| 位置 | 操作 |
|---|---|
| 项目任务树（L1） | 点击任务卡片进入 L2 **任务执行画布**。点击卡片上的眼睛按钮或右键可预览任务摘要（目标、父任务、阶段与节点数、问题统计、下一步或验证依据） |
| 任务执行画布（L2） | 拖动平移，滚轮围绕光标缩放，触屏支持双指缩放，范围为 22% 至 220%。双击空白回到全图 |
| 节点与节点详情（L3） | 点击节点查看总结（Summary）、可选详细描述（Description）、自报 `files`（纯文本展示）、耗时和下一步，可复制验证依据。主节点的对比清单中，点方案或子任务名称跳到起点，点结果跳到终点 |
| 深链接与独立窗口 | 支持 `/?project=<名称>` 打开项目任务树、`/?project=<名称>&task=<id>` 直达任务画布，旧版 `/?task=<id>` 依然有效，同时传入时任务优先。未指定项目的任务归入**独立任务**。页面提供本地 manifest，支持在 Chrome 或 Edge 中安装为独立窗口，不承诺离线缓存 |
| 键盘与方向键 | 节点详情打开时按 ← / → 沿简报序号逐条查看，↑ / ↓ 切换相邻并行路径。按 Esc 优先关闭浮窗、抽屉或节点详情，再按一次适配全图，再按一次返回项目任务树 |
| 左上角 | 点击菜单或按 Ctrl+B / ⌘B 打开**项目与任务**抽屉（按项目展开与折叠，点项目标题进入项目任务树，点任务行直接进入执行画布，旧任务与未分组任务归入**独立任务**）。在 L2 点击左上角项目面包屑返回项目任务树。点标题看总览，点“+N 新节点 ✓”标为已读 |
| 右上角 | 点 `EN / 中` 切换界面语言，首次打开按浏览器语言自动选择，偏好保存在 `sitrepd:lang`，Agent 汇报正文不翻译。在 L2 点“问题”或“决策记录”，再点记录定位节点。齿轮可调整模块顺序、显隐或启用“问答”。亮暗模式默认跟随系统，浏览器记住手动选择 |
| 左下角 | 点击 Sitrepd 查看操作指南 |
| 右下角 | 阶段导航条溢出时支持滚轮、水平拖动与两端箭头，点击阶段名称定位虚线框。用“排障与决策”突出重点。点百分比恢复 100%，点“全图”返回总览，点最右侧箭头收起镜头控件 |
| 小地图 | 点击定位或拖动取景框平移。用地图按钮切换显隐，视口宽度小于 640 px 时默认收起 |

**阶段与耗时**　阶段框按主干事件连续的 `subtopic` 分组，缺省时回退旧版 `session`，两者都缺省时使用“默认阶段”。未命名阶段与相邻的显式“默认阶段”共用一个阶段框。即使主干进入新阶段，分支子节点仍留在父节点的阶段框内。无父节点的 `subagent` 事件归入当前阶段。两者均保留自身原始 `subtopic`。虚线框标题显示阶段名称和时间，非重叠分支复用横向泳道。节点与阶段按浏览器时区显示服务端接收时间，跨年补年份，节点详情精确到秒。⏱ 从问题或派发节点计至修复或分支内最新简报。

**已读与更新**　点击未读数只标记当前画布已呈现的版本，传输中的新简报到达后仍为未读。浏览器按来源、任务 ID 和首报时间保存游标，恢复旧备份后会重新核对。查看详情、切换任务和刷新不会改变游标。

页面约每 2 秒轮询列表，按 `after_seq` 补齐当前任务。断线保留最后画面并尝试重连。进行中或待答任务超过静默阈值时提示“状态未知”，保留最后自报状态。

**新增只读模块**　参照 [decisions.ts](../../web/decisions.ts)，在 [registry.ts](../../web/registry.ts) 中注册并配置默认可见性，用文本节点渲染简报。在 [rust/src/assets.rs](../../rust/src/assets.rs) 的 `scripts!` 中登记不带扩展名的模块名，执行 `npm run build:rust`，替换程序、重启服务并刷新。隐藏模块不删除历史。

## 接口与故障处理

[协议 v1](./protocol.md) 列出字段、严格白名单（含可选 `project`、`parent_task`、`detail`、`files` 与 16 KiB 上限）、错误码（含 `403 SUBAGENT_FORBIDDEN`、`409 INVALID_PARENT_TASK`）、重试和 HTTP 对应关系（含 `GET /api/health` 与仅适用于托管进程的 `POST /api/shutdown`）。两个 MCP 工具均返回文本 JSON 和 `structuredContent`，stdio 的 stdout 只传协议。

- `report_event` 只追加，ID 由调用方生成。主干 `actor` 表示最近一次主干汇报者（非认证）；`subagent` 属于按声明字段约束（不是身份认证），只允许 `progress`/`problem`/`decision`/`resolve`，给 `ask`/`answer`/`finish` 加 `subagent` 会触发 `403 SUBAGENT_FORBIDDEN` 且状态版本不变；子代理不改变主干 `actor`/`next`/`subtopic`，但仍推进版本、`last_event`/`updated_at` 与问题状态（未解问题仍阻止 `done`）。服务先检查同一任务内的事件 ID，再检查版本和状态，相同内容可安全重试。
- `get_task` 按 `task_id` 返回原始任务快照（含可选 `subagent_states`，按分支名记录 `event_id`、`seq`、`actor`、`text`、`next`、可选 `outcome` 与 `updated_at`）、原始 `version` 及原始 `events`，可传 `after_seq` 仅请求后续事件。与 CLI `sitrepd resume`（含 `--compact` 与 `--full`，均按阶段汇总而非返回原始事件数组）不同，`get_task` 返回完整原始事件，不含工作区指针解析、交接提示或命令模板，核查原始事件、父节点与 `INVALID_PARENT_ID` 时仍需使用 `get_task`。版本冲突时先读后写，禁止直接覆盖。
- 适配器对无法确认的提交最多尝试 3 次，每次 HTTP 超时 2 秒，重试间隔 150 和 450 毫秒。仍失败会返回工具错误和“未送达或未能确认回执”，恢复后按原 ID 和原内容重发。确定的 4xx 拒绝直接反馈。

## 本机数据与升级

首次启动创建目录、`write.token` 和 `sitrepd.sqlite`（使用 `up` 托管时额外生成 `daemon.json` 与 `daemon.log`）。Linux 下新目录权限为 0700，新凭据为 0600，使用已有目录时请保证只有当前用户能访问，Windows 依赖目录 ACL。写入凭据只从本机文件读取，放在 HTTP Authorization 请求头中，不要把它放进示例、参数、URL、日志、事件或版本库。停服后移走旧凭据再启动即可生成新凭据，客户端在每次提交时重新读取。

浏览器只读。服务校验 Host、来源和写入凭据，页面不加载外部资源，所有简报按纯文本展示。**同一主机上能访问该回环端口的其他进程也能读简报**，因此适合可信单用户开发机。写入认证不验证报告内容和人员身份，不要汇报秘密、个人信息或敏感路径。

SQLite 使用 WAL 和 FULL 同步，写入时在一个 `BEGIN IMMEDIATE` 事务中检查版本、追加事件并更新快照，提交后才返回回执，锁等待上限 1 秒。使用本机磁盘，**同一数据目录只允许运行一个前台或托管 HTTP 服务**（通过 SQLite 排他锁保证），不使用多机共享盘，冷备前务必正常关闭服务。历史保留至手动归档，首次打开任务会加载全量历史，适合短简报。

数据库版本用 `PRAGMA user_version` 标记，当前保持版本 1（支持从空库初始化到版本 1 和重开版本 1，未知版本拒绝启动）。仍在版本 1 内的更新无需手动迁移，按[升级与重启后台服务](#升级与重启后台服务)操作即可。涉及后续跨版本升级或需要更稳妥切换时，先停服并备份数据库文件，用数据副本验证版本、历史和页面，再切换正式服务。若新版本不兼容，使用原程序和升级前的备份恢复。

### 停机备份与恢复

停止写入，通过 `sitrepd down` 或前台 Ctrl+C 关闭服务并确认进程退出。若曾异常中断，先用原目录启动一次再正常关闭。将数据库与可能存在的关联文件一起备份，避免只复制运行中的主文件。参见 [SQLite WAL 文件说明](https://www.sqlite.org/wal.html#the_wal_file)。

```sh
# Linux，按实际路径设置 data。备份与恢复都使用新的私有目录
umask 077
data="$HOME/.local/share/sitrepd"
backup=$(mktemp -d "$HOME/sitrepd-backup.XXXXXX")
cp -p "$data"/sitrepd.sqlite* "$backup/"
restored=$(mktemp -d "$HOME/sitrepd-restore.XXXXXX")
cp -p "$backup"/sitrepd.sqlite* "$restored/"
sitrepd serve --data-dir "$restored" --port 4318
```

新目录会重建写入凭据。先在恢复端口核对任务版本、最后一条简报和关联历史，再把宿主适配器或工作区指针指向恢复目录与端口。已读位置、界面语言（`sitrepd:lang`）和模块偏好留在浏览器中。

## 自动化验证

```sh
npm test
npm run test:browser
```

浏览器测试优先使用 Playwright 的 Chromium，若缺少其可执行文件则尝试本机 Chrome。两者都未安装时可用 `npx playwright install chromium`，也可显式指定 `SITREPD_BROWSER=chrome`。

两条命令均先构建内嵌 Web 资源的 Rust 程序，在独立临时库和本机随机端口上运行测试。Node SDK 仅用于测试客户端。已记录的测试结果与覆盖边界见[开发自测记录](./verification.md)，宿主 CLI 的配置与连接验证范围见[宿主自测记录](./hosts.md#开发自测范围)。真实客户端联调只证明协议链路，模型自主汇报、真人答复和真人 30 秒阅读效果需单独验证。

## 社区与贡献

欢迎通过中文或英文参与贡献、反馈问题或交流使用体验，也欢迎第一次参与开源的开发者。

- 遇到崩溃或异常行为，请通过[问题报告表单](https://github.com/LioEinaudi/Sitrepd/issues/new?template=bug_report.yml)提交。
- 有工作流改进或新功能想法，请通过[功能建议表单](https://github.com/LioEinaudi/Sitrepd/issues/new?template=feature_request.yml)说明具体场景。
- 想分享初次体验、交流任务交接经验或问个简单问题，欢迎在 [Issue #14](https://github.com/LioEinaudi/Sitrepd/issues/14) 留言。
- 本地开发、测试和提交 PR 的步骤见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## License

Sitrepd 采用 [MIT 许可证](../../LICENSE)。
