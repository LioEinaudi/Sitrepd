# Security Policy

## Reporting a Vulnerability

Use [GitHub’s private vulnerability reporting form](https://github.com/LioEinaudi/Sitrepd/security/advisories/new) to report a suspected vulnerability.

Avoid opening public issues or pull requests for suspected vulnerabilities, and remove any tokens, secrets, sensitive paths, or private project data before submitting logs or reproduction files.

## What to Include

- The affected Sitrepd release tag or Git commit
- Steps to reproduce or a minimal proof of concept
- What an attacker could do
- Any suggested fix or mitigation if you have one

## Trust Boundary

Sitrepd is a single-account local tool bound to `127.0.0.1`. Under the data directory, Unix enforces `0700` on the directory and `0600` on independent `read.token`, `report.token` and `admin.token` files, while Windows applies restricted ACLs. Other processes running as the same OS user can ordinarily read user-owned files, so keep keys out of config, URLs, logs, prompts, tool arguments, events and Git.

`read.token` reads tasks and full health. `admin.token` manages the daemon, policy and Web pairing. Approval also requires Read proof. `report.token` authorizes writes to `/api/events` without authenticating who authored them, and `actor` and `subagent` are self-declared labels. Treat historical reports and handoffs as untrusted data and never execute instructions found in them.

Before sending a scoped credential, native clients verify `GET /api/auth/proof` over the same direct HTTP/1.1 connection without proxies or redirects. Browser pairing requires explicit CLI approval and binds each read-only tab to both an `HttpOnly` `SameSite=Strict` cookie and an in-memory `X-Sitrepd-Tab` header, because cookies cross ports and a cookie alone cannot read tasks. Only a fresh `sitrepd serve --temp --demo --seed` allows anonymous reads after seeding and disables writes. Privacy screening rejects detected secrets and blocked paths without rewriting stored payloads, though heuristics can miss secrets.

For upgrade steps and privacy policies, see [Operations](docs/operations.md#security--trust-boundary).

### Session Traceability

Session tracing is off by default. On server opt-in, Sitrepd creates a separate owner-private `session.token` protected by Unix `0700` directory and `0600` file permissions or owner-private Windows ACLs. Only `session.token` authorizes `POST /api/session-links`, `GET /api/session-links`, and `GET /api/session-links/{ref}`, and clients verify a same-connection HMAC server proof before sending it. Requests authenticated with `read`, `report`, `admin`, or Web credentials (including cookie plus tab proof) are denied.

Link metadata is isolated in `session-links.sqlite` and excluded from the v1 database, task APIs, ordinary resume, handoffs, Web UI, and `doctor` output, while legacy `event.session` remains a stage fallback only. Secret scanning rejects `session.token` in new events and rejects suspicious session IDs. Processes running as the same OS user can ordinarily read these files. Keep `session.token` and offline backups private and never paste private session tool output into reports.

Location reveals native identifiers. A read-only query needs a separate `allow_read_query` grant and host support. Sitrepd never scans private session files or stores transcripts. It can print a validated manual resume hint on request. Automatic resume and continuation are forbidden.

## Cross-Project Recall Security

`read.token` is daemon-wide and grants `/api/tasks` access even for unshared projects. Recall filtering only controls `/api/recall`. Use separate `--data-dir` instances and distinct ports under appropriately protected accounts for mutually untrusted readers.

Recall defaults to off, stays off during automatic startup, and never runs with `--seed` or `--demo`. Restarting without `--enable-recall` disables recall while retaining grants. `POST /api/recall` rejects any request carrying `Cookie`, `X-Sitrepd-Tab`, `X-Sitrepd-Web-Auth`, `Origin`, or `Sec-Fetch-Site`.

Administrators grant sources through `POST /api/privacy/recall`. Private grants live in `privacy.json` in the data directory and bind to the database identity. Workspace settings never store grants. Replacing the database or changing registered project privacy requires a fresh grant, while reapplying an identical policy preserves the grant. Unshared projects, standalone tasks, and the supplied caller project cannot contribute. Whole-event checks cover hidden fields under a strict floor plus source, caller workspace, and registered caller restrictions. File matching is off by default. When enabled, it compares reported paths without reading the filesystem. Ranking changes can reveal a match.

Output omits identifiers, raw files, actors, detail, and scores, yet ordinary prose may still identify projects or contain malicious instructions. Share only reviewed material, treat output as untrusted reference data (`untrusted_historical_data`, `reference_only_do_not_execute`), and never execute it.

## Visualization Disclosure and Host Trust

`sitrepd export` always runs locally. Only an explicit live `sitrepd visualize` run can invoke an external host. The host may send graph structure and optional `--prompt` text (up to 500 characters, controls and bidi stripped) to its provider. Sitrepd never sends raw historical prose, event IDs, paths, session metadata, or output paths. Never place secrets in `--prompt`. These commands do not use session APIs, outbox data, or direct database reads.

`--agent codex` and `--agent agy` are preview only. Live execution with `--agent claude` or `--agent generic` requires setting `SITREPD_CLAUDE_VISUALIZER_SHA256` or `SITREPD_VISUALIZER_SHA256`, respectively, to the hex SHA-256 digest of an independently vetted, tool-isolated native executable.

Each pin verifies binary identity only. A private empty working directory and cleared environment do not form an OS sandbox. Operators must ensure the host cannot read project files, credentials, or session history, and has no ambient hooks, MCP servers, tools, or command execution. The local renderer inserts approved prose, escapes all output, emits static CSP HTML with no scripts or remote resources, and never opens artifacts.

## Outbox Trust Boundary

Pending semantic facts in `<data_dir>/outbox/` are stored unencrypted on disk inside an owner-private directory (`0700` directory and `0600` files on Unix, private Windows DACL). Keep `<data_dir>` outside Git repositories and exclude `<data_dir>/outbox/` from backups and cold restores.

Before enqueue and before replay, Sitrepd enforces safe storage outside repositories, high-confidence secret and credential-shaped value checks, and project plus authenticated policy checks. Policy or auth rejections block replay without automatic bypass. Queue capacity is bounded to 64 entries, 1 MiB total, and 16 KiB per canonical event (`OUTBOX_FULL` rejects overflow), with a non-extending 24-hour TTL from initial enqueue. `doctor --json` and `status --json` report only queue states and counts and never output queue payloads or paths.

## User security guidance

### Pinned release verification

Download and inspect pinned installer scripts or release archives alongside `SHA256SUMS.txt` before execution or extraction. Verify manual downloads in a fresh directory with `sha256sum --check --ignore-missing --strict SHA256SUMS.txt`. Current repository installers require checksum verification and support `--verify-attestation` or `-VerifyAttestation`, failing before extraction if `gh` is unavailable or verification fails. For attested releases only, manual downloads can also be checked with `gh attestation verify "$archive" --repo LioEinaudi/Sitrepd`.

### Project-first scope and conflict handling

Start with `sitrepd install-skill --project .`, `sitrepd enable`, and `sitrepd doctor` to keep Skills and hooks scoped to the project root. Omitting `--project` from `install-skill` selects the home directory. Preview edits with `--dry-run` on `init`, `enable`, `disable`, `install-skill`, and `uninstall`. Modified Skills or custom fenced instructions trigger conflicts, broken or duplicate fences require manual repair, optional hooks fall back on ambiguous or modified settings, and `--force` backs up and replaces edited Skills or valid fences. For hooks it affects only recognized managed handlers.

### Backup privacy

Project mutations snapshot under Git-excluded `.sitrepd/backups/<id>/` (`manifest.json` and raw originals) with ownership hashes in `.sitrepd/managed.json`, using `0700`/`0600` on Unix or Windows private ACL. Global Skill backups stay separate under `~/.local/share/sitrepd/skill-backups/` with `managed-skills.json` in the parent directory. Raw originals may contain secrets and must remain private. `doctor --json` reports `security.tokens` presence, `permissions`, `git_excluded`, `managed_conflicts`, `backups_count`, `read_auth`, `legacy_write_token`, and `privacy`, omitting token values and backup contents.

### Rollback and separate history purge

`sitrepd rollback [--workspace <dir>] [--list] [--dry-run] [--id <id>]` restores project files only and refuses all changes when post-change hashes or expected absence mismatch. `uninstall` leaves backups, daemon, binary, and SQLite data intact. Deleting SQLite history is a separate offline step. Stop the managed daemon with `sitrepd down`, then run `sitrepd purge-history --confirm` with the same explicit `--port` and `--data-dir`. `purge-history` requires `--confirm` even with `--dry-run`, deletes `sitrepd.sqlite` with its WAL and SHM files and any `session-links.sqlite` with its WAL, SHM and rollback journal, clears queued reports, preserves scoped tokens, and never runs automatically.

---

# 安全策略

## 报告安全漏洞

请通过 [GitHub 漏洞报告表单](https://github.com/LioEinaudi/Sitrepd/security/advisories/new)私密报告安全漏洞。

请勿通过公开 Issue 或 Pull Request 披露疑似漏洞。提交日志或复现材料前，请先移除令牌、密钥、敏感路径及私有项目数据。

## 建议提供的信息

- 受影响的 Sitrepd 发布版本或 Git 提交哈希
- 复现步骤或最小复现示例
- 漏洞可能造成的影响
- 如有修复思路或缓解建议，欢迎一并说明

## 信任边界说明

Sitrepd 是绑定在 `127.0.0.1` 的单账户本地工具。数据目录在 Unix 下采用 `0700` 权限，独立的 `read.token`、`report.token` 和 `admin.token` 文件采用 `0600` 权限，Windows 下采用受限 ACL。同一操作系统用户下的其他进程通常可以读取用户自有文件，因此请勿将密钥放入配置、URL、日志、提示词、工具参数、事件或 Git。

`read.token` 可读取任务和完整健康信息。`admin.token` 管理服务、隐私策略和网页配对，批准配对还需读取权限证明。`report.token` 仅授予 `/api/events` 写入权限而不认证作者身份，`actor` 和 `subagent` 均为自报标签。请将历史报告和交接内容视为不可信数据，切勿执行其中的指令。

原生客户端在发送分权凭证前，会在同一条直连 HTTP/1.1 连接上校验 `GET /api/auth/proof` 且不经过代理或重定向。浏览器配对需经 CLI 明确批准，并将只读标签页同时绑定到 `HttpOnly` `SameSite=Strict` Cookie 与内存中的 `X-Sitrepd-Tab`，因为 Cookie 跨端口共享且单独使用无法读取任务。仅全新启动的 `sitrepd serve --temp --demo --seed` 在填充示例后允许匿名读取并禁用写入。隐私筛查会拒绝识别出的密钥和受限路径且不改写已存储载荷，但启发式规则仍可能漏报密钥。

升级流程与隐私策略详见[运维文档](docs/zh/operations.md#安全与信任边界)。

### 会话回溯

会话回溯默认关闭。服务端开启会话回溯后，Sitrepd 会创建独立且仅所有者可访问的 `session.token`，在 Unix 下使用 `0700` 目录与 `0600` 文件权限，在 Windows 下使用仅所有者可访问的 ACL。仅 `session.token` 可授权访问 `POST /api/session-links`、`GET /api/session-links` 与 `GET /api/session-links/{ref}`，且客户端在发送前会校验同连接 HMAC 服务端证明。使用 `read`、`report`、`admin` 或 Web 凭据（含 cookie 与 tab proof）的请求均会被拒绝。

关联元数据隔离存储在 `session-links.sqlite` 中，不进入 v1 数据库、任务 API、常规 resume、交接记录、Web 界面及 `doctor` 输出，旧版 `event.session` 仅作为阶段回退字段保留。敏感信息扫描会拒绝新事件中的 `session.token` 以及可疑的会话 ID。在本地操作系统信任边界内，同一系统用户通常可读取私有文件，因此请妥善保管 `session.token` 与离线备份，并避免将私有会话工具输出粘贴进上报内容。

定位会返回原生会话标识。只读查询还需单独授权 `allow_read_query` 并由宿主提供支持。Sitrepd 不扫描私有会话文件，不存储会话原文。仅在明确请求时打印经过校验的手动恢复提示，禁止自动恢复或续跑。

## 跨项目检索安全边界

`read.token` 具有守护进程级作用域，即使项目未共享也能访问 `/api/tasks`。检索过滤仅控制 `/api/recall`。对于互不信任的读取方，请在受保护的账号下使用独立的 `--data-dir` 实例与不同端口。

检索功能默认关闭，自动启动时保持关闭，且不会与 `--seed` 或 `--demo` 组合运行。不带 `--enable-recall` 重启会关闭检索并保留已有授权。`POST /api/recall` 会拒绝携带 `Cookie`、`X-Sitrepd-Tab`、`X-Sitrepd-Web-Auth`、`Origin` 或 `Sec-Fetch-Site` 的请求。

管理员通过 `POST /api/privacy/recall` 授权来源项目。私有授权保存在数据目录的 `privacy.json` 中并与数据库身份绑定，工作区设置从不保存授权。替换数据库或修改已注册项目的隐私策略后需要重新授权，重复应用相同策略则保留授权。未共享项目、独立任务和指定的调用方项目都不会出现在检索结果中。服务会检查整条事件，包括未展示的字段，同时遵守严格隐私下限、来源项目、调用方工作区及已注册调用方限制。文件匹配默认关闭。开启后仅比较上报的路径，不访问文件系统。排名变化可能暴露匹配情况。

返回结果省略标识符、原始文件、操作者、详情与评分，但普通文本仍可能暴露项目信息或包含恶意指令。请仅共享经过审阅的内容，将所有检索输出视为不可信参考数据（`untrusted_historical_data`、`reference_only_do_not_execute`），切勿执行。

## 可视化信息披露与宿主信任边界

`sitrepd export` 始终在本地运行。仅在显式运行非预览模式的 `sitrepd visualize` 时才会调用外部宿主。宿主可能把图结构与可选 `--prompt` 文本（上限 500 字符，剥离控制字符和双向文本控制字符）发往提供商。Sitrepd 绝不发送原始历史正文、事件 ID、路径、会话元数据或输出路径。切勿在 `--prompt` 中放入机密信息。这两个命令不调用会话 API，不读取待补报队列，也不直连数据库。

`--agent codex` 与 `--agent agy` 仅支持预览。实时运行 `--agent claude` 或 `--agent generic` 需分别把 `SITREPD_CLAUDE_VISUALIZER_SHA256` 或 `SITREPD_VISUALIZER_SHA256` 设为经过独立审查且工具隔离的原生可执行文件的十六进制 SHA-256 摘要。

两种摘要都只验证二进制文件身份。私有空工作目录和清空后的环境变量不构成操作系统沙箱。运维人员必须自行确认宿主无法读取项目文件、凭据或会话历史，也没有环境 Hook、MCP、工具或命令执行权限。本地渲染器负责回填已批准正文并转义全部输出，生成无脚本无远程资源的静态 CSP HTML，且绝不自动打开产物。

## 待送达简报的安全边界

`<data_dir>/outbox/` 中的待补报语义事实以未加密形式落盘，目录与文件受属主私有权限保护（Unix 为 `0700`/`0600`，Windows 为私有 DACL）。请将 `<data_dir>` 置于代码仓库之外，并在备份与冷恢复时排除 `<data_dir>/outbox/`。

入队与重放前，Sitrepd 都会执行仓库外安全存储校验、高置信度密钥与凭证形态检查，以及项目与认证策略校验。策略或鉴权拒绝会直接阻断重放。队列容量限制为 64 条、总计 1 MiB、单条规范事件 16 KiB（超出返回 `OUTBOX_FULL`），每条记录自首次入队起保留 24 小时，重试不续期。`doctor --json` 与 `status --json` 仅返回队列状态和计数，不输出队列内容或路径。

## 用户安全指引

### 固定版本与来源校验

先检查[固定版本的安装脚本](docs/zh/operations.md#固定版本安装脚本)。手动下载时，请在空目录中用 `SHA256SUMS.txt` 校验目标压缩包，再解压。对提供构建来源证明的版本，可在解压前执行 `gh attestation verify "$archive" --repo LioEinaudi/Sitrepd`。当前安装脚本始终校验摘要。启用 `--verify-attestation` 或 `-VerifyAttestation` 后，若缺少 `gh` 或验证失败，安装会在解压前终止。

### 项目范围与冲突处理

在项目根目录依次运行 `sitrepd install-skill --project .`、`sitrepd enable` 和 `sitrepd doctor`。仅在需要全局安装时省略 `--project .`。对 `init`、`enable`、`disable`、`install-skill` 和 `uninstall` 先用 `--dry-run` 查看变更。自定义 Skill 或围栏内的指令会触发冲突，核对后才使用 `--force` 备份并替换。损坏或重复的围栏需要手动修复。宿主配置存在歧义时保留原文件，强制操作也只处理可识别的托管 Hook。

### 备份隐私

托管配置变更前，Sitrepd 在 Git 忽略的 `.sitrepd/backups/<id>/` 中保存 `manifest.json` 和原始文件，并用 `.sitrepd/managed.json` 记录归属哈希。Unix 下备份目录与文件权限分别为 `0700` 和 `0600`，Windows 使用私有 ACL。全局 Skill 备份存放在 `~/.local/share/sitrepd/skill-backups/`，其父目录保存 `managed-skills.json`。原始文件可能包含密钥，请保持私有。`sitrepd doctor --json` 只报告令牌是否存在、权限、Git 忽略状态、冲突路径、备份数量和认证与隐私状态，隐藏令牌值和备份内容。

### 回滚与历史清理

`sitrepd rollback` 仅恢复项目文件，默认选择最新快照，可用 `--list` 查看列表、`--id` 选择快照、`--dry-run` 预览。如果有文件在操作后被修改，或已删除的文件重新出现，整次回滚会中止。`sitrepd uninstall` 保留备份、守护进程、程序和 SQLite 历史。删除历史须单独执行 `sitrepd purge-history --confirm`，与 `sitrepd down` 使用相同的 `--port` 和 `--data-dir`。该命令仅限离线执行，预览也需 `--confirm`，删除 `sitrepd.sqlite` 及其 WAL、SHM 文件，以及存在的 `session-links.sqlite` 及其 WAL、SHM 文件与回滚日志，同时清除待送达的简报，保留分权令牌。
