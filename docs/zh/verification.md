[English](../verification.md) | 简体中文

# Sitrepd 画布与服务验证记录

## 精选项目选择器

[侧栏测试](../../tests/sidebar.test.ts)、[偏好测试](../../tests/preferences.test.ts)和[画布设置测试](../../tests/canvas-settings.test.ts)验证独立任务不会生成精选指纹，且自动上限为 1 时仍能显示全部 21 个手选项目。测试还覆盖迁移前的整条记录校验、容量已满时拒绝新增并保留原有选择、存储失败和跨标签页修改。点击「完成」最多写入一次精选偏好，取消时不写入。

[Chromium 测试](../../tests/browser.ts)检查直接勾选、恢复自动精选，以及轮询和项目重排时的键盘焦点和滚动位置。桌面和 320 × 568 视口下的中英文布局测试检查长项目名后缀和空格是否可辨。锁定标签页或收到 HTTP 401 响应后，选择器会清空。解锁后到达的旧响应也无法恢复旧条目。

## 画布设置与功能说明

[画布设置测试](../../tests/canvas-settings.test.ts)与[任务展开测试](../../tests/project-slots.test.ts)覆盖偏好迁移、记录校验、存储删除失败、跨标签页合并与小地图显示模式。

[浏览器测试](../../tests/browser.ts)检查弹窗编辑、重置范围、实时历史与回放隔离、初始视角、键盘焦点、提醒请求的中止与次数、锁定清理和双语说明。中英文布局测试同时显示五个按钮、三个模块和决策复核警告，视口宽度从 320 px（320 × 568）到 2000 px。

在仓库根目录运行完整测试。

```sh
npm test
npm run test:browser
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --all-targets --locked -- -D warnings
node benchmarks/scripts/bench.mjs --smoke
```

## 在项目任务树中展开执行历史

[项目布局](../../tests/project-layout.test.ts)和[任务展开](../../tests/project-slots.test.ts)测试覆盖 1,000 条侧分支、循环引用、显式续接、连线避障、操作栏定位和偏好存储。[Chromium 测试](../../tests/browser.ts)逐帧采样包含 101 个节点的任务，核对图层复用、渐进裁剪、镜头变换、延迟响应、动画反转和 SVG 连线端点。测试还覆盖 1440 px 和 320 × 568 布局、收起后卡片部分可见与视野全空两种情况、版本回退、不同任务使用相同事件 ID 和锁定清理。默认视图只请求一个任务的历史，纯摘要视图不请求任务历史。

## Sitrepd v0.4.0 验证

2026-12-19 在 Windows x64 本机验证 v0.4.0 时，`cargo fmt` 与严格全目标 Clippy 通过，`npm test` 通过 56 项 Rust 单元测试、3 项生命周期测试与 178 项 Node 测试，`npm run test:browser` 通过全部 34 项浏览器测试，`node benchmarks/scripts/bench.mjs --smoke` 通过。下文保留的 [v0.3.1](#sitrepd-v031-验证)、[v0.3.0](#sitrepd-v030-验证) 与 Phase 3 数据仅作历史记录。

## Sitrepd v0.3.1 验证

2026-12-17 在 Windows x64 本机验证 v0.3.1 时，`npm test` 通过了 40 项 Rust 单元测试、3 项生命周期测试和 140 项 Node 测试，`npm run test:browser` 通过了全部 27 项浏览器测试。下文保留的[v0.3.0](#sitrepd-v030-验证) 和 Phase 3 数据仅作历史记录。

## [Sitrepd v0.3.0 验证](../rust-migration.md#verification-commands)

2026-12-17 在 Windows x64 本机执行，使用临时数据目录和非默认回环端口，无跳过。

| 命令 | 结果 |
|---|---|
| `npm run build` | 成功生成内嵌 Web 模块、演示和 Skill 的 Rust Release 程序 |
| `cargo fmt` 与全目标 Clippy | 通过，警告视为错误 |
| `npm test` | 34 项原生单测、3 项生命周期测试、130 项 Node 测试全部通过 |
| `npm run test:browser` | 27 项 Playwright 测试通过，使用程序内嵌的画布（优先 Playwright Chromium，缺失时回退本机 Chrome，可用 `SITREPD_BROWSER=chrome` 指定） |
| `node benchmarks/scripts/bench.mjs --smoke` | 通过，包含共享任务与独立任务的写入回读 |

[兼容性测试](../../rust/tests/compat.test.mjs)使用 v0.2.0 合成样本，验证停机副本接管、旧快照恢复、幂等、事件载荷字节和错误契约。[独立运行测试](../../rust/tests/standalone.test.mjs)只复制可执行文件，将 PATH 限制为临时目录，逐字节比对 Web 资源和已安装的 Skill。并发启动回归测试连续 30 轮通过。[CI 矩阵](../../.github/workflows/ci.yml)配置了三个系统，此处结果仅覆盖本机 Windows。

2026-12-16 双后端阶段使用独立的验证套件。品牌更新后实测通过 125 项 TypeScript 测试、27 项浏览器测试，以及 Rust 侧 28 项单测、3 项生命周期测试、63 项黑盒和 27 项浏览器测试。

## Phase 3 历史记录

以下记录对应 2026-12-16 在 Windows 上完成的 Phase 3 全量验证。环境为 Node.js 22.19.0、npm 10.9.3、SQLite 3.50.4、MCP SDK 1.32.2、Playwright 1.66.0 与本机 Chrome 158.0.8127.108。两套测试均先构建 TypeScript，在临时目录、独立 `HOME`/`USERPROFILE`、临时数据库和随机本机端口验证。Node 22 会输出 SQLite 实验性 API 提示。

| 命令 | 结果 | 重点 |
|---|---|---|
| `npm test` | **83/83 通过**，0 跳过，0 失败 | 托管守护进程（含 restart）、技能安装与更新、语义 CLI（`start` 的 `project`/`parent_task`、指针复用、`resume`）、交接单、MCP 自举、协议（含 `409 INVALID_PARENT_TASK`）、HTTP、SQLite 与未迁移 `user_version=1` 旧快照、并发、项目/任务与阶段/节点布局、演示与文档检查、时间与连线 |
| `npm run test:browser` | **26/26 通过**，0 跳过，0 失败 | 真实浏览器验证 L1 项目任务树（读取任务摘要零详情请求、预览、抽屉、搜索、面包屑、两次 `Esc`、独立任务深链、迟到的响应）、L2 15 节点阶段画布、脱敏 25 条四路交错布局、L3 节点详情、四向导航、滚轮/拖动/两端箭头、镜头保留、亮暗主题、语言切换、Summary/Description、未读竞态、故障恢复、XSS、深链接、健康检查、manifest、图标与安装资格检查 |

## 核对默认演示

两套独立演示均包含 **4 个任务、24 条报告**：中文演示 `npm run demo` 使用 [`demo/fusion.ndjson`](../../demo/fusion.ndjson) 原 15 条加 [`demo/project-zh.ndjson`](../../demo/project-zh.ndjson) 9 条，英文演示 `npm run demo:en` 使用 [`demo/project-en.ndjson`](../../demo/project-en.ndjson)。

中英文共 8 张截图（各语言 4 张）均使用相应语言界面、对应样例及与演示脚本相同的参数，在 Chrome 1440 × 900 视口、2 倍像素密度下实拍为 2880 × 1800 PNG。本中文记录对应的[项目任务树（亮色）](project-map.png)、[项目任务树（暗夜）](project-map-dark.png)、[执行画布（亮色）](dashboard.png)与[执行画布（暗夜）](dashboard-dark.png)录制自 `npm run demo` 对应的 `serve --temp --demo --seed` 入口、随机本机端口和干净中文浏览器上下文。

- **L1 项目任务树** — 4 个任务与 3 条连线（含 1 条终止实验）：主干 `docs-move → docs-index → docs-localize`，取消支线 `docs-move → docs-suggest`。
- **L2 任务执行画布（`docs-move`）与 L3 节点详情** — 打开 `docs-move` 进入 L2，初始状态为 `done`，未读数 `15`。核对 3 个 SVG 虚线阶段框（英文名分别为 `Preparation`、`Link repair`、`QA and release`）、15 个节点、6 个子智能体角标、15 条 SVG 连线（含 3 条合流线），`#5` 与 `#14` 两个舍弃节点均无出边；点击节点进入 L3 节点详情。时间来自服务回执，快速回放时分支耗时通常小于 1 秒。帮助中心的迁移及验收数字均为模拟自报。

| 阶段 | 展开时可见的路径 | 收起后的主干 |
|---|---|---|
| 迁移准备（`Preparation`） | #1 → #2 → #3 | 保留主干 |
| 修复失效链接（`Link repair`） | #3 → #4 → #5 舍弃，#3 → #6 → #7 修复后汇入 #8 | #3 → #8 |
| 并行验收与发布（`QA and release`） | #8 派发的链接检查（#10）和图片核验（#12）分别汇入 #15，搜索测试止于 #14（舍弃） | #8 → #15 |

## 自动化覆盖

- [守护进程测试](../../tests/daemon.test.ts)覆盖 `up`/`status`/`down`、在线与离线 `restart`、版本提示、旧 PID 复用、端口冲突、并发启动、单库独占、冷备恢复和模拟 SSH 不弹窗。
- [技能安装测试](../../tests/skill.test.ts)覆盖全局、项目级、单宿主安装和更新及重复执行。
- [命令测试](../../tests/commands.test.ts)覆盖 8 类语义 CLI，包含 `start` 的 `project` 和 `parent_task`、跨项目或缺失父任务返回 `409 INVALID_PARENT_TASK`、工作区指针复用与 `resume`/`brief`。测试使用三进程读取同一版本并强制触发冲突，确认写入无丢失。另测固定版本冲突与重试幂等。
- [交接测试](../../tests/handoff.test.ts)覆盖 Git worktree 忽略规则、Markdown 与 JSON 交接单（`resume`），以及死胡同路径。
- [MCP 测试](../../tests/mcp.test.ts)覆盖可选自举与默认不自举行为，并验证协议校验。
- [项目布局测试](../../tests/project-layout.test.ts)覆盖 L1 项目任务树布局。
- [演示与文档测试](../../tests/demo-docs.test.ts)核对包信息、两份协议示例与各自的首条演示事件、中英文 README 的亮暗截图及尺寸。[CLI 测试](../../tests/cli.test.ts)核验每套演示的 4 个任务和 24 条简报。
- [布局测试](../../tests/layout.test.ts)检查并列起点对齐、同一路径内水平相连、汇总节点在所有结果右侧、两个箭头分开落点。另测交错汇报、跨阶段、嵌套、多路折叠、尚无胜出结果和 16,000 层单子链。深链仅验证算法。
- [浏览器测试](../../tests/browser.ts)验证[脱敏的 25 条四路交错样例](../../tests/interleaved.ts)，共 8 个阶段框，7 个单行框在 1440px / 390px 视口宽度下分别为 230px / 176px（缩放前），单节点高度小于多行框的三分之一，零节点重叠。
- [浏览器测试](../../tests/browser.ts)覆盖 L1 读取任务摘要零详情请求、任务预览、项目与任务抽屉、搜索、项目面包屑、两次 `Esc`、独立任务深链与迟到的响应。按实际节点包围盒和 SVG 端点核对连线，宽度覆盖 320、390、461、540、560、561、639、640、768、1024、1440 px，节点无重叠。验证第 14 条续播至第 15 条、阶段跳转、折叠与恢复、节点详情方案及结果跳转、四向键盘漫游、拖拽、触控、滚轮缩放、聚焦滤镜和 56 个节点的小地图。Playwright 还覆盖滚轮、拖动、两端箭头、语言切换与持久化、选中与折叠和镜头保留，以及 Summary 与可选 Description。Web 用例覆盖 XSS 防护、详情展示、深链接、健康检查、manifest 和图标。Chrome 安装资格检查无错误，未执行实际安装。
- [时间测试](../../tests/timing.test.ts)检查跨年时间和分支耗时。[浏览器测试](../../tests/browser.ts)还核对主题切换与持久化，截获 Clipboard API 调用以核对复制的证据原文，并验证 HTML 和文件路径按纯文本展示。
- 暂缓版本 9 的详情响应，在第 8 条画面点击已读，确认第 9 条仍未读。另测不同浏览器隔离、冷备恢复与相同序号的新分支，区分服务断线和 Agent 静默，终态不报静默。
- [CLI](../../tests/cli.test.ts)核对默认完整回放和分批续播。[MCP 集成](../../tests/integration.test.ts)逐条核对回执、扩展字段、重启、冲突、幂等与最终验收。[旧版样例](../../tests/fixtures/legacy.ndjson)保留不传扩展字段的提问与答复流程。
- [并发测试](../../tests/load.test.ts)使用两个客户端交叉写入 10 项任务，每项 100 条。成功 1,000 次，失败 0 次，额外 POST 0 次。逐任务读回并核对连续序号。[HTTP](../../tests/http.test.ts)和[存储测试](../../tests/store.test.ts)覆盖严格字段校验、`start` 的 `project`/`parent_task` 校验（跨项目或缺失父任务返回 `409 INVALID_PARENT_TASK`）、未迁移 `user_version=1` 旧快照、无效父节点、失败和取消、丢回执、回滚、锁等待与冷备恢复。

## 任务切换与诊断验证

- `rust/src/store/rollover/tests.rs` 验证 500 个任务和 10,000 条事件的 `EXPLAIN QUERY PLAN` 索引读取、`sitrepd.sqlite` 第二次写入回滚、权限撤销后与目标被占时的隐私复查、其他变更前的项目不匹配拦截以及缺失一条事件的切换记录。
- `rust/src/session/storage.rs` 验证 `session-links.sqlite` 的第二次写入回滚。
- `rust/src/outbox.rs` 验证加锁状态下的首次队列创建与歧义重复键记录。
- `rust/tests/rollover.test.mjs` 检查请求 ID 中嵌入的 64 位十六进制串、端口被其他目录占用（`503 SERVICE_UNAVAILABLE`）、同目录换库或 HTTP 数据库 ID 不匹配（`409 DATABASE_CHANGED`）。还覆盖同任务 ID 的 `ENDPOINT_MISMATCH`、指针提前指向未提交的后继任务（`409 BINDING_CHANGED`）、后继任务推进后冷重启、同版本任务指针保存前后崩溃、队列损坏及回执丢失后重试被拒。
- `rust/tests/rollover-concurrency.test.mjs` 验证完全相同的并发重试、版本竞争、跨轮次会话恢复和保留前缀单事件关联。单事件会话接口对 `ro-fin-*` 和 `ro-st-*` 返回 `409 SESSION_LINK_CONFLICT`。
- `tests/boundary.test.ts` 验证 49/50 事件、23/24 阶段、隐私过滤后的项目大小写，并通过转发服务器核对诊断请求次数，确认 `begin`、`begin_task`、`report_update` 和 CLI 更新均不请求任务列表，完整 `doctor` 复用一次现有列表，仅召回模式只做一次完整健康读取。
- `tests/init.test.ts`、`tests/lifecycle-config.test.ts` 与 `rust/src/skill.rs` 验证 LF、CRLF、BOM 升级路径及用户编辑冲突。
- `tests/browser.ts` 验证被拒状态切换和持久化关联任务。

运行大历史索引测试，可在 500 个任务和 10,000 条事件的规模下检查 `EXPLAIN QUERY PLAN`。

```sh
cargo test --manifest-path rust/Cargo.toml indexed_large_history -- --nocapture
```

运行完整测试套件与浏览器测试可使用仓库标准命令。

```sh
npm test
npm run test:browser
```

## 检索功能验证

专项检查覆盖 Rust 检索逻辑、认证作用域、配对浏览器拒绝、工作区与策略变更、数据库替换、陈旧结果抑制、恶意响应处理、MCP 工具组合以及并发场景。

先构建项目，再执行专项检索测试。

```sh
npm run build
node --test rust/tests/recall*.test.mjs dist/tests/privacy.test.js
cargo test --manifest-path rust/Cargo.toml --locked --release --bin sitrepd store::recall -- --nocapture
```

测试使用 50,000 条回执，核对查询实际读取的 5,761 行事件记录，包括重复读取的行。

完整验证命令为 `npm test` 和 `npm run test:browser`。

## 本地验证范围

本地未实测 Linux 与 macOS 运行环境、实际 SSH 连接、Edge 浏览器和实际安装过程。本地也未实测真实模型自主执行、真人答复或 30 秒阅读效果。宿主配置与连接记录见[接入说明](./hosts.md#开发自测范围)。
