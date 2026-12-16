[English](../../README.md) | 简体中文

# sitrepd · 任务画布

用一张全屏画布追踪 Claude Code 和 Codex 的长任务。虚线框只按主干连续阶段划分，子节点跟随主干所属框并保留自身原始主题，非重叠分支复用横向泳道，框高按内容收紧。决策连到执行结果，舍弃的路径就此结束，采纳的路径汇入下一步。点击节点可查看总结、可选详细描述（`detail`）、自报 `files` 列表、分支耗时与验证依据。

所有内容均为 **Agent 自报**。服务只接收 CLI 或 MCP 主动提交的结构化事件，不读取会话、终端或工具日志，不扫描 Git 工作树或操作系统进程来推断进度（仅访问本地绑定 `.sitrepd/current.json`、本地 Git 排除元数据和托管守护进程自身 PID），不探测汇报中提到的磁盘路径，也不调用模型、安装 Hooks 或执行报告中的引用。

[亮色画布](../dashboard.png) · [暗夜画布](../dashboard-dark.png) · [宿主配置与 Skill](./hosts.md) · [事件协议](./protocol.md) · [分批回放](./demo.md) · [验证记录](./verification.md)

## 先看演示

需要 Node.js 22.19+ 和 npm。项目使用 TypeScript、标准 MCP SDK 和 [Node 内置 SQLite](https://nodejs.org/download/release/v22.19.0/docs/api/sqlite.html)。Node 22 可能打印 SQLite 实验性 API 提示。安装依赖后，演示无需模型密钥、宿主 CLI 或外部服务。

```sh
npm ci
npm run demo
```

等终端显示“已回放全部 15 条模拟简报”，打开[本机画布](http://127.0.0.1:4317/)，或通过深链接直接进入 [`http://127.0.0.1:4317/?task=docs-move`](http://127.0.0.1:4317/?task=docs-move)。**默认演示直接展示 `docs-move` 的 15 个自报节点与 3 个子主题框，每个节点都包含简短总结（`text`）和 2–3 句详细描述（`detail`），无需额外操作。** 每次启动都会编译项目，创建独立临时目录，通过 MCP 回放[帮助中心迁移样例](../../demo/fusion.ndjson)，首次打开的未读数为 15。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../dashboard-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="../dashboard.png">
  <img alt="中文界面下的 15 节点帮助中心迁移全图，包含 3 个子主题框、两个修复方案中采纳一个、三项并行验收中采纳两项" src="../dashboard.png" width="100%">
</picture>

<p align="center">
  <em><code>docs-move</code> 演示的亮色与暗夜画布截图（中文界面）。点击 <code>#3</code>、<code>#8</code> 可查看排查与并行分支，右上角 <code>EN / 中</code> 可切换中英文界面，示例正文保持中文。</em>
</p>

1. 点 `#3` 查看“排障方案对比”。按标题匹配时，6 条同名链接跳错页面，路径止于 `#5`。改按文章编号跳转后，`#7` 修复了 36 条失效链接并连到 `#8`。
2. 点 `#8` 查看“并行路径对比”。链接检查 `#10` 和图片核验 `#12` 共同汇入发布节点 `#15`。模糊搜索扩展词引入误匹配，路径止于 `#14`。
3. 点 `#3` 的“2 个方案”或 `#8` 的“3 条路径”收起对应分支，主干恢复直连。再次展开，查看每条方案的去向。

端口占用时可用 `npm run demo -- --port 4318`。旧标签页会继续轮询数据，请用 Ctrl+F5 刷新并核对启动地址。按 Ctrl+C 停服，临时目录会保留。若要观察逐批更新、静默和重连，参见[分批演练](./demo.md)。

## 日常启动、托管守护与 SSH 隧道

执行 `npm ci` 和 `npm run build` 后会生成 `dist/src/cli.js`（包 bin 在 PATH 中时直接用 `sitrepd`）。支持按需静默拉起本地托管服务，也保留前台模式。

```sh
npm ci
npm run build
node dist/src/cli.js up --open
node dist/src/cli.js status
node dist/src/cli.js down
```

- **`sitrepd up [--port 4317] [--data-dir <路径>] [--stale-seconds 1800] [--open|--no-open]`** — 按需静默启动或复用匹配的本地实例（默认不弹窗），在数据目录维护 `daemon.json` 与 `daemon.log`。`GET /api/health` 返回 `ok`、`pid`、`port`、`data_dir`、`instance`、`started_at` 与 `version`（兼容省略 `version` 的旧响应）。若检测到版本不同或缺失，会提示执行 `sitrepd restart`。
- **`sitrepd restart [--port 4317] [--data-dir <路径>] [--stale-seconds 1800] [--open|--no-open]`** — 离线时直接启动托管服务。在线时先核验身份，只重启对应的托管服务，不停止前台 `serve` 进程。
- **`sitrepd status`** — 显示在线服务信息、当前工作区绑定任务以及近期任务。发现 `/api/health` 版本不同或缺失时提示执行 `sitrepd restart`。
- **`sitrepd down`** — 通过 `daemon.json` 和 `/api/health` 核对身份后，只停止对应的托管 `sitrepd` 实例。
- **前台运行** — 原有的 `npm run dev`、`npm start`、`npm run demo`、`sitrepd serve`（加 `--temp --demo --seed` 启动 15 节点演示）和 `sitrepd replay` 均继续保留。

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
| `--seed` | — | 仅与 `--temp --demo` 合用，自动回放全部 15 条 |
| `--auto-start`（`dist/src/cli.js mcp`） | `SITREPD_AUTO_START` | 默认关闭。使用 `sitrepd mcp` / `node dist/src/cli.js mcp` 时传 `--auto-start`，直接启动 `dist/src/mcp.js` 入口时设 `SITREPD_AUTO_START=1`，仅在 `report_event` 遇到连接拒绝时自举本地服务 |

### 统一 CLI

CLI 汇报命令和 MCP 适配器统一经由本机 HTTP 接口和 `write.token` 通信。直接调用原来的 `dist/src/main.js`、`dist/src/mcp.js` 和 `dist/src/replay.js` 仍然有效。

| 命令 | 用途 |
|---|---|
| `sitrepd up` / `restart` / `down` / `status` | 按需启动或复用托管服务、离线直接启动或在线重启核验后的托管实例、查看状态与版本提示、核对身份后停止托管实例 |
| `sitrepd install-skill [--all\|--claude\|--codex] [--project <目录>]` | 同步 `agent-report` `SKILL.md` 到 Claude Code 和 Codex 全局目录（默认 `--all`）或指定项目目录，不改动其他 Skill 和宿主配置 |
| `sitrepd start <文本> --next <步骤> [--task <id>] [--actor <名>] [--subtopic <名>] [--open]` | 按需拉起服务，无 `--task` 默认新建任务并写入 `.sitrepd/current.json`，在 Git 仓库内自动向本地 `.git/info/exclude` 追加 `/.sitrepd/`（需 `git` 可用验证已忽略） |
| `sitrepd use <task_id>` | 将工作区指针 `.sitrepd/current.json` 绑定到已有任务 |
| `sitrepd resume [task_id] [--json]`（别名 `brief`） | 输出结构化交接简报（含 `base_version`、按阶段分组的采纳成果、已证伪路径、未解问题、待回答与下一步，会省略未定分支）。按显式 ID、匹配服务的指针、唯一 `running`/`waiting` 任务的顺序定位，否则列出候选 |
| `sitrepd progress\|problem\|decision\|ask <文本> --next <步骤>` | 提交阶段成果、关键问题、关键决策或人工提问 |
| `sitrepd resolve <文本> --ref <问题ID> --evidence <依据> --next <步骤>` | 带复测依据关闭未解决的问题 |
| `sitrepd answer <文本> --ref <提问ID> --next <步骤>` | 记录原会话中收到的真实答复 |
| `sitrepd finish <文本> [--result done\|failed\|cancelled]` | 结束任务（省略 `--next`，成功时必须提供 `--evidence`） |
| `sitrepd serve` / `replay` / `mcp` | 前台启动服务（加 `--temp --demo --seed` 运行 15 节点演示，或直接执行 `npm run demo`）、通过 MCP stdio 逐行回放 NDJSON，或启动 stdio MCP 适配器（`--auto-start` 默认关闭） |

**工作区指针与自动版本管理**

- **工作区绑定** — `start` 省略 `--task` 时默认新建任务。`start` 与 `use` 在仓库根或 `--workspace` 下写入 `.sitrepd/current.json`（含 `task_id`、`port`、`data_dir`、`actor`、`subtopic`），在 Git 仓库中向本地 `.git/info/exclude` 追加 `/.sitrepd/` 而不改动 `.gitignore`，并要求 `git` 可用以验证已忽略。
- **服务与任务解析** — `up`、`restart`、`down`、`start`、`mcp` 和 `replay` 不从指针选择端口或数据目录。后续上报命令支持 `--workspace`、`--data-dir` 与 `--port`，仅在省略 `--task` 且指针匹配目标服务时读取任务。`resume` 依次检查显式 `task_id`、匹配服务的指针、唯一 `running`/`waiting` 任务，否则列出候选。
- **事件参数** — 上报命令按 v1 类型规则支持 `--parent`、`--subagent`、`--outcome adopted|dropped`、`--detail`、`--files a,b`、`--event-id`、`--base-version`、`--task`、`--actor` 与 `--subtopic`。
- **自动版本管理** — CLI 默认生成唯一事件 ID、跟踪当前版本并在 `VERSION_CONFLICT` 时有界重试，显式传入 `--base-version` 则固定版本且不自动换版本。

**典型 CLI 命令链（隔离目录）**　在新建的唯一临时目录中运行这段 POSIX `sh` 示例，体验语义上报与 `resume` 交接，不改动原工作区与正式数据目录。最后一行会打印该临时目录路径，方便按需查看或自行处理。

```sh
tmp=$(mktemp -d) || exit 1
mkdir "$tmp/ws" || exit 1
run_cli() {
  node dist/src/cli.js "$@" --workspace "$tmp/ws" --data-dir "$tmp/data" --port 4318
}
run_cli start "修复 CSV 引号解析" --next "运行解析测试" --subtopic "排查"
run_cli problem "引号内逗号被错误拆列" --next "改用 RFC 4180 解析" --event-id p1
run_cli resolve "已切换 RFC 4180 解析" --ref p1 --evidence "12/12 项解析测试通过" \
  --next "复核边界用例" --detail "兼容双引号转义" --files src/csv.ts,test/csv.test.ts
run_cli resume
run_cli finish "CSV 引号解析已修复并验收" --result done --evidence "12/12 项解析测试通过"
node dist/src/cli.js down --data-dir "$tmp/data" --port 4318
printf '%s\n' "$tmp"
```

## 升级与重启后台服务

数据库与表结构保持 `PRAGMA user_version = 1`，旧数据无需手动迁移。

```sh
git pull
npm ci && npm run build
sitrepd restart
sitrepd install-skill
```

重启完成后刷新浏览器页面，加载最新的画布资源。在源码目录操作且未将 `sitrepd` 加入 `PATH` 时，用 `node dist/src/cli.js` 替代 `sitrepd`，依次执行 `node dist/src/cli.js restart` 和 `node dist/src/cli.js install-skill`。

- **`sitrepd restart`** — 离线时直接启动托管服务。在线时先核验托管实例身份，只重启对应的托管服务，不停止前台 `serve` 进程。支持 `--port`、`--data-dir`、`--stale-seconds` 以及 `--open` 或 `--no-open`。
- **健康检查版本校验** — `GET /api/health` 新增 `version` 字段，兼容省略 `version` 的旧响应。`sitrepd up` 和 `sitrepd status` 发现版本不同或缺失时，会提示执行 `sitrepd restart`。

## 接入主 Agent 与子 Agent

按[宿主接入说明](./hosts.md)配置 [Claude Code](../../examples/claude/.mcp.json) 或 [Codex](../../examples/codex/.codex/config.toml)，执行 `sitrepd install-skill` 同步全局 [SKILL.md](../../skills/agent-report/SKILL.md)（默认 `--all` 写入两个宿主的全局目录，传入 `--project <目录>` 可安装到项目目录），并可将[项目指令](../../examples/project-instructions.md)合并进 `CLAUDE.md` 或 `AGENTS.md`。仅安装 Skill 无法保证模型每次主动汇报。

**启用条件**　仅在用户明确要求使用 `sitrepd` 记录长任务，或工作区已存在活跃指针 `.sitrepd/current.json` 时启用，不对普通短任务擅自开启。

**双通道与接力**　主 Agent 和子 Agent 既可用 CLI，也可用 MCP（`report_event` 与 `get_task`）。开工优先执行 `sitrepd start <目标> --next <第一步> --open`，跨会话或子代理接力前先运行 `sitrepd resume`（返回 `base_version` 与分组简报）或 MCP `get_task`（返回原始 `version` 与 `events`）。

**五个刚性汇报节点**　跳过逐文件、逐工具刷屏，稳定覆盖以下五个关键节点。

1. **开工** — 提交 `start`，写清目标、验收条件与第一步。
2. **测试或基准后** — 汇报实测增量与验证结论，未验证不得宣称通过。
3. **遇坑或推翻方案** — 报告 `problem`，按 `parent_id` 分叉排查，被证伪的路径标 `outcome="dropped"`，修复后用 `resolve`、`ref` 和复测 `evidence` 关闭原问题。
4. **派发或回收子代理** — 并行分支的起点和结果填写统一的 `subagent`，回收时标 `adopted` 或 `dropped`，主干汇总省略 `parent_id`。
5. **最终交卷** — 提交 `finish`，选 `done` 必须附真实 `evidence`。

汇报语言应与用户当前对话保持一致（中文对话写简明中文，英文对话写简明英文）。`text` 写成画布一句话总结（建议中文 10–25 字或英语一句简短结论）。关键里程碑、问题、方案决策、修复与结案强烈推荐通过 `detail`（上限 4000 UTF-16）填 2–4 句详细描述，交代背景、具体改动、观察到的失败或对比数据，不暴露内部推理、日志或隐私。所有事件均可选附 `files`（最多 20 个、每个最长 256 UTF-16 的非空白自报路径，纯文本不探测磁盘），单条事件仍受 16 KiB 总上限约束。仅在确需用户决定时提交 `ask`，收到原会话真实答复后再用 `answer` 和 `ref` 记录。

## 操作画布

| 位置 | 操作 |
|---|---|
| 画布 | 拖动平移，滚轮围绕光标缩放，触屏支持双指缩放，范围为 22% 至 220%。双击空白回到全图 |
| 节点与详情卡 | 点击查看总结（Summary）、可选详细描述（Description）、自报 `files`（纯文本展示）、耗时和下一步，可复制验证依据。主节点的对比清单中，点方案或子任务名称跳到起点，点结果跳到终点 |
| 深链接与独立窗口 | 访问 `/?task=<id>` 可直接定位对应任务。页面提供本地 manifest，支持在 Chrome 或 Edge 中安装为独立窗口，不承诺离线缓存 |
| 方向键 | 详情打开时按 ← / → 沿简报序号逐条查看，↑ / ↓ 切换相邻并行路径。按 Esc 关闭浮窗，再按一次回到全图 |
| 左上角 | 点击菜单或按 Ctrl+B / ⌘B 打开任务抽屉。点任务名看完整目标和最后汇报时间，点“+N 新节点 ✓”标为已读 |
| 右上角 | 点 `EN / 中` 切换界面语言，首次打开按浏览器语言自动选择，偏好保存在 `sitrepd:lang`，Agent 汇报正文不翻译。点“问题”或“决策记录”，再点记录定位节点。齿轮可调整模块顺序、显隐或启用“问答”。亮暗模式默认跟随系统，浏览器记住手动选择 |
| 左下角 | 点击 sitrepd 查看操作指南 |
| 右下角 | 子主题导航条溢出时支持滚轮、水平拖动与两端箭头，点击名称定位虚线框。用“排障与决策”突出重点。点百分比恢复 100%，点“全图”返回总览，点最右侧箭头收起镜头控件 |
| 小地图 | 点击定位或拖动取景框平移。用地图按钮切换显隐，视口宽度小于 640 px 时默认收起 |

**子主题与耗时**　子主题框只按主干连续阶段分组，缺省时回退旧版 `session` 或默认主题。子节点跟随所属主干框，同时保留自身原始主题。并行分支复用横向泳道，框高按内容收紧。节点与框按浏览器时区显示服务端接收时间，跨年补年份，详情精确到秒。⏱ 从问题或派发节点计至修复或分支内最新简报，快速回放可能不足一秒。

**已读与更新**　点击未读数只标记当前画布已呈现的版本，传输中的新简报到达后仍为未读。浏览器按来源、任务 ID 和首报时间保存游标，恢复旧备份后会重新核对。查看详情、切换任务和刷新不会改变游标。

画布约每 2 秒轮询列表，按 `after_seq` 补齐当前任务。断线保留最后画面并尝试重连。进行中或待答任务超过静默阈值时提示“状态未知”，保留最后自报状态。

**新增只读模块**　参照 [decisions.ts](../../web/decisions.ts)，用 `defineModule` 声明 `id`、`title`、`icon`、`select` 和 `render`，在 [registry.ts](../../web/registry.ts) 中注册并配置默认可见性 `visible`。使用文本节点渲染简报，执行 `npm run build` 并刷新。隐藏模块不删除历史。

## 接口与故障处理

[协议 v1](./protocol.md) 列出字段、严格白名单（含可选 `detail`、`files` 与 16 KiB 上限）、错误码、重试和 HTTP 对应关系（含 `GET /api/health` 与仅适用于托管进程的 `POST /api/shutdown`）。两个 MCP 工具均返回文本 JSON 和 `structuredContent`，stdio 的 stdout 只传协议。

- `report_event` 只追加。ID 由调用方生成，`actor` 和 `subagent` 仅用于展示。服务先检查同一任务内的事件 ID，再检查版本和状态，相同内容可安全重试。
- `get_task` 按 `task_id` 返回当前状态、原始 `version` 及原始 `events`，可传 `after_seq` 仅请求后续事件（核查 `INVALID_PARENT_ID` 时应使用 `get_task`，因 `sitrepd resume` 会省略未定分支）。版本冲突时先读后写，禁止直接覆盖。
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
npm start -- --data-dir "$restored" --port 4318
```

新目录会重建写入凭据。先在恢复端口核对任务版本、最后一条简报和关联历史，再把宿主适配器或工作区指针指向恢复目录与端口。已读位置、界面语言（`sitrepd:lang`）和模块偏好留在浏览器中。

## 自动化验证

```sh
npm test
npm run test:browser
```

浏览器测试优先使用 Playwright 的 Chromium，若缺少其可执行文件则尝试本机 Chrome。两者都未安装时可用 `npx playwright install chromium`，也可显式指定 `SITREPD_BROWSER=chrome`。

两套测试均先编译 TypeScript，在独立临时库和本机随机端口上运行。已记录的测试结果与覆盖边界见[开发自测记录](./verification.md)，宿主 CLI 的配置与连接验证范围见[宿主自测记录](./hosts.md#开发自测范围)。真实客户端联调只证明协议链路，模型自主汇报、真人答复和真人 30 秒阅读效果需单独验证。
