[English](../protocol.md) | 简体中文

# Sitrepd Agent 自报协议 v1

服务只接受 Agent 主动提交的结构化事实。Sitrepd CLI 与 MCP stdio 适配器统一通过本机 HTTP 接口和 `write.token` 通信，共享同一套 v1 校验规则。两个 MCP 工具的参数都是扁平 JSON 对象，成功时读取 `structuredContent`，失败时 `isError=true` 并读取 `structuredContent.error`。`content` 同时携带文本 JSON，便于只支持文本的宿主使用。

HTTP 请求体必须是符合 RFC 8259 的 UTF-8 JSON。Sitrepd 要求文本由有效的 Unicode 标量值组成。非法 UTF-8 或未配对的 UTF-16 代理项转义（例如 `\uD800`）返回 `400 INVALID_JSON`。合法代理对可正常提交，字段长度按两个 UTF-16 码元计算。

## report_event

```json
{
  "v": 1,
  "task_id": "docs-move",
  "event_id": "e01",
  "project": "帮助中心迁移",
  "actor": "codex",
  "subtopic": "迁移准备",
  "base_version": 0,
  "type": "start",
  "text": "迁移帮助中心，保留 240 篇文章和全部旧链接",
  "detail": "读者常从收藏夹和客服邮件打开旧网址，换站后仍要能找到原文。发布前还要逐张核验图片，并用常见提问验证站内搜索。",
  "next": "盘点文章、附件和旧网址"
}
```

- `v`、`task_id`、`event_id`、`actor`、`base_version`、`type`、`text` 始终必填。延续 v1 严格白名单，只允许下面列出的附加字段，未知字段一律拒绝。新任务选新 ID，重发时保留全部原参数。
- `v` 只能是数字 1。`base_version` 为上次已知版本，首报填 0。版本与游标均为非负安全整数。
- `task_id`、`event_id`、`parent_task`、`ref`、`session`、`parent_id` 为 1–128 位英文字母、数字或 `._:-`，不能单独使用 `.`、`..`。事件 ID 在任务内唯一。
- `actor`、`project`、`subtopic`、`subagent` 最长 64 个 UTF-16 码元。`text`、`next`、`evidence` 分别最长 1000 个码元。`detail` 最长 4000 个 UTF-16 码元。`files` 最多 20 项，每项最长 256 个 UTF-16 码元。以上字符串均不可为空或纯空白。
- 单条事件序列化上限仍为 16 KiB（`16,384` 字节）。`evidence` 与 `files` 仅按纯文本存储与展示，服务绝不探测、打开或执行磁盘路径与链接。

### 可选补充、路径和结局

下面九个字段都可省略。除旧版 `session` 仅兼容原始 v1、MCP 及 NDJSON 回放（CLI 没有 `--session` 参数）外，其余字段在 CLI 与 MCP 中同步支持。已有 v1 任务和事件无需补字段，未指定 `project` 的任务归入**独立任务**，SQLite `user_version` 维持 `1`、无迁移，旧快照只读兼容。

| 字段 | 允许的事件 | 用法 |
|---|---|---|
| `project` | 仅 `start` | 所属项目的短名称（最长 64 UTF-16，CLI 用 `--project <项目名>`），用于在 L1 项目任务树中分组。区别于指定目录路径的 `sitrepd install-skill --project <目录>` |
| `parent_task` | 仅 `start` | 同服务中已存在的前置任务 ID（CLI 用 `--parent-task <task_id>`），用于 L1 项目任务树的跨任务连线。双方都写 `project` 时须属于同一项目，否则返回 HTTP `409` `INVALID_PARENT_TASK`。区别于任务内的 `parent_id`（`--parent`） |
| `subtopic` | 全部 | 每次填写当前逻辑阶段的短标题，支持中英文（CLI 用 `--subtopic`）。L2 任务执行画布按主干连续阶段用紧致 SVG 虚线包边，阶段标题只显示名称和时间。分支节点以及带 `subagent` 且无父节点的事件都留在当前主干阶段并保留自身原始 `subtopic`，不拆分阶段框，`subagent` 事件不改变主干阶段。CLI 显式切换主干阶段仅当服务端口、数据目录和任务 ID 全都匹配时才同步指针，后续省略 `--subtopic` 优先服务端阶段 |
| `session` | 全部 | 旧版分组标识，仅兼容原始 v1、MCP 及 NDJSON 回放（CLI 无 `--session`）。主干优先采用 `subtopic`，缺省时使用 `session`。两者都缺省时，未挂接的事件进入默认阶段，与相邻显式命名为“默认阶段”的事件共用阶段框。交接仍沿用最近一次命名的主干阶段。CLI 只会将不超过 64 个 UTF-16 码元的阶段名写入 `subtopic`。 |
| `detail` | 全部 | 可选详细描述（最长 4000 UTF-16，CLI 用 `--detail`）。关键里程碑、问题、方案决策、修复与结案强烈推荐写 2–4 句，在 L3 节点详情中以纯文本展示 |
| `files` | 全部 | 最多 20 个非空白自报路径字符串（每项最长 256 UTF-16，CLI 用 `--files a,b`），纯文本记录，不探测磁盘 |
| `parent_id` | 除 `start` 外 | 本任务中已提交的父事件 ID（CLI 用 `--parent`）。并列方案挂到同一问题或派发节点，结果再挂到各自的方案。区别于跨任务 `parent_task` |
| `subagent` | 仅 `progress`、`decision`、`problem`、`resolve` | 执行这一分支的子智能体名称（CLI 用 `--subagent`，必须显式指定 `--task` 或 `SITREPD_TASK`，禁止根据共享指针推断 ID）。在子任务和对应的结果上沿用同一名称。给 `ask`、`answer`、`finish` 携带 `subagent` 会触发 HTTP `403` `SUBAGENT_FORBIDDEN`，给 `start` 携带仍返回 HTTP `400` `INVALID_EVENT` |
| `outcome` | 仅 `progress`、`decision`、`problem`、`resolve` | `adopted` 表示采纳，`dropped` 表示舍弃该路径（CLI 用 `--outcome`）。`resolve` 缺省视为已采纳，因此子代理 `resolve` 没写 `outcome` 时默认已采纳且不在活跃分支重复出现。显式舍弃会阻止画布合流，仍关闭 `ref` 所指的问题 |

`actor` 与 `subagent` 仅为声明式标签，不是身份认证，不能授权。不过 `subagent` 受协议字段约束。仅主 Agent 管理待答（`ask`/`answer`）或结案（`finish`），分支应先通过 `progress`、`problem`、`decision` 或 `resolve` 上报进展，由主 Agent 汇总。给 `ask`、`answer`、`finish` 携带 `subagent` 会在 HTTP / CLI / MCP 一致触发 HTTP `403` `SUBAGENT_FORBIDDEN`，且状态与版本不变。`parent_task` 决定 L1 项目任务树的跨任务关系，`parent_id` 决定 L2 执行画布内事件节点的挂载位置。`resolve` 和 `answer` 必须另带 `ref`，明确指向要关闭的问题或提问。缺少 `parent_id` 时，画布将修复放在原问题下，将答复放在原提问下。

**分支结局与任务状态分开记录。** 仅标记 `adopted` 或 `dropped` 不会关闭任何问题。每条 `problem` 都需要独立的 `resolve` 和复测依据。舍弃一种方案后可以继续试其他方案，整项任务确定失败时才提交 `finish` 和 `result: "failed"`。

默认中文演示 `sitrepd serve --temp --demo --seed` 加载中文项目**帮助中心迁移**，包含 [demo/fusion.ndjson](../../demo/fusion.ndjson) 的 15 条和 [demo/project-zh.ndjson](../../demo/project-zh.ndjson) 的 9 条，共 24 条模拟事件和 4 个任务（`docs-move` → `docs-index` → `docs-localize`，另由 `docs-move` 分出取消实验 `docs-suggest`）。其中 `docs-move` 包含 15 个节点和 3 个阶段，展示了任务内分叉与并行。

- 在**修复失效链接**阶段，`e04` 和 `e06` 的 `parent_id` 都是 `e03`。按标题跳转出错的结果 `e05` 指向 `e04`，结局为 `dropped`。按编号跳转的修复 `e07` 以 `parent_id="e06"` 连接方案，以 `ref="e03"` 关闭原问题。
- 在**并行验收与发布**阶段，`e08` 派发三项检查，`e09`、`e11`、`e13` 均指向 `e08`。各自的结果 `e10`、`e12`、`e14` 分别指向对应的检查节点。链接检查和图片核验被采纳，共同连入 `e15`。模糊搜索扩展词被舍弃，分支在 `e14` 结束。

### 事件类型

`text` 是画布一句话总结（建议中文 10–25 字或英语一句简短结论），语言应与用户当前对话一致。背景、具体改动、观察到的失败或对比数据建议放在 `detail`（详细描述），不要暴露内部推理、原始日志或隐私信息。

| type | text 的含义 | 类型专用字段 | 提交后 |
|---|---|---|---|
| start | 目标和验收条件 | next、可选 project、可选 parent_task | 新建，running |
| progress | 新成果 | next | running |
| problem | 失败的尝试和现象 | next | running，加入未解决问题 |
| resolve | 修复方法 | next、ref、evidence | running，关闭 ref 对应的问题 |
| decision | 选择和可公开的理由 | next | running |
| ask | 需要用户决定的具体问题 | next | waiting |
| answer | 在原会话实际收到的答复 | next、ref | running |
| finish | 结论 | result 必填。done 还需 evidence，其他结果可选 evidence | done、failed 或 cancelled，next 清空 |

只有 `start` 能建任务。进行中不能再次 `start` 或直接 `answer`。`start.parent_task` 必须指向同服务已存在的任务，双方都写 `project` 时必须同项目。`resolve` 只引用本任务未解决的 `problem`，`answer` 只引用当前 `ask`。等待期间仅能答复，或以 `failed`、`cancelled` 结束。未解决问题阻止 `done`。失败和取消不会伪造修复或答复。`subagent` 仅允许用于 `progress`、`problem`、`decision`、`resolve`，给 `ask`、`answer` 或 `finish` 加 `subagent` 会触发 HTTP `403` `SUBAGENT_FORBIDDEN`（HTTP / CLI / MCP 一致，状态与版本不变，按声明字段约束而非身份认证）。携带 `subagent` 的事件不影响主干 `actor`、`next` 与 `subtopic`，但仍推进 `version`、`last_event`、`updated_at`、问题状态与可选 `subagent_states`，分支留下的未解决问题同样阻止 `done`。终态仅可读取和重放原事件。

### 首报回执

```json
{"task_id":"docs-move","event_id":"e01","seq":1,"version":1,"duplicate":false}
```

服务在 `BEGIN IMMEDIATE` 事务内先按 `(task_id, event_id)` 查重。字段顺序无关，内容相同返回原始 `seq` 和当前 `version`，`duplicate=true`。通过格式校验后，同一任务下沿用事件 ID 并改变任何字段（包括 `project`、`parent_task`、`subtopic`、`session`、`detail`、`files`、`parent_id`、`subagent` 或 `outcome`）都会触发 `EVENT_ID_CONFLICT`。新事件依次检查版本、`parent_task`（`start`）、`parent_id`（后续事件）、状态和关联引用，提交成功后才确认序号。任务版本始终等于已提交的最大序号。重复或拒绝不会改写历史和更新时间。

## get_task

```json
{"task_id":"docs-move","after_seq":12}
```

`after_seq` 可省略，默认 0。只筛选返回的 `events`，不改变快照。即使没有新事件，也返回最新状态和版本。MCP `get_task` 返回原始 `version` 和 `events`。只有 CLI `sitrepd resume`（别名 `brief`）会计算 `base_version` 并生成交接简报。

| 命令 | 范围与输出 |
|---|---|
| `sitrepd resume`（普通） | 兼容原阶段简报，展示 `project`、`parent_task`、主干 `actor`、按阶段归类的采纳成果（不含未采纳子代理进展）与 `dropped` 路径（附 `actor`/`seq`）。最近 5 条里程碑保留完整 `detail`，较早详情截断至 240 字加 `…`，超过 30 条事件时给出提示。 |
| `sitrepd resume --compact` | 跨 Agent 交接推荐的只读入口。每阶段输出一行汇总，展示全局最近 5 条已采纳 `progress`/`decision`/`resolve`/`finish` 里程碑、最新 8 条失败路线（`detail` 限 160 字）、未解问题与待答（详情均限 300 字）、活跃分支、主干 `next` 与唯一命令块。与 `--full` 互斥。 |
| `sitrepd resume --recent N` | 指定近期已采纳里程碑数量（`1–20`，默认 `5`）。单用即隐含 `--compact`，与 `--full` 互斥。 |
| `sitrepd resume --full` | 展开全部已采纳阶段明细与全部失败路线，旧详情不截短。核查原始事件或父节点仍用 `get_task`。 |

- **目标定位与服务隔离** — 依次按显式位置 `task_id` > `SITREPD_TASK` > 同服务工作区指针定位，仍未命中时自动选唯一 `running`/`waiting` 任务或列出候选。传位置 ID 或设 `SITREPD_TASK` 固定目标时独立选择服务，不从指针继承 `port` 或 `data_dir`。显式位置 `task_id` 优先（仅在实际采用无效 `SITREPD_TASK` 时报错），且查已结案任务时不提示续单。
- **`--json`（普通与 `--full`）** — 附带 `recent`（最近 5 条非 `start` 完整摘要）、`active_subagents`（仍活跃分支，排除已标 `adopted`/`dropped` 及未写 `outcome` 默认已采纳的子代理 `resolve`）、`handoff_command`、`ended`、`follow_up_hint`，普通模式超过 30 条事件时含 `notice` 字段。
- **`--compact --json`** — 输出 `mode`（`"compact"`）、`stage_summary`（每阶段一行，统计进展、闭环与最近结论）、`recent`（全局最近 5 条或 `N` 条已采纳里程碑，含 `actor`、完整 `detail`、`evidence` 与 `files`）、`omitted_adopted` 与 `omitted_dropped`，并保留限长后的失败路线、未解问题、待答、`active_subagents` 与 `follow_up_hint`。
- **`follow_up_hint`** — 结构为 `{ parent_task, project, command, untrack_command }`（独立任务时 `project` 为 `null`），仅自动选中工作区绑定的终态任务时返回，其余情况为 `null`。
- **单一命令块** — 单任务下 `--compact` 只输出唯一命令块（运行中给 `progress`，待答给 `answer --ref` 并在收到真实答复后使用，绑定终态且有新工作时按 `follow_up_hint.command` 给 `start --parent-task` 续单并保留项目、服务与工作区，显式查询已结案任务只给只读 `sitrepd resume --full`）。
- **`--prompt` 与脚本用法** — 续报写入命令固定 `--task` 并使用 `--prompt` 从标准输入逐行读取自己的 `actor`、真实内容与下一步，空白或不完整不提交。脚本可去掉 `--prompt`，显式传入正文、`--actor` 与 `--next` 并保留其余 CLI 参数。
- **服务参数与 `-b64` 编码** — `--compact` 生成的命令会固定 `--port` 和 `--data-dir` 并保留显式 `--workspace`，路径和项目名含 shell 特殊字符时会使用 `-b64` 编码参数，须按原样保留。非 compact 模板自动补齐非默认 `--port`、`--data-dir` 与显式异地 `--workspace`，遇到不安全路径或含特殊字符的项目名时在模板中改用占位符，同时在 JSON（`follow_up_hint.project`）保留原始项目名。

项目树或 `subagent_states` 之前写入的旧版 v1 快照保持只读兼容（SQLite `user_version` 维持 `1`、无迁移），读取时按需补算计数而不改写历史记录。核查原始事件与父节点时，即使已用 `sitrepd resume --full` 仍需调用 `get_task`。

| 字段 | 含义 |
|---|---|
| task_id、version、status | 任务标识、最新序号与最后一次自报状态 |
| project、parent_task | 可选的所属项目名称和前置任务 ID（来自 `start`） |
| stage_count、problem_counts | 主干阶段计数与 `{ open, closed }` 问题计数 |
| goal、actor、next | 首报目标、最近主干提交者标签和主干下一步（终态的 `next` 为 `null`，不受 `subagent` 事件影响） |
| subtopic | 可选字段，当前主干阶段。主干最新显式阶段持续生效，子代理事件不覆盖。读取旧快照时按主干最近的 `subtopic` 或 `session` 恢复 |
| started_at、updated_at | 服务接收首报、最近简报的 UTC 时间 |
| open_problems、pending_ask | 未解决的原始问题数组（详情接口保持数组形态）、待答事件或 null |
| subagent_states | 可选字段，按子代理分支名记录各分支最新的 `{ event_id, seq, actor, text, next, outcome?, updated_at }`。分支最新事件为未写 `outcome` 的 `resolve` 时默认已采纳，不计入活跃分支 |
| last_event、events | 最近接受的事件（含 `subagent` 事件）和按 `seq` 升序的增量列表，包含原始字段及 `seq`、`received_at` |

默认中文演示完整回放后，按上例查询将返回 `e13`、`e14` 和 `e15`，`project` 为 `帮助中心迁移`，状态为 `done`，版本为 15，`stage_count` 为 3，`problem_counts` 为 `{"open":0,"closed":1}`，`open_problems` 为空数组，`pending_ask` 和 `next` 均为 `null`。

## 拒绝与重试

```json
{"error":{"code":"VERSION_CONFLICT","message":"请用 get_task 同步版本后再提交","version":15}}
```

| 错误码 | 处理方式 |
|---|---|
| UNSUPPORTED_VERSION、INVALID_EVENT、INVALID_QUERY、PAYLOAD_TOO_LARGE | 核对协议、类型、严格白名单、`project`/`detail`/`files` 与长度限制、16 KiB 上限和游标 |
| TASK_NOT_FOUND、TASK_EXISTS | 检查 task_id 和首报，避免重复创建 |
| VERSION_CONFLICT | 先通过 get_task 或 sitrepd resume 同步 error.version 对应的当前状态和增量，再决定是否仍需新提交。CLI 未显式固定 `--base-version` 时会自动有界重试 |
| EVENT_ID_CONFLICT | 原 ID 已有不同内容，检查原回执及历史 |
| INVALID_PARENT_TASK | HTTP 409，`start.parent_task` 指向的任务不存在，或双方都指定 `project` 时所属项目不同。非 `start` 事件携带 `project` 或 `parent_task`，或取值格式不合法时返回 HTTP 400 `INVALID_EVENT` |
| INVALID_PARENT_ID | HTTP 409，父事件在本任务中不存在。先用 `get_task` 核实父事件的 ID 和送达情况（即使 `sitrepd resume --full` 也按阶段汇总，核查原始事件仍需 `get_task`）。`start` 携带 `parent_id`、`subagent`、`outcome` 或使用格式错误的标识时返回 HTTP 400 `INVALID_EVENT` |
| SUBAGENT_FORBIDDEN | HTTP 403，给 `ask`、`answer` 或 `finish` 携带 `subagent` 时触发（HTTP / CLI / MCP 一致，任务状态与版本不变）。这属于声明字段约束，而非身份认证。仅主 Agent 管理待答或结案，分支通过 `progress`、`problem`、`decision` 或 `resolve` 上报进展由主 Agent 汇总 |
| TASK_ENDED、WAITING_FOR_ANSWER、INVALID_REF、OPEN_PROBLEMS | 根据最新状态处理终态、等待或关联问题，不伪造事件 |
| BAD_HOST、BAD_ORIGIN、READ_ONLY、UNAUTHORIZED | 检查端口、来源、目录和凭据。浏览器不可写入 |
| INVALID_JSON、CONTENT_TYPE、INVALID_PATH、METHOD_NOT_ALLOWED、NOT_FOUND | 核对 HTTP 请求格式或路径 |
| STORE_BUSY、INTERNAL_ERROR | 本机服务暂时无法处理，按原参数有界重试 |
| DELIVERY_UNCONFIRMED、READ_FAILED | MCP 无法确认投递或读取。向宿主明确说明，恢复后同步并核实，不得假定写入成功或失败 |
| UNKNOWN_TOOL | 检查工具名 |

## 本机 HTTP 接口

- `GET /api/health` 返回 `ok`、`pid`、`port`、`data_dir`、`instance`、`started_at`、`version` 与 `build`（编译时根据 Rust 源码、构建输入与 Web 资源生成的 12 位小写 hex SHA-256 指纹，无 Git 依赖，兼容省略 `version` 或 `build` 的旧服务）。`sitrepd up`、`sitrepd restart`、`sitrepd down` 与 `sitrepd status` 用该接口核对托管服务身份。`up` 和 `status` 同时展示版本和指纹，发现任一缺失或不匹配时会提示使用相同端口和目录执行 `sitrepd restart`。
- `GET /api/tasks` 返回任务列表摘要、服务时间、静默阈值、模拟标记和服务实例 ID。每条摘要含 `task_id`、`goal`、`actor`、`version`、`status`、`started_at`、`updated_at`、可选 `project`、可选 `parent_task`、`next`、`stage_count`、数字 `open_problems`、数字 `closed_problems`，以及仅 `done` 时返回且最多 120 字符的可选 `evidence`。旧版 v1 快照只读兼容，SQLite `user_version` 维持 `1`、无迁移。重启后页面重新读取当前任务历史，避免拼接恢复前的旧记录。
- `GET /api/tasks/{task_id}`（可选 `?after_seq=<n>`，`?after_seq=12` 为增量读取示例）对应 `get_task`（返回原始 `version`、`stage_count`、`problem_counts`、数组形态的 `open_problems`、可选 `subagent_states` 与增量 `events`）、画布轮询以及 `sitrepd resume`（`resume` 不带 `after_seq`，获取全部历史）。路径参数按 URL 编码，旧快照只读兼容（SQLite `user_version` 维持 `1`、无迁移）。
- `POST /api/events` 对应 `report_event` 与 CLI 汇报命令。只允许本机非浏览器客户端发送 `application/json`，使用 `Authorization` 的 Bearer 认证，由客户端从本地 `write.token` 读取写入凭据。没有浏览器写入、授权、回调或远程执行接口。CLI 后续上报 ID 优先级为显式 `--task` > 进程 `SITREPD_TASK` > 匹配服务的工作区指针，仅在实际采用无效环境值时报错。显式 `--task` 或 `SITREPD_TASK` 固定任务的后续上报独立选择服务且不继承指针字段，完整 CLI 解析与重试规则见 [README](./README.md) 与[宿主接入说明](./hosts.md)。`start` 永远忽略 `SITREPD_TASK`（即使无效也不阻止），仅显式 `--task` 指定 ID，否则总是新建。若 `SITREPD_TASK` 不同会输出提醒（仅影响后续上报与 `resume`），且绝不根据指针选服务或复用任务 ID。携带 `--subagent` 必须指定 `--task` 或 `SITREPD_TASK`。
- `POST /api/shutdown` **仅适用于托管守护进程**（前台 `serve` 进程不提供），供 `sitrepd down` 和 `sitrepd restart` 从本机非浏览器客户端优雅停服。服务校验 `Authorization: Bearer <token>`（来自 `write.token`）和 `X-Sitrepd-Instance`（匹配托管实例 ID）。
- 浏览器页面支持 `?project=<name>`（L1 项目任务树）、`?project=<name>&task=<id>` 与旧 `?task=<id>`（L2 任务执行画布），同时传入时任务优先，未指定项目的任务归入**独立任务**。

完整回放见[模拟演练](./demo.md)。
