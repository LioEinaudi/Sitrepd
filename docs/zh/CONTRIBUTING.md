[English](../../CONTRIBUTING.md) | **简体中文**

# Sitrepd 贡献指南

欢迎参与 Sitrepd！如果这是你第一次参与开源，可以从提出一个演示中的疑问、改正一处文档错误开始。中英文都欢迎。你可以直接提交 PR，无需事先申请或创建 Issue，也不需要安装 Agent 宿主或模型。

参与前请阅读[行为准则](../../CODE_OF_CONDUCT.md)。如涉及安全漏洞，请按[安全策略](../../SECURITY.md)私密上报，避免在公开 Issue 中披露。

## 反馈问题、提建议与交流体验

- 遇到崩溃或异常行为，请使用[问题报告表单](https://github.com/LioEinaudi/Sitrepd/issues/new?template=bug_report.yml)。复现步骤不完整也可以提交。
- 有工作流改进或新功能想法，请使用[功能建议表单](https://github.com/LioEinaudi/Sitrepd/issues/new?template=feature_request.yml)描述实际使用场景。
- 想分享初次体验、交流任务交接经验或问个简单问题，欢迎在 [Issue #14](https://github.com/LioEinaudi/Sitrepd/issues/14) 留言。

提交日志、示例事件或截图前，请务必移除令牌、敏感路径和私有项目数据。

## 设计原则

提出改动或设计方案时，请留意以下核心边界。

- **本地优先，单文件部署。** Sitrepd 将 CLI、本地守护进程、MCP stdio 服务、内嵌 SQLite 和 TypeScript 只读 Web 画布打包为单个 Rust 原生可执行文件。
- **由 Agent 主动汇报。** Sitrepd 仅保存 Agent 通过 CLI 或 MCP 主动提交的事件，不做会话抓取，也没有隐藏遥测。
- **隐私友好且部署轻量。** 服务面向可信的单用户环境，只监听本机回环地址（`127.0.0.1`）。请保持部署简单，避免增加运行时依赖。

## 开发环境

请先准备以下工具，并在仓库根目录执行后续命令。

- Rust 稳定版工具链（如需对齐 CI 检查，同时安装 `rustfmt` 和 `clippy`）
- 用于编译内嵌 SQLite 的本地 C 工具链
- Node.js 22.19+ 及 npm

## 本地构建与运行

安装前端与测试依赖，并构建 Web 资源和 Rust 二进制文件。

```sh
npm ci
npm run build
```

构建完成后会生成 `rust/target/release/sitrepd`（Windows 为 `sitrepd.exe`）和编译后的 TypeScript 测试文件。如果只需要构建 Web 资源和主程序，可以运行 `npm run build:rust`。

任选一条命令重新构建并启动交互演示。示例数据写入临时数据库。

```sh
npm run demo     # 中文
# 或
npm run demo:en  # 英文
```

在浏览器打开终端打印的地址即可体验，按 `Ctrl+C` 退出。

## 测试与 CI 检查

运行核心测试套件，会自动重新构建并执行 Rust 和 Node 测试。

```sh
npm test
```

改动 Web 画布或界面交互时，请运行 Playwright 浏览器测试。

```sh
npm run test:browser
```

测试优先使用 Playwright 的 Chromium，找不到时会尝试本机 Chrome。如果两者都没安装，请运行 `npx playwright install chromium`。

构建完成后，CI 还会检查格式、运行 Clippy 和基准冒烟测试。

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --all-targets --locked -- -D warnings
node benchmarks/scripts/bench.mjs --smoke
```

完整流程与平台矩阵见 [.github/workflows/ci.yml](../../.github/workflows/ci.yml)。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `rust/src/` | Rust CLI、本地 HTTP 与 MCP stdio 服务及 SQLite 存储 |
| `web/` | TypeScript 只读 Web 画布（L1 任务树、L2 执行画布、L3 节点详情） |
| `tests/` | Node 集成测试与 Playwright 浏览器测试 |
| `rust/tests/` | 针对可执行文件的 Rust 和 Node 集成测试 |
| `docs/` | 英文文档 |
| `docs/zh/` | 简体中文文档 |
| `demo/` | 预置 NDJSON 演示数据与演示说明 |
| `skills/agent-report/` | 内嵌的 Agent 汇报 Skill（`SKILL.md`） |

## 分支、提交与 Pull Request

1. 在 GitHub 上 Fork 仓库，并从 `main` 分支拉出新分支。
2. 分支名保持简洁明了，例如 `fix/canvas-zoom`、`feat/resume-filter`、`docs/zh-setup` 或 `chore/ci-cache`。
3. 提交信息遵循 Conventional Commits，例如 `fix(canvas): keep selected node visible on reload` 或 `docs: clarify Windows build toolchain`。
4. 向 `main` 发起聚焦单一主题的 Pull Request。说明改动动机、执行过的测试及未覆盖部分，涉及界面改动时附上截图。

## 文档贡献

仅修改文档时无需构建 Rust 程序。重点核对表述是否清晰、命令是否准确、相对链接是否有效，涉及面向用户的改动时请同步检查中英文页面。

## 代码评审预期

评审以建设性、简洁直接为原则，重点关注正确性、可读性以及是否契合项目设计边界。如果不确定如何修改，可以直接在评审讨论中请对方举例。
