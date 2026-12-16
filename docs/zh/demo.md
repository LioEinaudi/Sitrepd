[English](../../demo/README.md) | 简体中文

# 帮助中心迁移演示

在仓库根目录执行 `npm ci` 和 `npm run demo`（构建后也可用 `node dist/src/cli.js serve --temp --demo --seed`）。等回放完成后，打开[本机画布](http://127.0.0.1:4317/)，或通过深链接直接进入 [`http://127.0.0.1:4317/?task=docs-move`](http://127.0.0.1:4317/?task=docs-move)。默认演示通过 [NDJSON](../../demo/fusion.ndjson) 载入 `docs-move` 的 15 个自报节点与 3 个子主题框，每个节点都包含简短总结（`text`）和 2–3 句详细描述（`detail`），无需模型或人工答复，完整效果可参考[亮色截图](../dashboard.png)与[暗夜截图](../dashboard-dark.png)（中文界面）。页面右上角可用 `EN / 中` 切换中英文界面，首次打开跟随浏览器语言并保存在 `sitrepd:lang`，Agent 汇报正文不翻译。

| 子主题 | 节点 | 如何核对 |
|---|---|---|
| 迁移准备 | `#1–2` | 确认目标是迁移 240 篇文章，保留旧网址、图片和站内搜索 |
| 修复失效链接 | `#3–7` | 点 `#3` 查看两个方案。标题匹配有误，止于 `#5`。按文章编号重建跳转表，`#7` 修复全部 36 条失效链接并连到 `#8` |
| 并行验收与发布 | `#8–15` | 点 `#8` 对比三条路径。`#10` 核实 862 处引用，`#12` 核验 518 张图片，两项共同汇入 `#15`。`#14` 舍弃误匹配的搜索扩展词，保留已通过验收的精确搜索 |

点击节点可查看总结（Summary）与可选详细描述（Description）。子主题框只按主干连续阶段分组，子节点跟随所属主干框并保留自身原始主题，并行泳道复用且框高按内容收紧。右下角子主题条溢出时支持滚轮、水平拖动和两端箭头。点击对比清单中的结果 `#10`，按 ↓ 查看 `#12`，再按 ↓ 查看 `#14`。用 ↑ 返回上一条并行路径，← / → 按简报序号漫游。点“全图”返回总览。收起 `#3` 或 `#8` 的路径时，主干恢复直连，重新展开时只保留采纳结果到下游的合流线。

## 从空库分批演练

如需观察中间状态，在仓库根目录另开两个终端。终端一指定一个全新的演示目录，启动后打开[分批演练画布](http://127.0.0.1:4318/?task=docs-move)。

```sh
npm run dev -- --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```

终端二分步执行以下命令。每次回放都会启动 MCP stdio 客户端，逐条调用 `report_event`，再用 `get_task` 读回任务状态。

```sh
# 标题匹配方案已舍弃，原问题仍未解决。等待超过 15 秒可观察静默提示
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --to 5

# 重放原始结果，预期 seq=5、version=5、duplicate=true
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 5 --to 5

# 修复失效链接，派发三项验收
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 6 --to 8

# 三条路径都有结果，整项任务仍为 running。点击左上角未读数
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 9 --to 14

# 发布结案，两个采纳结果合流至第 15 条。画布出现一个新节点
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 15
```

行号从 1 开始，包含两端。省略 `--from` 和 `--to` 即可全量回放。也可换成自己的 UTF-8 文件，每行一个 JSON 事件（支持在 16 KiB 上限内附带可选的 `detail` 和 `files`）。原样重放会返回原始序号，沿用事件 ID 改动内容会产生冲突。回放遇错即停，已确认的行保留。

## 查看状态与交接简报

演练过程中或回放完成后，可在终端二使用统一 CLI 查看服务状态或输出结构化交接简报。

```sh
node dist/src/cli.js status --port 4318 --data-dir .sitrepd/walkthrough
node dist/src/cli.js resume docs-move --port 4318 --data-dir .sitrepd/walkthrough
```

`resume`（别名 `brief`，可选 `--json`）会拉取全量历史，汇总 `base_version`、按阶段分组的采纳成果、已证伪路径（`#5`、`#14`）、未解问题、待回答及下一步（MCP `get_task` 则返回原始 `version` 和 `events`）。也可以配合独立的 `--workspace`、`--data-dir` 和 `--port` 直接试用 `start "<目标>" --next "<第一步>" --open`、`progress --detail ... --files ...` 与 `finish`，避免改动主仓库绑定或正式数据目录。

## 断线与恢复

可在回放至第 14 条后，在终端一按 Ctrl+C 停服，观察画布保留最后画面并提示断线。此时尝试回放第 15 条，适配器最多尝试 3 次后提示“未送达”。在终端一用相同端口和目录重启，等画布恢复连接，在终端二原样重发第 15 条。

```sh
npm start -- --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```
