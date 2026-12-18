[English](../operations.md) | 简体中文

# 运维、安全与持久化

本文涵盖托管守护进程管理、SSH 隧道访问、升级与指纹校验、本地安全边界、SQLite WAL 存储、停机冷备恢复以及 MCP 传输重试策略。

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
- **`sitrepd status`** — 显示在线服务信息（含 `version` 与 `build` 构建指纹）、匹配当前服务的工作区绑定和最多 10 个近期任务。发现 `/api/health` 的 `version` 或 `build` 缺失或不匹配时，提示使用相同端口和目录执行 `sitrepd restart`。
- **`sitrepd down`** — 通过 `daemon.json` 和 `/api/health` 核对身份后，只停止对应的托管 Sitrepd 实例。
- **前台运行** — `sitrepd serve` 启动前台服务，`sitrepd replay <文件.ndjson> [--from N] [--to M]` 向已启动的服务回放 NDJSON 事件。

服务仅监听 `127.0.0.1`。`up`、`restart` 和 `start` 加 `--open` 才尝试打开画布。只要设置了 `SSH_TTY`、`SSH_CLIENT` 或 `SSH_CONNECTION`，Sitrepd 就会跳过弹窗并提示端口转发。在 Windows 和 macOS 以外的系统上，如果 `DISPLAY` 和 `WAYLAND_DISPLAY` 都没有值，也会这样处理。请在本地电脑上建立隧道。`begin --open` 同样遵循此限制，标准输出仅返回 JSON，不打印隧道提示。

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host
```

将 `user@host` 改成自己的 SSH 目标，然后在本地浏览器访问 `http://127.0.0.1:4317/`。若更换端口，请同时改本地和远端的端口号，服务会校验 HTTP `Host` 请求头中的端口。只需确保本机可以连接远端 SSH 服务。

## 升级与重启后台服务

v0.3.x 原地复用 v0.2.0 的 `~/.local/share/sitrepd/sitrepd.sqlite`、`write.token` 和工作区 `.sitrepd/current.json`，保持 `PRAGMA user_version = 1`。先用旧版 `sitrepd down` 停服，或在前台服务所在终端按 `Ctrl+C`。做好[停机备份](#停机备份与恢复)后再替换程序。

重新运行一键安装脚本（`install.sh` / `install.ps1`）、执行 `brew upgrade sitrepd` 或手动替换新版压缩包，并将原来通过 Node 启动 MCP 的宿主改为[直接调用原生程序](./hosts.md#准备-mcp-适配器)。托管服务如使用自定义端口或目录，重启和查询时沿用相同的 `--port` 与 `--data-dir`：

```sh
sitrepd restart
sitrepd status
sitrepd install-skill --all
```

在每个已追踪仓库里运行 `sitrepd init` 更新围栏指令，重启宿主会话并刷新浏览器以加载新版适配器和界面。

- **健康检查版本与指纹校验** — `GET /api/health` 返回 `ok`、`pid`、`port`、`data_dir`、`instance`、`started_at`、`version` 与 `build`（编译时根据 Rust 源码、构建输入与 Web 资源生成的 12 位小写 hex SHA-256 指纹，无 Git 依赖，兼容省略任一字段的旧服务）。`sitrepd up` 和 `sitrepd status` 会同时展示版本和指纹，发现任一缺失或不匹配时，提示使用相同端口和目录执行 `sitrepd restart`。

## 安全与信任边界

首次启动创建数据目录、`write.token`（32 个随机字节编码为 64 个十六进制字符）和 `sitrepd.sqlite`（使用 `up` 托管时额外生成 `daemon.json` 与 `daemon.log`）。Unix/Linux 下新目录权限为 `0700`，新凭据为 `0600`（使用已有目录时请保证仅当前用户可访问，Windows 依赖目录 ACL）。CLI 与 MCP 适配器每次写入时从磁盘读取 `write.token` 并通过 `Authorization: Bearer <token>` 发送，切勿将凭据放入配置文件、命令行参数、URL、日志、事件或 Git 仓库。停服后移除 `write.token` 再重启即可轮换凭据。

只读画布采用严格的 `Content-Security-Policy`，仅加载本机资源，简报字段按纯文本渲染。任何能访问本地回环端口的进程都无需令牌即可读取任务简报。持有有效写入令牌也不能验证报告的真实作者或内容准确性。请仅在受信任的单用户机器上运行 Sitrepd，并避免在上报内容中包含密钥、个人数据和敏感路径。

- `Host` 必须有且仅有一个，值为 `127.0.0.1` 或 `localhost` 加服务端口（HTTP 端口为 80 时省略端口）。若有 `Origin`，必须为 `http://` 加上完整的 `Host` 值。非空 `Sec-Fetch-Site` 只接受 `same-origin` 或 `none`。这两个请求头均不得重复。
- 所有 POST 请求都必须带 Bearer 令牌，且不得带 `Origin` 或非空 `Sec-Fetch-Site`。关闭托管服务还须提供与当前实例匹配的 `X-Sitrepd-Instance`。

如发现安全漏洞，请按 [SECURITY.md](../../SECURITY.md) 私密上报。

## SQLite WAL 存储与版本控制

SQLite 运行在 `WAL` 日志模式并启用 `synchronous = FULL`。每次写入都在单个 `BEGIN IMMEDIATE` 事务（1 秒 `busy_timeout`）中依次校验幂等性与版本、追加事件并更新任务快照，提交成功后才返回回执。

**同一数据目录同一时间只允许运行一个前台或托管 HTTP 服务**（通过本机磁盘上的 SQLite 排他锁保证，请勿跨机挂载网络存储共享目录），停机冷备前务必正常关闭服务。历史记录会保留至手动归档；首次打开任务会加载全量历史，适合简明的里程碑汇报。

数据库结构通过 `PRAGMA user_version` 标记，当前维持 `1`（空库自动初始化为 `1`，未知版本拒绝启动）。仍在 `PRAGMA user_version = 1` 内的更新无需手动迁移，按[升级与重启后台服务](#升级与重启后台服务)操作即可。涉及后续跨版本升级或需要更稳妥切换时，先停服并备份数据库文件，用数据副本验证版本、历史和界面后再切换正式服务；若不兼容，使用旧版本程序与升级前备份回退。

## 停机备份与恢复

停止写入，通过 `sitrepd down`（托管模式）或前台 `Ctrl+C` 正常关闭服务并确认进程退出。若曾异常中断，先用原目录启动一次再正常关闭。务必将数据库与可能存在的 `-wal`、`-shm` 伴随文件一并复制，避免在运行中只复制主文件。参见 [SQLite WAL 文件说明](https://www.sqlite.org/wal.html#the_wal_file)。

```sh
# Linux，按实际路径设置 data。备份与恢复都使用新的私有目录（权限 0700）
(
set -eu
umask 077
data="$HOME/.local/share/sitrepd"
test -f "$data/sitrepd.sqlite"
backup=$(mktemp -d "$HOME/sitrepd-backup.XXXXXX")
cp -p "$data"/sitrepd.sqlite* "$backup/"
restored=$(mktemp -d "$HOME/sitrepd-restore.XXXXXX")
cp -p "$backup"/sitrepd.sqlite* "$restored/"
sitrepd serve --data-dir "$restored" --port 4318
)
```

针对恢复目录启动服务会自动生成新的 `write.token`。先在恢复端口核对任务版本、最后一条简报和关联历史，再将宿主适配器或工作区指针指向恢复后的目录与端口。已读游标、界面语言（`sitrepd:lang`）和模块偏好保存在浏览器本地存储中。

## MCP 传输重试策略

遇到无法确认投递的情况（超时、断线或回执丢失）时，`sitrepd mcp` stdio 适配器最多尝试 **3 次**（每次 HTTP 超时 2 秒，退避间隔 150 毫秒与 450 毫秒）。仍无法确认时返回 `DELIVERY_UNCONFIRMED`。服务恢复后请按完全相同的 `event_id` 与载荷重发——服务端在写入事务内优先按 `(task_id, event_id)` 查重，确保原样重试幂等安全。

传输层会立即返回明确的 `4xx` 拒绝。遇到 `VERSION_CONFLICT` 时，`report_update` 会沿用原 `event_id`，刷新版本后最多重试两次。显式传入 `base_version` 时禁用此行为。`report_event` 从不自动换版本。完整错误码见[事件协议 v1](./protocol.md#拒绝与重试)。
