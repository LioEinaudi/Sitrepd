English | [简体中文](zh/protocol.md)

# Agent Self-Report Protocol v1

`sitrepd` accepts only structured facts explicitly reported by an agent. Both MCP tools take flat JSON objects as arguments. On success, read `structuredContent`; on failure, `isError` is `true` and the error object is in `structuredContent.error`. For text-only MCP hosts, `content` also carries the serialized JSON payload.

## `report_event`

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

*(Example from [`demo/fusion.ndjson`](../demo/fusion.ndjson): starts task `docs-move` in sub-topic "Migration Prep", with goal "Migrate the team help center, preserving 240 articles and all legacy links, with zero missing images and working site search" and next step "Inventory articles, attachments, and legacy URLs".)*

### Core Constraints

- `v`, `task_id`, `event_id`, `actor`, `base_version`, `type`, and `text` are always required. Only the additional fields allowed for each event type are permitted (unknown properties are rejected). Choose a fresh `task_id` for every new task, and preserve every original field verbatim when retrying.
- `v` must be the integer `1`. `base_version` is the last known task version (`0` for the initial `start` event). Versions and cursors must be non-negative safe integers.
- `task_id`, `event_id`, `ref`, `session`, and `parent_id` must be 1–128 characters matching `[A-Za-z0-9._:-]`, and must not be literal `.` or `..`. `event_id` must be unique within a task.
- `actor`, `subtopic`, and `subagent` are capped at **64 UTF-16 code units**. `text`, `next`, and `evidence` are each capped at **1,000 UTF-16 code units**. None of these strings may be empty or whitespace-only. Maximum serialized payload size is **16 KiB** (`16,384` bytes). The service never opens or executes files or links mentioned in `evidence`.

### Sub-Topics, Branching, and Outcomes

All five fields below are optional. Legacy v1 events remain valid without backfilling, and no SQLite schema migration is needed.

| Field | Allowed Event Types | Usage |
|---|---|---|
| `subtopic` | All | Short title for the current logical work phase (Unicode / Chinese supported). Consecutive events with the same `subtopic` are grouped into one dashed frame on the canvas. |
| `session` | All | Legacy grouping identifier. Used by the canvas as a fallback when `subtopic` is omitted; if both are omitted, events fall into the default topic. |
| `parent_id` | All except `start` | `event_id` of an already committed event in the same task. Parallel options attach to the same `problem` or dispatch node, and execution results attach to their respective option. |
| `subagent` | All except `start` | Display name of the sub-agent executing a branch. Reuse the same name on both the sub-task start and its result node. |
| `outcome` | `progress`, `decision`, `problem`, `resolve` only | `"adopted"` marks an accepted path; `"dropped"` marks a dead-end path. `resolve` defaults to adopted; explicitly setting `"dropped"` on a `resolve` prevents canvas fan-in while still closing the referenced `problem`. |

`actor` and `subagent` are display-only labels and confer no authorization. `parent_id` controls visual branch attachment, whereas `resolve` and `answer` **must** also provide `ref` to explicitly close an open `problem` or pending `ask`. When `parent_id` is omitted, the canvas places a `resolve` beneath its referenced `problem` and an `answer` beneath its referenced `ask`.

**Branch outcomes are independent from task status.** Marking `outcome` as `"adopted"` or `"dropped"` never closes a `problem`. Every `problem` requires its own `resolve` with re-test `evidence`. Dropping an option allows trying other approaches; only submit `finish` with `result: "failed"` when the entire task has definitively failed.

The 15-event Help Center Migration sample in [`demo/fusion.ndjson`](../demo/fusion.ndjson) illustrates both patterns:

- **Fix Broken Links (`修复失效链接`)**: Both `e04` and `e06` set `parent_id: "e03"`. The failed title-matching attempt `e05` points to `e04` with `outcome: "dropped"` and terminates there. The article-ID redirect fix `e07` sets `parent_id: "e06"` (linking to its option) and `ref: "e03"` (closing the problem).
- **Parallel QA & Release (`并行验收与发布`)**: `e08` dispatches three parallel checks (`e09`, `e11`, `e13` all point to `e08`). Their results (`e10`, `e12`, `e14`) each point to their respective check node. Link Check (`e10`) and Image Audit (`e12`) are `"adopted"` and merge together into `e15`; Fuzzy Search (`e14`) is `"dropped"` and terminates cleanly.

### Event Types

| `type` | Meaning of `text` | Type-Specific Fields | Resulting Task Status |
|---|---|---|---|
| `start` | Goal and acceptance criteria | `next` | Created, `running` |
| `progress` | Concrete milestone or branch result | `next` | `running` |
| `problem` | Failed attempt and observed symptom | `next` | `running`; appended to `open_problems` |
| `resolve` | Fix applied | `next`, `ref`, `evidence` | `running`; closes referenced `problem` |
| `decision` | Chosen direction and shareable rationale | `next` | `running` |
| `ask` | Specific question requiring a human decision | `next` | `waiting` |
| `answer` | Actual reply received in the original host session | `next`, `ref` | `running` |
| `finish` | Final conclusion | `result` required (`done`, `failed`, `cancelled`); `evidence` required for `done`, optional otherwise (`next` forbidden) | `done`, `failed`, or `cancelled`; `next` cleared to `null` |

State-machine rules:

- Only `start` can create a task. A `running` task cannot accept another `start` or an unsolicited `answer`.
- `resolve.ref` must target an unresolved `problem` in the same task; `answer.ref` must target the current `pending_ask`.
- While `waiting`, the task accepts only a matching `answer`, or `finish` with `result: "failed"` or `"cancelled"`.
- Any unresolved `open_problems` blocks `finish` with `result: "done"`. `failed` and `cancelled` never fabricate resolutions or answers.
- Terminal states (`done`, `failed`, `cancelled`) allow reads and idempotent replays of previously committed events only.

### Receipts and Idempotency

```json
{"task_id":"docs-move","event_id":"e01","seq":1,"version":1,"duplicate":false}
```

Inside a SQLite `BEGIN IMMEDIATE` transaction, the service first looks up `(task_id, event_id)`:

1. If an event with the same ID already exists and has the exact same validated payload (independent of wire JSON key order), the service returns the original `seq`, the current task `version`, and `duplicate: true`.
2. If an event with the same ID exists in that task and **any** field differs (including `subtopic`, `session`, `parent_id`, `subagent`, or `outcome`), the service rejects with `EVENT_ID_CONFLICT`.
3. For new event IDs, the service validates `base_version`, `parent_id` existence, state transitions, and `ref` targets in order, and commits before returning the receipt. A task's `version` always equals its highest committed `seq`. Duplicates and rejections never mutate history or `updated_at`.

## `get_task`

```json
{"task_id":"docs-move","after_seq":12}
```

`after_seq` is optional and defaults to `0`. It filters only the returned `events` array without altering the task snapshot; even when no newer events exist, the latest status and version are returned.

| Field | Meaning |
|---|---|
| `task_id`, `version`, `status` | Task identifier, latest sequence number, and last self-reported status |
| `goal`, `actor`, `next` | Initial goal text, most recent reporter label, and next action (`null` once ended) |
| `started_at`, `updated_at` | Server-side UTC timestamps for the first and most recent accepted events |
| `open_problems`, `pending_ask` | Array of currently unresolved `problem` events; current unanswered `ask` event or `null` |
| `last_event`, `events` | Latest event plus incremental list sorted ascending by `seq` (each with original fields, `seq`, and `received_at`) |

Against the full 15-event default demo, the query above returns `e13`, `e14`, and `e15`, with `status: "done"`, `version: 15`, `open_problems: []`, `pending_ask: null`, and `next: null`.

## Rejections and Retries

```json
{"error":{"code":"VERSION_CONFLICT","message":"请用 get_task 同步版本后再提交","version":15}}
```

*(Runtime `error.message` strings are currently emitted in Chinese—for example, `"请用 get_task 同步版本后再提交"` means "Sync version with get_task before submitting". Callers should always branch on `error.code`.)*

| Error Code | Recommended Handling |
|---|---|
| `UNSUPPORTED_VERSION`, `INVALID_EVENT`, `INVALID_QUERY`, `PAYLOAD_TOO_LARGE` | Verify `v=1`, event type, field allow-list, length/byte limits, and query cursor. |
| `TASK_NOT_FOUND`, `TASK_EXISTS` | Check `task_id` and whether the task has already been initialized with `start`. |
| `VERSION_CONFLICT` | Call `get_task` to sync state up to `error.version`, then decide whether a new event is still needed. |
| `EVENT_ID_CONFLICT` | This `event_id` was already committed with different fields. Inspect the original receipt and history. |
| `INVALID_PARENT_ID` | HTTP `409`: `parent_id` does not exist in this task. Verify delivery and ID via `get_task`. (Passing `parent_id`, `subagent`, or `outcome` on `start`, or passing malformed IDs, returns HTTP `400` `INVALID_EVENT`.) |
| `TASK_ENDED`, `WAITING_FOR_ANSWER`, `INVALID_REF`, `OPEN_PROBLEMS` | Reconcile against the latest task state; never fabricate events to bypass guards. |
| `BAD_HOST`, `BAD_ORIGIN`, `READ_ONLY`, `UNAUTHORIZED` | Check port, `Host`/`Origin` headers, data directory, and `write.token`. Browsers are strictly read-only. |
| `INVALID_JSON`, `CONTENT_TYPE`, `INVALID_PATH`, `METHOD_NOT_ALLOWED`, `NOT_FOUND` | Check HTTP method, path, UTF-8 JSON body, and `application/json` content type. |
| `STORE_BUSY`, `INTERNAL_ERROR` | Transient local service error; retry with bounded backoff using the exact same event ID and payload. |
| `DELIVERY_UNCONFIRMED`, `READ_FAILED` | MCP adapter could not confirm delivery or read state. Notify the user in the host session, sync after recovery, and never assume success or failure. |
| `UNKNOWN_TOOL` | Verify the MCP tool name (`report_event` or `get_task`). |

## Local HTTP API

- `GET /api/tasks` — Returns task summaries, `server_time`, `stale_seconds`, `demo` flag, and a random server `instance` UUID. On service restart, the canvas reloads full history for the active task so restored backups are never spliced onto stale browser caches.
- `GET /api/tasks/{task_id}?after_seq=12` — Backing endpoint for `get_task` (`task_id` URL-encoded).
- `POST /api/events` — Backing endpoint for `report_event`. Accepts `application/json` from local non-browser clients only, authenticated via `Authorization: Bearer <token>` read by the stdio adapter from `write.token`. There are no browser write endpoints, approval callbacks, or remote execution hooks.

See the [Help Center Migration Demo](../demo/README.md) for a full step-by-step replay walkthrough.
