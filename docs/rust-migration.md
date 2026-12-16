# Rust backend migration

The reference is `origin/main` at `ad34cd25c54457fdf5007bbd10b157ada69894d9` (#9). The TypeScript entry points, package defaults, [protocol](protocol.md), [host setup](hosts.md) and Web client remain in place.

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
| Web and replay | Shared index, incremental detail, instance changes and read-only asset routes. Bilingual demos replay via MCP. | Unmodified Playwright assertions, legacy fixture and split replay |
