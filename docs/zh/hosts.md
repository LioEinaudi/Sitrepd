[English](../hosts.md) | 简体中文

# 在项目中接入 Claude Code 和 Codex

在开发机（如 Linux 开发主机）上运行 `sitrepd`，并在同一台机器、同一个本地用户下启动宿主 CLI。主 Agent 和子 Agent 既可以使用 `sitrepd` CLI，也可以使用 stdio MCP 适配器。所有客户端都统一通过本机 HTTP 接口和 `write.token` 向唯一的本地 `sitrepd` 服务提交简报，由该服务写库。浏览器以只读画布展示任务，远程访问见 [README](./README.md)。

## 构建与按需启停

按 [README](./README.md) 在 Node.js 22.19+ 环境下执行 `npm ci` 和 `npm run build`，确保生成 `dist/src/cli.js` 和 `dist/src/mcp.js`。未全局安装或在其他仓库运行 CLI 时，使用绝对路径 `node /path/to/sitrepd/dist/src/cli.js`（例如 `node /opt/sitrepd/dist/src/cli.js`）。日常可用 `sitrepd up` 按需静默启动或复用本地服务，或在开工时直接执行 `sitrepd start <目标> --next <第一步>` 自动拉起服务并绑定任务。用 `sitrepd restart` 在离线时直接启动或在线重启核验后的托管服务（不停止前台 `serve`），用 `sitrepd status` 查看在线信息与工作区任务，用 `sitrepd down` 核对身份后停止托管实例。`up` 与 `status` 发现 `/api/health` 返回的版本不同或缺失时，会提示执行 `sitrepd restart`。

`up`、`restart` 与 `start` 默认不弹窗，显式加 `--open` 才尝试在桌面环境打开画布。在 SSH 或无桌面环境中始终不弹窗，并始终打印端口转发命令 `ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host`。

## 准备 MCP 适配器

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
- **安全更新** — 命令按目标显示 `installed`、`updated` 或 `up-to-date`。更新只会替换同名 `SKILL.md` 文件，其他 Skill 和宿主配置均不改动。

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

## 显式启用汇报

仅在用户明确要求使用 `sitrepd` 记录长任务，或工作区已存在活跃指针 `.sitrepd/current.json` 时启用汇报。仅安装 Skill 无法保证模型每次主动上报。

日常长任务中，主 Agent 和子 Agent 都可以用 CLI（`sitrepd` 或绝对路径 `node /path/to/sitrepd/dist/src/cli.js`）或 MCP 汇报。`start` 支持可选 `--project <项目名>` 和 `--parent-task <父任务ID>`，无 `--task` 默认新建任务，在仓库根或指定工作区写入 `.sitrepd/current.json`（同时记录 `project`）。在 Git 仓库内绑定会自动向本地 `.git/info/exclude` 追加 `/.sitrepd/`，并需要 `git` 可用以验证已忽略。`up`、`restart`、`down`、`start`、`mcp` 和 `replay` 均不会从指针选服务。确定目标服务后，若指针的端口和数据目录与当前服务一致且未显式传 `--project`，`start` 会沿用指针中的 `project`（显式 `--project` 优先，`--parent-task` 绝不沿用）。`sitrepd use <task_id>` 也会在指针中记住绑定任务的 `project`，后续上报命令省略 `--task` 时仅从匹配当前服务的指针选任务。`parent_task` 必须指向已存在的前置任务，双方都写项目时须同项目，否则返回 HTTP `409` `INVALID_PARENT_TASK`（区别于任务内指向事件节点的 `--parent`）。未指定项目的任务归入**独立任务**。跨会话接力先运行 `sitrepd resume`（别名 `brief`，优先显式 ID、再指针、再唯一活跃任务，否则列候选，并展示项目和父任务）或调用 MCP `get_task`。严格把握五个汇报节点，即开工、测试或基准后、遇坑或推翻方案并标 `dropped`、派发或回收子代理、最终交卷。

下面的自主排障练习需要真实模型会话，使用独立的演练工作区、数据目录和端口，不改动原仓库的 `.sitrepd/current.json` 绑定与正式数据。无需模型的固定回放可运行 `npm run demo`（中文项目**帮助中心迁移**，加载 `demo/fusion.ndjson` 15 条 + `demo/project-zh.ndjson` 9 条）或 `npm run demo:en`（英文项目 **Help Center Migration**，加载 `demo/project-en.ndjson` 24 条，等价 `sitrepd serve --temp --demo --seed --lang en`），各自使用新临时库，打开根地址默认进入该项目 L1 项目任务树，界面语言默认跟随浏览器或已保存设置并可用右上角 `EN` / `中` 独立切换（见 [README](./README.md)）。

先在 POSIX sh 中创建唯一临时目录及其 `ws` 工作区子目录，输出实际临时路径，再把数据放到其 `data` 子目录并建单开工（请把 `/opt/sitrepd` 换成你的本机路径）。

```sh
drill=$(mktemp -d) || exit 1
mkdir "$drill/ws"
printf '%s\n' "$drill"
node /opt/sitrepd/dist/src/cli.js start \
  '用严格 JSON 解析导入名单，目标只导入“小李”一人' \
  --next '用本地严格 JSON 解析器测试 ["小李",]' \
  --subtopic "导入名单" \
  --workspace "$drill/ws" \
  --data-dir "$drill/data" \
  --port 4318 \
  --open
```

随后在 Claude Code 中把下面提示词里的 `<DRILL_DIR>` 替换为上面打印出的唯一临时路径，不要假设另一个会话有相同的环境变量，并输入下列整行（若安装路径不同请同步替换 `/opt/sitrepd`）。Codex CLI 请将开头的 `/agent-report` 换成 `$agent-report`。

```text
/agent-report 继续执行已在独立工作区 <DRILL_DIR>/ws 启动的 sitrepd 练习任务（数据目录 <DRILL_DIR>/data，端口 4318），每条汇报命令都通过 node /opt/sitrepd/dist/src/cli.js 并显式带 --workspace "<DRILL_DIR>/ws" --data-dir "<DRILL_DIR>/data" --port 4318。不要改项目文件，也不要改原仓库的 .sitrepd/current.json 绑定。先对该独立工作区执行 resume，再用本地严格 JSON 解析器测试字符串 ["小李",]，目标是只导入“小李”一人。若解析失败，将阶段切换为“修复格式”（--subtopic "修复格式"），先在尾逗号后补 null，检查结果能否满足目标，再尝试去掉尾逗号并复测。分别汇报两个方案、各自的结果和最终依据，完成后提交 finish。
```

打开 [`http://127.0.0.1:4318/`](http://127.0.0.1:4318/) 在 L2 任务执行画布核对阶段框（阶段标题只显示名称和时间，SVG 虚线按节点紧致包边）和两条方案。练习任务未指定项目，在按项目展开和折叠的抽屉中归入**独立任务**（点项目标题进入 L1 项目任务树，点任务行直接进 L2 画布）。在 L1 点击项目卡片可进入画布，点眼睛按钮或右键可预览摘要。在 L2 点左上角项目面包屑返回 L1，`Esc` 优先关闭浮窗，再按一次适配全图，再按一次返回项目树。页面也支持 `?project=<name>`、`?project=<name>&task=<id>` 与旧 `?task=<id>`（同时传入时任务优先）。两个方案都应指向同一问题，各自的结果用 `parent_id` 指向对应方案。补 `null` 后数组多出一项，应标为 `dropped` 并在该处结束。去掉尾逗号后若复测符合目标，应提交 `resolve`，以 `ref` 关闭原问题。点击修复节点在 L3 节点详情核对复测依据及可选的 `detail`、`files`，确认只有成功路径合流至完成节点。

演练结束后，在原 shell 中使用同一变量关闭该独立端口的托管服务，之后按需自行保留或清理该唯一临时路径。

```sh
node /opt/sitrepd/dist/src/cli.js down --data-dir "$drill/data" --port 4318
```

仅在确需用户决定时使用 `ask`，在**原宿主会话**收到真实答复后再提交 `answer`。

若要练习接力恢复，选一项尚未结案的任务并记下或绑定 `task_id`。在新会话显式调用 Skill，要求先运行 `sitrepd resume` 读取 `project`、`parent_task`、`base_version`、按阶段分组的采纳成果、已证伪路径、未解问题、待回答与下一步，或在 MCP 通道调用 `get_task` 读取原始 `project`、`parent_task`、`version`、`status`、`stage_count`、`problem_counts`、`open_problems`、`pending_ask`、`next` 与 `events`，再按当前工作阶段继续汇报。若排查 `INVALID_PARENT_ID`，应使用 `get_task`（因 `resume` 会省略未定分支）。若排查 `INVALID_PARENT_TASK`，核对前置任务是否已存在且在双方均指定项目时属于同一项目。

需要长期采用时，可将[项目指令](../../examples/project-instructions.md)合并到项目的 `CLAUDE.md` 或 `AGENTS.md`。卸载时只移除本次加入的条目、已安装的 Skill（全局或项目目录）、指令以及 `.sitrepd/current.json` 指针，然后重开会话。服务数据保留在本机目录。

## 开发自测范围

下表为初版 stdio MCP 适配器接入记录，当前自动化验证记录见[开发自测记录](./verification.md)。新增的 CLI 汇报命令、托管启停与可选 MCP `--auto-start` 不在本次历史记录范围内。

两份示例已对照以上官方文档核对。在 Windows 本机使用隔离项目和临时用户配置，替换了适配器绝对路径、端口和数据目录，未修改用户全局配置。

| 检查 | 观察 |
|---|---|
| 真实 MCP SDK 客户端分别按两份示例启动适配器 | 初始化和两工具发现成功，模拟首报回执 `seq=1, duplicate=false`，读取 `running`、版本 1 |
| Claude Code 2.1.348 | `claude plugin validate .claude/skills` 通过。`claude mcp get sitrepd` 识别项目配置。使用仅本次生效的测试设置启用该服务后显示 `Connected`，未通过 Claude 会话调用工具 |
| Codex CLI 0.178.0 | `codex mcp get sitrepd` 识别项目 stdio 配置。[app-server](https://learn.chatgpt.com/docs/app-server) 的 `skills/list` 识别到仓库级 Skill。临时线程已发现并调用两工具，成功写入并读回版本 1，未发起模型回合 |

Linux 宿主实机运行、两种宿主中由模型主动遵循 Skill 和真人问答的完整流程均未验证。
