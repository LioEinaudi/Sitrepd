**English** | [简体中文](docs/zh/CONTRIBUTING.md)

# Contributing to Sitrepd

Welcome! If this is your first open source contribution, a question about the demo or a small docs fix is a good place to start. English and Chinese are both welcome. You can open a pull request without asking first or filing an issue. No agent host or model is required.

Please review our [Code of Conduct](CODE_OF_CONDUCT.md) before participating. Report suspected vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Bugs, Feature Requests, and Feedback

- [Report a bug](https://github.com/LioEinaudi/Sitrepd/issues/new?template=bug_report.yml) when something crashes or behaves unexpectedly. Partial reproduction steps are welcome.
- [Request a feature](https://github.com/LioEinaudi/Sitrepd/issues/new?template=feature_request.yml) with a concrete workflow or handoff scenario.
- [Share feedback in Issue #14](https://github.com/LioEinaudi/Sitrepd/issues/14) for first impressions, quick questions, and handoff experiences.

Before posting logs, sample events, or screenshots, please remove tokens, sensitive file paths, and private project data.

## Design Principles

Keep these boundaries in mind when proposing changes.

- **Local-first single binary.** Sitrepd ships as one native Rust binary combining the CLI, local daemon, MCP stdio server, bundled SQLite, and a TypeScript read-only web canvas.
- **Explicit agent self-reports only.** Sitrepd records events submitted through the CLI or MCP. It never scrapes conversations or collects hidden telemetry.
- **Privacy-conscious and lightweight.** The service listens only on `127.0.0.1` and assumes a trusted single-user machine. Keep deployment simple and avoid extra runtime dependencies.

## Development Environment

Install the following prerequisites and run all commands from the repository root.

- Rust stable toolchain (with `rustfmt` and `clippy` components for CI checks)
- A native C toolchain for building bundled SQLite
- Node.js 22.19+ with npm

## Build and Run Locally

Install JavaScript dependencies and build both the web assets and the Rust binary.

```sh
npm ci
npm run build
```

This produces `rust/target/release/sitrepd` (`sitrepd.exe` on Windows) along with the compiled TypeScript tests. Run `npm run build:rust` to build just the web assets and binary.

To rebuild and launch an interactive demo backed by seeded temporary data, run one of the following commands.

```sh
npm run demo:en  # English
# or
npm run demo     # Chinese
```

Open the URL printed in your terminal and press `Ctrl+C` when finished.

## Tests and CI Checks

Run the core test suite to rebuild the binary and execute Rust and Node tests.

```sh
npm test
```

For web canvas or UI changes, run the Playwright browser suite.

```sh
npm run test:browser
```

The suite uses Playwright’s Chromium or falls back to local Chrome. If neither is installed, run `npx playwright install chromium`.

CI also runs the following checks after the build.

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --all-targets --locked -- -D warnings
node benchmarks/scripts/bench.mjs --smoke
```

See [.github/workflows/ci.yml](.github/workflows/ci.yml) for the complete CI matrix and steps.

## Project Structure

| Path | Role |
| --- | --- |
| `rust/src/` | Rust CLI, local HTTP service, MCP stdio adapter, and SQLite storage |
| `web/` | TypeScript read-only web canvas (L1 map, L2 canvas, L3 inspector) |
| `tests/` | Node integration tests and Playwright browser tests |
| `rust/tests/` | Rust and Node integration tests for the binary |
| `docs/` | English documentation |
| `docs/zh/` | Simplified Chinese documentation |
| `demo/` | Seeded NDJSON demo datasets and demo walkthrough |
| `skills/agent-report/` | Bundled agent reporting skill (`SKILL.md`) |

## Branches, Commits, and Pull Requests

1. Fork the repository on GitHub and create a branch from `main`.
2. Use a short, descriptive branch name such as `fix/canvas-zoom`, `feat/resume-filter`, `docs/zh-setup`, or `chore/ci-cache`.
3. Use Conventional Commits such as `fix(canvas): keep selected node visible on reload` or `docs: clarify Windows build toolchain`.
4. Open a focused pull request targeting `main`. Explain why the change is needed, list the checks you ran, note any known gaps, and attach screenshots for UI changes.

## Documentation Contributions

For docs-only edits, you can skip building the Rust binary. Check wording, command accuracy, relative links, and the corresponding English and Chinese pages when the change affects user-facing behavior.

## Code Review Expectations

Reviews aim to be constructive, concise, and focused on correctness, readability, and alignment with Sitrepd's design principles. If a suggestion is unclear, ask for an example in the review thread.
