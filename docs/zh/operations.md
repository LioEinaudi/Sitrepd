[English](../operations.md) | 简体中文

# 运维、安全与持久化

本文涵盖托管守护进程管理、SSH 隧道访问、升级与指纹校验、本地安全边界、SQLite WAL 存储、停机冷备恢复以及 MCP 传输重试策略。

## 固定版本安装与免脚本试用

以下命令固定安装 `v0.5.1`。从旧版升级时，请先[停止服务并备份数据](hosts.md#从-v040-升级)，再一起更新 CLI 和守护进程。

### Linux GNU

`x86_64` 和 ARM64 预编译包都要求 **glibc >= 2.39**。Ubuntu 24.04+、Debian 13+ 和 Fedora 40+ 满足这一要求。在服务主机上运行 `LC_ALL=C getconf GNU_LIBC_VERSION` 可检查版本。下方固定到 `v0.5.1` 的 `install.sh` 会在 Linux 上检查 glibc。若版本过低、缺失或无法识别，脚本会在下载发布文件前退出。

在此前的测试中，直接在 glibc 2.35–2.38 上运行 `x86_64` 二进制文件时，即使命令成功，加载器也可能因该文件对 `GLIBC_2.39` 的弱依赖而发出警告。Debian 12（2.36）已复现该现象。低于 2.35 时，缺少必需的符号版本可能导致启动失败。Debian 11（2.31）缺少 `GLIBC_2.32` 至 `GLIBC_2.34`，因此无法加载该文件。2.34 本身未经测试，也不在支持范围内。

如果主机使用旧版 glibc 或 musl 等其他 C 库，请使用兼容本机的工具链[从源码构建](#从源码构建)。

### 固定版本安装脚本

先下载并检查脚本内容，再执行安装。

```sh
curl -fsSLO https://raw.githubusercontent.com/LioEinaudi/Sitrepd/v0.5.1/install.sh
less install.sh
sh install.sh --version v0.5.1
```

```powershell
Invoke-WebRequest -Uri https://raw.githubusercontent.com/LioEinaudi/Sitrepd/v0.5.1/install.ps1 -OutFile install.ps1
Get-Content install.ps1
.\install.ps1 -Version v0.5.1
```

当前仓库中的安装脚本默认安装 `latest`，强制校验 `SHA256SUMS.txt`，并支持 `--verify-attestation` 或 `-VerifyAttestation`。启用该选项后，若 `gh` 不可用或校验失败，脚本会在解压前报错退出。

### 不使用安装脚本

在全新目录手动下载发布包和同目录 `SHA256SUMS.txt`，解压前校验摘要（以 Linux `x86_64` 为例）。

```sh
(
  set -eu
  work=$(mktemp -d)
  cd "$work"
  tag=v0.5.1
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

### 从源码构建

从全新检出的源码构建时，请使用兼容本机的 Node.js 22.19+、npm、稳定版 Rust 和 C 编译器。先生成前端资源，再编译二进制文件。

```sh
npm ci && npm run build:web && cargo build --release --locked --manifest-path rust/Cargo.toml
```

构建产物位于 `rust/target/release/sitrepd`（Windows 为 `sitrepd.exe`）。

## 安全恢复与历史清理

先在仓库执行 `sitrepd install-skill --project .` 和 `sitrepd enable`。需要撤除接入时，先用 `sitrepd uninstall --dry-run` 预览。`sitrepd uninstall` 保留服务与历史，仅在指定 `--global-skills` 时移除全局 Skill。

项目变更会在已被 Git 忽略的 `.sitrepd/backups/<id>/` 下写入快照，包含 `manifest.json` 和原始文件（Unix 为 `0700`/`0600`，Windows 为私有 ACL），归属哈希保存在 `.sitrepd/managed.json`。全局 Skill 备份单独存放在 `~/.local/share/sitrepd/skill-backups/`，其父目录保存 `managed-skills.json`。原始文件可能包含密钥，请保持私有。

使用 `sitrepd rollback [--workspace <dir>] [--list] [--dry-run] [--id <id>]` 可按最新或指定快照恢复项目文件。当文件内容与操作后的哈希不符或已删除的文件重新出现时，回滚会整体拒绝执行。

历史清理仅支持离线执行，且不会自动触发。先停止受管守护进程，再使用相同的 `--port` 与 `--data-dir` 预览并执行清理。

```sh
sitrepd down --port <port> --data-dir <dir>
sitrepd purge-history --confirm --port <port> --data-dir <dir> --dry-run
sitrepd purge-history --confirm --port <port> --data-dir <dir>
```

`purge-history` 即使搭配 `--dry-run` 也必须传入 `--confirm`。命令会删除 `sitrepd.sqlite` 及其 `-wal`、`-shm` 文件，以及存在的 `session-links.sqlite` 及其 `-wal`、`-shm`、`-journal` 文件。命令同时删除待送达的简报，保留分权令牌。

`sitrepd doctor --json` 在 `security` 下列出 `tokens`（仅表示是否存在）、`permissions`、`git_excluded`、`managed_conflicts` 相对路径、`backups_count`、`read_auth`、`legacy_write_token` 与 `privacy` 字段。输出不包含令牌值或备份内容。

## 仓库安全设置检查清单

建议维护者在 GitHub 中配置以下保护。工作流不会自动修改仓库设置。

- 开启 [Immutable Releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)。
- 为 `v*` 建立标签规则集，仅允许受信任的发布者创建标签，并禁止更新和删除标签。
- 为 `main` 分支开启必需 PR 审查与 CI 通过保护。
- 开启 Secret Scanning 与 Push Protection。
- 开启 Dependabot 告警与安全更新。

## CI 与发布作业说明

- 所有 GitHub Actions 均固定到提交 SHA。
- CI 通过 `cargo metadata --locked --offline` 检查当前构建平台的 Rust 外部依赖是否均来自 `crates.io`，不含漏洞公告扫描。
- 推送 `v*` 标签后，工作流会先校验 `SHA256SUMS.txt`，再对发布归档与清单执行隔离的 build provenance attestation，发布前再次校验。
- 发布阶段通过 `gh release create --draft --verify-tag` 分多次 API 请求上传资产，随后执行 `gh release edit --draft=false` 正式发布。

## 托管守护进程与 SSH 隧道

复用端口前，先按 `Ctrl+C` 停止前台演示进程。 使用自定义服务时，每条命令都传入 `--port` 和 `--data-dir`。`status` 可以回退到工作区指针，`up`、`restart` 和 `down` 不会。

`.sitrepd/config.json` 可配置项目默认的 `project`、`port` 和绝对路径 `data_dir`，`begin`、`status` 与 `doctor` 按 CLI 参数、配置、环境变量、绑定文件和默认值的顺序逐项解析端点。排查漏报时，可运行 `sitrepd status` 或 `sitrepd doctor` 检查配置、指针、任务状态、守护进程版本与构建信息、指令文件、已安装的 Hook 配置和建议命令，这两个命令都不会启动服务，也无法证明宿主已授予信任。

仅含旧版 `.sitrepd/current.json` 的工作区仍然可用，不会自动写入配置文件，`sitrepd resume --compact` 保持只读，原有事件协议、`report_event` 和 `get_task` 的显式 `task_id` 约定与 SQLite `user_version` 1 均保持不变。

```sh
sitrepd up --open
sitrepd status
sitrepd down
```

- **`sitrepd up [--port 4317] [--data-dir <路径>] [--stale-seconds 1800] [--open|--no-open]`** — 按需静默启动或复用匹配的本地实例（默认不弹窗）。已有实例可以是前台 `serve`。启动托管服务时才生成 `daemon.json` 与 `daemon.log`。
- **`sitrepd restart [--port 4317] [--data-dir <路径>] [--stale-seconds 1800] [--open|--no-open]`** — 离线时直接启动托管服务。在线时先核验身份，只重启对应的托管服务，不停止前台 `serve` 进程。
- **`sitrepd status`** — 显示在线服务信息（含 `version` 与 `build` 构建指纹）、匹配当前服务的工作区绑定和最多 10 个近期任务。发现 `/api/health/full` 的 `version` 或 `build` 缺失或不匹配时，提示使用相同端口和目录执行 `sitrepd restart`。
- **`sitrepd down`** — 通过 `daemon.json` 和 `/api/health/full` 核对身份后，只停止对应的托管 Sitrepd 实例。
- **前台运行** — `sitrepd serve` 启动前台服务，`sitrepd replay <文件.ndjson> [--from N] [--to M]` 向已启动的服务回放 NDJSON 事件。

服务仅监听 `127.0.0.1`。`up`、`restart` 和 `start` 加 `--open` 才尝试打开画布。只要设置了 `SSH_TTY`、`SSH_CLIENT` 或 `SSH_CONNECTION`，Sitrepd 就会跳过弹窗并提示端口转发。在 Windows 和 macOS 以外的系统上，如果 `DISPLAY` 和 `WAYLAND_DISPLAY` 都没有值，也会这样处理。请在本地电脑上建立隧道。`begin --open` 同样遵循此限制，标准输出仅返回 JSON，不打印隧道提示。

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host
```

将 `user@host` 改成自己的 SSH 目标，然后在本地浏览器访问 `http://127.0.0.1:4317/`。若更换端口，请同时改本地和远端的端口号，服务会校验 HTTP `Host` 请求头中的端口。只需确保本机可以连接远端 SSH 服务。

### 从终端管理服务

打开终端界面不会自动启动服务。端点解析沿用 `doctor` 逻辑，按 `d` 可查看只读的 doctor 与项目配置，按 `r` 刷新当前状态。

当工作区指向的端点与命令行参数、环境变量或默认端点不一致时，终端界面保持只读。如需在终端中管理服务，请显式指定可信的 `--port` 与 `--data-dir`。未经校验的端点会禁用管理操作。按 `s` 可启动离线服务。按 `x` 停止或按大写 `R` 重启仅适用于托管服务，并且需要在核对界面显示的端点后按 `Enter` 确认。

在预览之外按 `o` 会打开本机回环 Web 画布。在已认证的桌面会话中，界面仅展示新生成的浏览器配对码，最长保留 120 秒，且不会自动批准。若同时出现多个配对码，可用方向键切换、仅在与浏览器显示的码一致时按 `Enter` 授予只读权限。预置的匿名演示会话无需配对。在 SSH 环境下，界面会给出端口转发提示，并提示在服务所在主机运行 `sitrepd pair CODE`。

按 `q` 或 `Ctrl+C` 可安全退出终端界面而不停止后台守护进程，按 `Esc` 取消当前操作或返回上一视图。

## 升级与重启后台服务

从 v0.3.x 或 v0.4.0 升级到 v0.5+ 时，先暂停写入并关闭宿主适配器。

- 前台服务按 `Ctrl+C` 退出。受管的 v0.3.x 服务须在替换前用旧版程序执行 `sitrepd down --port <port> --data-dir <dir>`。请将占位符替换为实际端口和目录。
- v0.4.0 也可用旧版停服。新版 `down` 或 `restart` 仅在 PID、端口、目录和启动时间都与私有 `daemon.json` 匹配时，才会使用旧版 `write.token` 关闭受管 v0.4.0 实例。CLI 会等待端口与 SQLite 锁释放。
- 确认进程退出后做好[停机备份](#停机备份与恢复)。SQLite v1 架构未变。原地升级会保留 `write.token`，`sitrepd doctor` 会报告其存在，新服务端不会接受它。

<a name="windows-upgrade"></a>

### Windows 升级

分别检查数据目录和工作区的 `.sitrepd`。所有者须为当前用户或提权时的默认所有者 `Administrators`，DACL 仅可授权当前用户、`SYSTEM` 和 `Administrators`。在 PowerShell 中将 `$dir` 设为待检查目录的完整路径，先查看所有者和访问控制项，尤其留意标有 `(I)` 的继承项。

```powershell
(Get-Acl -LiteralPath $dir).Owner
icacls $dir
```

只有当目录所有者正确、内容可信、凭据未暴露且问题仅为多余的继承权限时，才可对该目录执行以下命令。

```powershell
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls $dir /grant:r "*${sid}:(OI)(CI)F" /inheritance:r
icacls $dir
```

[`icacls`](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/icacls) 为当前用户授予完全控制权，并禁用继承、移除继承项。其他账户的显式授权仍会保留，请复查目录及子项。切勿对整个用户主目录或仓库执行此操作。

#### 冷恢复至全新私有目录

如果原有目录不安全、处于共享位置或包含不受信任的文件，请采用此方案。

1. 在 Git 仓库之外新建一个空的私有目录，并仅将可信的离线备份冷恢复至该目录。
2. 复制 `sitrepd.sqlite` 及对应的 `-wal`、`-shm`、`-journal` 文件（如存在）。如果启用了会话关联，一并复制同一快照中的 `session-links.sqlite` 及其配套文件。
3. 切勿复制令牌、outbox 文件、守护进程元数据或旧 ACL。Sitrepd 会在启动时自动生成新的作用域凭据。
4. 若工作区的 `.sitrepd` 也不可信，请在干净的私有目录中重新配置工作区，切勿复用可疑文件或链接。

### 启动与核验

重新运行固定版本安装脚本（`install.sh` / `install.ps1`）、执行 `brew upgrade sitrepd` 或手动替换新版压缩包，并将原来通过 Node 启动 MCP 的宿主改为[直接调用原生程序](./hosts.md#准备-mcp-适配器)。将占位符换成服务端口和选定的数据目录，所有命令保持一致。

```sh
sitrepd up --port <port> --data-dir <dir>
sitrepd status --port <port> --data-dir <dir>
sitrepd doctor --port <port> --data-dir <dir>
```

核验任务历史，重新应用隐私设置。若移动了数据目录，请在恢复写入前更新宿主配置和工作区绑定。

在每个已追踪仓库里运行 `sitrepd install-skill --project .` 和 `sitrepd init` 更新 Skill 与围栏指令。若原来全局安装了 Skill，只需执行一次 `sitrepd install-skill` 更新全局副本。重启宿主会话并刷新浏览器以加载新版适配器和界面。

从 v0.3.x 或 v0.4.0 升级后，以及每次重启服务或刷新页面后，每个只读标签页都需要重新配对。请在服务所在主机上核对新码，替换所有占位符，在 120 秒内自行运行 `sitrepd pair <CODE> --port <port> --data-dir <dir>`，不要将配对码发给模型。全新启动的 `--temp --demo --seed` 演示无需配对。

- `GET /api/health` 为公开接口，仅返回 `ok`、`version`、`build`、`demo`、`auth_v`（`2`）和 `read_auth`。
- `GET /api/health/full` 需要 `read.token` 或 `admin.token`，额外返回 `pid`、`port`、`data_dir`、`instance`、`started_at`、`privacy_policy` 和隐私元数据。

## 安全与信任边界

Sitrepd 作为单账户本地守护进程运行在 `127.0.0.1`。数据目录在 Unix 下使用 `0700` 权限，各令牌文件独立使用 `0600` 权限，Windows 下应用受限 ACL。同一操作系统用户下的其他进程通常可读取用户自有文件。请勿将密钥写入配置、URL、日志、提示词、工具参数、事件或 Git。

每种操作使用独立凭据。`read.token` 读取 `/api/tasks`、`/api/tasks/{id}` 和 `/api/health/full`。`report.token` 仅可向 `/api/events` 提交事件。`admin.token` 管理关闭服务、Web 配对审批与吊销以及隐私策略更新。客户端会在同一条直连 HTTP/1.1 连接上验证 `GET /api/auth/proof` 后再发送凭证。 批准配对还需要 `read.token` 的证明。

桌面端运行 `sitrepd open`，确认浏览器配对码与终端一致后再按 Enter。SSH 或非交互环境下，先转发相同本地回环端口并打开链接，再在服务主机上于 120 秒内执行 `sitrepd pair <CODE>`。会话最长持续 12 小时或在守护进程重启后失效，刷新页面需重新配对。

复制的命令会带上非默认端口，不会显示主机路径。如果启动时指定了 `--data-dir`，请在服务主机上追加相同的目录参数。在下面的示例中，执行 `up` 后打开服务链接，将 `CODE` 换成浏览器显示的配对码，并在 120 秒内执行 `pair`。

```sh
sitrepd up --port 5400 --data-dir "$HOME/sitrepd-data"
sitrepd pair CODE --port 5400 --data-dir "$HOME/sitrepd-data"
```

浏览器用 `HttpOnly` 会话 Cookie 和仅存于标签页内存的 `X-Sitrepd-Tab` 共同读取数据。各标签页需分别配对。锁定画布会让共享该 Cookie 的所有标签页退出登录。只有全新的 `serve --temp --demo --seed` 在示例加载完成后允许匿名读取，随后拒绝事件写入。单独的 `--demo` 仍需认证。

- `Host` 必须有且仅有一个，值为 `127.0.0.1` 或 `localhost` 加服务端口（HTTP 端口为 80 时省略端口）。若有 `Origin`，必须为 `http://` 加上完整的 `Host` 值。非空 `Sec-Fetch-Site` 只接受 `same-origin` 或 `none`。这两个请求头均不得重复。
- 写入事件、管理服务或策略时，服务拒绝带 `Origin` 或 `Sec-Fetch-Site` 的请求。浏览器仅可通过同源 JSON 请求开始、轮询或注销配对。

如发现安全漏洞，请按 [SECURITY.md](../../SECURITY.md) 私密上报。

### 隐私策略

`serve`、`up` 和 `restart` 支持 `--privacy`。通过 `--privacy minimal|standard|strict`（默认 `standard`）或 `SITREPD_PRIVACY` 设置持久化在 `privacy.json` 中的服务端下限。使用 `sitrepd enable --project <name> --privacy <level>` 保存项目策略，守护进程离线时可在恢复在线后运行 `sitrepd privacy apply` 同步。

- `minimal` 检查所有字符串中的高置信度凭据和密钥，命中时返回 `400 SECRET_DETECTED`。规则可能漏报，请在提交前自行检查。
- `standard` 还会拒绝 `files` 中的敏感文件（如 `.env`、`*.key`）、绝对路径、主目录和越界路径，返回 `400 PRIVACY_BLOCKED`。
- `strict` 还会检查正文中的系统路径，允许 `/help/account/reset` 等网页路由。

在 `.sitrepd/config.json` 的 `privacy` 对象中设置 `policy`，可选 `allow_files`、`allow_detail`、`detail_max`、`evidence_max` 和 `retention_days`。编辑后运行 `sitrepd privacy apply`。项目由任务首次 `start` 确定。服务端、已登记项目和可选 `X-Sitrepd-Privacy` 请求头中最严格的规则生效。任一规则禁用字段即禁用，长度上限按 UTF-16 码元取最小值。`retention_days` 仅供 `doctor` 展示，不删除历史。服务拒绝违规事件，不改写原文。策略收紧后，原样重试已提交事件仍返回 `duplicate: true`。

## 跨项目检索运维指南

### 守护进程读取作用域与隔离

`read.token` 具有守护进程级作用域，即使项目未共享也能访问 `/api/tasks`。检索过滤仅控制 `/api/recall`。对于互不信任的读取方，请在受保护的账号下运行独立的 `--data-dir` 实例并使用不同端口。

### 授权、撤销与重启

检索默认关闭，自动启动时保持关闭。停止状态使用 `sitrepd up --enable-recall`，运行中的托管守护进程使用 `sitrepd restart --enable-recall`，前台模式使用 `sitrepd serve --enable-recall`。不要将 `--enable-recall` 与 `--seed` 或 `--demo` 组合使用。不带 `--enable-recall` 重启会关闭检索并保留现有授权。

私有授权保存在数据目录的 `privacy.json` 中，并与数据库身份绑定。工作区设置从不保存授权。替换数据库或修改已注册项目的隐私策略后需要重新授权，重复应用相同策略则会保留授权。未共享项目、独立任务和指定的调用方项目都不会出现在检索结果中。服务会检查整条事件，包括未展示的字段，同时遵守严格隐私下限、来源项目限制、调用方工作区限制及已注册调用方限制。

使用 `sitrepd privacy recall grant --project "Payments"` 授权已审阅的来源项目。使用 `sitrepd privacy recall revoke --project "<name>"` 或 `sitrepd privacy recall revoke-all` 撤销授权，检索关闭时同样生效。管理非默认服务时请显式传入 `--port` 和 `--data-dir`。

请仅共享经过审阅的内容。尽管元数据已被省略，普通文本仍可能暴露项目信息或包含恶意指令，请将输出视为不可信参考数据，切勿执行。

### 使用 Doctor 状态排查故障

执行 `sitrepd doctor --recall-only`（可附加 `--json`）查看 `state`、`server_enabled`、`sources_configured` 和 `mcp_env_opt_in`。其中 `mcp_env_opt_in` 仅描述当前本地环境。

- `off` 表示守护进程启动时未传入 `--enable-recall`。
- `unconfigured` 表示守护进程已启用检索，但尚未授权任何符合条件的来源项目。
- `available` 表示检索已启用且至少存在一个有效授权。
- `unavailable` 表示当前无法提供检索，例如无法访问服务或核实其状态。
- `unsupported` 表示目标守护进程不支持检索状态检查。

## 导出与可视化运维

### 输出保护与安全发布

`--out` 要求已存在的普通父目录，且扩展名与 `--format` 一致。Sitrepd 拒绝符号链接、联接点、硬链接、设备文件、路径穿越，以及受保护的数据目录、Git 目录或托管配置路径。

内容先写入私有暂存文件，再次校验目标身份后原子发布。目标已存在时返回 `EXPORT_OUTPUT_CONFLICT`。请更换路径，或仅在目标为普通单链接文件时传入 `--force`。

### 超时与取消

`sitrepd visualize` 支持 `--timeout` 1 到 600 秒（默认 180 秒）。按 `Ctrl+C` 可取消运行。触发超时或输出上限（stdout 1 MiB 或 stderr 64 KiB）时，系统会终止受控进程树，保持已有目标文件不变，并隐藏 stderr。

### 错误码与恢复方式

- `AMBIGUOUS_STAGE` 表示存在精确重名阶段。改用 `--segment` 或 `--nodes` 精确指定。
- `EXPORT_TOO_LARGE` 表示超出节点数或体积上限且不会截断。缩小选择范围或保持 `--no-context`。
- `EXPORT_PRIVACY_BLOCKED` 表示内容触及守护进程、原项目或本地隐私底线。移除受限节点或核对适用的隐私策略。
- `EXPORT_OUTPUT_CONFLICT` 表示目标路径已存在。更换新路径，或对普通单链接文件加上 `--force`。
- `AGENT_UNAVAILABLE` 与 `AGENT_ISOLATION_UNSUPPORTED` 表示宿主缺失、仅支持预览或未通过[对应宿主的摘要校验](./hosts.md#外部布局规划器)。改用 `--preview`，或在确认隔离后锁定已批准的可执行文件。
- `AGENT_INVALID_RESPONSE` 表示 stdout 不是单个合法的 `sitrepd.view.v1` 对象或未精确覆盖全部序号。检查预览 stdin 与原生程序的协议实现。
- `AGENT_TIMEOUT` 与 `AGENT_OUTPUT_LIMIT` 表示超出 `--timeout` 或输出上限。缩小图谱范围，或将 `--timeout` 调高至最多 600 秒。

## 会话回溯

会话回溯默认关闭。工作区的 `.sitrepd/config.json` 可包含 `"session_trace": {"enabled": false, "allow_read_query": false}`。运行 `sitrepd enable --session-trace` 开启定位。加 `--allow-session-query` 可单独授权只读查询。用 `--dry-run` 预览。`--no-allow-session-query` 仅撤销查询，`--no-session-trace` 同时关闭两项。`sitrepd disable` 停止追踪并保留历史。

服务端在 `serve`、`up` 或 `restart` 时接受 `--session-trace` 或 `SITREPD_SESSION_TRACE=1`。只读查询还需 `--allow-session-query` 或 `SITREPD_ALLOW_SESSION_QUERY=1`。`start` 和 `begin` 新启动的托管服务会沿用工作区授权。没有工作区设置时可单独在服务端启用。CLI 和 MCP 遵守当前工作区的显式限制。要在整个服务上撤销授权，请清除相应环境变量，用所需参数重新启动托管服务或重新运行前台 `serve`。

`sitrepd doctor --json` 的 `session_trace.state` 和 `session_trace.server` 分别显示本地与服务端状态。`security.tokens.session` 显示独立凭据 `session.token` 是否存在，`security.permissions` 列出凭据和会话库文件的权限检查结果。诊断不显示令牌值或会话 ID。

关联元数据独立存于 `session-links.sqlite`（首次有效关联时创建，WAL 模式，`synchronous=FULL`，版本 1）。引用为 `sref_` 加 32 位小写十六进制字符。查询会重新核对 `task_id`、`event_id`、`seq`、`received_at` 和 `subagent`。遇到 `SESSION_EVENT_MISMATCH` 时，请从同一离线快照恢复两个数据库及其附属文件。

## SQLite WAL 存储与版本控制

SQLite 运行在 `WAL` 日志模式并启用 `synchronous = FULL`。每次写入都在单个 `BEGIN IMMEDIATE` 事务（1 秒 `busy_timeout`）中依次校验幂等性与版本、追加事件并更新任务快照，提交成功后才返回回执。

**同一数据目录同一时间只允许运行一个前台或托管 HTTP 服务**（通过本机磁盘上的 SQLite 排他锁保证，请勿跨机挂载网络存储共享目录），停机冷备前务必正常关闭服务。历史记录会保留至手动归档；首次打开任务会加载全量历史，适合简明的里程碑汇报。

数据库结构通过 `PRAGMA user_version` 标记，当前维持 `1`（空库自动初始化为 `1`，未知版本拒绝启动）。仍在 `PRAGMA user_version = 1` 内的更新无需手动迁移，按[升级与重启后台服务](#升级与重启后台服务)操作即可。涉及后续跨版本升级或需要更稳妥切换时，先停服并备份数据库文件，用数据副本验证版本、历史和界面后再切换正式服务；若不兼容，使用旧版本程序与升级前备份回退。

## 停机备份与恢复

停止写入，通过 `sitrepd down`（托管模式）或前台 `Ctrl+C` 正常关闭服务并确认进程退出。若曾异常中断，先用原目录启动一次再正常关闭。务必将数据库与可能存在的 `-wal`、`-shm` 伴随文件一并复制，避免在运行中只复制主文件。参见 [SQLite WAL 文件说明](https://www.sqlite.org/wal.html#the_wal_file)。

若启用会话回溯，请在同一停机窗口备份两库及附属文件，备份目录仅限所有者访问。

```sh
# Linux，按实际路径设置 data。备份与恢复都使用新的私有目录（权限 0700）
(
set -eu
umask 077
data="$HOME/.local/share/sitrepd"
test -f "$data/sitrepd.sqlite"
backup=$(mktemp -d "$HOME/sitrepd-backup.XXXXXX")
cp -p "$data"/sitrepd.sqlite* "$backup/"
if test -f "$data/session-links.sqlite"; then
  cp -p "$data"/session-links.sqlite* "$backup/"
fi
restored=$(mktemp -d "$HOME/sitrepd-restore.XXXXXX")
cp -p "$backup"/sitrepd.sqlite* "$restored/"
if test -f "$backup/session-links.sqlite"; then
  cp -p "$backup"/session-links.sqlite* "$restored/"
fi
sitrepd serve --data-dir "$restored" --port 4318
)
```

针对恢复目录启动服务会自动生成新的分权凭据。先在恢复端口核对任务版本、最后一条简报和关联历史，再将宿主适配器或工作区指针指向恢复后的目录与端口。已读游标、界面语言（`sitrepd:lang`）和模块偏好保存在浏览器本地存储中。

## 任务切换重试与恢复

CLI 和 MCP 调用方须在首次请求前记录源任务、数据库 ID、版本和请求 ID。客户端在原服务上最多发送三次相同请求，始终保留 `base_version`。切换任务不会自动启动服务，也不会写入离线队列。若首次写入已经成功，即使服务重启或后续任务已有进展，重放相同请求体仍会返回原始回执。跨轮次的会话关联重试须复用同一宿主与原生会话。

项目名称区分大小写，切换和历史检索都使用原始拼写。创建任务前可用 `sitrepd enable --project <Name>` 设置项目名。

客户端校验 `same_dir(endpoint.data_dir, server_dir)`、`sitrepd.sqlite` 身份、`expected_database_id` 与完整健康接口 `database_id`。服务离线或端口被其他目录占用返回 `503 SERVICE_UNAVAILABLE`，同目录换库或 HTTP 数据库校验错误返回 `409 DATABASE_CHANGED`。

源任务记为 `A`，后继任务记为 `B`，其他任务记为 `C`。绑定模式首次提交时，指针必须指向源任务 `A`（缺失返回 `409 MISSING_BINDING`，未提交 `B` 或无关 `C` 返回 `409 BINDING_CHANGED`）。仅当证明 `A` 已通过派生事件在 `base_version+1` 结束时，才允许在 `B`、`C` 或无指针下重放。收到双回执后， `A` 切至 `B` 或保持 `B`（`bound` 为 `true`），`C` 或无指针保持不动（`DUPLICATE_NOT_REBOUND`），指针写入失败则返回 `BINDING_NOT_SYNCED`、双回执、八项坐标和 `sitrepd use <B>`。

绑定切换持有 `WorkspaceLock`，先校验指针端点（端口或目录漂移返回 `409 ENDPOINT_MISMATCH`），在 `Queue::lock` 前查询 `GET /api/tasks/{A}?after_seq={base_version}`，并在 `POST` 前释放客户端的队列锁，继续持有工作区锁。确认已提交时跳过队列检查。服务复用 `server_dir` 中的 `startup.guard`，缺失时在启动阶段创建。尚未创建待发队列时，首次提交对该文件加共享锁并复查队列，首个写入者须持排他锁创建队列目录。若已有队列，服务端使用非阻塞的 `File::try_lock_shared` 锁定 `<server_dir>/outbox/guard`，直至 `tx.commit()` 完成。记录含重复键时阻止新写入。服务端无法检查原始 HTTP 调用方在 `server_dir` 之外维护的队列。

首次投递没有有效回执时，即使后续请求被拒，也可能已经提交。收到 `DELIVERY_UNCONFIRMED` 时，先依据错误载荷中的八项坐标（`request_id`、`previous_task_id`、`task_id`、`base_version`、`expected_database_id`、`finish_event_id`、`start_event_id`、`session_claim`）与服务端历史核对结果，再决定是否重试。

- `PENDING_DELIVERY` 表示队列正忙、存在待发项或已损坏，先检查历史并运行 `sitrepd flush` 再重试。
- `REQUEST_ID_CONFLICT` 表示相同 `request_id` 携带了不同的请求体，切勿在修改参数后复用该 ID。
- 收到 `SESSION_LINK_NOT_SYNCED` 时，在原宿主和原生会话中原样重试切换，可跨轮次。

## 待补报队列存储、维护与传输恢复

待补报的语义事实以未加密形式保存在属主私有的 `<data_dir>/outbox/` 目录中，Unix 使用 `0700`/`0600` 权限，Windows 使用私有 DACL。`<data_dir>` 必须位于代码仓库之外。入队和重放前，客户端会核对目录安全性、项目设置和已认证服务的隐私策略，并拒绝疑似密钥或凭证。

队列上限为 64 条、总计 1 MiB、单条规范事件 16 KiB，超出时返回 `OUTBOX_FULL` 拒绝新增。每条记录自首次入队起保留 24 小时，重试不延长有效期。过期记录仅在维护操作时清理，只读检查（`doctor`、`status`）不会改动队列。

备份与冷恢复时应排除 `<data_dir>/outbox/`。离线清理可先运行 `sitrepd purge-history --confirm --dry-run` 预览队列清理范围，再运行 `sitrepd purge-history --confirm` 一并删除历史记录与待补报队列。

每条事件最多发送三次完全相同的请求，单次超时 3 秒，退避间隔依次为 150 ms 与 450 ms。若返回 `DELIVERY_UNCONFIRMED`，应在原工作区与原端点执行 `sitrepd flush` 按序核对，并在核对历史记录后再决定是否重试。

传输层会立即返回明确的 `4xx` 拒绝。遇到 `VERSION_CONFLICT` 时，`report_update` 会沿用原 `event_id`，刷新版本后最多重试两次。显式传入 `base_version` 时禁用此行为。`report_event` 从不自动换版本。完整错误码见[事件协议 v1](./protocol.md#拒绝与重试)。
