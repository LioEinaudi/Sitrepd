[English](../../demo/README.md) | 简体中文

# Sitrepd · 帮助中心迁移演示

使用[独立可执行文件](README.md)运行 `sitrepd serve --temp --demo --seed`。在源码目录也可以运行 `npm ci` 和 `npm run demo`。等终端显示 `已回放全部 24 条模拟简报。在「帮助中心迁移」项目树中打开 docs-move，查看 3 个阶段和 15 个节点。`，打开[本机项目树](http://127.0.0.1:4317/)，或通过深链接直达 `docs-move` 的 L2 任务执行画布 [`http://127.0.0.1:4317/?task=docs-move`](http://127.0.0.1:4317/?task=docs-move)。

默认演示新建独立临时库，通过 MCP 回放 [fusion.ndjson](../../demo/fusion.ndjson)（15 条）与 [project-zh.ndjson](../../demo/project-zh.ndjson)（9 条）共 24 条中文自报事件，打开根地址默认进入「帮助中心迁移」L1 项目任务树，无需模型或人工答复。如需体验英文项目 **Help Center Migration**（[project-en.ndjson](../../demo/project-en.ndjson) 共 24 条），运行 `sitrepd serve --temp --demo --seed --lang en`。两套演示分别新建临时库，避免混合。

Web UI 默认显示英文，界面语言由右上角 `中` / `EN` 切换并保存在 `localStorage` 的 `sitrepd:lang` 中，`--lang zh|en` 仅控制示例数据语言且默认为 `zh`。切换界面语言不会翻译 Agent 汇报正文。

参考截图：[项目任务树（亮色）](project-map.png) · [项目任务树（暗夜）](project-map-dark.png) · [执行画布（亮色）](dashboard.png) · [执行画布（暗夜）](dashboard-dark.png)。

项目任务树和任务执行画布打开时都以 100% 缩放居中显示最新可见的卡片。在任务树中点「全图」找到 `docs-move`。进入画布后，视图会定位到 `#15`。再点「全图」或双击空白处即可看到 `#3`、`#8` 等较早的汇报。

## L1 · 项目任务树（帮助中心迁移）

| 任务 | 来源与行号 | 父任务 | 状态 | 核对要点 |
|---|---|---|---|---|
| `docs-move` | `fusion.ndjson` 第 `1–15` 行 | — | `done` | 3 阶段 15 节点（`迁移准备`、`修复失效链接`、`并行验收与发布`），迁移 240 篇文章并保留旧链接、图片与搜索 |
| `docs-index` | `project-zh.ndjson` 第 `1–3` 行 | `docs-move` | `done` | 2 阶段 3 节点（`栏目编排`、`导航验收`），角色导航上线，240 篇文章可达、12 条常用路径两次点击内打开 |
| `docs-suggest` | `project-zh.ndjson` 第 `4–6` 行 | `docs-move` | `cancelled` | 2 阶段 3 节点（`推荐试验`、`效果对比`），抽检 30 篇中 7 篇关联到错误角色，取消标题推荐实验 |
| `docs-localize` | `project-zh.ndjson` 第 `7–9` 行 | `docs-index` | `running` | 2 阶段 3 节点（`内容清点`、`译文核验`），32 篇英文指南进入预览，当前有 1 个未解问题（3 篇指南仍跳转到中文原文） |

点击任意任务卡片进入 L2 **任务执行画布**，点击卡片上的眼睛按钮或右键可预览任务摘要。在 L2 中点左上角“帮助中心迁移”面包屑返回项目任务树。

## L2 · 任务执行画布（`docs-move`）

`docs-move` 的每个节点都包含简短总结（`text`）和 2–3 句详细描述（`detail`），分布在 3 个阶段中。

| 阶段 | 节点 | 如何核对 |
|---|---|---|
| 迁移准备 | `#1–2` | 确认目标是迁移 240 篇文章，保留旧网址、图片和站内搜索 |
| 修复失效链接 | `#3–7` | 点 `#3`（`36 条旧链接失效`）查看两个方案。标题匹配有误，止于 `#5`（`dropped`）。按文章编号重建跳转表，`#7` 修复全部 36 条失效链接并连到 `#8` |
| 并行验收与发布 | `#8–15` | 点 `#8` 对比三条路径。`#10` 核实 862 处引用，`#12` 核验 518 张图片，两项共同汇入 `#15`。`#14` 舍弃误匹配的搜索扩展词，保留已通过验收的精确搜索（50/50 通过） |

点击节点可在 L3 **节点详情**查看总结（Summary）与可选详细描述（Description）。阶段框只按主干连续 `subtopic` 分组，阶段标题只显示名称和时间，SVG 虚线按节点紧致包边，子节点跟随所属主干阶段并保留自身原始 `subtopic`，非重叠并行分支复用横向泳道。右下角阶段导航条溢出时支持滚轮、水平拖动和两端箭头。点击 `#8` 对比清单中的结果 `#10`，按 ↓ 查看 `#12`，再按 ↓ 查看 `#14`。用 ↑ 返回上一条并行路径，← / → 按简报序号漫游。按 Esc 优先关闭浮窗或节点详情，再按一次适配全图，再按一次返回项目任务树。点“全图”返回总览，收起 `#3` 或 `#8` 的路径时主干恢复直连，重新展开时只保留采纳结果到下游的合流线。

## 从空库分批演练

如需观察中间状态与项目树逐步成形，将 `sitrepd` 加入 PATH，在仓库根目录另开两个终端。分批回放会读取仓库内的 NDJSON 文件，上述一键演示使用内嵌样例。终端一指定一个全新的演示目录，启动后打开[分批演练画布](http://127.0.0.1:4318/?task=docs-move)。

```sh
sitrepd serve --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```

这次演练未使用 `--seed`，每个只读标签页都要单独配对。在服务所在主机的终端二，将 `<CODE>` 换成浏览器显示的配对码，核对后在 120 秒内自行运行以下命令。不要把配对码交给模型。刷新页面或重启服务后，请用新码重新配对。

```sh
sitrepd pair <CODE> --port 4318 --data-dir .sitrepd/walkthrough
```

终端二分步执行以下命令。每次回放都会启动 MCP stdio 客户端，逐条调用 `report_event`，再用 `get_task` 读回任务状态。

```sh
# 1. 标题匹配方案已舍弃，原问题仍未解决。等待超过 15 秒可观察静默提示
sitrepd replay demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --to 5

# 2. 重放原始结果，预期 seq=5、version=5、duplicate=true
sitrepd replay demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 5 --to 5

# 3. 修复失效链接，派发三项验收
sitrepd replay demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 6 --to 8

# 4. 三条路径都有结果，整项任务仍为 running。点击左上角未读数
sitrepd replay demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 9 --to 14

# 5. 发布结案，两个采纳结果合流至第 15 条。画布出现一个新节点
sitrepd replay demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 15

# 6. 补齐其余 3 个项目任务（docs-index、docs-suggest、docs-localize），
#    然后点左上角“帮助中心迁移”面包屑查看完整的 L1 项目任务树
sitrepd replay demo/project-zh.ndjson --port 4318 --data-dir .sitrepd/walkthrough
```

行号从 1 开始，包含两端。省略 `--from` 和 `--to` 即可全量回放。也可换成自己的 UTF-8 文件，每行一个 JSON 事件（支持在 16 KiB 上限内附带可选的 `project`、`parent_task`、`detail` 和 `files`）。使用 `--from` / `--to` 时注意两点适用场景：

- `demo/fusion.ndjson` 只含 `docs-move` 的 15 行，末尾用 `--from 15` 刚好只补发第 15 条。若对单文件 24 行的 `demo/project-en.ndjson` 分批演练，单发第 15 条须写 `--from 15 --to 15`，否则会连同第 16–24 行一起回放。
- 含 `parent_task` 的任务须按前置顺序回放：先创建 `docs-move`，再回放 `docs-index`（`project-zh.ndjson` 第 `1–3` 行）与 `docs-suggest`（第 `4–6` 行），并在 `docs-index` 创建后再回放 `docs-localize`（第 `7–9` 行），否则服务端返回 `409 INVALID_PARENT_TASK` 并停止回放。

原样重放会返回原始序号，沿用事件 ID 改动内容会产生冲突。回放遇错即停，已确认的行保留。

## 独立回放两种方法

保持上面的隔离服务运行，在仓库根目录使用支持 `method` 的客户端和守护进程回放 [method.ndjson](../../demo/method.ndjson)。这七条事件不随 `--seed` 加载。

```sh
sitrepd replay demo/method.ndjson --port 4318 --data-dir .sitrepd/walkthrough
```

打开 [method-latency](http://127.0.0.1:4318/?task=method-latency) 对比两条路径。订单历史的 p95 原为 800 ms。增加索引后仍需 736 ms，结果标为 `dropped`。批量读取降至 280 ms，结果标为 `adopted`。12 项分页测试通过，三次复测均低于 300 ms，最后一条 `resolve` 关闭原问题。

## 查看状态与交接简报

演练过程中或回放完成后，可在终端二使用统一 CLI 查看服务状态或输出结构化交接简报。

```sh
sitrepd status --port 4318 --data-dir .sitrepd/walkthrough
sitrepd resume docs-move --port 4318 --data-dir .sitrepd/walkthrough
sitrepd resume docs-localize --port 4318 --data-dir .sitrepd/walkthrough
```

`resume`（别名 `brief`，可选 `--json`）会拉取全量历史，汇总 `project`、`parent_task`、`base_version`、按阶段分组的采纳成果、已证伪路径（`docs-move` 中的 `#5`、`#14`）、未解问题、待回答及下一步（MCP `get_task` 则返回原始 `version` 和 `events`）。也可以配合独立的 `--workspace`、`--data-dir` 和 `--port` 直接试用 `start "<目标>" --project "<项目名>" --next "<第一步>"`、后续 `start ... --parent-task <父任务ID>`、`progress --detail ... --files ...` 与 `finish`，避免改动主仓库绑定或正式数据目录。

## 断线与恢复

可在回放 `demo/fusion.ndjson` 至第 14 条后，在终端一按 Ctrl+C 停服，观察画布保留最后画面并提示断线。在终端二尝试回放第 15 条，确认发送失败。在终端一用原端口和目录重启服务。

```sh
sitrepd serve --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```

在终端二用标签页显示的新码替换 `<CODE>`，在 120 秒内重新配对。

```sh
sitrepd pair <CODE> --port 4318 --data-dir .sitrepd/walkthrough
```

画布恢复连接后，原样重发第 15 条。之后可继续回放 `demo/project-zh.ndjson` 补齐项目任务树。
