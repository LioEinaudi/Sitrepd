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

## User security guidance

### Pinned release verification

Download and inspect pinned installer scripts or release archives alongside `SHA256SUMS.txt` before execution or extraction. Verify manual downloads in a fresh directory with `sha256sum --check --ignore-missing --strict SHA256SUMS.txt`. Current repository installers require checksum verification and support `--verify-attestation` or `-VerifyAttestation`, failing before extraction if `gh` is unavailable or verification fails. For attested releases only, manual downloads can also be checked with `gh attestation verify "$archive" --repo LioEinaudi/Sitrepd`.

### Project-first scope and conflict handling

Start with `sitrepd install-skill --project .`, `sitrepd enable`, and `sitrepd doctor` to keep Skills and hooks scoped to the project root. Omitting `--project` from `install-skill` selects the home directory. Preview edits with `--dry-run` on `init`, `enable`, `disable`, `install-skill`, and `uninstall`. Modified Skills or custom fenced instructions trigger conflicts, broken or duplicate fences require manual repair, optional hooks fall back on ambiguous or modified settings, and `--force` backs up and replaces edited Skills or valid fences. For hooks it affects only recognized managed handlers.

### Backup privacy

Project mutations snapshot under Git-excluded `.sitrepd/backups/<id>/` (`manifest.json` and raw originals) with ownership hashes in `.sitrepd/managed.json`, using `0700`/`0600` on Unix or Windows private ACL. Global Skill backups stay separate under `~/.local/share/sitrepd/skill-backups/` with `managed-skills.json` in the parent directory. Raw originals may contain secrets and must remain private. `doctor --json` reports `security.tokens` presence, `permissions`, `git_excluded`, `managed_conflicts`, `backups_count`, `read_auth`, `legacy_write_token`, and `privacy`, omitting token values and backup contents.

### Rollback and separate history purge

`sitrepd rollback [--workspace <dir>] [--list] [--dry-run] [--id <id>]` restores project files only and refuses all changes when post-change hashes or expected absence mismatch. `uninstall` leaves backups, daemon, binary, and SQLite data intact. Deleting SQLite history is a separate offline step. Stop the managed daemon with `sitrepd down`, then run `sitrepd purge-history --confirm` with the same explicit `--port` and `--data-dir`. `purge-history` requires `--confirm` even with `--dry-run`, deletes only `sitrepd.sqlite`, `sitrepd.sqlite-wal`, and `sitrepd.sqlite-shm`, preserves scoped tokens, and never runs automatically.
