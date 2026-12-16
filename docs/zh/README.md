[English](../../README.md) | 简体中文

# sitrepd · 任务画布

用一张全屏画布追踪 Claude Code 和 Codex 的长任务。虚线框按子主题划分阶段。每种方案和并行子任务各占一行，决策连到执行结果，舍弃的路径就此结束，采纳的路径汇入下一步。点击节点可核对原文与验证依据。

所有内容均为 **Agent 自报**。服务只接收结构化事件，不读取会话、终端、工具日志、Git 工作区或进程，也不调用模型、安装 Hooks 或执行报告中的引用。

[亮色画布](../dashboard.png) · [暗夜画布](../dashboard-dark.png) · [宿主配置与 Skill](./hosts.md) · [事件协议](./protocol.md) · [分批回放](./demo.md) · [验证记录](./verification.md)

## 先看演示

需要 Node.js 22.19+ 和 npm。项目使用 TypeScript、标准 MCP SDK 和 [Node 内置 SQLite](https://nodejs.org/download/release/v22.19.0/docs/api/sqlite.html)。Node 22 可能打印 SQLite 实验性 API 提示。安装依赖后，演示无需模型密钥、宿主 CLI 或外部服务。

```sh
npm ci
npm run demo
```

等终端显示“已回放全部 15 条模拟简报”，打开[本机画布](http://127.0.0.1:4317/)。**默认演示直接展示完整的 15 个节点和 3 个子主题，无需续播。** 每次启动都会编译项目，创建独立临时目录，通过 MCP 回放[帮助中心迁移样例](../../demo/fusion.ndjson)。首次打开的未读数为 15。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../dashboard-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="../dashboard.png">
  <img alt="帮助中心迁移全图，两个修复方案中采纳一个，三项并行验收中采纳两项" src="../dashboard.png" width="100%">
</picture>

1. 点 `#3` 查看“排障方案对比”。按标题匹配时，6 条同名链接跳错页面，路径止于 `#5`。改按文章编号跳转后，`#7` 修复了 36 条失效链接并连到 `#8`。
2. 点 `#8` 查看“并行路径对比”。链接检查 `#10` 和图片核验 `#12` 共同汇入发布节点 `#15`。模糊搜索扩展词引入误匹配，路径止于 `#14`。
3. 点 `#3` 的“2 个方案”或 `#8` 的“3 条路径”收起对应分支，主干恢复直连。再次展开，查看每条方案的去向。

端口占用时可用 `npm run demo -- --port 4318`。旧标签页会继续轮询数据，请用 Ctrl+F5 刷新并核对启动地址。按 Ctrl+C 停服，临时目录会保留。若要观察逐批更新、静默和重连，参见[分批演练](./demo.md)。

## 日常启动

```sh
npm run dev
```

这条命令编译并启动服务，已有目录会恢复上次的数据。编译后可用 `npm start` 重启。服务固定监听 `127.0.0.1`。在 Linux 开发机上运行时，在自己电脑上另开一个终端建立隧道，然后访问上述本机画布。

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@dev-host
```

将 `user@dev-host` 改成自己的 SSH 目标。若更换端口，请同时改本地和远端的端口号。服务校验 Host 中的端口。不需要开放云端入站端口。

| 服务参数 | 环境变量 | 默认与说明 |
|---|---|---|
| `--port` | `SITREPD_PORT` | 4317，范围 1–65535 |
| `--data-dir` | `SITREPD_DATA_DIR` | `~/.local/share/sitrepd`，使用专属本机持久目录 |
| `--temp` | — | 新建临时目录，与 `--data-dir` 互斥。回放和适配器要使用打印出的实际路径 |
| `--stale-seconds` | — | 1800，正整数。只影响静默提示 |
| `--demo` | — | 给本次画布加“模拟数据”标记。手动回放时使用单独的演示目录 |
| `--seed` | — | 仅与 `--temp --demo` 合用，自动回放全部 15 条 |

### 统一 CLI

`npm run build` 生成 `dist/src/cli.js`。仓库内可直接运行 `node dist/src/cli.js --help`。已将包的 bin 加入 PATH 后可用 `sitrepd` 代替 `node dist/src/cli.js`。

| 命令 | 用途 |
|---|---|
| `sitrepd` 或 `sitrepd serve` | 启动本地服务，支持上表的服务参数 |
| `sitrepd mcp` | 由宿主启动 stdio 适配器，stdout 仅传协议消息 |
| `sitrepd replay demo/fusion.ndjson --from 1 --to 15` | 向指定服务逐行提交模拟简报，最后读回状态。请使用独立演示目录 |

三个子命令均可用 `--port` 和 `--data-dir`，或使用同名环境配置。直接调用原来的 `dist/src/main.js`、`dist/src/mcp.js` 和 `dist/src/replay.js` 仍然有效。

## 接入主 Agent

按[宿主接入说明](./hosts.md)将 [Claude Code](../../examples/claude/.mcp.json) 或 [Codex](../../examples/codex/.codex/config.toml) 示例合并到**被汇报项目**。改为当前构建的 `dist/src/mcp.js` 绝对路径，保持目录和端口与服务一致。每个宿主单独启动一个 stdio 适配器。只有本地服务写库。

将 [SKILL.md](../../skills/agent-report/SKILL.md) 放到宿主的项目级技能目录。演练时在 Claude Code 输入 `/agent-report`，或在 Codex 输入 `$agent-report`，再说明任务和验收标准。可把[项目指令](../../examples/project-instructions.md)合并进 `CLAUDE.md` 或 `AGENTS.md`。仅安装 Skill 无法保证模型每次主动汇报。

主 Agent 按工作阶段填写 `subtopic`。各方案用 `parent_id` 指向原问题，结果指向各自方案。修复后用 `resolve`、`ref` 和 `evidence` 关闭问题。派发并行子任务时填写 `subagent`，以 `outcome` 标记采纳或舍弃。跨会话续接先用 `get_task` 同步版本、未解决问题和下一步。仅在确需用户决定时提交 `ask`，收到原会话里的真实答复后再用 `answer` 和 `ref` 记录。

## 操作画布

| 位置 | 操作 |
|---|---|
| 画布 | 拖动平移，滚轮围绕光标缩放，触屏支持双指缩放。范围为 22% 至 220%。双击空白回到全图 |
| 节点 | 点击查看原文、耗时和下一步，可复制验证依据。主节点的对比清单中，点方案或子任务名称跳到起点，点结果跳到终点 |
| 方向键 | 详情打开时按 ← / → 沿提交序号逐条查看，↑ / ↓ 切换相邻并行路径。按 Esc 关闭浮窗，再按一次回到全图 |
| 左上角 | 点击菜单或按 Ctrl+B / ⌘B 打开任务抽屉。点任务名看完整目标和最后汇报时间，点“+N 新节点 ✓”标为已读 |
| 右上角 | 点“问题”或“决策记录”，再点记录定位节点。齿轮可调整模块顺序、显隐或启用“问答”。亮暗模式默认跟随系统，浏览器记住手动选择 |
| 左下角 | 点击 sitrepd 查看操作指南 |
| 右下角 | 横向滚动子主题导航，点击名称定位虚线框。用“排障与决策”突出重点。点百分比恢复 100%，点“全图”返回总览，点最右侧箭头收起镜头控件 |
| 小地图 | 点击定位或拖动取景框平移。用地图按钮切换显隐，视口宽度小于 640 px 时默认收起 |

**子主题与耗时**　连续同名子主题归入同一框，缺省时使用旧版 `session` 或默认主题。节点与框按浏览器时区显示服务端接收时间，跨年补年份，详情精确到秒。⏱ 从问题或派发节点计至修复或分支内最新简报。快速回放可能不足一秒。

**已读与更新**　点击未读数只标记当前画布已呈现的版本。传输中的新简报到达后仍为未读。浏览器按来源、任务 ID 和首报时间保存游标，恢复旧备份后会重新核对。查看详情、切换任务和刷新不会改变游标。

画布约每 2 秒轮询列表，按 `after_seq` 补齐当前任务。断线保留最后画面并尝试重连。进行中或待答任务超过静默阈值时提示“状态未知”，保留最后自报状态。

**新增只读模块**　参照 [decisions.ts](../../web/decisions.ts)，用 `defineModule` 声明 `id`、`title`、`icon`、`select` 和 `render`，在 [registry.ts](../../web/registry.ts) 中注册并配置默认可见性 `visible`。使用文本节点渲染简报。执行 `npm run build` 并刷新。隐藏模块不删除历史。

## 接口与故障处理

[协议 v1](./protocol.md) 列出字段、约束、错误码、重试和 HTTP 对应关系。两个 MCP 工具均返回文本 JSON 和 `structuredContent`。stdio 的 stdout 只传协议。

- `report_event` 只追加。ID 由调用方生成，`actor` 和 `subagent` 仅用于展示。服务先检查同一任务内的事件 ID，再检查版本和状态。相同内容可安全重试。
- `get_task` 按 `task_id` 返回当前状态、版本及历史。可传 `after_seq` 仅请求后续事件。版本冲突时先读后写，禁止直接覆盖。
- 适配器对无法确认的提交最多尝试 3 次，每次 HTTP 超时 2 秒，重试间隔 150 和 450 毫秒。仍失败会返回工具错误和“未送达或未能确认回执”。恢复后按原 ID、原内容重发。确定的 4xx 拒绝直接反馈。

## 本机数据与升级

首次启动创建目录、`write.token` 和 `sitrepd.sqlite`。Linux 下新目录权限为 0700，新凭据为 0600。使用已有目录时请保证只有当前用户能访问。Windows 依赖目录 ACL。写入凭据只从本机文件读取，放在 HTTP Authorization 请求头中。不要把它放在示例、参数、URL、日志、事件或版本库里。停服后移走旧凭据再启动即可生成新凭据，适配器在每次提交时重新读取。

浏览器只读。服务校验 Host、来源和写入凭据，页面不加载外部资源，所有简报按纯文本展示。**同一主机上能访问该回环端口的其他进程也能读简报**。适合可信单用户开发机。写入认证不验证报告内容和人员身份。不要汇报秘密、个人信息或敏感路径。

SQLite 使用 WAL 和 FULL 同步，写入时在一个 `BEGIN IMMEDIATE` 事务中检查版本、追加事件并更新快照，提交后才返回回执。锁等待上限 1 秒。使用本机磁盘，一个数据目录运行一个服务，不使用多机共享盘。历史保留至手动归档，首次打开任务会加载全量历史，适合短简报。

数据库版本用 `PRAGMA user_version` 标记。当前只支持从空库初始化到版本 1 和重开版本 1，未知版本拒绝启动。升级前停服并备份，更新代码后执行 `npm ci` 和 `npm run build`，用数据副本验证版本、历史和页面，再切换正式服务。若新版本不兼容，使用原程序和升级前的备份恢复。

### 停机备份与恢复

停止写入，按 Ctrl+C 关闭服务，确认进程退出。若曾异常中断，先用原目录启动一次再正常关闭。将数据库与可能存在的关联文件一起备份，避免只复制运行中的主文件。参见 [SQLite WAL 文件说明](https://www.sqlite.org/wal.html#the_wal_file)。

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

新目录会重建写入凭据。先在恢复端口核对任务版本、最后一条简报和关联历史，再把宿主适配器指向恢复目录与端口。已读位置和模块偏好留在浏览器中。

## 自动化验证

```sh
npm test
npm run test:browser
```

浏览器测试优先使用 Playwright 的 Chromium。若缺少其可执行文件，会尝试本机 Chrome。两者都未安装时可用 `npx playwright install chromium`。也可显式指定 `SITREPD_BROWSER=chrome`。

测试使用临时库和本机随机端口。`npm test` 包含 CLI、真实 stdio MCP 15 条回放、旧版 8 条兼容、因果树、丢回执与有界重试、并发冲突、断线重启、事务回滚、锁等待、冷备恢复、10 个任务并发写入共 1,000 条和 HTTP 边界。Playwright 测试检查全屏画布、并行分叉、舍弃断头与多路合流、日期和耗时、亮暗主题、平移缩放、详情跳转与键盘漫游、聚焦与小地图、未读竞态、静默、断线、窄屏及 HTML 纯文本展示。

详细结果见[开发自测记录](./verification.md)。真实客户端联调只证明协议链路。宿主 CLI 的配置与连接验证范围见[宿主自测记录](./hosts.md#开发自测范围)。模型自主汇报、真人答复和真人 30 秒阅读效果需单独验证。
