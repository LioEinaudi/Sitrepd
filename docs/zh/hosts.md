[English](../hosts.md) | 简体中文

# 在 Claude Code 和 Codex 中接入 Sitrepd

在开发机（如 Linux 开发主机）上运行 Sitrepd，并在同一台机器、同一个本地用户下启动宿主 CLI。主 Agent 和子 Agent 既可以使用 Sitrepd CLI，也可以使用 stdio MCP 适配器。所有客户端都统一通过本机 HTTP 接口和 `write.token` 向唯一的本地 Sitrepd 服务提交简报，由该服务写库。浏览器以只读画布展示任务，远程访问见 [README](./README.md)。

## 构建与按需启停

按 [README](./README.md) 在 Node.js 22.19+ 环境下执行 `npm ci` 和 `npm run build`，确保生成 `dist/src/cli.js` 和 `dist/src/mcp.js`。未全局安装或在其他仓库运行 CLI 时，使用绝对路径 `node /path/to/sitrepd/dist/src/cli.js`（例如 `node /opt/sitrepd/dist/src/cli.js`）。日常可用 `sitrepd up` 按需静默启动或复用本地服务，或在开工时直接执行 `sitrepd start <目标> --next <第一步>` 自动拉起服务并绑定任务。用 `sitrepd restart` 在离线时直接启动或在线重启核验后的托管服务（不停止前台 `serve`），用 `sitrepd status` 查看在线信息与工作区任务，用 `sitrepd down` 核对身份后停止托管实例。`/api/health` 在 `version` 外新增 `build`（启动时对核心编译产物和包元数据计算的 12 位小写十六进制 SHA-256 指纹，无 Git 依赖）。`up` 与 `status` 同时展示版本和指纹并兼容旧服务，任一项缺失或不匹配时会提示使用相同端口和数据目录执行 `sitrepd restart`。

`up`、`restart` 与 `start` 默认不弹窗，显式加 `--open` 才尝试在桌面环境打开画布。在 SSH 或无桌面环境中始终不弹窗，并始终打印端口转发命令 `ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host`。

## 准备 MCP 适配器

默认采用下面的 Node 配置。使用[可选的 Rust 适配器](../rust-migration.md#build-and-run)时，将 `command` 设为 `sitrepd-rust` 的绝对路径，以 `mcp` 作为首个参数，按需加入 `--auto-start`，并让 `--port` 和 `--data-dir` 与守护进程一致。数据目录使用绝对路径。同时运行 Node 与 Rust 后端时，分别为两者设置独立的 `--port` 和 `--data-dir`。Rust 构建指纹在编译时嵌入。

下面的路径假定本应用安装在 `/opt/sitrepd`，请改成你机器上的绝对路径。若宿主找不到 `node`，把 `command` 改成 Node 可执行文件的绝对路径。

在**需要汇报的那个项目**中合并配置，目标文件存在时保留原有条目。示例只配置一个名为 `sitrepd` 的服务，使用端口 `4317` 和默认数据目录 `~/.local/share/sitrepd`。适配器从该目录自行读取写入凭据，不要把凭据放进配置、提示词或工具参数里。

### 安装或同步 `agent-report` Skill

推荐使用 `sitrepd install-skill`（未全局安装时运行 `node /opt/sitrepd/dist/src/cli.js install-skill`）同步两个宿主的全局 `agent-report` `SKILL.md`。

```sh
sitrepd install-skill
```

- **宿主筛选** — 默认使用 `--all` 同时同步 Claude Code 与 Codex。传入 `--claude` 只同步 Claude Code，传入 `--codex` 只同步 Codex。
- **全局路径（默认）** — 分别写入 `~/.claude/skills/agent-report/SKILL.md`（Claude Code）与 `~/.agents/skills/agent-report/SKILL.md`（Codex）。
- **项目级目录** — 传入 `--project <目录>` 可改为写入指定目录下的 `.claude/skills/agent-report/SKILL.md` 与 `.agents/skills/agent-report/SKILL.md`。注意 `install-skill --project <目录>` 指定的是写入目录，不同于 `sitrepd start --project <项目名>` 所指定的逻辑项目名。
- **安全更新** — 命令按目标显示 `installed`、`updated` 或 `up-to-date`。`install-skill` 仅安装或更新同名 `SKILL.md` 文件，不改动其他 Skill、宿主配置或项目指令（`AGENTS.md` / `CLAUDE.md`），也不会启动追踪。

| 宿主 | 项目根目录下的配置文件 | 全局 [Skill](../../skills/agent-report/SKILL.md) 路径（`install-skill`） | 在交互会话开头输入 |
|---|---|---|---|
| Claude Code | [`.mcp.json`](../../examples/claude/.mcp.json) | `~/.claude/skills/agent-report/SKILL.md` | `/agent-report` |
| Codex CLI | [`.codex/config.toml`](../../examples/codex/.codex/config.toml) | `~/.agents/skills/agent-report/SKILL.md` | `$agent-report` |

使用自定义目录或 `--temp` 时，将服务启动时显示的**绝对目录**填入适配器环境，并同步端口。两个值都用字符串，不依赖宿主展开 `~`。

MCP 自动拉起服务**默认关闭**。如果希望仅在 `report_event` 遇到连接拒绝时按需自举本地服务，使用 `node /opt/sitrepd/dist/src/cli.js mcp`（或 `sitrepd mcp`）时可传 `--auto-start`。直接启动示例配置中的 `dist/src/mcp.js` 入口时，则应在环境变量中设置 `SITREPD_AUTO_START` 为 `"1"`。

Claude Code 在 `mcpServers.sitrepd` 中更新 `env` 的值。

```json
{
  "SITREPD_PORT": "4517",
  "SITREPD_DATA_DIR": "/srv/sitrepd/data",
  "SITREPD_AUTO_START": "1"
}
```

Codex CLI 在 `[mcp_servers.sitrepd.env]` 下设置对应项。

```toml
SITREPD_PORT = "4517"
SITREPD_DATA_DIR = "/srv/sitrepd/data"
SITREPD_AUTO_START = "1"
```

如果偏好手动管理服务启停，省略 `SITREPD_AUTO_START` 即可。

## 验证项目配置

从目标项目根目录打开新会话。在启用任何项目配置前先检查文件、启动命令与路径。工具的正常使用仍受宿主审批和组织策略控制。

- **Claude Code** — 在交互会话中审阅工作区和项目 MCP 服务的信任提示。用 `/mcp` 或终端的 `claude mcp get sitrepd` 检查项目来源与连接状态。看到 `Pending approval` 时回到交互会话处理。项目文件格式和 Skill 位置见 [Claude Code MCP](https://code.claude.com/docs/en/mcp#project-scope) 与 [Claude Code Skills](https://code.claude.com/docs/en/skills)。
- **Codex CLI** — 只对受信任的项目加载项目级配置。用 `codex mcp get sitrepd` 检查 `stdio`、路径与启用状态，在会话中用 `/mcp` 查看服务，用 `/skills` 检查 Skill。项目配置和调用方式见 [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) 与 [Codex Skills](https://learn.chatgpt.com/docs/build-skills)。

应能发现 `report_event` 和 `get_task`。发现工具只说明宿主能加载适配器，要检查服务端读写还需要实际提交并读回。若显示“未送达”，检查本地服务是否在线（或是否为 `dist/src/mcp.js` 设了 `SITREPD_AUTO_START=1` / 为 `dist/src/cli.js mcp` 传了 `--auto-start`）、路径和端口是否匹配、客户端能否访问数据目录。排查时不要打印令牌。

## 持续防断报追踪与跨 Agent 接力

> [!NOTE]
> 执行 `sitrepd init` 会向当前目标项目的 `AGENTS.md` 和 `CLAUDE.md` 写入或原地更新带围栏的简短追踪指令，围栏标记为 `<!-- sitrepd:begin -->` 与 `<!-- sitrepd:end -->`。围栏仅触发追踪、按 `sitrepd resume --compact` 给出的单一命令继续或续单，并限定仅在用户明确结案或换大阶段时执行 `finish`。已有围栏须重新运行 `sitrepd init` 更新。可先用 `sitrepd init --dry-run` 预览目标路径和内容而不写盘，用 `--agents` 或 `--claude` 单选其中一个文件，或从 [examples/project-instructions.md](../../examples/project-instructions.md) 手动复制。

由于 `SKILL.md` 按需加载，多轮迭代或切换宿主时容易漏报。Codex 和 Claude Code 会自动读取各自的项目指令文件（`AGENTS.md` 和 `CLAUDE.md`），让支持的 Agent 在新会话开始时先检查 `.sitrepd/current.json`，配合工作区指针持续上报。此方式仍依赖 Agent 遵循规则，无日志扫描、钩子、自动执行或无条件保证。若工作区无指针且用户未明确要求，不得自行启动追踪。

### 初始化项目指令（`sitrepd init`）

```sh
sitrepd init [--workspace <目录>] [--agents] [--claude] [--dry-run]
```

- **目录定位** — 从 `--workspace <目录>` 或当前目录向上寻找最近的 Git 根；无 Git 仓库时使用所选目录。
- **围栏原地更新** — 默认同时创建、追加或原地更新 `AGENTS.md` 和 `CLAUDE.md` 中 `<!-- sitrepd:begin -->` 到 `<!-- sitrepd:end -->` 围栏内的追踪指令。已有围栏须重新运行 `sitrepd init` 以更新为精简后的 compact 入口规则。命令跳过已最新内容并保留文件其余规则。`--agents` / `--claude` 可单选，`--dry-run` 仅输出路径和内容不写盘。
- **文件归属与边界** — `AGENTS.md` 和 `CLAUDE.md` 属于项目文件，是否提交由用户自行决定。`init` 不会创建 `.sitrepd/current.json` 指针或开始追踪，`install-skill` 仅安装 Skill。

### 跨 Agent 接力、续单与随时停报

- **上报通道与目标解析** — 主 Agent 和子 Agent 都可以用 CLI（`sitrepd` 或绝对路径 `node /path/to/sitrepd/dist/src/cli.js`）或 MCP 汇报。后续 CLI 上报 ID 依次按显式 `--task`、进程 `SITREPD_TASK`（选中的环境值无效即报错）和匹配服务的工作区指针解析。显式传 `--task` 或设 `SITREPD_TASK` 固定任务时，绝不从指针继承 `port`、`data_dir`、`actor` 或阶段，未固定的续报保持原工作区绑定。多会话并行上报建议用 `--task=<id>` 或为每个会话单独设置 `SITREPD_TASK=<id>`（`SITREPD_TASK` 仅用于 CLI，不作用于 MCP）。
- **服务选择、阶段同步与重试** — `up`、`restart`、`down`、`start`、`mcp`、`replay`、固定目标的后续上报和固定目标的 `resume`/`brief` 均不从 `.sitrepd/current.json` 选择服务。自定义服务需传 `--port` / `--data-dir` 或设置 `SITREPD_PORT` / `SITREPD_DATA_DIR`，命令行优先于环境变量，再到系统默认。主干显式切换 `--subtopic` 仅当服务端口、数据目录和任务 ID 全都匹配时才同步指针，后续省略 `--subtopic` 优先服务端阶段。显式传 `--event-id` 重试非 `start` 事件时，未提供 `actor`、阶段或基准版本会沿用原事件值，显式改动仍报 `409 EVENT_ID_CONFLICT`。
- **建单与续单（`start`）** — `start` 支持可选 `--project <项目名>` 和 `--parent-task <父任务ID>`，始终忽略 `SITREPD_TASK`，仅显式传 `--task` 时采用指定 ID，否则总是新建任务 ID，绝不从指针复用任务 ID。旧 `SITREPD_TASK` 即使无效也不阻止 `start`，因此续单不需要先执行 `unset`。若该环境变量与新任务 ID 不同，`start` 会输出提醒，后续上报与 `resume` 仍须更新它或显式传 `--task` 或位置 ID。选定服务后，若同服务指针存在且未显式传 `--project`，`start` 会沿用指针中的 `project`，但 `--parent-task` 绝不沿用。`parent_task` 必须指向已存在的前置任务，双方都指定项目时须同项目，否则返回 HTTP `409` `INVALID_PARENT_TASK`（区别于任务内指向事件节点的 `--parent`），未指定项目归入**独立任务**。
- **指针绑定与并行任务（`start` / `use`）** — `start` 会在仓库根或 `--workspace` 下写入 `.sitrepd/current.json`（同时记录 `project`），并在 Git 仓库内向本地 `.git/info/exclude` 追加 `/.sitrepd/`（需 `git` 可用验证已忽略）。工作区指针锁在持有者退出或锁文件超过 15 秒时会自动回收。启动并行任务建议 `start --no-bind` 配合新 `--task` 保留主绑定，正常 `start` 改绑另一 `running`/`waiting` 任务时会提示原 ID。`sitrepd use <task_id>` 也会在指针中记住绑定任务的 `project`。
- **只读同步（`sitrepd resume --compact` / `sitrepd resume --full` / `get_task`）** — `sitrepd resume --compact`（别名 `brief`）是推荐的多轮交接只读入口，绝不建单。定位顺序依次为显式位置 ID、`SITREPD_TASK` 和同服务指针，无目标时自动选择唯一活跃（`running`/`waiting`）任务或列出候选。普通 `sitrepd resume` 兼容原阶段简报，较早里程碑详情只展示前 240 字加省略号，超过 30 条事件时在 JSON 中用 `notice` 字段提示。执行 `sitrepd resume --full` 可回看所有已采纳阶段明细和全部 `dropped` 失败路径且不截短旧详情，它不是完整 raw 历史。`--recent N` 取值 1–20（默认 5），单用隐含 `--compact`，两者均与 `--full` 互斥。`get_task` 保持原始字段（`project`、`parent_task`、`version`、`status`、`stage_count`、`problem_counts`、`open_problems`、`pending_ask`、`next`、可选 `subagent_states` 与 `events`）且不管理工作区指针，核查原始事件或排查 `INVALID_PARENT_ID` 仍须使用 `get_task`。
- **compact 唯一命令、参数与 `--prompt`** — `sitrepd resume --compact` 对单任务只输出唯一命令块，运行中给 `progress`，待答时在收到真实答复后给 `answer --ref`，绑定终态且有实质新工作时按 `follow_up_hint.command` 给 `start --parent-task`，显式查询已结案任务只给只读 `sitrepd resume --full`。写命令固定服务端口和数据目录，续报固定 `--task`，有显式 `--workspace` 也保留。包含 shell 特殊字符的路径和项目名会生成 `-b64` 编码选项，原样保留。复制的写命令用 `--prompt` 从标准输入分三行读取自己的 `actor`、真实内容（进展、答复或新目标）与下一步，空白或不完整不提交。脚本或 Agent 也可去掉 `--prompt`，显式提供文本、`--actor` 与 `--next`，并原样保留 CLI 给出的其他参数。仅非 compact 模式的接力、续单与 `untrack` 模板会自动补齐非默认 `--port` / `--data-dir` 与显式异地 `--workspace`，并在路径不安全或含特殊字符时使用占位符（原值保留在 JSON 中）。
- **compact `--json` 字段** — `--compact --json` 含 `mode=compact`、`stage_summary`（每阶段一行，统计进展、闭环与最近结论）、`recent`（全局最近 5 条已采纳 `progress`/`decision`/`resolve`/`finish` 里程碑，含 `actor`、完整 `detail`、`evidence`、`files`）、`omitted_adopted` 和 `omitted_dropped`。compact 失败路线只保留最新 8 条（`detail` 限 160 字），未解、待答（详情各限 300 字）、`active_subagents` 与主干 `next` 保留。JSON 同时包含 `active_subagents`（仍活跃的分支，排除已标 `adopted`/`dropped` 的分支及未写 `outcome` 的子代理 `resolve`）、`handoff_command`、`ended` 与 `follow_up_hint`（仅隐式选中工作区绑定的终态任务时返回 `parent_task`、`project` 或 `null`、`command` 与 `untrack_command`，其余情况为 `null`）。
- **共享同一 `running` 任务** — Codex、Claude Code 及其他支持 CLI/MCP 的 Agent 共享同一本地服务与工作区绑定，各自用 `--actor codex` 或 `--actor claude-code` 续报同一 `running` 任务（MCP 在 `report_event` 中传 `actor`）。
- **子代理汇报边界** — 携带 `--subagent` 必须显式指定 `--task` 或 `SITREPD_TASK`，禁止根据共享指针推断 ID。子代理仅允许 `progress`、`problem`、`decision`、`resolve`。给 `ask`、`answer`、`finish` 加 `subagent` 在 HTTP / CLI / MCP 均返回 `403 SUBAGENT_FORBIDDEN`，状态与版本不变（这是按声明字段约束，不是身份认证）。仅主 Agent 管理待答或结案，分支先上报进展由主 Agent 汇总。主干 `actor`、`next`、`subtopic` 不受子代理影响，分支仍推进版本、`last_event`/`updated_at` 与问题状态（不能带未解决问题 `done`）。子代理 `resolve` 没写 `outcome` 时默认已采纳，不会在活跃分支中重复出现。
- **`waiting` 状态规则** — 仅在确需用户决定时提交 `ask`。任务处于 `waiting` 时，须在**原宿主会话**等待真实答复后再提交 `answer --ref <id>`，不准虚构答复或直接提交 `progress`。
- **保持 `running` 与结案时机** — 迭代中单次回复、阶段交付或提交仅上报 `progress`，附 `--detail` 验证结果和 `--next`，保持任务 `running`（不要每轮开新任务）。只在用户明确确认结案、验收收尾或明确开启下个独立大阶段时才提交 `finish`（`done` 需 `--evidence`）。
- **随时停报（`sitrepd untrack`）** — `sitrepd untrack [--workspace <目录>] [--port <端口>] [--data-dir <目录>]` 支持以端口和数据目录核对绑定，依旧仅移除已校验的 `.sitrepd/current.json` 指针，不删除项目规则、服务数据或历史，也不结束任务。后续普通对话停止自动上报。

### 推荐分阶段命令流程

请按阶段分开执行（不要将第 4 步与前几步一起复制执行，以免刚绑定就关闭追踪）：

1. **一次性准备**（安装 Skill 并写入或更新项目围栏指令）：

```sh
sitrepd install-skill
sitrepd init --dry-run
sitrepd init
```

2. **开启任务追踪**（按需拉起本地服务并写入 `.sitrepd/current.json`）：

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

4. **随时停止自动上报**（仅移除 `.sitrepd/current.json`，不结束任务）：

```sh
sitrepd untrack
```

## 隔离排障演练

下面的自主排障练习需要真实模型会话，使用独立的演练工作区、数据目录和端口，不改动原仓库的 `.sitrepd/current.json` 绑定与正式数据。无需模型的固定回放可运行 `npm run demo`（中文项目**帮助中心迁移**，加载 `demo/fusion.ndjson` 15 条 + `demo/project-zh.ndjson` 9 条）或 `npm run demo:en`（英文项目 **Help Center Migration**，加载 `demo/project-en.ndjson` 24 条，等价 `sitrepd serve --temp --demo --seed --lang en`），各自使用新临时库，打开根地址默认进入该项目 L1 项目任务树，界面语言默认跟随浏览器或已保存设置并可用右上角 `EN` / `中` 独立切换（见 [README](./README.md)）。

先在 POSIX sh 中创建唯一临时目录及其 `ws` 工作区子目录，输出实际临时路径，再把数据放到其 `data` 子目录并建单开工（请把 `/opt/sitrepd` 换成你的本机路径）。

```sh
drill=$(mktemp -d) || exit 1
mkdir "$drill/ws"
printf '%s\n' "$drill"
node /opt/sitrepd/dist/src/cli.js start \
  "用严格 JSON 解析导入名单，目标只导入小李一人" \
  --next "用本地严格 JSON 解析器测试 [\"小李\",]" \
  --subtopic "导入名单" \
  --workspace "$drill/ws" \
  --data-dir "$drill/data" \
  --port 4318 \
  --open
```

随后在 Claude Code 中把下面提示词里的 `<DRILL_DIR>` 替换为上面打印出的唯一临时路径，不要假设另一个会话有相同的环境变量，并输入下列整行（若安装路径不同请同步替换 `/opt/sitrepd`）。Codex CLI 请将开头的 `/agent-report` 换成 `$agent-report`。由于这是一次独立的单次演练，提示词明确要求在验证后结案。

```text
/agent-report 继续执行已在独立工作区 <DRILL_DIR>/ws 启动的 Sitrepd 练习任务（数据目录 <DRILL_DIR>/data，端口 4318），每条汇报命令都通过 node /opt/sitrepd/dist/src/cli.js 并显式带 --workspace "<DRILL_DIR>/ws" --data-dir "<DRILL_DIR>/data" --port 4318。不要改项目文件，也不要改原仓库的 .sitrepd/current.json 绑定。先对该独立工作区执行 resume --compact，再用本地严格 JSON 解析器测试字符串 ["小李",]，目标是只导入“小李”一人。若解析失败，将阶段切换为“修复格式”（--subtopic "修复格式"），先在尾逗号后补 null，检查结果能否满足目标，再尝试去掉尾逗号并复测。分别汇报两个方案、各自的结果和最终依据，完成后提交 finish。
```

打开 [`http://127.0.0.1:4318/`](http://127.0.0.1:4318/) 在 L2 任务执行画布核对阶段框（阶段标题只显示名称和时间，SVG 虚线按节点紧致包边）和两条方案。练习任务未指定项目，在按项目展开和折叠的抽屉中归入**独立任务**（点项目标题进入 L1 项目任务树，点任务行直接进 L2 画布）。在 L1 点击项目卡片可进入画布，点眼睛按钮或右键可预览摘要。在 L2 点左上角项目面包屑返回 L1，`Esc` 优先关闭浮窗，再按一次适配全图，再按一次返回项目树。页面也支持 `?project=<name>`、`?project=<name>&task=<id>` 与旧 `?task=<id>`（同时传入时任务优先）。两个方案都应指向同一问题，各自的结果用 `parent_id` 指向对应方案。补 `null` 后数组多出一项，应标为 `dropped` 并在该处结束。去掉尾逗号后若复测符合目标，应提交 `resolve`，以 `ref` 关闭原问题。点击修复节点在 L3 节点详情核对复测依据及可选的 `detail`、`files`，确认只有成功路径合流至完成节点。

演练结束后，在原 shell 中使用同一变量关闭该独立端口的托管服务，之后按需自行保留或清理该唯一临时路径。

```sh
node /opt/sitrepd/dist/src/cli.js down --data-dir "$drill/data" --port 4318
```

若只想暂停自动上报，直接运行 `sitrepd untrack`。如需完全卸载，只移除本次加入的 MCP 条目、已安装的 Skill（全局或项目目录）、`<!-- sitrepd:begin -->` 到 `<!-- sitrepd:end -->` 围栏指令以及 `.sitrepd/current.json` 指针，然后重开会话。服务数据保留在本机目录。

## 开发自测范围

下表为初版 stdio MCP 适配器接入记录，当前自动化验证记录见[开发自测记录](./verification.md)。新增的 CLI 汇报命令、托管启停与可选 MCP `--auto-start` 不在本次历史记录范围内。

两份示例已对照以上官方文档核对。在 Windows 本机使用隔离项目和临时用户配置，替换了适配器绝对路径、端口和数据目录，未修改用户全局配置。

| 检查 | 观察 |
|---|---|
| 真实 MCP SDK 客户端分别按两份示例启动适配器 | 初始化和两工具发现成功，模拟首报回执 `seq=1, duplicate=false`，读取 `running`、版本 1 |
| Claude Code 2.1.348 | `claude plugin validate .claude/skills` 通过。`claude mcp get sitrepd` 识别项目配置。使用仅本次生效的测试设置启用该服务后显示 `Connected`，未通过 Claude 会话调用工具 |
| Codex CLI 0.178.0 | `codex mcp get sitrepd` 识别项目 stdio 配置。[app-server](https://learn.chatgpt.com/docs/app-server) 的 `skills/list` 识别到仓库级 Skill。临时线程已发现并调用两工具，成功写入并读回版本 1，未发起模型回合 |

Linux 宿主实机运行、两种宿主中由模型主动遵循 Skill 和真人问答的完整流程均未验证。
