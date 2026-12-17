[English](../hosts.md) | 简体中文

# 在 Claude Code 和 Codex 中接入 Sitrepd

在同一台开发机上，用同一个系统账户运行 Sitrepd 和宿主 CLI。主 Agent 与子 Agent 都可以通过 CLI 或 stdio MCP 适配器主动上报。两种方式都将简报发送到 `127.0.0.1` 上的同一个 HTTP 服务，由该服务用 `write.token` 验证写入请求并独占 SQLite 写入。内嵌的 Web 画布只读。能从本机访问服务的用户都能读取简报，请勿在简报中包含密钥等敏感信息。

## 构建与按需启停

Linux 和 macOS 使用原生可执行文件 `sitrepd`，Windows 使用 `sitrepd.exe`。一个文件包含 Rust 服务、CLI、MCP 适配器、Web 画布、演示数据和 Skill。直接运行无需安装 Node.js、npm 或 Rust 工具链。在 Git 仓库中绑定工作区时需要 Git，以核对本地指针是否已被忽略。

- **跨仓库使用**　将可执行文件所在目录加入宿主的 `PATH`，项目指令和交接简报生成的命令就可以在各仓库直接运行。否则，将命令开头的 `sitrepd` 换成绝对路径，例如 `/opt/bin/sitrepd status`，在 PowerShell 中可用 `& 'C:\Tools\sitrepd.exe' status`。项目命令在需要追踪的仓库中执行。
- **从源码构建**　准备 Rust 稳定版、原生 C 编译器、Node.js 22.19+ 和 npm，在 Sitrepd 源码仓库依次运行 `npm ci`、`npm run build`。构建流程会编译 TypeScript 画布并将其嵌入 `rust/target/release/sitrepd`（Windows 加 `.exe`）。安装方式见 [README](./README.md)。

| 目标 | 命令 | 行为 |
|---|---|---|
| 启动或复用服务 | `sitrepd up` | 复用匹配的在线服务，离线时启动托管守护进程。 |
| 开工建单 | `sitrepd start "<目标>" --next "<第一步>"` | 按需启动服务并绑定新任务。加 `--no-bind` 可保留原工作区绑定。 |
| 查看状态 | `sitrepd status` | 显示端口、数据目录和在线状态。在线时还可查看工作区绑定与近期任务。 |
| 前台运行 | `sitrepd serve` | 占用当前终端，在该终端按 `Ctrl+C` 停止。 |
| 重启或停止托管服务 | `sitrepd restart` 或 `sitrepd down` | 核验托管实例身份后才会停止服务。两条命令都不会停止前台服务。离线时 `restart` 直接启动服务。 |

### 从 v0.2.0 升级

保留原数据目录、`sitrepd.sqlite`（数据库版本 1）、`write.token` 和各项目的 `.sitrepd/current.json`。原生服务可以原地沿用这些数据。同一时间只让一个服务打开该数据库。若使用了自定义端口或目录，每条管理命令都应带上原来的 `--port` 和绝对路径 `--data-dir`。

1. 安装新版本。如果系统锁定正在使用的可执行文件，先用 `sitrepd down` 停止托管服务并关闭宿主启动的适配器进程，再替换文件。
2. 用新版本执行 `sitrepd restart`，切换原有托管守护进程。若原服务由 `serve` 在前台运行，先手动停止，再用新版本执行 `sitrepd serve` 或 `sitrepd up`。
3. 用 `sitrepd status` 核对结果。`up` 和 `status` 都会显示 `/api/health` 返回的版本 `version` 和构建指纹 `build`。原生版本在编译时嵌入 SHA-256 指纹，取前 12 位小写十六进制字符。任一值缺失或与 CLI 不匹配时会提示重启。
4. 按下文更新 MCP 启动命令，执行 `sitrepd install-skill --all`，并在各个已追踪的仓库中用 `sitrepd init` 刷新已有围栏指令。然后重开宿主会话，刷新已打开的画布。

### 桌面和 SSH 访问

`up`、`restart` 与 `start` 默认不打开浏览器。在桌面环境可加 `--open`。检测到 SSH 会话或 Linux 无桌面环境时，Sitrepd 会打印端口转发命令。请在**本地电脑**上执行，并将 `user@host` 换成开发机的登录地址。

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host
```

保持隧道连接，打开[本地画布](http://127.0.0.1:4317/)。若使用自定义端口，请同时替换隧道两端和浏览器地址中的端口，以通过 HTTP `Host` 校验。

## 准备 MCP 适配器

在**需要汇报的项目**中合并 [Claude Code 示例](../../examples/claude/.mcp.json)或 [Codex 示例](../../examples/codex/.codex/config.toml)，保留原有配置项。服务键名为 `sitrepd`，将 `command` 设为 `sitrepd`，将 `args` 设为 `["mcp"]`。如果宿主的 `PATH` 和终端不同，`command` 可直接填写可执行文件的绝对路径，例如 `/opt/bin/sitrepd` 或 `C:/Tools/sitrepd.exe`。每个参数都应独立填写。

宿主负责启动 `sitrepd mcp` 并保持 stdio 连接。省略 `mcp` 会启动前台 HTTP 服务。适配器默认使用端口 `4317` 和目录 `~/.local/share/sitrepd`，每次写入时从服务目录读取 `write.token`。不要把凭据放进配置文件、提示词或工具参数。

**MCP 按需启动服务默认关闭。** 如需让 `report_event` 在服务离线时启动托管守护进程，可将 `args` 设为 `["mcp", "--auto-start"]`，也可将环境变量 `SITREPD_AUTO_START` 设为 `"1"`。首次上报尚无凭据时同样适用。工具发现和 `get_task` 都不会启动服务。若偏好手动管理，请省略这两个选项并自行执行 `sitrepd up`。

### 自定义端口与数据目录

端口和数据目录必须与服务一致。连接通过 `--temp` 启动的前台服务时，使用启动时打印的目录。端口和目录均用字符串，路径填绝对路径，不依赖宿主展开 `~`。可以在 `mcp` 后面用独立参数传入 `--port`、`--data-dir`，也可以设置环境变量，命令行参数优先。下面两个示例在自定义端口与目录下启用了写入时按需启动。

**Claude Code**　在 `.mcp.json` 中保留其他服务，更新 `mcpServers.sitrepd`。

```json
{
  "mcpServers": {
    "sitrepd": {
      "type": "stdio",
      "command": "sitrepd",
      "args": ["mcp"],
      "env": {
        "SITREPD_PORT": "4517",
        "SITREPD_DATA_DIR": "/srv/sitrepd/data",
        "SITREPD_AUTO_START": "1"
      }
    }
  }
}
```

**Codex CLI**　更新 `.codex/config.toml` 中的 `sitrepd` 配置，已有同名表时直接修改原表。

```toml
[mcp_servers.sitrepd]
command = "sitrepd"
args = ["mcp"]

[mcp_servers.sitrepd.env]
SITREPD_PORT = "4517"
SITREPD_DATA_DIR = "/srv/sitrepd/data"
SITREPD_AUTO_START = "1"
```

### 安装或同步 `agent-report` Skill

可执行文件内嵌了 `agent-report` Skill。可以在任意目录执行以下命令，为两个宿主同步全局 `SKILL.md`。

```sh
sitrepd install-skill --all
```

- **宿主筛选** — 默认使用 `--all` 同时同步 Claude Code 与 Codex。传入 `--claude` 只同步 Claude Code，传入 `--codex` 只同步 Codex。
- **全局路径（默认）** — 分别写入 `~/.claude/skills/agent-report/SKILL.md`（Claude Code）与 `~/.agents/skills/agent-report/SKILL.md`（Codex）。
- **项目级目录** — 传入 `--project <目录>` 可改为写入指定目录下的 `.claude/skills/agent-report/SKILL.md` 与 `.agents/skills/agent-report/SKILL.md`。注意 `install-skill --project <目录>` 指定的是写入目录，不同于 `sitrepd start --project <项目名>` 所指定的逻辑项目名。
- **安全更新** — 命令按目标显示 `installed`、`updated` 或 `up-to-date`。`install-skill` 仅安装或更新同名 `SKILL.md` 文件，不改动其他 Skill、宿主配置或项目指令（`AGENTS.md` / `CLAUDE.md`），也不会启动追踪。

| 宿主 | 项目根目录下的配置文件 | 全局 [Skill](../../skills/agent-report/SKILL.md) 路径（`install-skill`） | 在交互会话开头输入 |
|---|---|---|---|
| Claude Code | [`.mcp.json`](../../examples/claude/.mcp.json) | `~/.claude/skills/agent-report/SKILL.md` | `/agent-report` |
| Codex CLI | [`.codex/config.toml`](../../examples/codex/.codex/config.toml) | `~/.agents/skills/agent-report/SKILL.md` | `$agent-report` |

> [`skills/agent-report/SKILL.md`](../../skills/agent-report/SKILL.md) 和 [`examples/project-instructions.md`](../../examples/project-instructions.md) 都要求 Agent 使用当前会话语言简明汇报。自行调整时请保留命令、工具名和字段名的原始拼写。

## 验证项目配置

从目标项目根目录打开新会话。在启用任何项目配置前先检查文件、启动命令与路径。工具的正常使用仍受宿主审批和组织策略控制。

- **Claude Code** — 在交互会话中审阅工作区和项目 MCP 服务的信任提示。用 `/mcp` 或终端的 `claude mcp get sitrepd` 检查项目来源与连接状态。看到 `Pending approval` 时回到交互会话处理。项目文件格式和 Skill 位置见 [Claude Code MCP](https://code.claude.com/docs/en/mcp#project-scope) 与 [Claude Code Skills](https://code.claude.com/docs/en/skills)。
- **Codex CLI** — 只对受信任的项目加载项目级配置。用 `codex mcp get sitrepd` 检查 `stdio`、路径与启用状态，在会话中用 `/mcp` 查看服务，用 `/skills` 检查 Skill。项目配置和调用方式见 [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) 与 [Codex Skills](https://learn.chatgpt.com/docs/build-skills)。

两个宿主都应能发现 `report_event` 和 `get_task`。发现工具只能说明宿主能启动适配器。要验证持久化，请向隔离服务提交一条测试事件并用 `get_task` 读回。若写入时出现 `DELIVERY_UNCONFIRMED` 或“未送达”，在相同端口和数据目录下用 `sitrepd status` 核对服务状态，检查自动启动选项和客户端对数据目录的读取权限。首次写入可能已经成功，恢复连接后请用**相同的任务 ID、事件 ID 和内容**重试。排查时不要打印 `write.token`。

## 持续防断报追踪与跨 Agent 接力

> [!NOTE]
> 执行 `sitrepd init` 会向当前目标项目的 `AGENTS.md` 和 `CLAUDE.md` 写入或原地更新带围栏的简短追踪指令，围栏标记为 `<!-- sitrepd:begin -->` 与 `<!-- sitrepd:end -->`。围栏仅触发追踪、按 `sitrepd resume --compact` 给出的单一命令继续或续单，并限定仅在用户明确结案或换大阶段时执行 `finish`。已有围栏须重新运行 `sitrepd init` 更新。可先用 `sitrepd init --dry-run` 预览目标路径和内容而不写盘，用 `--agents` 或 `--claude` 单选其中一个文件，或从 [examples/project-instructions.md](../../examples/project-instructions.md) 手动复制。

由于 `SKILL.md` 按需加载，多轮迭代或切换宿主时容易漏报。Codex 和 Claude Code 会自动读取各自的项目指令文件（`AGENTS.md` 和 `CLAUDE.md`），让支持的 Agent 在新会话开始时先检查 `.sitrepd/current.json`，配合工作区指针持续上报。此方式仍依赖 Agent 遵循规则，无日志扫描、钩子、自动执行或无条件保证。若工作区无指针且用户未明确要求，不得自行启动追踪。

### 初始化项目指令（`sitrepd init`）

```sh
sitrepd init [--workspace <目录>] [--agents] [--claude] [--dry-run]
```

- **目录定位** — 从 `--workspace <目录>` 或当前目录向上寻找最近的 Git 根目录。无 Git 仓库时使用所选目录。
- **围栏原地更新** — 默认同时创建、追加或原地更新 `AGENTS.md` 和 `CLAUDE.md` 中 `<!-- sitrepd:begin -->` 到 `<!-- sitrepd:end -->` 围栏内的追踪指令。已有围栏须重新运行 `sitrepd init` 以更新为精简后的 compact 入口规则。命令跳过已最新内容并保留文件其余规则。`--agents` / `--claude` 可单选，`--dry-run` 仅输出路径和内容不写盘。
- **文件归属与边界** — `AGENTS.md` 和 `CLAUDE.md` 属于项目文件，是否提交由用户自行决定。`init` 不会创建 `.sitrepd/current.json` 指针或开始追踪，`install-skill` 仅安装 Skill。

### 跨 Agent 接力、续单与随时停报

- **上报通道与目标解析** — 主 Agent 和子 Agent 都可以用 CLI（`sitrepd` 或该可执行文件的绝对路径）或 MCP 汇报。后续 CLI 上报 ID 依次按显式 `--task`、进程 `SITREPD_TASK`（选中的环境值无效即报错）和匹配服务的工作区指针解析。显式传 `--task` 或设 `SITREPD_TASK` 固定任务时，绝不从指针继承 `port`、`data_dir`、`actor` 或阶段，未固定的续报保持原工作区绑定。多会话并行上报建议用 `--task=<id>` 或为每个会话单独设置 `SITREPD_TASK=<id>`（`SITREPD_TASK` 仅用于 CLI，不作用于 MCP）。
- **服务选择、阶段同步与重试** — `up`、`restart`、`down`、`start`、`mcp`、`replay`、固定目标的后续上报和固定目标的 `resume`/`brief` 均不从 `.sitrepd/current.json` 选择服务。自定义服务需传 `--port` / `--data-dir` 或设置 `SITREPD_PORT` / `SITREPD_DATA_DIR`，命令行优先于环境变量，再到系统默认。主干显式切换 `--subtopic` 仅当服务端口、数据目录和任务 ID 全都匹配时才同步指针，后续省略 `--subtopic` 优先服务端阶段。显式传 `--event-id` 重试非 `start` 事件时，未提供 `actor`、阶段或基准版本会沿用原事件值，显式改动仍报 `409 EVENT_ID_CONFLICT`。
- **建单与续单（`start`）** — `start` 支持可选 `--project <项目名>` 和 `--parent-task <父任务ID>`，始终忽略 `SITREPD_TASK`，仅显式传 `--task` 时采用指定 ID，否则总是新建任务 ID，绝不从指针复用任务 ID。旧 `SITREPD_TASK` 即使无效也不阻止 `start`，因此续单不需要先执行 `unset`。若该环境变量与新任务 ID 不同，`start` 会输出提醒，后续上报与 `resume` 仍须更新它或显式传 `--task` 或位置 ID。选定服务后，若同服务指针存在且未显式传 `--project`，`start` 会沿用指针中的 `project`，但 `--parent-task` 绝不沿用。`parent_task` 必须指向已存在的前置任务，双方都指定项目时须同项目，否则返回 HTTP `409` `INVALID_PARENT_TASK`（区别于任务内指向事件节点的 `--parent`），未指定项目归入**独立任务**。
- **指针绑定与并行任务（`start` / `use`）** — `start` 和 `use` 从当前目录或 `--workspace` 向上寻找最近的 Git 根目录，将 `.sitrepd/current.json`（含已设置的 `project`）写在根目录下。仓库外直接写在所选目录下。在 Git 仓库内，若本地 `.git/info/exclude` 尚无 `/.sitrepd/` 规则，会补上该规则并用 Git 验证忽略状态。写入进程对 `.sitrepd/current.json.guard` 加系统级独占锁，直到完成指针更新与清理。保护文件会一直保留。仅持锁进程可以在原持有者退出或锁文件超过 15 秒时回收 `current.json.lock`。启动并行任务建议 `start --no-bind` 配合新 `--task` 保留主绑定，正常 `start` 改绑另一 `running`/`waiting` 任务时会提示原 ID。`sitrepd use <task_id>` 也会在指针中记住绑定任务的 `project`。
- **只读同步（`sitrepd resume --compact` / `sitrepd resume --full` / `get_task`）** — `sitrepd resume --compact`（等价于 `sitrepd brief --compact`）是推荐的多轮交接只读入口，绝不建单。定位顺序依次为显式位置 ID、`SITREPD_TASK` 和同服务指针，无目标时自动选择唯一活跃（`running`/`waiting`）任务或列出候选。普通 `sitrepd resume` 兼容原阶段简报，较早里程碑详情只展示前 240 字加省略号，超过 30 条事件时在 JSON 中用 `notice` 字段提示。执行 `sitrepd resume --full` 可回看所有已采纳阶段明细和全部 `dropped` 失败路径且不截短旧详情，它不是完整 raw 历史。`--recent N` 取值 1–20（默认 5），单用隐含 `--compact`，两者均与 `--full` 互斥。`get_task` 保持原始字段（`project`、`parent_task`、`version`、`status`、`stage_count`、`problem_counts`、`open_problems`、`pending_ask`、`next`、可选 `subagent_states` 与 `events`）且不管理工作区指针，核查原始事件或排查 `INVALID_PARENT_ID` 仍须使用 `get_task`。
- **compact 唯一命令、参数与 `--prompt`** — `sitrepd resume --compact` 对单任务只输出唯一命令块，运行中给 `progress`，待答时给 `answer --ref`（仅收到真实答复后执行），绑定的任务已结案时用 `follow_up_hint.command` 给出 `start --parent-task`（仅有实质新工作时执行），显式查询已结案任务只给只读 `sitrepd resume --full`。写命令固定服务端口和数据目录，续报固定 `--task`，有显式 `--workspace` 也保留。包含 shell 特殊字符的路径和项目名会生成 `-b64` 编码选项，原样保留。复制的写命令用 `--prompt` 从标准输入分三行读取自己的 `actor`、真实内容（进展、答复或新目标）与下一步，空白或不完整不提交。脚本或 Agent 也可去掉 `--prompt`，显式提供文本、`--actor` 与 `--next`，并原样保留 CLI 给出的其他参数。仅非 compact 模式的接力、续单与 `untrack` 模板会自动补齐非默认 `--port` / `--data-dir` 与显式异地 `--workspace`，并在路径不安全或含特殊字符时使用占位符（原值保留在 JSON 中）。
- **compact `--json` 字段** — `--compact --json` 含 `mode=compact`、`stage_summary`（每阶段一行，统计进展、闭环与最近结论）、`recent`（默认取全局最近 5 条已采纳 `progress`/`decision`/`resolve`/`finish` 里程碑，含 `actor`、完整 `detail`、`evidence`、`files`）、`omitted_adopted` 和 `omitted_dropped`。compact 失败路线只保留最新 8 条（`detail` 限 160 字），未解、待答（详情各限 300 字）、主干 `next` 保留。JSON 同时包含 `active_subagents`（仍活跃的分支，排除已标 `adopted`/`dropped` 的分支及未写 `outcome` 的子代理 `resolve`）、`handoff_command`、`ended` 与 `follow_up_hint`（仅隐式选中工作区绑定的终态任务时返回 `parent_task`、`project` 或 `null`、`command` 与 `untrack_command`，其余情况为 `null`）。
- **共享同一 `running` 任务** — Codex、Claude Code 及其他支持 CLI/MCP 的 Agent 共享同一本地服务与工作区绑定，各自用 `--actor codex` 或 `--actor claude-code` 续报同一 `running` 任务（MCP 在 `report_event` 中传 `actor`）。
- **子代理汇报边界** — 携带 `--subagent` 必须显式指定 `--task` 或 `SITREPD_TASK`，禁止根据共享指针推断 ID。子代理仅允许 `progress`、`problem`、`decision`、`resolve`。给 `ask`、`answer`、`finish` 加 `subagent` 在 HTTP / CLI / MCP 均返回 `403 SUBAGENT_FORBIDDEN`，状态与版本不变（这是按声明字段约束，不是身份认证）。仅主 Agent 管理待答或结案，分支先上报进展由主 Agent 汇总。主干 `actor`、`next`、`subtopic` 不受子代理影响，分支仍推进版本、`last_event`/`updated_at` 与问题状态（不能带未解决问题 `done`）。子代理 `resolve` 没写 `outcome` 时默认已采纳，不会在活跃分支中重复出现。
- **`waiting` 状态规则** — 仅在确需用户决定时提交 `ask`。任务处于 `waiting` 时，须在**原宿主会话**等待真实答复后再提交 `answer --ref <id>`，不准虚构答复或直接提交 `progress`。
- **保持 `running` 与结案时机** — 迭代中单次回复、阶段交付或提交仅上报 `progress`，附 `--detail` 验证结果和 `--next`，保持任务 `running`（不要每轮开新任务）。只在用户明确确认结案、验收收尾或明确开启下个独立大阶段时才提交 `finish`（`done` 需 `--evidence`）。
- **随时停报（`sitrepd untrack`）** — `sitrepd untrack [--workspace <目录>] [--port <端口>] [--data-dir <目录>]` 支持以端口和数据目录核对绑定，依旧仅移除已校验的 `.sitrepd/current.json` 指针，不删除项目规则、服务数据或历史，也不结束任务。后续普通对话停止自动上报。

### 推荐分阶段命令流程

请按阶段分开执行。若把第 4 步与前几步一起复制执行，会立即取消刚建立的工作区绑定。

1. **一次性准备**（安装 Skill 并写入或更新项目围栏指令）

```sh
sitrepd install-skill --all
sitrepd init --dry-run
sitrepd init
```

2. **开启任务追踪**（按需拉起本地服务并写入 `.sitrepd/current.json`）

```sh
sitrepd start "将认证令牌迁移为短时效 JWT" --project "认证服务" --next "梳理刷新令牌流程" --open
```

3. **读取接力简报并跨 Agent 续报同一 `running` 任务**

```sh
# 切换会话或 Agent 后先读取压缩简报（需回看全部已采纳阶段明细与失败路径时改用 sitrepd resume --full）
sitrepd resume --compact

# Codex 与 Claude Code 续报同一个 running 任务
sitrepd progress "完成刷新令牌链路梳理" --actor "codex" --detail "14 项认证集成测试验证轮换逻辑通过" --next "实现短时效签发"
sitrepd progress "完成 15 分钟短时效 JWT 签发" --actor "claude-code" --detail "认证套件 28/28 项测试通过" --next "等待用户验收"
```

下面这条续单命令仅在绑定任务已结束（`done`、`failed` 或 `cancelled`）且有实质新工作时单独执行。请将 `"<previous_task_id>"` 替换为实际的上一任务 ID，切勿与上面的 `running` 命令整块复制运行，避免误建新任务。`start` 始终忽略 `SITREPD_TASK` 并直接新建任务，不需要先执行 `unset`。若当前会话设置了该环境变量，后续上报与 `resume` 仍须更新它或显式传 `--task` 或位置 ID。

```sh
# 仅限绑定任务已终态（done/failed/cancelled）时关联续单
sitrepd start "新增令牌吊销接口" --project "认证服务" --parent-task "<previous_task_id>" --actor "claude-code" --next "设计吊销存储表结构"
```

4. **随时停止自动上报**（仅移除 `.sitrepd/current.json`，不结束任务）

```sh
sitrepd untrack
```

## 隔离排障演练

无需模型的固定回放可直接执行 `sitrepd serve --temp --demo --seed --lang zh --port 4418`，然后打开[演示画布](http://127.0.0.1:4418/)。中文项目**帮助中心迁移**包含 `demo/fusion.ndjson` 的 15 条和 `demo/project-zh.ndjson` 的 9 条简报。改用 `--lang en` 可回放英文项目 **Help Center Migration**（`demo/project-en.ndjson` 中的 24 条简报）。每次运行使用新的临时库，打开根地址默认进入 L1 项目任务树。界面语言可以用右上角 `EN` / `中` 独立切换。

下面的自主排障练习需要真实模型会话，使用独立的工作区、数据目录和端口。如 `4318` 已被占用，请在后续所有步骤中换用同一个空闲端口。先在 POSIX shell 中创建临时目录并建单，保留这个终端用于演练结束后停服。

```sh
drill=$(mktemp -d) || exit 1
mkdir "$drill/ws"
printf '%s\n' "$drill"
sitrepd start \
  "用严格 JSON 解析导入名单，目标只导入小李一人" \
  --task roster-drill \
  --next "用本地严格 JSON 解析器测试 [\"小李\",]" \
  --subtopic "导入名单" \
  --workspace "$drill/ws" \
  --data-dir "$drill/data" \
  --port 4318 \
  --open
```

在 Claude Code 中，将以下提示词里的 `<DRILL_DIR>` 替换为上面打印的实际路径。若宿主需要绝对路径，请将命令中的 `sitrepd` 换成同一可执行文件的完整路径。Codex CLI 请将开头的 `/agent-report` 换成 `$agent-report`。这是独立的一次性练习，因此提示词明确授权 Agent 在验证后结案。

```text
/agent-report 继续执行已在独立工作区 <DRILL_DIR>/ws 启动的 Sitrepd 练习任务（数据目录 <DRILL_DIR>/data，端口 4318），请用原生 CLI 命令 sitrepd，所有命令都显式带 --workspace "<DRILL_DIR>/ws" --data-dir "<DRILL_DIR>/data" --port 4318，每次写入另加 --task roster-drill。不要改项目文件，也不要改原仓库的 .sitrepd/current.json 绑定。先对该独立工作区执行 sitrepd resume roster-drill --compact，再用本地严格 JSON 解析器测试字符串 ["小李",]，目标是只导入“小李”一人。若解析失败，将阶段切换为“修复格式”（--subtopic "修复格式"），先在尾逗号后补 null，检查结果能否满足目标，再尝试去掉尾逗号并复测。分别汇报两个方案、各自的结果和最终依据，完成后提交 finish。
```

打开 [`http://127.0.0.1:4318/?task=roster-drill`](http://127.0.0.1:4318/?task=roster-drill) 在 L2 任务执行画布核对阶段框（阶段标题只显示名称和时间，SVG 虚线按节点紧致包边）和两条方案。练习任务未指定项目，在按项目展开和折叠的抽屉中归入**独立任务**（点项目标题进入 L1 项目任务树，点任务行直接进 L2 画布）。在 L1 点击项目卡片可进入画布，点眼睛按钮或右键可预览摘要。在 L2 点左上角项目面包屑返回 L1，`Esc` 优先关闭浮窗，再按一次适配全图，再按一次返回项目树。页面也支持 `?project=<name>`、`?project=<name>&task=<id>` 与旧 `?task=<id>`（同时传入时任务优先）。两个方案都应指向同一问题，各自的结果用 `parent_id` 指向对应方案。补 `null` 后数组多出一项，应标为 `dropped` 并在该处结束。去掉尾逗号后若复测符合目标，应提交 `resolve`，以 `ref` 关闭原问题。点击修复节点在 L3 节点详情核对复测依据及可选的 `detail`、`files`，确认只有成功路径合流至完成节点。

演练结束后，在原 shell 中使用同一变量关闭该独立端口的托管服务，之后按需自行保留或清理该唯一临时路径。

```sh
sitrepd down --data-dir "$drill/data" --port 4318
```

若只想暂停某项目的自动上报，请在该项目执行 `sitrepd untrack`。如需移除宿主接入，删除本次加入的 MCP 条目、已安装的 Skill（全局或项目目录）、`<!-- sitrepd:begin -->` 到 `<!-- sitrepd:end -->` 间的围栏指令及工作区指针，然后重开会话。服务数据保留在本机目录。

## 开发自测范围

下表记录初版 stdio 适配器与当时两份示例配置的接入情况。这次历史验证未覆盖 v0.3.0 原生启动命令、后续新增的语义 CLI、托管启停或可选的 MCP `--auto-start`。当前自动化测试范围见[开发自测记录](./verification.md)。

当时的示例已对照以上宿主文档核对。测试在 Windows 本机使用隔离项目和临时配置，指定了适配器绝对路径、端口和数据目录，未修改用户全局配置。

| 检查 | 观察 |
|---|---|
| 真实 MCP SDK 客户端分别按两份示例启动适配器 | 初始化和两工具发现成功，模拟首报回执 `seq=1, duplicate=false`，读取 `running`、版本 1 |
| Claude Code 2.1.348 | `claude plugin validate .claude/skills` 通过。`claude mcp get sitrepd` 识别项目配置。使用仅本次生效的测试设置启用该服务后显示 `Connected`，未通过 Claude 会话调用工具 |
| Codex CLI 0.178.0 | `codex mcp get sitrepd` 识别项目 stdio 配置。[app-server](https://learn.chatgpt.com/docs/app-server) 的 `skills/list` 识别到仓库级 Skill。临时线程已发现并调用两工具，成功写入并读回版本 1，未发起模型回合 |

Linux 宿主实机运行、两种宿主中由模型主动遵循 Skill 和真人问答的完整流程均未验证。
