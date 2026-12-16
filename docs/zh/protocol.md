[English](../protocol.md) | 简体中文

# Agent 自报协议 v1

服务只接受 Agent 主动提交的事实。两个 MCP 工具的参数都是扁平 JSON 对象。成功时读取 `structuredContent`。失败时 `isError=true`，读取 `structuredContent.error`。`content` 同时携带文本 JSON，便于只支持文本的宿主使用。

## report_event

```json
{
  "v": 1,
  "task_id": "docs-move",
  "event_id": "e01",
  "actor": "codex",
  "subtopic": "迁移准备",
  "base_version": 0,
  "type": "start",
  "text": "迁移团队帮助中心，保留 240 篇文章和全部旧链接，图片无缺失，站内搜索可用",
  "next": "盘点文章、附件和旧网址"
}
```

- `v`、`task_id`、`event_id`、`actor`、`base_version`、`type`、`text` 始终必填。只允许下面列出的附加字段。新任务选新 ID，重发时保留全部原参数。
- `v` 只能是数字 1。`base_version` 为上次已知版本，首报填 0。版本与游标均为非负安全整数。
- `task_id`、`event_id`、`ref`、`session`、`parent_id` 为 1–128 位英文字母、数字或 `._:-`，不能单独使用 `.`、`..`。事件 ID 在任务内唯一。
- `actor`、`subtopic`、`subagent` 最长 64 个 UTF-16 码元。`text`、`next`、`evidence` 分别最长 1000 个码元。以上文字均不可为空或全是空白，单次提交上限 16 KiB。服务不访问证据中提到的文件或链接。

### 子主题、路径和结局

这些字段都可省略。已有 v1 事件无需补字段，SQLite 表结构无需迁移。

| 字段 | 允许的事件 | 用法 |
|---|---|---|
| `subtopic` | 全部 | 每次填写当前逻辑阶段的短标题，支持中文。画布把连续同名的简报归入一个子主题框 |
| `session` | 全部 | 兼容旧标识。画布缺少 `subtopic` 时使用该值，两者都缺少时归入默认主题 |
| `parent_id` | 除 `start` 外 | 本任务中已提交的父事件 ID。并列方案挂到同一问题或派发节点，结果再挂到各自的方案 |
| `subagent` | 除 `start` 外 | 执行这一分支的子智能体名称。在子任务和对应的结果上沿用同一名称 |
| `outcome` | 仅 `progress`、`decision`、`problem`、`resolve` | `adopted` 表示采纳，`dropped` 表示舍弃该路径。`resolve` 缺省视为采纳，显式舍弃会阻止画布合流，仍关闭 `ref` 所指的问题 |

`actor` 与 `subagent` 仅为展示标签，不能授权。父事件决定挂载位置。`resolve` 和 `answer` 必须另带 `ref`，明确指向要关闭的问题或提问。缺少 `parent_id` 时，画布将修复放在原问题下，将答复放在原提问下。

**分支结局与任务状态分开记录。** 仅标记 `adopted` 或 `dropped` 不会关闭任何问题。每条 `problem` 都需要独立的 `resolve` 和复测依据。舍弃一种方案后可以继续试其他方案，整项任务确定失败时才提交 `finish` 和 `result: "failed"`。

[帮助中心迁移演示](../../demo/fusion.ndjson)包含 15 条模拟事件。

- 在**修复失效链接**阶段，`e04` 和 `e06` 的 `parent_id` 都是 `e03`。按标题跳转出错的结果 `e05` 指向 `e04`，结局为 `dropped`。按编号跳转的修复 `e07` 以 `parent_id="e06"` 连接方案，以 `ref="e03"` 关闭原问题。
- 在**并行验收与发布**阶段，`e08` 派发三项检查，`e09`、`e11`、`e13` 均指向 `e08`。各自的结果 `e10`、`e12`、`e14` 分别指向对应的检查节点。链接检查和图片核验被采纳，共同连入 `e15`。模糊搜索扩展词被舍弃，分支在 `e14` 结束。

### 事件类型

| type | text 的含义 | 类型专用字段 | 提交后 |
|---|---|---|---|
| start | 目标和验收条件 | next | 新建，running |
| progress | 新成果 | next | running |
| problem | 失败的尝试和现象 | next | running，加入未解决问题 |
| resolve | 修复方法 | next、ref、evidence | running，关闭 ref 对应的问题 |
| decision | 选择和可公开的理由 | next | running |
| ask | 需要用户决定的具体问题 | next | waiting |
| answer | 在原会话实际收到的答复 | next、ref | running |
| finish | 结论 | result 必填。done 还需 evidence，其他结果可选 evidence | done、failed 或 cancelled，next 清空 |

只有 `start` 能建任务。进行中不能再次 `start` 或直接 `answer`。`resolve` 只引用本任务未解决的 `problem`，`answer` 只引用当前 `ask`。等待期间仅能答复，或以 `failed`、`cancelled` 结束。未解决问题阻止 `done`。失败和取消不会伪造修复或答复。终态仅可读取和重放原事件。

### 首报回执

```json
{"task_id":"docs-move","event_id":"e01","seq":1,"version":1,"duplicate":false}
```

服务在 `BEGIN IMMEDIATE` 事务内先按 `(task_id, event_id)` 查重。字段顺序无关，内容相同返回原始 `seq` 和当前 `version`，`duplicate=true`。通过格式校验后，同一任务下沿用事件 ID 并改变任何字段（包括 `subtopic`、`session`、`parent_id`、`subagent` 或 `outcome`）都会触发 `EVENT_ID_CONFLICT`。新事件依次检查版本、父事件、状态和关联引用，提交成功后才确认序号。任务版本始终等于已提交的最大序号。重复或拒绝不会改写历史和更新时间。

## get_task

```json
{"task_id":"docs-move","after_seq":12}
```

`after_seq` 可省略，默认 0。只筛选返回的 `events`，不改变快照。即使没有新事件，也返回最新状态和版本。

| 字段 | 含义 |
|---|---|
| task_id、version、status | 任务标识、最新序号与最后一次自报状态 |
| goal、actor、next | 首报目标、最近提交者标签和下一步。终态的 next 为 null |
| started_at、updated_at | 服务接收首报、最近简报的 UTC 时间 |
| open_problems、pending_ask | 未解决的原始问题数组、待答事件或 null |
| last_event、events | 最近事件和按 seq 升序的增量列表，包含原始字段及 seq、received_at |

默认演示完整回放 15 条。按上例查询将返回 `e13`、`e14` 和 `e15`，状态为 `done`，版本为 15。`open_problems` 为空数组，`pending_ask` 和 `next` 均为 `null`。

## 拒绝与重试

```json
{"error":{"code":"VERSION_CONFLICT","message":"请用 get_task 同步版本后再提交","version":15}}
```

| 错误码 | 处理方式 |
|---|---|
| UNSUPPORTED_VERSION、INVALID_EVENT、INVALID_QUERY、PAYLOAD_TOO_LARGE | 核对协议、类型、白名单、长度和游标 |
| TASK_NOT_FOUND、TASK_EXISTS | 检查 task_id 和首报，避免重复创建 |
| VERSION_CONFLICT | 先同步 error.version 对应的当前状态和增量，再决定是否仍需新提交 |
| EVENT_ID_CONFLICT | 原 ID 已有不同内容，检查原回执及历史 |
| INVALID_PARENT_ID | HTTP 409，父事件在本任务中不存在。先用 get_task 核实父事件的 ID 和送达情况。start 携带 parent_id、subagent、outcome 或使用格式错误的标识时返回 HTTP 400 INVALID_EVENT |
| TASK_ENDED、WAITING_FOR_ANSWER、INVALID_REF、OPEN_PROBLEMS | 根据最新状态处理终态、等待或关联问题，不伪造事件 |
| BAD_HOST、BAD_ORIGIN、READ_ONLY、UNAUTHORIZED | 检查端口、来源、目录和凭据。浏览器不可写入 |
| INVALID_JSON、CONTENT_TYPE、INVALID_PATH、METHOD_NOT_ALLOWED、NOT_FOUND | 核对 HTTP 请求格式或路径 |
| STORE_BUSY、INTERNAL_ERROR | 本机服务暂时无法处理，按原参数有界重试 |
| DELIVERY_UNCONFIRMED、READ_FAILED | MCP 无法确认投递或读取。向宿主明确说明，恢复后同步并核实，不得假定写入成功或失败 |
| UNKNOWN_TOOL | 检查工具名 |

## 本机 HTTP 接口

- `GET /api/tasks` 返回任务摘要、服务时间、静默阈值、模拟标记和服务实例 ID。重启后页面重新读取当前任务的历史，避免拼接恢复前的旧记录。
- `GET /api/tasks/{task_id}?after_seq=12` 对应 `get_task`。路径参数按 URL 编码。
- `POST /api/events` 对应 `report_event`。只允许本机非浏览器客户端发送 `application/json`，使用 `Authorization` 的 Bearer 认证。由适配器代为读取本机写入凭据。没有浏览器写入、授权、回调或远程执行接口。

完整回放见[模拟演练](./demo.md)。
