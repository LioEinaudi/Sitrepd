[English](../cli.md) | 简体中文

# Sitrepd CLI 参考

CLI 和 MCP stdio 适配器都将事件发送到本机 `127.0.0.1` 上的 HTTP 服务（每个数据目录一个服务），并使用 `report.token` 提交写入凭据。CLI 支持通过工作区指针定位目标任务。MCP 的 `report_event` 和 `get_task` 需要显式传入 `task_id`。[任务工具](./protocol.md) `report_update` 和 `get_handoff` 也接受显式指定的 `workspace`，该工作区须已绑定同一服务上的任务。

内置适配器和 `--generic` 的用法见[宿主接入说明](./hosts.md)。守护进程、安全边界与冷备恢复见[运维、安全与持久化](./operations.md)。协议字段与错误码见[事件协议 v1](./protocol.md)。

## 项目优先配置与通用选项

建议按 `sitrepd install-skill --project .`、`sitrepd enable` 和 `sitrepd doctor` 的顺序初始化项目。`install-skill --project .` 使用最近的 Git 根目录，在 Git 仓库外则使用当前目录。仅在需要全局安装时省略 `--project .`。

`init`、`enable`、`disable`、`install-skill` 和 `uninstall` 均接受 `--dry-run` 与 `--force`。执行 `--force` 前请先用 `--dry-run` 查看变更。

- 已改动的 Skill 或自定义围栏内的指令会触发冲突。
- 损坏或重复的围栏需要手动修复。
- 宿主配置存在歧义或被修改时，可选 hooks 会自动回退。
- `--force` 会先备份，再替换已修改的 Skill 或格式完整的围栏。对 Hook 只处理能识别的托管项。

## 生命周期命令速查

| 命令 | 关键选项 | 行为说明 |
| --- | --- | --- |
| `untrack` | `--workspace`、`--port`、`--data-dir` | 仅清理 `.sitrepd/current.json` |
| `disable` | `--dry-run`、`--force`、`--remove-hooks` | 关闭追踪并清理状态指针，可选移除 hooks |
| `down` | `--port <port>`、`--data-dir <dir>` | 仅停止经校验的受管守护进程 |
| `uninstall` | `--workspace <dir>`、`--port <port>`、`--data-dir <dir>`、`--dry-run`、`--force`、`--global-skills` | 移除项目 hooks、围栏内的指令、Skill、配置与指针。保留其余内容、备份、守护进程、二进制和 SQLite。仅在传入 `--global-skills` 时移除全局 Skill |
| `rollback` | `--workspace <dir>`、`--list`、`--dry-run`、`--id <id>` | 仅恢复项目文件，默认使用最新快照。文件内容与操作后的哈希不符或已删除的文件重新出现时拒绝全部回滚 |
| `purge-history` | `--confirm`、`--port <port>`、`--data-dir <dir>`、`--dry-run` | 仅限离线执行，预览也需 `--confirm`。请与 `down` 使用相同的 `--port` 和 `--data-dir`。删除事件库及其 WAL、SHM 文件和可选的[会话库及附属文件](operations.md#会话回溯)，同时清除待送达的简报，保留分权令牌，绝不自动触发 |

## 备份与 doctor 输出

托管配置变更会在已被 Git 忽略的 `.sitrepd/backups/<id>/` 下生成快照，包含 `manifest.json` 和原始文件（可能包含密钥），归属哈希记录在 `.sitrepd/managed.json`，权限为 Unix `0700`/`0600` 或 Windows 私有 ACL。全局 Skill 备份单独存放在 `~/.local/share/sitrepd/skill-backups/`，其父目录保存 `managed-skills.json`。请保持两处目录私有。

`sitrepd doctor --json` 在 `security` 下列出 `tokens`（仅表示是否存在）、`permissions`、`git_excluded`、`managed_conflicts` 相对路径、`backups_count`、`read_auth`、`legacy_write_token` 与 `privacy` 字段。输出不包含令牌值或备份内容。

## 恢复待送达的简报并检查汇报状态

在原工作区连接原服务。以下命令会核对数据库和任务，再按顺序处理待送达的简报。

```sh
sitrepd flush [--workspace <dir>] [--port <port>] [--data-dir <dir>] [--json]
```

`sitrepd flush` 不启动后台进程，不修改绑定关系，也不自动拉起服务。

`sitrepd doctor --json` 与 `sitrepd status --json` 新增只读的 `reporting` 字段，且不暴露队列内容或路径。

- `reporting.state` 取值为 `disabled`、`invalid_binding`、`untracked`、`service_unavailable`、`not_reported_yet`、`task_not_found`、`ended`、`freshness_unknown`、`silent` 或 `healthy`。仅当任务处于 `running` 或 `waiting` 且根据服务端时钟计算的距上次汇报时间严格超过 `stale_seconds`（默认 `1800`）时才标记为 `silent`。分支上报会刷新活跃时间，静默状态不会修改数据，也不会导致命令失败退出。
- `reporting.hooks` 按 `codex`、`claude`、`agy` 与 `generic` 分别报告 `configured`、`start_only` 或 `degraded_hooks`。
- `reporting.delivery.state` 取值为 `unknown`、`blocked`、`pending_delivery` 或 `clear`，并附带限定于当前工作区与端点的 `pending_count`、`blocked_count`、`expired_count` 与 `verification_count`。

精简交接输出（`sitrepd resume --compact <task_id>`）的 JSON 与 Markdown 各自不超过 14,000 个 UTF-16 码元，包含 `methods_without_outcome`（最多四条最近无显式结果或关联结论的方法）及 `omitted_methods_without_outcome`。

若写入返回 `DELIVERY_UNCONFIRMED`，即使已入队也视为未成功。应先检查 `delivery`、`queued`、`retryable`、`task_id`、`event_id` 与 `base_version`，再执行 `sitrepd flush` 并核对历史记录后再重试。服务端已确认接收时，即使本地同步失败也不要重发。

若队列中的简报因隐私策略或权限受阻，请先恢复权限并核对历史。手动重试时须指定原始 `--event-id` 和 `--base-version`，或在 `report_update` 中提供对应字段。简报内容须完全一致，任务版本、阶段和当前策略仍须允许此次写入。单独执行 `flush` 不会重发受阻的简报。

## 终端界面

```sh
sitrepd tui [--workspace <dir>] [--port <port>] [--data-dir <dir>]
```

当标准输入与标准输出均为终端时，无参数运行 `sitrepd` 会打开终端界面。重定向任一数据流时，无参数仍保持前台 `serve` 行为。直接传入服务选项与显式 `sitrepd serve` 继续启动服务端，帮助参数保持不变，stdio 接入需显式使用 `sitrepd mcp`。若标准输入或标准输出不是终端，运行 `sitrepd tui` 会以退出码 `1` 结束。

### 快捷键说明

- 导航与焦点 — `Tab` 与 `Shift+Tab` 在项目与独立任务树、按服务接收顺序排列的节点（包含方法与子代理）以及详情面板之间切换焦点。方向键或 `h`、`j`、`k`、`l` 用于移动、折叠、展开与滚动。`Enter` 打开任务或详情面板。`Esc` 返回或取消。`?` 打开帮助。
- 搜索与筛选 — `/` 搜索有权限查看的节点内容，`Enter` 结束文本输入。`1` 筛选问题，`2` 筛选方法，`3` 筛选决策，`4` 筛选各类显式放弃的结果，`0` 重置筛选。受限行会保留顺序但隐藏内容。
- 选择与预览 — `Space` 切换当前节点的选中状态。`e` 打开本地导出预览并默认使用 JSON，`v` 打开外部可视化预览并默认使用 HTML。在预览中，`c` 切换 `--with-context`，`f` 在默认格式与 Markdown 之间切换，`o` 编辑输出文件路径。
- 可视化选项（仅限 `v` 预览） — `a` 切换驱动，`p` 编辑可选偏好，`g` 指定通用驱动的绝对可执行文件路径。
- 预览字段编辑与确认 — `Enter` 或 `Esc` 结束字段编辑，`Delete` 清空当前字段。预览仅做校验，不启动子进程也不写入文件，且输出绑定当前快照，任何改动都需要重新预览。再次单独按 `Enter` 确认发布且不覆盖已有文件，按 `Esc` 取消（可视化执行中按 `Esc` 请求取消）。
- 服务、浏览器与退出 — `s` 启动离线服务。`x` 停止、大写 `R` 重启经校验的托管服务，均需按 `Enter` 确认。`d` 查看只读的 doctor 与项目配置。`r` 刷新数据。在预览之外按 `o` 打开本机回环 Web 画布。`q` 或 `Ctrl+C` 退出界面而不停止后台服务。

### 选择与导出示例

在任务上按 `Enter`，用 `j` 和 `k` 浏览执行节点，在需要导出的节点上依次按 `Space` 选中，然后按 `e` 打开 JSON 导出预览。可按 `c` 切换上下文或按 `f` 切换为 Markdown，按 `o` 后用 `Delete` 清空默认路径，输入新路径并按 `Enter` 结束编辑，最后再按一次 `Enter` 确认写入且不覆盖已有文件。

## 命令一览

| 命令 | 用途 |
|---|---|
| `sitrepd up` / `restart` / `status` / `down` | 按需启动托管服务或复用匹配的服务、离线直接启动或在线重启核验后的托管实例、查看状态与版本指纹提示、核对身份后停止托管实例 |
| `sitrepd install-skill [--all] [--claude] [--codex] [--agy] [--generic] [--project <目录>] [--dry-run] [--force]` | 仅同步内嵌的 `agent-report` Skill，默认同步三个宿主。`--agy` 写入 `~/.gemini/config/skills/agent-report/SKILL.md`。指定 `--project <目录>` 后，Codex、Antigravity 和 Generic 共用 `.agents/skills/agent-report/SKILL.md`，只写入和输出一次。全局安装时，Generic 与 Codex 共用 `~/.agents/skills/agent-report/SKILL.md`。`start --project <项目名>` 使用逻辑项目名。 |
| `sitrepd init [--workspace <目录>] [--agents] [--claude] [--agy] [--generic] [--dry-run] [--force]` | 在最近 Git 根（无 Git 则用所选目录）创建、追加或原地更新 `AGENTS.md` 和 `CLAUDE.md` 的围栏追踪指令，跳过已最新内容并保留其余规则。`--agents`、`--agy` 和 `--generic` 共用 `AGENTS.md`，只处理一次。`--claude` 选择 `CLAUDE.md`。用 `--dry-run` 预览。`init` 不创建指针也不启动追踪。 |
| `sitrepd start <文本> --next <步骤> [--task <id>] [--project <项目名>] [--parent-task <父任务ID>] [--actor <名>] [--subtopic <阶段>] [--no-bind] [--open]` | 按需拉起服务，永远忽略 `SITREPD_TASK`，仅显式传 `--task` 时指定 ID，否则总是新建，可选归入项目或关联前置任务，并绑定 `.sitrepd/current.json`。并行任务传 `--no-bind` 与新 `--task` 保留主绑定 |
| `sitrepd rollover` | 在同一项目中原子结束已验证的任务，并创建用户授权的后继任务。见[切换参数与恢复](#原子切换与规模诊断)。 |
| `sitrepd use <task_id> [--actor <名>] [--subtopic <阶段>]` | 将工作区指针 `.sitrepd/current.json` 绑定到已有任务，同时记住所属 `project` |
| `sitrepd untrack [--workspace <目录>] [--port <端口>] [--data-dir <路径>]` | 按给定 `--port`、`--data-dir` 核对绑定，仅删除校验通过的 `.sitrepd/current.json`，保留项目规则、服务数据、历史与任务状态 |
| `sitrepd resume [task_id] [--compact [--recent <1-20>] [--actor <name>]\|--full] [--json]`（别名 `brief`） | 只读输出阶段简报，不创建任务。用 `--compact` 获取按重要性筛选的交接摘要与唯一命令块，用 `--full` 按顺序查看全部事件 |
| `sitrepd progress\|problem\|decision\|ask <文本> --next <步骤>` | 提交进展、问题、技术选择或人工提问（`--subagent` 仅允许用于 `progress`/`problem`/`method`/`decision`/`resolve`） |
| `sitrepd method <方法> --next <步骤>` | 记录实际尝试且有实质差异的方法。沿用 `progress` 的上报参数，不支持 `--prompt` |
| `sitrepd resolve <文本> --ref <问题ID> --evidence <依据> --next <步骤>` | 带复测依据关闭未解决的问题 |
| `sitrepd answer <文本> --ref <提问ID> --next <步骤>` | 记录原会话中收到的真实答复 |
| `sitrepd finish <文本> [--result done\|failed\|cancelled] [--evidence <依据>]` | 仅在没有后续任务且用户明确验收或结案时结束任务（省略 `--next`，默认结果 `done` 必须提供 `--evidence`） |
| `sitrepd open [--task <id>]` / `sitrepd pair <code>` | 打开画布并核对配对码，或批准当前标签页的只读访问 |
| `sitrepd privacy apply` | 将工作区的隐私设置同步到服务 |
| `sitrepd serve` / `mcp` | 启动前台 HTTP 服务（演示时加 `--temp --demo --seed [--lang zh\|en]`），或启动 stdio MCP 适配器（`--auto-start` 默认关闭） |
| `sitrepd replay <文件.ndjson> [--from N] [--to M]` | 通过 MCP 向已启动的服务逐行回放。行号从 1 开始，包含首尾两行。回放时禁用适配器自动启动服务的功能 |

### 浏览器配对与隐私策略

在桌面端打开指定任务且不在 URL 中附带凭证，确认配对码一致后再按 Enter。

```bash
sitrepd open --task task-123
```

在 SSH 或非交互环境下，于服务主机批准配对码。

```bash
sitrepd pair K7M-4Q2
```

通过参数或 `SITREPD_PRIVACY` 设置服务端隐私下限（`minimal`、`standard` 或 `strict`）。

```bash
sitrepd restart --privacy strict
```

将项目隐私级别写入 `.sitrepd/config.json`。若守护进程离线，上线后执行同步。

```bash
sitrepd enable --project App --privacy strict --workspace .
sitrepd privacy apply --workspace .
```

示例使用默认端点。自定义服务须在每条命令中指定同一 `--port` 和 `--data-dir`。配对码有效期为 120 秒。未指定项目名时，首次设置项目策略会生成 `workspace-` 开头的项目标识。

## 原子切换与规模诊断

主 Agent 在结束已验证的交付物并开启同一项目下已授权的后续交付物时，可使用 `sitrepd rollover`。该命令忽略 `SITREPD_TASK`，并通过四个显式参数避免重试或并发写入命中错误任务或数据库。

- `--expect-task <source>` 指定当前绑定的源任务。若希望保留本地绑定不变，改用 `--no-bind --task <source>`。
- `--expect-database <32-lowercase-hex>` 指定目标数据库 ID，可从完整 `doctor` 的 `service.database_id` 或在线 `begin` 响应获取。
- `--base-version <version>` 指定已核实的源任务版本号，须为小于 `9007199254740991` 的正整数。
- `--request-id <id>` 提供稳定的显式 v1 ID 以支持幂等重试。请求 ID 不得含敏感内容或连续 64 位及以上十六进制字符，带前缀也不例外。

除四个参数外，还需传入 `--actor`、`--summary`、`--evidence`、`--goal` 和 `--next`，并可为后续任务选填 `--detail`、逗号分隔的 `--files` 以及 `--subtopic`。

示例中的 ID、版本和验证结果须替换成已核实的值。

```sh
sitrepd rollover \
  --expect-task tsk-20260401-a1b2 \
  --expect-database 0123456789abcdef0123456789abcdef \
  --base-version 14 \
  --request-id req-rollover-01 \
  --actor main-agent \
  --summary "Completed parser validation" \
  --evidence "npm test passed" \
  --goal "Add streaming export" \
  --next "Define export interface" \
  --subtopic export \
  --files src/export.ts,tests/export.test.ts \
  --json
```

完整 `doctor` 在服务在线时返回 `service.database_id`，触发阈值时返回 `task_scale`（否则为 `null`），并通过 `project_casing` 列出允许查看且仅大小写不同的项目名。在线 `begin` 也会附加 `database_id`。`task_scale` 在达到 50 条事件或 24 个主干阶段时触发（子 Agent 分支不增加阶段数），包含 `event_count`、`stage_count`、`threshold_reached`、`rollover_ready`、`blocked_by` 和 `database_id`，仅用于提示复核。它也可出现在外层 `begin`、`begin_task`、`report_update` 响应和主 Agent 非 JSON 的 CLI stderr 中。现有的五字段原始事件回执和交接结构保持不变。

`--task` 仅可与 `--no-bind` 同用，禁止与 `--expect-task` 混用。参数值以连字符开头时写成 `--expect-task=-id`。详见[重试与恢复](operations.md#任务切换重试与恢复)。

为保证恢复信息可安全显示，客户端会在访问前拒绝包含敏感内容的源任务 ID，允许经核实的 `begin` 生成 ID。通过 `sitrepd mcp --enable-rollover-tool` 或 `SITREPD_ENABLE_ROLLOVER_TOOL=1` 可启用 MCP 的 `rollover_task`（默认 5 个工具，全部开启为 9 个）。该工具必填 `task_id`、`expect_database`、`base_version`、`request_id`、`actor`、`summary`、`evidence`、`goal` 和 `next`，可选 `no_bind`、`workspace`、`detail`、数组 `files` 和 `subtopic`，且不触发自动启动或离线排队。

绑定模式先校验端口与数据目录。首次提交时，指针必须指向源任务 `A`。只有确认 `A` 已在 `base_version + 1` 以本次结束事件完成，才可在指针指向后继任务 `B`、其他任务 `C` 或指针缺失时重放。重放始终针对 `A`。成功后，指向 `A` 的指针切至 `B`，原先指向 `B` 的保持不动，这两种情况均返回 `bound: true`。

| 错误码 | 状态码 | 原因与恢复方式 |
| --- | --- | --- |
| `ENDPOINT_MISMATCH` | `409` | 指针端口或数据目录不一致，即便任务 ID 相同也会触发。 |
| `MISSING_BINDING` | `409` | 首次提交时未找到工作区指针。 |
| `BINDING_CHANGED` | `409` | 首次提交时指针指向未提交的后继任务 `B` 或无关任务 `C`。 |
| `DATABASE_CHANGED` | `409` | 本地数据库已被替换或 HTTP 数据库校验值不匹配。 |
| `ROLLOVER_UNSUPPORTED` | `409` | 目标服务未声明 `rollover.v=1` 能力。 |
| `REQUEST_ID_CONFLICT` | `409` | 相同 `request_id` 携带了变更后的载荷，或目标 ID 已被占用。 |
| `PENDING_DELIVERY` | `409` | 源任务 outbox 队列正忙、存在待发送项或已损坏，请检查 `sitrepd flush` 和任务历史。 |
| `SERVICE_UNAVAILABLE` | `503` | 服务离线或端口被其他数据目录占用。 |
| `DELIVERY_UNCONFIRMED` | `503` | `POST` 发出后未获校验响应，即便后续重试被拒也无法确认是否已投递。输出包含 `request_id`、`previous_task_id`、`task_id`、`base_version`、`expected_database_id`、`finish_event_id`、`start_event_id` 和 `session_claim`。 |
| `BINDING_NOT_SYNCED` | — | 切换已提交但指针保存失败。输出保留两份已校验回执、全部八项坐标和 `sitrepd use <successor>`。 |
| `DUPLICATE_NOT_REBOUND` | — | 重放命中已提交切换且当前无绑定或指向无关任务，保持原绑定不变且 `bound` 为 `false`。 |

## `sitrepd sync`

源码构建版本通过 `sitrepd sync` 提供手动私有 Git 事件历史同步。同步默认关闭，仅在显式调用时需要 Git 2.30 及以上版本，不会在后台自动运行。请在工作区目录内执行同步命令。

### 子命令

- `sitrepd sync init --vault <dir> --remote <url> [--branch <name>] [--project <name>]...` 将一个 Sitrepd 数据目录绑定到一个空的本地 vault 目录和一个私有远端 URL。`--vault <dir>` 与 `--remote <url>` 为必填项。`--branch <name>` 默认为 `main`。`--project <name>` 可重复传入，按项目名称精确匹配，省略时默认同步所有符合条件的项目。`init` 不访问远端。
- `sitrepd sync status` 读取已保存配置，仅将本地历史与最近一次经审计的远端本地快照做对比。`status` 不访问远端。
- `sitrepd sync pull [--restore]` 从已配置远端拉取并导入符合条件的历史。`--restore` 会在发生 fast-forward 后也重新检查完整目标，以恢复缺失的事件前缀。
- `sitrepd sync push [--adopt-database] [--flush]` 将本地新增历史发布到已配置远端。`--adopt-database` 会将当前本地数据库接受为本地基线且不清除远端历史，后续 `pull` 仍可重新导入远端记录。`--flush` 会在操作开始前通过守护进程发送 outbox 中积压的报告。
- `sitrepd sync run [--flush]` 使用已保存配置依次执行拉取与推送。`--flush` 会在操作开始前通过守护进程发送 outbox 中积压的报告。遇到 `LEASE_RACE` 时，`run` 最多自动重新拉取、审计并重新规划一次。

初始化完成后，其余子命令均沿用已保存的 vault、远端、分支与项目设置，无需预先准备 Git 工作副本。

`--remote` 支持 `https://`、`ssh://` 和 `[user@]host:path`。不接受本地路径、`file://`、`http://`、`git://`、内嵌密码、HTTPS 用户信息、查询参数或片段。

### 通用选项

- `--port <n>` 指定本地回环守护进程端口。
- `--data-dir <dir>` 指定 Sitrepd 数据目录。
- `--workspace <dir>` 指定工作区目录。
- `--dry-run` 仅预览操作结果，不提交本地导入也不推送到远端。预览 `push` 或 `run` 前请先发送 outbox 中积压的报告。预览期间 `pull`、`push` 与 `run` 仍可能执行远端抓取。
- `--non-interactive` 禁用交互式凭据和 SSH 提示。
- `--json` 输出结构化 JSON。
- `--help` 或 `-h` 显示命令帮助。

未知选项以及重复传入的单值选项会被拒绝。

### 快速示例

将 `https://example.org/team/private-vault.git` 与 `$HOME/.sitrepd-vault` 替换为你的私有远端地址，以及位于工作区和数据目录之外的空本地 vault 目录。

```bash
sitrepd sync init --vault "$HOME/.sitrepd-vault" --remote https://example.org/team/private-vault.git --project Payments
sitrepd sync status --json
sitrepd sync run
```

在两台设备间同步时，在源设备执行 `sitrepd sync push`，再到第二台设备执行 `sitrepd sync pull` 与 `sitrepd resume <task_id> --compact`。

### 非交互模式行为

在非交互环境下运行前，请先配置好全局 Git 凭据助手、TLS CA 设置或 SSH agent。当传入 `--non-interactive`、`--json` 或标准输入被重定向时，Sitrepd 会应用 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`SSH_ASKPASS_REQUIRE=never`、置空的 `GIT_ASKPASS` 与 `SSH_ASKPASS`、`-c core.askPass=` 以及 SSH `-o BatchMode=yes`。

### JSON 输出与退出状态

使用 `--json` 且执行成功时，标准输出返回包含 `ok: true` 及以下字段的 JSON 对象。

- `configured` 表示当前数据目录是否已完成同步初始化。
- `branch` 为已配置的远端分支名。
- `project_count` 为已配置的项目过滤数量。
- `dry_run` 表示本次是否处于预览模式。
- `active_generation` 与 `last_verified_commit` 分别标识当前生效的本地 generation 与最近一次通过校验的远端提交，不可用时为 `null`。
- `outbox_pending`、`pending_export` 与 `pending_import` 表示待处理计数。执行 `status` 时，待处理计数基于远端的本地快照计算。
- `conflicts`、`policy_blocked` 与 `skipped` 统计被隔离的组件数量。这些计数不会导致其他健康组件失败，因此即便 `ok` 为 `true` 也应检查各项计数。
- `rolled_back` 统计提交失败且可重试的组件数量。
- `imported` 与 `exported` 统计已传输条目数量。
- `local_committed` 与 `push_pending` 分别表示本地导入是否已提交，以及是否仍有待完成的推送。

失败时进程以非零状态退出。传入 `--json` 时，标准错误输出包含 `ok: false`、固定错误字符串及安全计数的 JSON 对象。

### 常见错误码与恢复

- `OUTBOX_PENDING` 会阻止 `push` 与 `run`，直到所有待处理报告清空。在线时可附加 `--flush` 或先执行 `sitrepd flush`，再重新尝试。
- `REMOTE_PUSH_FAILED` 出现在 `run` 已完成本地导入但推送失败的场景，此时输出包含 `local_committed: true` 与 `push_pending: true`。检查 `sitrepd sync status --json` 后重试 `sitrepd sync run`。
- `REMOTE_URL_MISMATCH` 表示 `git remote get-url --all origin` 与 `git remote get-url --push --all origin` 未同时返回唯一且未经改写的已校验远端 URL。请检查额外的 `pushurl` 配置与 Git URL 重写规则。
- `LEASE_RACE` 会在远端分支发生并发更新时停止 `push`。`run` 会自动重新拉取、审计并重新规划一次。若单独执行 `push`，可改用 `sitrepd sync pull` 或 `sitrepd sync run`。
- `REMOTE_HISTORY_CHANGED` 会阻止远端非 fast-forward 历史改写。继续操作前请先核查远端仓库状态。
- `VAULT_ALREADY_BOUND` 表示 `owner.json` 已将该 vault 绑定到另一个物理数据目录句柄。复制 `sync.json` 或数据目录无法转移归属，请为每个数据目录初始化独立的空 vault。
- `HISTORY_RESET_DETECTED` 表示已记录的历史缺失或发生变更，或本地数据库已被替换。请先备份并检查本地与远端历史，再视情况使用 `sitrepd sync pull --restore` 或 `sitrepd sync push --adopt-database`。
- `SYNC_COMMIT_UNCONFIRMED` 表示中断的提交状态不明确。请先备份并检查本地与远端历史，再选择 `pull --restore` 或 `push --adopt-database`。
- `VAULT_BUDGET_EXCEEDED` 表示触发入站或出站资源上限并终止操作，具体配额见 [./operations.md](./operations.md)。


## 跨项目经验检索

### 服务启动参数

检索功能默认关闭，自动启动时保持关闭。

- `sitrepd up --enable-recall` 在服务停止时启用检索并启动守护进程。
- `sitrepd restart --enable-recall` 为运行中的托管守护进程启用检索。
- `sitrepd serve --enable-recall` 在前台模式启用检索。

不要将 `--enable-recall` 与 `--seed` 或 `--demo` 同时使用。不带 `--enable-recall` 重启会关闭检索并保留已有授权。

### 授权管理

管理员显式管理来源项目授权，授权命令从不读取工作区配置或指针。操作非默认服务时请显式传入 `--port` 和 `--data-dir`。检索关闭时仍可执行撤销。

```sh
sitrepd privacy recall grant --project "Payments"
sitrepd privacy recall grant --project "Payments" --file-signals
sitrepd privacy recall revoke --project "Payments"
sitrepd privacy recall revoke-all
```

`--file-signals` 默认关闭。开启后，文件提示可以提高已匹配文本的排名。服务不会访问文件，但排名变化可能暴露路径是否匹配。

### 执行检索

```text
sitrepd recall "retry queue" [--kind all|resolution|decision] [--limit 1-5] [--file <rel>]... [--workspace <dir>] [--port <p>] [--data-dir <dir>] [--json]
```

默认参数为 `--kind all` 和 `--limit 3`，最多接受四个相对路径 `--file` 提示。该命令为只读操作，不会自动启动服务、写入队列或修改工作区。命令会从工作区配置或同服务指针推导调用方并重新校验隐私策略。过弱或纯噪声查询可能返回空结果。

### 诊断检查

```text
sitrepd doctor --recall-only [--json]
```

该命令输出 `state`（`off`、`unconfigured`、`available`、`unavailable` 或 `unsupported`）、`server_enabled`、`sources_configured` 和 `mcp_env_opt_in`。其中 `mcp_env_opt_in` 仅描述当前环境状态。

## 导出与可视化节点

`sitrepd export` 与 `sitrepd visualize` 都要求显式指定选择器，并连接已认证的在线本地守护进程。两个命令都不会自动启动守护进程，也不会猜测目标任务。

### 任务与连接解析

`--task` 优先于 `SITREPD_TASK`，`SITREPD_TASK` 优先于匹配的工作区指针。可通过 `--workspace` 指定工作区。`--port` 与 `--data-dir` 优先于环境变量和默认值。仅在未固定任务时，才会先于默认值回退到工作区指针。

### 选择器与上下文

选择器支持重复传入，合并去重后按 `seq` 顺序输出。

- `--nodes '3-8,12,15'` 或 `--nodes '@e07,@42'` 按序号范围或事件 ID 选择节点。
- `--subtree '@e11'` 或数字序号仅沿父节点链接展开。
- `--stage <name>` 或 `--subtopic <name>` 按阶段名称选择。名称区分大小写。若主干为 `A → B → A`，`--stage A` 会返回 `AMBIGUOUS_STAGE` 并列出 `1` 和 `3`。
- `--segment 1` 按阶段分段选择。较晚上报的子节点仍归属原分段。

上下文默认使用 `--no-context`。指定 `--with-context` 会补充所选问题的解决记录和提问的答复，以及与所选方法或决策直接关联的进展和解决记录。随后递归回溯父节点和引用，并补充起始目标。输出会标注选中节点与上下文节点及原因。系统拒绝隐式导出整个任务。

### 格式、预览与提示词

`sitrepd export` 支持 `--format json|md`（默认 `json`），始终在本地运行，不调用代理或大模型。JSON 采用 `sitrepd.export.v1`，标注不可信历史和自声明执行者，且仅保留已包含节点之间的链接。

`sitrepd visualize` 必须指定 `--agent` 与 `--format html|md`。除非指定 `--preview`（别名 `--dry-run`），两个命令都要求 `--out` 且扩展名与格式一致。

JSON 预览报告版本、选中项、字节与 UTF-16 估算、`ceil(bytes/4)` Token 估算、隐私状态和输出状态。可视化预览还会给出宿主就绪状态、参数数组、固定指令和完整标准输入，不启动外部进程，也不写入文件。

`visualize` 支持可选 `--prompt` 设置布局偏好，上限 500 字符，自动剥离控制字符与双向文本控制字符。切勿在 `--prompt` 中填写机密信息。

### 限额与隐私

限额为总计 256 个节点、32 个额外上下文节点、256 KiB 本地导出、64 KiB 封装后的规划请求以及 1 MiB 可视化输出。超出限额时返回 `EXPORT_TOO_LARGE`，绝不截断。

Sitrepd 执行严格隐私底线，同时受守护进程策略、原项目策略和本地限制约束。遇到不安全内容会返回 `EXPORT_PRIVACY_BLOCKED`。系统不做静默脱敏，也不提供 `--redact` 选项。

正式运行前请先查看[宿主隔离与批准条件](./hosts.md#外部布局规划器)。宿主可能向模型提供商发送图结构和偏好文本。`codex` 和 `agy` 仅支持预览。`claude` 和 `generic` 需要批准，后者还需 `--command <原生程序绝对路径>`。`--timeout` 默认 180 秒，可设为 1–600 秒。仅在确认可覆盖原文件时传入 `--force`。

```sh
sitrepd export --task my-task --nodes '3-8,12,15' --with-context --format md --out report.md
sitrepd visualize --task my-task --subtree '@e11' --agent codex --format html --preview
```

## 项目追踪

项目追踪在最近的 Git 根目录（若不在仓库内则为指定目录）写入 `.sitrepd/config.json`（版本 1，包含 `enabled` 以及可选的 `project`、`port` 和绝对路径 `data_dir`）。每个 worktree 拥有独立的配置与 `.sitrepd/current.json` 绑定，Git 公共目录的 `info/exclude` 会忽略 `/.sitrepd/`。

```text
sitrepd enable [--workspace <dir>] [--project <name>] [--privacy <level>] [--port <port>] [--data-dir <dir>] [--agents] [--claude] [--agy] [--generic] [--hooks] [--dry-run] [--force]
sitrepd disable [--workspace <dir>] [--port <port>] [--data-dir <dir>] [--remove-hooks] [--dry-run] [--force]
sitrepd begin "<goal>" --next "<step>" --actor <name> [--intent auto|continue|follow-up|new|parallel] [--project <name>] [--subtopic <stage>] [--workspace <dir>] [--port <port>] [--data-dir <dir>] [--request-id <id>] [--expect-task <id>] [--open|--no-open] [--json]
sitrepd hook <session-start|resume|compact|stop> [--workspace <dir>] [--managed-v1]
sitrepd hook session-start --host agy --workspace .. --managed-v1
sitrepd doctor [--workspace <dir>] [--port <port>] [--data-dir <dir>] [--json]
```

`sitrepd enable` 写入 `.sitrepd/config.json` 并按 `init` 的规则更新项目指令，不创建任务也不启动服务。用 `sitrepd enable --dry-run` 预览改动。若只需刷新过期指令，先用 `sitrepd init --dry-run` 预览，再执行 `sitrepd init`。

`--hooks` 默认安装或更新三个宿主的[生命周期提醒](./hosts.md#项目配置与生命周期-hook)。用 `--agents` 选 Codex CLI，`--claude` 选 Claude Code，`--agy` 选 Antigravity。Antigravity 上报时建议使用 `--actor agy`。

在 `init`、`enable` 或 `install-skill` 中单独指定 `--generic` 可排除三个默认宿主。组合多个宿主选项时，共享路径只处理和输出一次。`sitrepd enable --generic --hooks` 会给出提示并成功退出，沿用项目指令，不改动 Hook 设置。如需 MCP，请手动配置 `sitrepd mcp`（stdio）。

`sitrepd doctor --json` 在 `adapters` 中列出各宿主的指令文件、Skill 目录、MCP 配置方式、Hook 支持与状态以及会话能力。通用适配器的 `adapters.generic.hook_status` 为 `unsupported`，`adapters.generic.mcp.kind` 为 `manual_stdio`。原有的 `instructions`、`hooks` 和 `hook_checkpoints` 映射保持不变。

`sitrepd enable --hooks --agy` 管理 `.agents/hooks.json` 中的 `sitrepd` 条目。Antigravity 从 `.agents` 目录运行 `SessionStart`，`--workspace ..` 在非 Git 目录下也能定位项目根目录。Hook 通过 `injectSteps[0].systemMessage.systemMessage` 返回固定提醒，未启用、已禁用或指针异常时返回 `{}`。由于 `Stop` 注入提醒会强制追加一轮模型调用，Sitrepd 不为此宿主安装 `Stop`。用 `sitrepd doctor --json` 查看 `hooks.agy` 和 `hook_checkpoints.agy` 中唯一的 `session-start` 项。

`sitrepd disable` 会检查显式传入的端点，将 `enabled` 设为 `false`，移除 `.sitrepd/current.json` 并使 Hook 保持静默，同时保留规则、服务与 SQLite 历史。加 `--remove-hooks` 可一并移除托管的 Hook。可执行 `sitrepd enable` 重新开启追踪。手动 `start` 和 `use` 仍可绑定任务，但不会开启项目追踪，`untrack` 仅移除绑定。

即使省略 `--json`，`begin` 仍会输出 JSON。`sitrepd begin --prompt` 始终按顺序读取执行者、目标与下一步三行内容，不能同时传入目标文本、`--actor` 或 `--next`。`begin` 默认采用 `--intent auto`，仅在需要创建任务或校验绑定时按需启动服务，从检查绑定到写入指针，全程持有工作区独占锁。`begin`、`status` 与 `doctor` 按选项逐项解析端点，优先级为 CLI 参数 > `.sitrepd/config.json` > 环境变量 > `.sitrepd/current.json` 绑定 > 默认值。

`begin` 返回 JSON，`v` 固定为 `1`，包含 `action`、`task_id`、`status`、`bound`、`handoff`、`commands` 与 `diagnostic`。上报前先检查 `action`。有交接信息时，`handoff` 内嵌精简摘要。对于 `running` 任务，除 `requires_terminal` 和 `needs_intent` 外，顶层另有 `reporting_hint` 提示如何上报。

- `disabled` 或 `not_enabled` 不产生任何副作用，即使在显式 `enabled` 为 `false` 时仍存在旧指针文件也是如此。
- 已启用且未绑定时，`auto` 或 `new` 会按项目默认值创建任务（`action` 为 `created`）。
- 当前任务为 `running` 时，`auto` 按空白分词，区分大小写与标点。目标一致才返回 `resumed`，即使另一个会话刚建立绑定也遵守此规则。确认要续接原任务时可显式选 `continue`。续接成功后会返回精简交接信息，并在上报命令中固定 `--task` 与调用方的 `--actor`。
- 当前任务为 `running` 且目标不一致时，`auto` 返回 `action: needs_intent`、`reason: goal_mismatch` 及已绑定任务的 `task_id`、`goal`、`status`、`updated_at`。此时不写事件、不改指针，`handoff` 为 `null`。确认是同一任务选 `continue`，要切换绑定并让旧任务保持运行选 `new`，同目录并行处理独立任务选 `parallel`。
- 处于 `waiting` 状态时，连 `new` 也会被拦截，直到主 Agent 收到用户在原会话中的答复并通过 `answer --ref` 如实上报。
- 处于终态（`done`、`failed`、`cancelled`）时，`auto` 或 `continue` 返回 `needs_intent` 及两条建议。`follow-up` 仅适用于终态任务并通过 `parent_task` 关联，`new` 创建独立任务，切换时会返回 `previous_task_id`。
- `parallel` 在 `waiting` 状态下也不会改动当前绑定，并返回固定任务命令。

请保留建议的 `begin --prompt` 命令中的服务参数、工作区和 `--expect-task`。在已启用追踪的工作区，若绑定已切换到其他任务或被移除，旧命令会返回 `binding_changed`。请用 `begin --intent auto` 重新核对。

重试显式 `new` 或 `parallel` 时，保持工作区、服务、`--request-id` 与载荷一致。CLI 会先核对 `--expect-task`（如有），再通过 `start` 事件去重。

如果 `action` 为 `error` 且 `code` 为 `DELIVERY_UNCONFIRMED`，服务端可能已经建单。返回结果会保留 `task_id`、`event_id` 和 `base_version`。重试前，请先按提示执行 `doctor` 和 `resume --compact`，核实该任务是否存在。未指定 `--request-id` 时，直接重试可能重复建单。

`sitrepd doctor` 与 `sitrepd status` 检查配置、绑定、任务、守护进程版本与构建信息、指令文件及 Hook 配置，不启动服务，也无法确认宿主是否已信任项目。若版本或构建不匹配，按建议的 `sitrepd restart` 命令使用原端口和数据目录重启托管服务。若绑定缺失或损坏、任务不存在或端点不匹配，先执行 `sitrepd doctor`，再通过 `sitrepd use` 绑定已确认的任务 ID，或用 `sitrepd untrack` 清理失效绑定。不要根据服务列表猜测任务归属。

仅有旧指针时，`begin` 可继续交接，不会自动创建配置。`follow-up` 遇到运行中的任务返回 `requires_terminal`。重试返回 `duplicate` 时核对 `bound`，旧请求不会覆盖较新的绑定。`reported` 表示已收到建单回执，但绑定或读取失败，请按 `diagnostic` 和 `commands` 核实任务。`error` 表示操作失败。

## 可选会话回溯

会话回溯默认关闭。需要从一条简报找到对应宿主会话时，在工作区运行以下命令。示例中的会话 ID 仅用于演示，请换成自己的 ID。

```sh
sitrepd enable --session-trace --dry-run
sitrepd enable --session-trace
sitrepd start "Audit" --task audit --event-id e1 --next "Check results" --session-host codex --native-session-id sample-1
sitrepd session locate --task audit --event e1 --json
```

新启动的托管服务会沿用 `start` 或 `begin` 所在工作区的授权。若服务已经运行，请用 `sitrepd restart --session-trace` 重启托管服务，或停止前台服务再执行 `sitrepd serve --session-trace`。需要只读查询时，在启用工作区和启动服务时都加上 `--allow-session-query`。详见[服务端授权和撤销](operations.md#会话回溯)。

用 `sitrepd enable --no-allow-session-query` 撤销只读查询，或用 `sitrepd enable --no-session-trace` 关闭工作区回溯。`sitrepd mcp --enable-session-tools` 只增加 `locate_session` 和 `query_session` 两个只读工具。

### 为事件关联会话

为 `start`、创建事件的 `begin`、`progress`、`decision`、`method`、`problem`、`resolve`、`ask`、`answer`、`finish` 或 `rollover` 加上 `--session-host codex|claude|agy|generic [--native-session-id <id>] [--turn-id <id>]` 即可关联。主干、子代理和跨会话续报的每个事件都可独立选择会话。省略这些参数时不采集会话信息。

合法 ID 需匹配 `[A-Za-z0-9][A-Za-z0-9_.-]{0,127}`，且敏感信息检测会拒绝可疑值。未显式传入 `--native-session-id` 时，`codex` 仅在可用时读取 `CODEX_THREAD_ID`，`claude` 仅在可用时读取 `CLAUDE_CODE_SESSION_ID`（继承的环境变量可能过时）。`agy` 与 `generic` 仅接受显式 `--native-session-id`。Sitrepd 不扫描私有文件，不存储会话逐字稿，也不执行宿主程序。

### 查询与定位会话关联

以下操作均需独立的 `session.token`。所有 `session` 子命令均支持 `--workspace`、`--port`、`--data-dir` 与 `--json`。

- `sitrepd session list --task <id>` 返回指定任务的会话关联列表。
- `sitrepd session locate --task <id> --event <event_id>`（任务可使用当前工作区绑定）或 `sitrepd session locate --ref <session_ref>` 定位关联会话。
- `sitrepd session query --task <id> --event <event_id>` 需要单独开启查询授权（未开启时返回 `SESSION_QUERY_DISABLED`）。内置宿主暂无受支持的只读查询接口，会返回 `unsupported` 及位置与原因。
- `sitrepd session resume-hint --task <id> --event <event_id>` 仅输出手动恢复命令 `codex resume <id>` 或 `claude --resume <id>`，且 `auto_resume` 为 `false`。`agy` 与 `generic` 返回 `unsupported`。禁止自动恢复与自动续跑。

### 失败与重复关联行为

普通事件的会话关联元数据在 v1 事件提交回执之后写入。若提交后关联失败，标准错误会输出 `event committed, session unlinked`。切勿重发事件来修复关联。

完全相同的重复关联返回 `duplicate: true`，变更内容则返回 `409 SESSION_LINK_CONFLICT`。查询时会重新核对 `task_id`、`event_id`、`seq`、`received_at` 与 `subagent`，恢复点不一致时返回 `SESSION_EVENT_MISMATCH`。

当切换返回 `session_warning: SESSION_LINK_NOT_SYNCED` 时，可在同一宿主和原生会话中原样重试，跨轮次也适用。切换的 `session_claim` 只关联宿主与原生会话 ID，不含 `turn_id`。`POST /api/session-links/rollover` 可补齐一条或两条缺失的关联。更换原生会话、缺少会话声明或用单事件接口关联 `ro-fin-*`、`ro-st-*` 都会收到 `409 SESSION_LINK_CONFLICT`。

## 服务参数与环境变量

| 服务参数 | 环境变量 | 默认与说明 |
|---|---|---|
| `--privacy` | `SITREPD_PRIVACY` | `serve`、`up` 和 `restart` 设置服务端下限，默认 `standard`，也可选 `minimal` 或 `strict`。`enable --privacy` 设置项目偏好。 |
| `--port` | `SITREPD_PORT` | `4317`，范围 `1–65535`。 |
| `--data-dir` | `SITREPD_DATA_DIR` | `~/.local/share/sitrepd`，使用专属本机持久目录。 |
| `--temp` | — | 为 `serve` 新建临时目录，与 `--data-dir` 互斥。退出后目录仍会保留。回放和适配器要使用打印出的实际路径。 |
| `--stale-seconds` | — | 默认 `1800`，取值为 1 到 2⁵³ − 1 的整数。仅在 `serve`、`up`、`restart` 启动服务时设置静默阈值，复用服务时保持原值。 |
| `--open` / `--no-open` | — | 用于 `up`、`restart`、`start` 和 `begin`，两者互斥，默认不弹窗。传入 `--open` 才尝试打开画布，[检测到 SSH 或无桌面环境](./operations.md#托管守护进程与-ssh-隧道)时仍不弹窗。 |
| `--demo` | — | 给本次画布加“模拟数据”标记，手动回放时使用单独的演示目录。 |
| `--seed` | — | 仅与 `--temp --demo` 合用，自动回放全部 24 条演示简报后才开放匿名读取，并禁止继续写入。 |
| `--lang` | — | 仅与 `--seed` 合用，可选 `zh`（默认）或 `en`，只控制演示样例语言，与界面语言无关。 |
| `--task` | `SITREPD_TASK` | `start` 接受 `--task` 但忽略环境变量。后续上报时 `--task` 优先于该变量。`resume` 和 `brief` 使用位置 ID，不接受 `--task`。只有 CLI 会读取此变量。 `rollover` 忽略该变量，仅在 `--no-bind` 下接受并要求 `--task`。 |
| `--auto-start`（`sitrepd mcp`） | `SITREPD_AUTO_START` | 默认关闭。传入该选项或将环境变量设为 `1`，允许 `begin_task`、`report_update` 和 `report_event` 按需启动服务。列出工具和读取任务都不会启动服务。 |
| `--session-trace`（`serve`、`up`、`restart`） | `SITREPD_SESSION_TRACE` | 设为 `1` 允许服务端追踪会话。工作区另用 `enable --session-trace` 开启。`--seed` 禁用追踪与查询。 |
| `--allow-session-query`（`serve`、`up`、`restart`） | `SITREPD_ALLOW_SESSION_QUERY` | 设为 `1` 允许服务端查询会话。须先开启追踪，工作区也须单独授权。 |
| `--no-session-trace`（`enable`） | — | 独立的工作区选项，禁用会话追踪 |
| `--no-allow-session-query`（`enable`） | — | 独立的工作区选项，禁用会话查询 |
| `--enable-rollover-tool`（`mcp`） | `SITREPD_ENABLE_ROLLOVER_TOOL` | 设为 `1` 以开启可选工具 `rollover_task`。 |
| `--enable-session-tools`（`mcp`） | `SITREPD_ENABLE_SESSION_TOOLS` | 设为 `1` 为 `mcp` 增加只读工具 `locate_session` 与 `query_session`，不授予额外权限 |
| `--agent claude`（`visualize`） | `SITREPD_CLAUDE_VISUALIZER_SHA256` | 指定受信任的 Claude 原生可执行文件的 SHA-256。 |
| `--agent generic --command <absolute-path>`（`visualize`） | `SITREPD_VISUALIZER_SHA256` | 指定原生可执行文件的绝对路径及其 SHA-256。 |
| `--agent codex`、`--agent agy`（`visualize`） | — | 仅支持预览模式 |
| `--timeout`（`visualize`） | — | 可视化超时时间，范围 1 至 600 秒，默认 180 秒 |
| `--expect-instance <uuid>`（`down`、`restart`） | — | TUI 传入已确认的实例 UUID。使用此参数时，目标离线、为旧版或已被替换都会使命令失败。 |
| `--native-session-id` | `CODEX_THREAD_ID`, `CLAUDE_CODE_SESSION_ID` | 省略时，只从 `--session-host` 指定的宿主读取会话 ID。 |

## 工作区指针、项目建树与解析规则

### 项目与前置任务

- `start` 可选传入 `--project <项目名>` 和 `--parent-task <任务ID>`（注意区分指定目录的 `install-skill --project <目录>`）。
- `--parent-task` 必须指向同服务中已存在的任务，双方都填项目时须一致，否则返回 `409 INVALID_PARENT_TASK`。
- 未设项目的任务归入**独立任务**。
- 任务内事件分叉用后续命令的 `--parent`（协议字段 `parent_id`），不要与 `--parent-task` 混用。

### 工作区绑定与并行任务

- **指针文件** — 未加 `--no-bind` 的 `start` 和 `use` 会写入 `.sitrepd/current.json`，包含 `task_id`、`port`、`data_dir`、`actor` 以及可选的 `subtopic` 和 `project`。从 `--workspace` 或当前目录向上查找最近的 Git 根，找不到就用起始目录。在 Git 仓库里，按需向本地 Git 排除文件添加 `/.sitrepd/`，并依赖 `git` 验证忽略规则，保留 `.gitignore` 原样。
- **并发更新** — Sitrepd 在修改指针前，先对 `.sitrepd/current.json.guard` 加系统级独占锁。释放锁后仍保留该文件。持锁期间，若 `current.json.lock` 的持有进程已退出或锁文件已超过 15 秒，Sitrepd 会自动回收该锁文件。
- **新任务与并行任务** — `start` 永远忽略 `SITREPD_TASK`（即使旧值无效也不阻止），仅显式传 `--task` 时指定 ID，否则总是新建。若 `SITREPD_TASK` 与本次任务不同，`start` 会输出提醒，说明它仅影响后续上报与 `resume`，后续仍须更新 `SITREPD_TASK` 或显式传 `--task` 或位置 ID。`start` 绝不按指针选服务或复用旧 ID。开并行任务时用 `start --no-bind --task <new-id>`，保留原有主绑定。普通 `start` 若从同一服务上的另一个 `running`/`waiting` 任务改绑，会打印原任务 ID。
- **阶段同步** — 主干显式传 `--subtopic` 切换阶段时，仅当服务端口、数据目录和任务 ID 全都匹配时才同步指针。续报优先沿用服务端最近一次命名的主干阶段。若主干事件没有 `subtopic`，则用旧版 `session` 作为阶段名。CLI 只会将不超过 64 个 UTF-16 码元的名称写入 `subtopic`。未命名事件和子代理汇报均不改变交接阶段。
- **解除绑定** — `sitrepd init` 不创建指针、不开启追踪。`sitrepd untrack [--workspace <目录>] [--port <端口>] [--data-dir <路径>]` 按端口与数据目录核对绑定，仅删除校验通过的 `.sitrepd/current.json`，不改动项目规则、服务数据、历史或任务状态。

### 服务与任务 ID 解析

- **服务选择** — `up`、`restart`、`down`、`start`、`mcp`、`replay`、固定目标的后续上报（`--task` 或 `SITREPD_TASK`）以及固定目标的 `resume`/`brief`（位置 ID 或 `SITREPD_TASK`）均独立选择服务，绝不从指针继承 `port` 或 `data_dir`。自定义服务需传 `--port` / `--data-dir` 或设置 `SITREPD_PORT` / `SITREPD_DATA_DIR`，命令行优先于环境变量，再到系统默认。`use` 以及未固定任务的续报和交接简报按命令行、环境变量、指针、系统默认值的顺序逐项选择端口和数据目录。
- **项目沿用** — `start` 确定目标服务后，若指针的端口与数据目录完全匹配，会沿用其中的 `project`（显式 `--project` 优先）。`--parent-task` 从不自动沿用。
- **任务 ID 优先级** — CLI 后续上报按 `显式 --task` > `SITREPD_TASK` > `同服务工作区指针` 解析。显式 `--task` 优先，仅在实际采用 `SITREPD_TASK` 且值无效时才报错。`start` 永远忽略 `SITREPD_TASK`。
- **固定目标与作用范围** — 并行或续报场景建议用 `--task=<id>` 或为当前会话单独设置 `SITREPD_TASK=<id>`。后续上报显式传 `--task` 或设 `SITREPD_TASK` 固定任务时，绝不从指针继承 `port`、`data_dir`、`actor` 或阶段。固定目标后上报新事件时，如未指定执行者则默认使用 `agent`。`SITREPD_TASK` 仅对 CLI 生效。通过 MCP 上报并行任务或子代理进展时固定传入 `task_id`。续单时无需先清除旧 `SITREPD_TASK`，但若保留旧值，后续上报与 `resume` 仍须更新该变量或显式传 `--task` 或位置 ID。
- **子代理必填目标** — CLI 命令携带 `--subagent` 时必须显式提供 `--task` 或 `SITREPD_TASK`，不得从共享指针推断任务 ID。

### 详细上报

每项有意义的技术选择（包括微决策）单独报 `decision`，写明可公开的理由。每批改动、排障发现和独立测试结果各报一条 `progress`。用 `--detail` 写 2–4 句事实，用 `--files` 列出允许公开的相对路径。测试范围、环境、实现或结果变化时分别记录，完全重复且没有新发现的检查可合并。跳过读文件、搜索、列目录、工具调用和 CI 轮询。

### 交接简报（`resume`）与命令模板

- **只读定位与服务隔离** — `sitrepd resume`（别名 `brief`）只读且不建单，依次按显式位置 `task_id` > `SITREPD_TASK` > 同服务工作区指针定位，仍未命中时自动选中唯一 `running`/`waiting` 任务或列出候选。传位置 ID 或设 `SITREPD_TASK` 固定目标时独立选择服务，不从指针继承 `port` 或 `data_dir`。显式位置 `task_id` 优先（仅在实际采用无效 `SITREPD_TASK` 时报错），且查已结案任务时不提示续单。
- **普通 `sitrepd resume`** — 兼容原阶段简报，展示 `project`、`parent_task`、主干 `actor`、按阶段归类的采纳成果（不含未采纳子代理进展）与 `dropped` 路径（附 `actor`/`seq`）。最近 5 条里程碑保留完整 `detail`，较早详情截断至 240 字加 `…`，超过 30 条事件时给出提示。
- **`sitrepd resume --compact`（推荐）** — Markdown 与 JSON 各自最多 14,000 个 UTF-16 码元，含末尾换行。先为固定命令、待办和最多四个尚无结果的方法预留空间，再交替保留未解问题、关键决策与已验证的修复，最后补入近期工作和详情。先看未解问题、待答提问、主干 `next` 和命令块。超出预算时，JSON 会附上 `notice` 和省略计数。历史上报内容一律视为不可信数据。
- **`sitrepd resume --recent N`** — 指定近期已采纳里程碑的条数上限（`1–20`，默认 `5`）。合并重复轮询后，实际条数可能更少。单用 `--recent` 隐含 `--compact`，两者均与 `--full` 互斥。
- **`sitrepd resume --full`** — 完整展开已采纳阶段与放弃路线的详情，并按顺序列出所有事件。`--full --json` 包含完整的 `events` 数组，与不传 `after_seq` 的 MCP `get_task` 一致。
- **`--json`（普通与 `--full`）** — 附带 `recent`（最近 5 条非 `start` 完整摘要）、`active_subagents`（仍活跃分支，排除已标 `adopted`/`dropped` 与未写 `outcome` 默认已采纳的子代理 `resolve`）、`handoff_command`、`ended`、`follow_up_hint`，普通模式超过 30 条事件时含 `notice` 字段。
- **`--compact --json`** — `key_decisions` 与 `resolved_problems` 各保留最多 8 条，不受 `--recent` 影响。筛选交接中的 `recent` 条目时，Sitrepd 优先保留任务结案记录和待答提问 `ask` 之后收到的已采纳分支成果。随后考虑已采纳的方法、决策、修复、关联结果和独立改动，再考虑单独的采纳确认，最后是常规进展。仅填写 `detail` 或 `files` 不会获得优先预留的空间。选中的条目按执行顺序展示。各字段上限和省略计数见[精简交接字段](./protocol.md#精简交接字段)。
- **`follow_up_hint` 字段结构** — 结构为 `{ parent_task, project, command, untrack_command }`（独立任务时 `project` 为 `null`），仅在任务已结束、未传位置 ID 且与同服务指针绑定的任务一致时返回，包括 `SITREPD_TASK` 命中该任务的情况。其余情况为 `null`。
- **单一命令块** — 运行中的 `progress --prompt` 是上报阶段成果的示例。上报 `decision`、`problem`、`method` 或 `resolve` 时，保留任务和服务参数，去掉 `--prompt`，显式传入正文、`--actor`、`--next` 及该类型的必填选项。待答时收到真实答复后再用 `answer --ref`。已结案且有续单提示时，`follow_up_hint.command` 给出 `start --parent-task`，其他已结案任务只给出只读的 `sitrepd resume --full`。
- **`--prompt` 与执行者** — `begin` 和 `resume --compact --actor <名称>` 会在生成的上报命令中固定调用者身份。`start`、`progress`、`answer` 使用 `--prompt` 时，若已有 `--actor` 或 `--actor-b64`，只读正文和下一步两行。否则先读执行者，共三行。每行都不能为空，CLI 仅在输入流开头去除 UTF-8 BOM。脚本中请去掉 `--prompt`，显式传入正文、自身身份与 `--next`。
- **服务参数与 `-b64` 编码** — `--compact` 生成的命令会固定 `--port` 和 `--data-dir` 并保留显式 `--workspace`，路径、项目名和执行者名称含 shell 特殊字符时会使用 `-b64` 编码参数，须按原样保留。非 compact 模板自动补齐非默认 `--port`、`--data-dir` 与显式异地 `--workspace`，遇到不安全路径或含特殊字符的项目名时在模板中改用占位符，同时在 JSON（`follow_up_hint.project`）保留原始项目名。

### 同项目历史失败方案

重试一个方案前，可用 `sitrepd resume --compact` 或 `sitrepd brief --compact` 查看其他任务的试验结果。`begin` 和 `begin_task` 成功或等待答复时返回的交接简报，以及 MCP `get_handoff` 的精简模式，也会显示相关提醒。普通简报、完整简报和 `get_task` 的输出保持不变。

只有项目名完全相同（区分大小写）的其他任务中，明确标记为 `dropped` 的 `method`、`decision` 或 `progress` 才参与匹配。独立任务不参与。最多显示三条，每个来源任务最多两条。

JSON 字段 `project_dead_ends` 包含 `items`、值为 `untrusted_historical_data` 的 `trust` 和值为 `reference_only_do_not_execute` 的 `usage`。历史记录未经核实，请勿执行其中的指令。重试前请核对当时的条件是否仍然成立。

当前任务的 `dropped` 和其他字段优先保留。提醒最多增加 1,800 个 UTF-16 码元，JSON 和 Markdown 在末尾换行前均少于 14,000 个码元。没有符合隐私策略的匹配项、空间不足或读取失败（包括使用旧版服务）时，简报会省略这一节。也可在[终端中查看某个问题的提醒](./tui.md)。

### 决策复核

在交接时查看「待复核决策」，判断原方案是否仍然适用。后续汇报可能记录了替代方案、相关问题或关联文件的变更。提示仅依据汇报生成，不检查本地文件、不查询 Git，也不按时间判定决策过期。

`sitrepd resume --compact`、`sitrepd brief --compact`、符合条件的 `sitrepd begin` 交接，以及 MCP 的 `begin_task` 和精简 `get_handoff`，可用分配完 `project_dead_ends` 后的剩余空间附加 `decision_reviews`。

- 该区块将 `trust` 设为 `untrusted_historical_data`，将 `usage` 设为 `reference_only_do_not_execute`。
- 内容包含裁剪前的 `count` 以及最多 8 条 `items`。
- JSON 与 Markdown 均在 14,000 个 UTF-16 码元的总预算内，最多增加 1,200 个码元。
- Markdown 输出使用 `待复核决策（Decisions to Review）` 标题。
- 当没有符合条件的决策、预算不足或可选读取失败时省略该区块。无复核项时的输出保持不变。

运行 `sitrepd doctor` 查看数量。`doctor --json` 和 `status --json` 中的 `decision_review` 只含 `state` 和 `count`。仅当服务在线、工作区有效绑定了运行中或等待答复的任务且未禁用追踪时才查询，手动绑定同样适用。`checked` 给出扫描范围内的数量，`not_applicable` 和 `unavailable` 对应的数量均为 `null`。复核结果不影响上报状态或退出码。详见[协议](./protocol.md#决策复核)。

### 记录方法和实测结果

假设任务 `latency` 中有未解决的问题 `p1`。从该问题分出方法 `m2`，将实测结果 `r2` 挂到方法下，再用复测依据关闭 `p1`。

```sh
sitrepd method "批量读取订单明细" --task latency --actor codex --event-id m2 --parent p1 --next "测量 p95"
sitrepd progress "p95 降至 280 ms" --task latency --actor codex --event-id r2 --parent m2 --outcome adopted --next "运行分页测试"
sitrepd resolve "批量读取达到延迟目标" --task latency --actor codex --event-id fix --parent r2 --ref p1 --evidence "12 项分页测试通过，多次复测 p95 均低于 300 ms" --next "监控上线后的延迟"
```

可从仓库根目录运行 `sitrepd replay demo/method.ndjson`，将完整的七条示例事件写入已启动的兼容服务。请先升级客户端与守护进程，隔离回放步骤见[演示指南](demo.md)。

### 事件参数、子代理规则与自动版本管理

- **支持的参数** — 上报命令按 v1 事件类型规则支持 `--parent`、`--subagent`、`--outcome adopted|dropped`、`--detail`、`--files a,b`、`--event-id`、`--base-version`、`--task`、`--actor` 与 `--subtopic`。`start` 之后的上报命令也接受 `--json`，在标准输出中返回原有 JSON 回执。
- **阶段与方案** — 用 `--subtopic` 划分阶段，用 `--detail` 写 2–4 句背景和实测结果。不同 `method` 从同一 `--parent <problem_id>` 分叉，标记 `--outcome dropped` 时写明放弃原因。用 `resolve --parent <result_id> --ref <problem_id> --evidence <retest>` 把修复挂到成功结果下并关闭原问题。
- **并行工作** — 先在主干记录派发，保留 `--task`、服务参数和自己的 `--actor`。子代理同时传 `--subagent <name>` 与 `--parent <dispatch_event_id>`，将后续结果挂到该分支并标记 `--outcome adopted` 或 `--outcome dropped`，最后由主 Agent 在主干汇总。带 `--subagent` 的上报若省略 `--parent`，CLI 在写入成功后向 stderr 输出提示。
- **子代理权限边界** — `subagent` 仅允许用于 `progress`、`problem`、`method`、`decision` 和 `resolve`。CLI 在本地校验。HTTP 对带该字段的 `ask`、`answer` 和 `finish` 返回 `403 SUBAGENT_FORBIDDEN`，MCP 通过工具结果报告错误。这项检查只校验声明的字段，无法认证身份。
- **等待答复** — 确需用户决策时，主 Agent 先提交 `ask` 再等待。只在原会话收到真实答复后才提交 `answer --ref <ask_id>`。`waiting` 期间，上述五类事件仍可带 `--subagent` 写入分支，不带该参数则返回 `409 WAITING_FOR_ANSWER`。分支上报保持 `waiting` 与 `pending_ask` 不变。
- **主干隔离与快照** — 待答与结案只由主 Agent 负责，子代理分支先上报进展再由主 Agent 汇总。子代理事件不改变主干 `actor`、`next` 与 `subtopic`，但照常推进 `version`、`last_event`/`updated_at` 与问题状态（分支留下的未解问题同样阻止 `done`），并按分支名更新快照可选字段 `subagent_states`（含 `event_id`、`seq`、`actor`、`text`、`next`、可选 `outcome` 与 `updated_at`）。子代理 `resolve` 没写 `outcome` 时默认已采纳，不会在活跃分支中重复出现。
- **自动版本管理与显式 `--event-id` 重试** — CLI 默认生成唯一事件 ID、跟踪当前版本并在 `VERSION_CONFLICT` 时最多重试两次，显式传入 `--base-version` 则固定非负安全整数版本（`start` 只能用 `0`）且不自动换版本。显式传 `--event-id` 重试非 `start` 事件时，未提供 `actor`、阶段或基准版本会沿用原事件值，换成不同的合法载荷会报 `409 EVENT_ID_CONFLICT`。

## 隔离目录 CLI 项目建树示例

请选择空闲端口（例中为 `4318`），确保临时目录位于 Git 仓库之外。在新建的唯一临时目录中运行这段 POSIX `sh` 示例，体验语义上报、`resume --compact` 交接与两任务项目树构建，不改动原工作区与正式数据目录。第二次 `start` 通过 `--parent-task` 衔接前置任务 `csv-fix`，并沿用同服务指针里的项目名。

```sh
(
set -eu
unset SITREPD_TASK
tmp=$(mktemp -d)
mkdir "$tmp/ws"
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
)
```
