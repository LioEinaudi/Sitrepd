# Rust backend migration

The migration and benchmark baseline was `ad34cd25c54457fdf5007bbd10b157ada69894d9` (#9). The final compatibility run also includes the Sitrepd branding changes from `d602637` (#10). The TypeScript entry points, package defaults, [protocol](protocol.md), [host setup](hosts.md) and Web client remain in place.

## Acceptance matrix

| Area | Observable behavior in the TypeScript reference | Rust verification |
|---|---|---|
| Protocol | Eight strict event shapes. JS safe integers, UTF-16 input limits, code-point summaries, two 16 KiB checks. Sub-agent control rejected before field validation. | Negative and boundary requests, cross-language payload comparison |
| Writes | Authenticate non-browser clients on loopback. Check ID before version, then parent links and state. Commit event and snapshot together. | HTTP tests, cold handovers, rollback and conflict tests |
| Storage | Exclusive service owner, STRICT v1, WAL, FULL, foreign keys, 1 s busy timeout. Missing phase triggers old-state recovery. Explicit null means no current phase. | Inspect stopped copies, recover old snapshots and compare persisted bytes |
| #5 tracking | Install skill independently, preflight both instruction files, preserve user text and line endings. Remove only matching local pointer. | CLI tests in temporary projects |
| #6–8 isolation | Explicit ID precedes environment then matching pointer. Start ignores environment ID. Pinned writes select their own service and author. Only confirmed main-thread switches can sync a still-matching pointer. | Two endpoints, identical IDs, rebind and retry, stale lock, no-bind |
| Task state | Branches retain their own actor and plan. Issues and versions remain global. A resolve defaults to adopted only in derived state. Visual stages, current phase and handoff groups follow separate rules. | Compare snapshots after each step and replay interleaved branches |
| #9 handoff | Historical, compact, recent and full briefs. Preserve evidence, pending work, abandoned paths, pinned commands and safe encoded options. | Compare JSON and rendered handoffs, exercise prompt input |
| Client and MCP | Three transport attempts with the same body. Only CLI automatic writes may rebase twice. Two flat tools with structured and text responses. Only opted-in writes can bootstrap. | Real SDK calls, lost response and invalid receipts |
| Lifecycle | Bind before opening storage. Check directory, port, PID, start time, instance and token on managed shutdown. Never stop a foreground server. | Process tests, restart, stale owner and wrong-instance checks |
| Web and replay | Shared index, incremental detail, instance changes and read-only asset routes. Bilingual demos replay via MCP. | Shared Playwright checks with actual server PID, legacy fixture, and split replay |

## Build and run

Install a stable Rust toolchain with a native C compiler and the Node version required by package.json. In a fresh checkout run `npm ci` once. From the repository root, **`npm run build:rust`** runs the existing TypeScript build and then a locked Release build. The resulting executable is `rust/target/release/sitrepd-rust` (add `.exe` on Windows). Keep the shared Web build step when making UI changes.

```sh
# Run each temporary demo in a separate terminal
node dist/src/cli.js serve --temp --demo --seed --port 4417
rust/target/release/sitrepd-rust serve --temp --demo --seed --port 4418

# Stop the Rust demo before reusing its port for a persistent service
rust/target/release/sitrepd-rust up --port 4418 --data-dir "$HOME/.local/share/sitrepd-rust"

# When finished, stop the managed service
rust/target/release/sitrepd-rust down --port 4418 --data-dir "$HOME/.local/share/sitrepd-rust"
```

For persistent use choose an absolute, private data directory outside the checkout and use the same endpoint in every session. The [MCP host](hosts.md#configure-the-mcp-adapter) launches the stdio adapter and keeps it running. Put `sitrepd-rust` on its PATH or pass the absolute executable path as `command`. Supply `mcp`, `--port`, `4418`, `--data-dir` and the expanded absolute directory path as separate arguments. `--auto-start` is opt-in. Both adapters retain the MCP server name `sitrepd`.

The executable embeds the compiled modules, static assets, three NDJSON samples and the original Skill. Its runtime requires no Node, npm or Python. Git is required for pointer privacy checks in a checkout. On a Rust-only host the shared Skill and initialization fence still spell the generic command `sitrepd`. Provide that name in the host's private PATH if using those instructions. Generated Rust handoffs explicitly use `sitrepd-rust`. No aliases or host-wide settings are installed automatically.

## Ownership and compatibility

1. The CLI, MCP adapter and replay client send reports to one authenticated HTTP endpoint. Replay launches this same executable in MCP mode. The official rmcp SDK handles negotiation and framing. The flat tool descriptors in `rust/src/tools.json` are compared to live TypeScript discovery in the test suite. Handlers receive the complete argument map before validation.
2. Tokio and Hyper handle connections with Axum request and response types. The service binds IPv4 loopback before initializing credentials and storage. It applies the same browser read-only rules, Host and Origin checks, credential guard and asset allow-list. Local readers can access reports without a token. Continue to use a private machine or a loopback SSH tunnel. Never include secrets in reports.
3. The server loads the bearer credential at startup. Clients read it on each attempt. The daemon owner record is checked against live health before an instance-bound shutdown. The Rust build ID is the first 12 SHA-256 hex digits over the Rust source tree, build script, manifest, lock, Web inputs and outputs, demos and Skill in sorted path order with a Rust-specific prefix. This distinguishes the two builds even at equal package versions. Changing a build does not restart a resident service.
4. A serialized blocking section owns the rusqlite connection. The exclusive file lock spans service lifetime. A write uses BEGIN IMMEDIATE, checks the snapshot and duplicate before conflicts, inserts an event and upserts the snapshot before commit. Foreign keys are deferred for the first event. No batching changes commit boundaries. The ordered v1 validator constructs payloads in schema order. Missing keys stay missing, including an implicit branch outcome.
5. The public snapshot omits the private stage cursor. Old incomplete snapshots recover counts and main-thread fields from historical events in sequence order, cache by version and leave the database untouched. Complete snapshots retain existing counts, including older stage-count conventions. A branch issue still blocks a successful finish. A visual parent does not automatically make an event a sub-agent report.
6. The pointer stores a task, endpoint and optional defaults. Updates use a lock and a same-directory replacement. Explicit and environment pins select services independently. Confirmed main-thread phase changes recheck the binding inside the lock. A failed bind after a committed start is recoverable with `use`. The CLI retries network uncertainty with identical bytes. Only a confirmed version conflict permits two extra automatic rebases. Explicit base versions and raw MCP writes stay pinned.

## Switching safely

The two implementations share defaults. Use separate ports **and** directories for concurrent use. For a handover, stop the owner, retain a cold backup with any SQLite sidecars, and open a copy under the other backend. Keep the previous copy until snapshots, latest sequence and a duplicate receipt have been verified. Never merge two divergent copies. The compatibility harness exchanges only synthetic databases after shutdown, generates fresh credentials and does not read user history.

## Verification commands

```sh
npm test
npm run test:browser
cargo fmt --manifest-path rust/Cargo.toml --check
cargo clippy --manifest-path rust/Cargo.toml --all-targets --locked -- -D warnings
npm run test:rust
```

The Rust target builds Release, runs Cargo tests, then runs the shared process suites, cross-language tests and Playwright. `tests/backend.ts` selects the process with `SITREPD_TEST_RUST`. The default remains the original TypeScript fixture. Browser PID checks compare the actual server PID. On Windows, forced termination of the test-only foreground fixture is followed by a WAL checkpoint on the stopped temporary database before the backup test copies it. Managed handovers use graceful shutdown. The cross-language suites independently compare payload bytes, normalized responses, stage grouping, errors, HTML-facing summaries, handoff text and cold database contents.

## Validation and residual differences

The Windows runs passed 125 TypeScript tests, 28 Rust unit tests, three Rust lifecycle integration tests and 27 browser tests per backend. The Rust black-box run passed all 63 checks, comprising 55 shared process tests, seven cross-language tests and one standalone deployment test. The last test copies only the executable to a temporary directory and limits PATH to that directory. It replayed 24 events across four tasks, installed the Skill and matched the Web assets and Skill byte for byte. Formatting, all-target Clippy with warnings denied and the locked Release build passed. Test inputs were synthetic. The older snapshots were constructed from v1 records and previous field layouts. No production backup was used.

The review covered wrong-service pins, stale locks, parent checks, replay, malformed responses and shutdown. Two Windows-only native calls are isolated and documented. Clearing inheritance on the CLI's standard handles prevents detached daemons from keeping a calling process's pipes open. The health socket disables SYN retransmission on loopback and still requires explicit connection refusal before launching a daemon. If Winsock cannot set the option, its longer fallback deadline applies.

- JavaScript accepts isolated escaped UTF-16 surrogate code units in JSON. Rust strings require Unicode scalar values. Such malformed input or damaged legacy records can fail JSON decoding. Valid supplementary characters, UTF-16 limits, Unicode summaries and JSON escapes are covered. Extremely deep nesting and overflowing JSON number literals can also fail at the Rust parser before schema validation.
- The Rust binary owns its own help text and tool schema. Keep the discovery and shared black-box suites in the release checklist whenever the v1 contract changes. Optional fields and historical state must remain readable independently of the current write schema.
- No Linux or macOS execution, real SSH forwarding, global host installation or autonomous model session was part of this run. On Unix a desktop opener is optional. On Windows the executable targets the MSVC runtime. Verify deployment on a clean target system before making it the default.

See [performance measurements and recommendation](benchmark.md).
