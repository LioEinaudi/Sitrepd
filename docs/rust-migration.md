# Sitrepd single-binary architecture and v0.3.0 cutover

Rust became the sole backend in v0.3.0, consolidating Sitrepd into one native executable. That binary bundles the HTTP service, CLI, managed daemon, MCP adapter, replay client, compiled TypeScript canvas, demo data, and reporting Skill. The local Git tag `v0.2.0-dual-archive` preserves the retired TypeScript service, differential tests and [paired benchmark](benchmark.md).

## Build and run

For everyday use, put the extracted executable on PATH or use its absolute path. It requires no Node.js, npm, Python or Rust installation. Git is used for exclusion checks inside a Git workspace.

```sh
sitrepd serve --temp --demo --seed --lang en --port 4418
```

To build from source, use Rust stable, a C compiler for bundled SQLite and Node.js 22.19+ with npm. From the checkout run `npm ci` and `npm run build`. The executable is `rust/target/release/sitrepd` (`.exe` on Windows). For an application-only build use `npm run build:rust`. To install with Cargo, run `npm run build:web` followed by `cargo install --path rust --locked`.

- [Web types](../web/types.ts) describe the v1 wire format without runtime imports. [The asset allow-list](../rust/src/assets.rs) serves the compiled modules and static files from memory. Add new modules to this list.
- [The build script](../rust/build.rs) embeds a 12-character SHA-256 fingerprint over sorted Rust inputs, build configuration, Web sources and outputs, demos and Skill. Rebuild and restart after changing any embedded file.
- [The npm launcher](../scripts/sitrepd.mjs) forwards source-checkout commands and stdio to the Release binary. Only development tools and tests use npm packages.

## Upgrade from v0.2.0

1. Pause writes. Stop the old managed service with `sitrepd down` or press `Ctrl+C` in the foreground terminal. Keep a [cold backup](operations.md#cold-backup--restore) of the database with any WAL sidecars. Protect the existing `write.token`. Keep each workspace's `.sitrepd/current.json` in place.
2. Install the new binary and point [MCP hosts](hosts.md#configure-the-mcp-adapter) to `sitrepd` with `mcp` as the first argument. Pass options as separate arguments. Use `--auto-start` only for opt-in startup on writes.
3. Run `sitrepd restart` and `sitrepd status` with the same port and data directory as before. The new service reuses the v1 database and credential. No schema conversion or re-import is required. Both `status` and `up` suggest a restart if the version or build is missing or different.
4. Run `sitrepd install-skill --all`, then `sitrepd init` in each tracked repository. Reopen host sessions and refresh the browser. Check the latest task version with `sitrepd resume --compact` before resuming reports.

Only one service can own a directory. For a rehearsal, stop the original first and use a cold copy, a different port and a separate temporary workspace. Retain the original backup until verification is complete. Never merge divergent database files.

## Request path and compatibility

| Boundary | Implementation and invariant |
|---|---|
| CLI and MCP | The official `rmcp` SDK handles stdio. One `tools/list` request returns all five [MCP tools](protocol.md) with flat JSON inputs. Replay launches the same executable as a client of the managed or foreground service. Only the HTTP service writes to SQLite. |
| HTTP and privacy | Tokio and Hyper with Axum request and response types bind IPv4 loopback. Host, Origin, browser and credential guards protect writes. Local reads are visible to other processes on the machine. No telemetry, activity inference or path inspection of reported files. |
| Event validation | Serde and the Rust validator enforce strict event shapes, safe integers, UTF-16 field limits, byte limits and canonical field order. Invalid UTF-8 or an unpaired surrogate escape yields `400 INVALID_JSON`. Deeply nested JSON and overflowing numeric literals can also fail during decoding. See [protocol v1](protocol.md). |
| SQLite | One serialized rusqlite connection uses bundled SQLite, STRICT tables, `user_version = 1`, WAL, FULL sync, foreign keys, a one-second busy timeout and exclusive ownership. An immediate transaction commits an event and snapshot together. Unknown schema versions fail closed. |
| Idempotency | Check event ID and canonical content before base version. Exact retries preserve the original sequence. Conflicting IDs, stale versions, invalid parent links and invalid transitions leave storage unchanged. Transport retries reuse the body. On a confirmed `VERSION_CONFLICT`, the CLI and `report_update` retry up to twice when `base_version` is omitted. `report_event` never changes the version. |
| Historical reads | Ordered events restore missing stage, problem and branch state. GET does not rewrite old snapshots. Complete historical counts remain authoritative. The next accepted event persists the updated snapshot. |
| Task isolation | Explicit task IDs take priority over environment pins and matching pointers. `start` ignores inherited task IDs. `--no-bind` preserves existing bindings. Branches cannot ask, answer or finish, or replace trunk actor, plan or phase. Workspace changes use lock recovery and same-directory replacement. |
| Handoffs | Compact, recent and full output preserve evidence, blockers, abandoned branches, pending questions and command options. Generated commands use `sitrepd`. Historical lookup is read-only. |
| Lifecycle | The daemon matches directory, port, PID, start time, instance and token before shutdown. Foreground servers cannot be stopped through managed commands. New Unix directories use 0700 and credentials use 0600. Windows relies on directory ACLs. |

## Validation and residual differences

The archived JavaScript decoder could replace malformed UTF-8 with replacement characters and accept unpaired UTF-16 escapes. Sitrepd v0.3.0 returns `400 INVALID_JSON` for these inputs. Excessive nesting and numbers outside the decoder's range can fail before field validation, so the error code can differ from v0.2.0. Field lengths still count UTF-16 code units. These checks apply to new requests and leave stored snapshots unchanged.

## Verification commands

```sh
npm ci
npm run build
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --all-targets --locked -- -D warnings
npm test
npx playwright install chromium
npm run test:browser
node benchmarks/scripts/bench.mjs --smoke
```

Cargo runs native unit and process tests. Node's test runner drives the executable, exercises Web logic and checks archived synthetic v0.2.0 payloads, snapshots, MCP contracts and handoff outputs. `SITREPD_BIN` selects a test executable built from the same sources. The standalone test copies one executable to a temporary directory and removes external tools from PATH. Playwright uses the same service and embedded assets. See the [test record](verification.md) and [benchmark instructions](../benchmarks/README.md).

[CI](../.github/workflows/ci.yml) defines Ubuntu, macOS and Windows checks. The [release workflow](../.github/workflows/release.yml) builds Linux and macOS archives for both x86-64 and ARM64, plus a Windows x86-64 archive, verifies the extracted files and combines SHA-256 checksums. Manual runs produce artifacts. Only a pushed `v*` tag publishes a GitHub Release.
