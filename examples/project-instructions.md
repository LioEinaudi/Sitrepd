## 长任务汇报

仅在用户明确要求使用 `sitrepd` 记录长任务，或当前工作区存在活跃指针 `.sitrepd/current.json` 时启用 `agent-report` 技能。主 Agent 与子 Agent 都可通过 `sitrepd` CLI（在其他仓库运行时使用绝对路径 `node /path/to/sitrepd/dist/src/cli.js`）以及 MCP 工具汇报，两者统一走本机 HTTP 与 `write.token`。

开工优先使用 `sitrepd start <目标> --next <第一步> [--project <项目名>] [--parent-task <父任务ID>]`（无 `--task` 默认新建任务），按需启动服务并写入 `.sitrepd/current.json`（含 `project`）。`up`、`restart` 与 `start` 默认不弹窗，加 `--open` 才尝试在桌面打开，SSH 或无桌面环境始终打印转发命令。在 Git 仓库绑定会向本地 `.git/info/exclude` 追加 `/.sitrepd/`，需 `git` 可用验证已忽略。`up`、`restart`、`down`、`start`、MCP 和 `replay` 均不从指针选服务。确定目标服务后，若指针的端口和数据目录与当前服务一致且未显式传 `--project`，`start` 会沿用指针中的 `project`（显式 `--project` 优先，`--parent-task` 绝不沿用）。未指定项目的任务归入独立任务。注意 `start --project <项目名>` 指定逻辑项目名，区别于 `install-skill --project <目录>` 的安装路径。需要切换绑定任务时执行 `sitrepd use <task_id>`（同时记住该任务的 `project`），后续上报省略 `--task` 时仅从匹配服务的指针选任务。跨会话续接或交接前，CLI 通道先运行 `sitrepd resume`（别名 `brief`，优先显式 ID、再指针、再唯一活跃任务，否则列候选，展示 `project`、`parent_task`、`base_version`、按阶段分组的采纳成果、已证伪路径、未解问题、待回答与下一步），MCP 通道调用 `get_task`（返回原始 `version`、`stage_count`、`problem_counts`、`open_problems` 数组与 `events`），核对后再继续推进。

汇报语言必须与用户当前对话保持一致。中文对话写简明中文，英文对话写简明英文。`text` 是画布一句话总结，建议中文 10–25 字，或英语一句简短结论。关键里程碑、问题、方案决策、修复与结案强烈推荐用 `--detail` 或 `detail` 填 2–4 句详细描述，说明背景、具体改动、观察到的失败或对比数据，不暴露内部推理、日志或隐私（上限 4000 UTF-16）。

必须汇报五个刚性节点，即开工、测试或基准后、遇坑或推翻方案并标 `dropped`、派发或回收子代理、最终交卷。不要为逐次读文件或单次工具调用刷屏。按工作阶段填写 `subtopic`（CLI `--subtopic`，进入新阶段时更新），可用 `--files` 或 `files`（最多 20 个、每个最长 256 UTF-16 的自报路径，纯文本不探测磁盘）标注关联文件，单条事件总计不超过 16 KiB。

严格区分跨任务 `--parent-task` 与任务内 `--parent`。跨任务依赖仅在 `start` 时用 `--parent-task <task_id>`（协议字段 `parent_task`）指向同服务中已存在的前置任务，用于 L1 项目任务树连线，双方都写 `project` 时须同项目，否则返回 `409 INVALID_PARENT_TASK`。任务内分叉在非 `start` 事件用 `--parent <event_id>`（协议字段 `parent_id`）指向本任务已提交事件，不存在时返回 `409 INVALID_PARENT_ID`。遇到关键失败先报 `problem`，原因不明写“原因待确认”，在授权范围内自主排查。排障方案用 `parent_id`（CLI `--parent`）指向原问题，结果指向对应方案，被证伪或放弃的路径标记 `outcome="dropped"`。遇 `INVALID_PARENT_ID` 时用 `get_task` 核对原始事件（`resume` 会省略未定分支）。修复后用 `resolve` 连接成功方案，带 `ref` 关闭原问题并提交复测 `evidence`。派发并行子代理时起点和结果均带同一 `subagent`，采纳标 `adopted`，舍弃标 `dropped`，主干汇总省略 `parent_id`。整项任务结束提交 `finish`，选 `done` 必须附 `evidence`，仅在整项任务确定失败时选 `failed`。

只汇报可公开的事实，严禁扫描宿主会话、终端、工具日志、Git 工作树或进程推断进度（`sitrepd` 仅访问本地绑定、Git 排除元数据和守护自身 PID），也不用钩子或额外模型推断进度，不上传内部推理、长日志、代码正文、凭据或个人信息。画布只读，仅在确需用户决定时提交 `ask` 并在原会话提问，收到真实答复后再用 `answer` 与 `ref` 登记。未经验证不得宣称通过。汇报失败按原 ID 有界重试，仍失败则在原会话明确说明“未送达”，继续可独立推进的工作。
