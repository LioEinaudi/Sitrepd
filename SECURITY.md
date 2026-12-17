# Security Policy

## Reporting a Vulnerability

Use [GitHub’s private vulnerability reporting form](https://github.com/LioEinaudi/Sitrepd/security/advisories/new) to report a suspected vulnerability.

Avoid opening public issues or pull requests for suspected vulnerabilities, and remove any tokens, secrets, sensitive paths, or private project data before submitting logs or reproduction files.

## What to Include

- The affected Sitrepd release tag or Git commit
- Steps to reproduce or a minimal proof of concept
- What an attacker could do
- Any suggested fix or mitigation if you have one

## Trust Boundary

Sitrepd is designed as a single-user local tool. The daemon listens only on `127.0.0.1`, stores explicit agent self-reports in local SQLite, and serves a read-only web canvas. Reports involving unintended network exposure, cross-site scripting or unsafe rendering in the web canvas, unsafe file or path handling, or command execution risks in the CLI, MCP server, or install scripts are especially relevant.

---

# 安全策略

## 报告安全漏洞

请通过 [GitHub 漏洞报告表单](https://github.com/LioEinaudi/Sitrepd/security/advisories/new)私密报告安全漏洞。

请勿通过公开 Issue 或 Pull Request 披露疑似漏洞。提交日志或复现材料前，请先移除令牌、密钥、敏感路径及私有项目数据。

## 建议提供的信息

- 受影响的 Sitrepd 发布版本或 Git 提交哈希
- 复现步骤或最小复现示例
- 漏洞可能造成的影响
- 如有修复思路或缓解建议，欢迎一并说明

## 信任边界说明

Sitrepd 面向单用户本机环境设计。服务仅监听 `127.0.0.1`，在本地 SQLite 中保存 Agent 主动上报的事件，并提供只读 Web 画布。如果发现意外监听非本机地址、Web 画布中的 XSS 或不安全渲染、不安全的文件路径处理，以及 CLI、MCP 服务或安装脚本中的命令执行风险，请通过上方表单私密反馈。
