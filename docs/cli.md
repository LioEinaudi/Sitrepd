English | [简体中文](zh/cli.md)

# Sitrepd CLI Reference

Both the CLI and the MCP stdio adapter send events to one local HTTP service per data directory on `127.0.0.1` and authenticate writes with `report.token`. The CLI can resolve the target task from a workspace pointer. MCP `report_event` and `get_task` require an explicit `task_id`. The [task tools](protocol.md) `report_update` and `get_handoff` also accept an explicit `workspace` bound to a task on the same service.

For the built-in adapters and `--generic` setup, see [Host Setup & Agent Workflow](hosts.md). For managed daemon operations, security, and backup procedures, see [Daemon, Security & Storage](operations.md). For wire schemas and HTTP/error codes, see [Event Protocol v1](protocol.md).

## Project-first setup and shared flags

Start project onboarding with `sitrepd install-skill --project .`, `sitrepd enable`, and `sitrepd doctor`. For `install-skill`, `--project .` selects the nearest Git root or the current directory outside Git. Omit it only for a user-wide installation.

`init`, `enable`, `disable`, `install-skill`, and `uninstall` accept `--dry-run` and `--force`. Inspect planned changes with `--dry-run` before forcing.

- Modified Skills or custom fenced instructions raise conflicts.
- Broken or duplicate fences require manual repair.
- Optional hooks fall back on ambiguous or modified settings.
- `--force` backs up and replaces edited Skills or valid fences. For hooks it affects only recognized managed handlers.

## Lifecycle command matrix

| Command | Key options | Behavior |
| --- | --- | --- |
| `untrack` | `--workspace`, `--port`, `--data-dir` | Clears `.sitrepd/current.json` only |
| `disable` | `--dry-run`, `--force`, `--remove-hooks` | Turns tracking off and clears the pointer, with optional hook removal |
| `down` | `--port <port>`, `--data-dir <dir>` | Stops a verified managed daemon only |
| `uninstall` | `--workspace <dir>`, `--port <port>`, `--data-dir <dir>`, `--dry-run`, `--force`, `--global-skills` | Removes project hooks, fenced instructions, Skills, config, and pointer. Keeps other content, backups, daemon, binary, and SQLite. Removes global Skills only when `--global-skills` is passed |
| `rollback` | `--workspace <dir>`, `--list`, `--dry-run`, `--id <id>` | Restores project files only, defaulting to the latest snapshot. Refuses all changes if post-change hashes or expected absence mismatch |
| `purge-history` | `--confirm`, `--port <port>`, `--data-dir <dir>`, `--dry-run` | Offline only. Requires `--confirm` even with `--dry-run`. Use the same explicit `--port` and `--data-dir` as `down`. Deletes the event database, its WAL and SHM files and any [session database and companions](operations.md#session-traceability). Clears queued reports and preserves scoped tokens. Never runs automatically |

## Backups and doctor output

Project mutations create snapshots under Git-excluded `.sitrepd/backups/<id>/` with `manifest.json` and raw originals (may contain secrets), paired with ownership hashes in `.sitrepd/managed.json`, using `0700`/`0600` on Unix or private ACL on Windows. Global Skill backups are stored separately under `~/.local/share/sitrepd/skill-backups/` with `managed-skills.json` in the parent directory. Keep both directories private.

In `sitrepd doctor --json`, `security` includes `tokens` (presence only), `permissions`, `git_excluded`, `managed_conflicts` relative paths, `backups_count`, `read_auth`, `legacy_write_token`, and `privacy`. Output never includes token values or backup contents.

## Explicit Reconciliation and Reporting Health

Run this command on the original service to reconcile queued reports in order. It verifies the database and task before replay.

```sh
sitrepd flush [--workspace <dir>] [--port <port>] [--data-dir <dir>] [--json]
```

`sitrepd flush` does not run a background worker, change task bindings, or auto-start the service.

`sitrepd doctor --json` and `sitrepd status --json` add a read-only `reporting` object without exposing queue payloads or paths.

- `reporting.state` reports `disabled`, `invalid_binding`, `untracked`, `service_unavailable`, `not_reported_yet`, `task_not_found`, `ended`, `freshness_unknown`, `silent`, or `healthy`. `silent` applies only to `running` or `waiting` tasks when the time since the last report, measured on the authenticated server clock, strictly exceeds `stale_seconds` (default `1800`). Branch reports advance freshness, and silence does not mutate state or exit with failure.
- `reporting.hooks` reports `configured`, `start_only`, or `degraded_hooks` per `codex`, `claude`, `agy`, and `generic`.
- `reporting.delivery.state` reports `unknown`, `blocked`, `pending_delivery`, or `clear` alongside `pending_count`, `blocked_count`, `expired_count`, and `verification_count` scoped to the workspace and endpoint.

For compact handoffs (`sitrepd resume --compact <task_id>`), JSON and Markdown outputs are each limited to 14,000 UTF-16 units and include `methods_without_outcome` (at most four latest methods with no explicit outcome or linked result or resolution) plus `omitted_methods_without_outcome`.

When a write returns `DELIVERY_UNCONFIRMED`, treat the call as unsuccessful even if queued. Inspect `delivery`, `queued`, `retryable`, `task_id`, `event_id`, and `base_version`, then run `sitrepd flush` and inspect task history before retrying. Once the server confirms receipt, do not resend the event even if local synchronization fails.

If a privacy or authorization rejection blocked a queued report, restore access first. After checking history, you can explicitly retry the identical report with the original `--event-id` and `--base-version` or the corresponding `report_update` fields. The task version, phase and policy must still permit it. `flush` alone never resends blocked reports.

## Terminal interface

```sh
sitrepd tui [--workspace <dir>] [--port <port>] [--data-dir <dir>]
```

Running `sitrepd` with no arguments opens the terminal interface when both stdin and stdout are terminals. Redirecting either stream keeps no-argument foreground `serve`. Leading server flags and explicit `sitrepd serve` continue to run the server, help flags remain unchanged, and stdio integrations use `sitrepd mcp`. Running `sitrepd tui` when either stdin or stdout is not a terminal exits with status `1`.

### Keyboard reference

- Navigation and focus — `Tab` and `Shift+Tab` cycle focus across the Projects and Standalone task tree, receipt-order nodes (including methods and subagents), and the detail inspector. Arrow keys or `h`, `j`, `k`, and `l` move, collapse, expand, and scroll. `Enter` opens a task or inspector. `Esc` goes back or cancels. `?` opens help.
- Search and filters — `/` searches permitted node content, and `Enter` ends text input. `1` filters problems, `2` filters methods, `3` filters decisions, `4` filters explicit dropped outcomes of any kind, and `0` resets filters. Restricted rows keep sequence order and hide content.
- Selection and preview — `Space` toggles selection on the current node. `e` opens local export preview defaulting to JSON, and `v` opens external visualization preview defaulting to HTML. Inside preview, `c` toggles `--with-context`, `f` switches format to or from Markdown, and `o` edits the output file path.
- Visualization options (`v` preview only) — `a` cycles drivers, `p` edits an optional preference, and `g` sets a generic absolute executable path.
- Preview field editing and confirmation — `Enter` or `Esc` ends field editing, and `Delete` clears the active field. Preview validates inputs without spawning processes or writing files, and output is tied to the current snapshot so any change requires a fresh preview. Press a separate `Enter` to publish without overwriting existing files, or `Esc` to cancel (and request cancellation while visualization is running).
- Service, browser, and exit — `s` starts an offline service. `x` stops and uppercase `R` restarts a verified managed service after `Enter` confirmation. `d` opens read-only doctor and project configuration. `r` refreshes. Outside preview, `o` opens the loopback Web canvas. `q` or `Ctrl+C` quits without stopping the daemon.

### Selection and export example

Press `Enter` on a task. Move through execution nodes with `j` and `k`, press `Space` on each node you want to include, and press `e` to open the JSON export preview. Press `c` to include context or `f` to switch to Markdown, press `o` then `Delete` to replace the default path followed by `Enter` to finish editing, and press `Enter` again to write the file without overwriting an existing one.

## Commands

| Command | Purpose |
|---|---|
| `sitrepd up` / `restart` / `status` / `down` | Start a managed daemon or reuse a matching service, restart a verified managed daemon (or start when offline), inspect status with version and build fingerprint notices, or stop only the managed instance. |
| `sitrepd install-skill [--all] [--claude] [--codex] [--agy] [--generic] [--project <dir>] [--dry-run] [--force]` | Sync only the bundled `agent-report` Skill. The default is all three hosts. `--agy` targets `~/.gemini/config/skills/agent-report/SKILL.md`. With `--project <dir>`, Codex, Antigravity and Generic share `.agents/skills/agent-report/SKILL.md`, written and printed once. Globally, Generic shares `~/.agents/skills/agent-report/SKILL.md` with Codex. `start --project <name>` takes a logical project name. |
| `sitrepd init [--workspace <dir>] [--agents] [--claude] [--agy] [--generic] [--dry-run] [--force]` | Create, append, or update in place the fenced Sitrepd tracking block in `AGENTS.md` and `CLAUDE.md` at the nearest Git root (or selected dir if no Git). `--agents`, `--agy` and `--generic` select `AGENTS.md` once. `--claude` selects `CLAUDE.md`. `--dry-run` previews the edits. `init` never binds a task or enables tracking. |
| `sitrepd start <text> --next <step> [--task <id>] [--project <name>] [--parent-task <task_id>] [--actor <name>] [--subtopic <stage>] [--no-bind] [--open]` | Start the service on demand, ignore `SITREPD_TASK` and generate a new task ID unless `--task` is given, optionally attach `--project` / `--parent-task`, and bind `.sitrepd/current.json`. Pass `--no-bind` with a new `--task` for parallel tasks. |
| `sitrepd rollover` | Close a verified task and start its authorized successor in the same project atomically. See [flags and recovery](#atomic-rollover-and-scale-diagnostics). |
| `sitrepd use <task_id> [--actor <name>] [--subtopic <stage>]` | Bind the workspace pointer `.sitrepd/current.json` to an existing task and remember its `project`. |
| `sitrepd untrack [--workspace <dir>] [--port <port>] [--data-dir <path>]` | Verify the binding against `--port` and `--data-dir` (when given) and remove only the validated `.sitrepd/current.json` pointer; keeps project rules, service data, history, and task state intact. |
| `sitrepd resume [task_id] [--compact [--recent <1-20>] [--actor <name>]\|--full] [--json]` (alias `brief`) | Read a stage briefing without creating a task. Choose `--compact` for a prioritized handoff and one command block, or `--full` for every event in order. |
| `sitrepd progress\|problem\|decision\|ask <text> --next <step>` | Submit progress, problems, technical choices or questions (`--subagent` is allowed only on `progress`, `problem`, `method`, `decision`, and `resolve`). |
| `sitrepd method <text> --next <step>` | Record a distinct technique actually tried. Accepts the reporting flags of `progress` except `--prompt`. |
| `sitrepd resolve <text> --ref <id> --evidence <proof> --next <step>` | Close an open `problem` with re-test evidence. |
| `sitrepd answer <text> --ref <id> --next <step>` | Record a real reply received in the original host session for the pending `ask`. |
| `sitrepd finish <text> [--result done\|failed\|cancelled] [--evidence <proof>]` | End the work on explicit user acceptance or closure without a successor. Omit `--next` and supply `--evidence` for the default result `done`. |
| `sitrepd open [--task <id>]` / `sitrepd pair <code>` | Open the canvas and confirm a matching code, or approve a tab for read-only access. |
| `sitrepd privacy apply` | Sync workspace privacy settings to the service. |
| `sitrepd serve` / `mcp` | Start the foreground HTTP service (add `--temp --demo --seed [--lang zh\|en]` for a demo) or the stdio MCP adapter (`--auto-start` is opt-in). |
| `sitrepd replay <file.ndjson> [--from N] [--to M]` | Replay through MCP to a running service. Line numbers start at 1 and include both endpoints. Replay disables adapter auto-start. |

### Browser Pairing and Privacy

Open a task in the browser on desktop without passing credentials in the URL. Confirm the displayed code before pressing Enter.

```bash
sitrepd open --task task-123
```

Approve a pairing code from SSH or a noninteractive shell on the service host.

```bash
sitrepd pair K7M-4Q2
```

Set the server privacy floor (`minimal`, `standard` or `strict`) via flag or `SITREPD_PRIVACY`.

```bash
sitrepd restart --privacy strict
```

Save a project privacy level in `.sitrepd/config.json`. If the daemon is offline, sync it once the daemon starts.

```bash
sitrepd enable --project App --privacy strict --workspace .
sitrepd privacy apply --workspace .
```

These examples use the default endpoint. For a custom service, pass the same `--port` and `--data-dir` on each command. Use the actual code within 120 seconds. If the project has no name, enabling privacy assigns a `workspace-` identifier.

## Atomic Rollover and Scale Diagnostics

Use `sitrepd rollover` from the main agent when closing a verified deliverable and opening its authorized same-project successor. The command ignores `SITREPD_TASK` and requires four explicit pins so retries and concurrent updates cannot target the wrong task or database.

- `--expect-task <source>` pins the currently bound source task. Replace it with `--no-bind --task <source>` to leave the local binding unchanged.
- `--expect-database <32-lowercase-hex>` pins the target database ID returned by full `doctor` (`service.database_id`) or online `begin`.
- `--base-version <version>` pins the verified source task version as a positive integer less than `9007199254740991`.
- `--request-id <id>` supplies a stable explicit v1 ID for idempotent retries. The ID must contain no secrets or runs of 64 or more hexadecimal characters, even with a prefix.

Pass `--actor`, `--summary`, `--evidence`, `--goal`, and `--next` alongside the pins, plus optional `--detail`, comma-separated `--files`, and `--subtopic` for the successor task.

Replace the example IDs, version and evidence with verified values.

```sh
sitrepd rollover \
  --expect-task tsk-20260401-a1b2 \
  --expect-database 0123456789abcdef0123456789abcdef \
  --base-version 14 \
  --request-id req-rollover-01 \
  --actor main-agent \
  --summary "Completed parser validation" \
  --evidence "npm test passed" \
  --goal "Add streaming export" \
  --next "Define export interface" \
  --subtopic export \
  --files src/export.ts,tests/export.test.ts \
  --json
```

Full `doctor` returns `service.database_id` when online, `task_scale` when a threshold is reached (otherwise `null`), and `project_casing` for authorized case collisions. Online `begin` also includes `database_id`. The `task_scale` object triggers at 50 events or 24 trunk stages (subagent branches do not add stages) and contains `event_count`, `stage_count`, `threshold_reached`, `rollover_ready`, `blocked_by`, and `database_id`. It prompts review only and may also appear on outer `begin`, `begin_task` and `report_update` responses or main-agent non-JSON CLI stderr. Existing five-field raw event receipts and handoffs remain unchanged.

Use `--task` only with `--no-bind` and omit `--expect-task` in that mode. Use `--expect-task=-id` for a leading hyphen. See [retries and recovery](operations.md#rollover-retries-and-recovery).

To keep recovery output safe, the clients reject sensitive source IDs before access and allow verified IDs generated by `begin`. Enable MCP `rollover_task` with `sitrepd mcp --enable-rollover-tool` or `SITREPD_ENABLE_ROLLOVER_TOOL=1` (default 5 tools, 9 with all options). The tool requires `task_id`, `expect_database`, `base_version`, `request_id`, `actor`, `summary`, `evidence`, `goal`, and `next`, accepts optional `no_bind`, `workspace`, `detail`, array `files`, and `subtopic`, and performs no auto-start or offline queuing.

A bound call first checks the pointer’s port and data directory. A fresh write requires the source task `A`. Only a matching finish event at `base_version + 1` on the completed source allows replay when the pointer names the successor `B`, another task `C`, or is absent. Replay always targets `A`. On success the pointer moves from `A` to `B` or stays on `B`, both with `bound: true`.

| Code | Status | Cause and recovery |
| --- | --- | --- |
| `ENDPOINT_MISMATCH` | `409` | The port or data directory differs from the pointer, even for the same task ID. |
| `MISSING_BINDING` | `409` | Fresh bound call found no workspace pointer. |
| `BINDING_CHANGED` | `409` | Fresh bound call found uncommitted successor `B` or unrelated `C`. |
| `DATABASE_CHANGED` | `409` | Local database was replaced or the HTTP database pin did not match. |
| `ROLLOVER_UNSUPPORTED` | `409` | Target service does not advertise `rollover.v=1`. |
| `REQUEST_ID_CONFLICT` | `409` | Same `request_id` was reused with a changed payload or occupied ID. |
| `PENDING_DELIVERY` | `409` | The source outbox is busy, pending, or corrupt. Check `sitrepd flush` and task history. |
| `SERVICE_UNAVAILABLE` | `503` | Service is offline or another data directory owns the port. |
| `DELIVERY_UNCONFIRMED` | `503` | `POST` left delivery uncertain, even after a later refusal. Output carries `request_id`, `previous_task_id`, `task_id`, `base_version`, `expected_database_id`, `finish_event_id`, `start_event_id`, and `session_claim`. |
| `BINDING_NOT_SYNCED` | — | Rollover committed, pointer save failed. Output keeps both validated receipts, all eight coordinates, and `sitrepd use <successor>`. |
| `DUPLICATE_NOT_REBOUND` | — | Replay matched a committed rollover while binding was absent or unrelated, leaving binding untouched with `bound` set to `false`. |

## `sitrepd sync`

Source builds include manual private Git event history sync under `sitrepd sync`. Sync stays off by default, requires Git 2.30 or newer only when invoked, and never runs in the background. Run sync commands inside your workspace.

### Subcommands

- `sitrepd sync init --vault <dir> --remote <url> [--branch <name>] [--project <name>]...` binds one Sitrepd data directory to one empty local vault directory and one private remote URL. `--vault <dir>` and `--remote <url>` are required. `--branch <name>` defaults to `main`. `--project <name>` is repeatable, matches exact project names, and defaults to all eligible projects when omitted. `init` performs no remote access.
- `sitrepd sync status` reads saved settings and compares local history against the last audited local snapshot of the remote. `status` performs no remote access.
- `sitrepd sync pull [--restore]` fetches from the configured remote and imports eligible history. `--restore` rechecks the full target to restore missing event prefixes even after a fast-forward.
- `sitrepd sync push [--adopt-database] [--flush]` publishes local additions to the configured remote. `--adopt-database` accepts the current local database as the local baseline without erasing remote history so a later `pull` can reimport it. `--flush` flushes pending outbox reports online before starting the transfer.
- `sitrepd sync run [--flush]` runs a pull followed by a push using saved settings. `--flush` flushes pending outbox reports online before starting the transfer. On `LEASE_RACE`, `run` re-pulls, audits, and re-plans at most once.

Other subcommands after `init` reuse the saved vault, remote, branch, and project settings. No existing working copy is required.

Use `https://`, `ssh://`, or `[user@]host:path` for `--remote`. Local paths, `file://`, `http://`, `git://`, passwords in URLs, HTTPS user information, queries, and fragments are rejected.

### Common flags

- `--port <n>` sets the local loopback daemon port.
- `--data-dir <dir>` sets the Sitrepd data directory.
- `--workspace <dir>` sets the workspace directory.
- `--dry-run` previews the operation without committing imports or publishing to the remote. Clear pending outbox reports before previewing `push` or `run`. A preview of `pull`, `push`, or `run` may still fetch.
- `--non-interactive` disables interactive credential and SSH prompts.
- `--json` emits machine-readable JSON output.
- `--help` or `-h` prints command usage.

Unknown flags and duplicate single-value flags are rejected.

### Quick example

Replace `https://example.org/team/private-vault.git` and `$HOME/.sitrepd-vault` with your private remote URL and an empty local vault outside the workspace and data directory.

```bash
sitrepd sync init --vault "$HOME/.sitrepd-vault" --remote https://example.org/team/private-vault.git --project Payments
sitrepd sync status --json
sitrepd sync run
```

Between two machines, run `sitrepd sync push` on the source machine, then run `sitrepd sync pull` and `sitrepd resume <task_id> --compact` on the second machine.

### Non-interactive behavior

Configure Git credential helpers, TLS CA settings, or the SSH agent before running non-interactive commands. When `--non-interactive` or `--json` is passed, or when stdin is redirected, Sitrepd sets `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `SSH_ASKPASS_REQUIRE=never`, empty `GIT_ASKPASS` and `SSH_ASKPASS`, `-c core.askPass=`, and SSH `-o BatchMode=yes`.

### JSON output and exit status

On success with `--json`, stdout contains a JSON object with `ok: true` and the following fields.

- `configured` indicates whether sync is initialized for the data directory.
- `branch` names the configured remote branch.
- `project_count` reports the number of configured project filters.
- `dry_run` indicates whether preview mode was active.
- `active_generation` and `last_verified_commit` identify the active local generation and verified remote commit, or `null` when unavailable.
- `outbox_pending`, `pending_export`, and `pending_import` report pending counts. During `status`, pending counts compare against the local snapshot of the remote.
- `conflicts`, `policy_blocked`, and `skipped` count isolated components. These counts do not fail unrelated healthy components, so inspect them even when `ok` is `true`.
- `rolled_back` counts components that failed to commit and can be retried.
- `imported` and `exported` count transferred items.
- `local_committed` and `push_pending` indicate whether local imports were committed and whether a push still remains pending.

On failure, the command exits nonzero. With `--json`, stderr receives a JSON object containing `ok: false`, a fixed error string, and safe counts.

### Common error codes and recovery

- `OUTBOX_PENDING` blocks `push` and `run` until all pending reports are cleared. Pass `--flush` while online or run `sitrepd flush`, then retry.
- `REMOTE_PUSH_FAILED` after `run` imported remote history leaves `local_committed: true` and `push_pending: true`. Check `sitrepd sync status --json` and retry `sitrepd sync run`.
- `REMOTE_URL_MISMATCH` occurs when `git remote get-url --all origin` and `git remote get-url --push --all origin` do not both resolve to the single validated remote URL unchanged. Check for extra `pushurl` settings and Git URL rewrites.
- `LEASE_RACE` stops `push` when the remote branch moved concurrently. `run` retries once automatically by re-pulling, auditing, and re-planning. For standalone `push`, run `sitrepd sync pull` or `sitrepd sync run`.
- `REMOTE_HISTORY_CHANGED` blocks non-fast-forward remote rewrites. Inspect the remote repository before taking further action.
- `VAULT_ALREADY_BOUND` appears when `owner.json` binds the vault to a different physical data directory handle. Copying `sync.json` or the data directory cannot transfer ownership. Initialize a separate empty vault for each data directory.
- `HISTORY_RESET_DETECTED` signals missing or altered recorded history or a replaced local database. Back up and inspect both local and remote histories before running `sitrepd sync pull --restore` or `sitrepd sync push --adopt-database`.
- `SYNC_COMMIT_UNCONFIRMED` signals an ambiguous interrupted commit. Back up and inspect both histories before choosing `pull --restore` or `push --adopt-database`.
- `VAULT_BUDGET_EXCEEDED` stops the operation when an inbound or outbound resource limit is reached. See [./operations.md](./operations.md) for budget details.


## Cross-Project Recall

### Service Flags

Recall is off by default and remains off on automatic startup.

- `sitrepd up --enable-recall` starts a stopped service with recall enabled.
- `sitrepd restart --enable-recall` enables recall on a running managed daemon.
- `sitrepd serve --enable-recall` enables recall in foreground mode.

Never combine `--enable-recall` with `--seed` or `--demo`. Restarting without `--enable-recall` disables recall and retains existing grants.

### Grant Management

Administrators manage source grants explicitly and never through workspace configuration or pointers. Pass explicit `--port` and `--data-dir` for nondefault services. Revocation works even while recall is off.

```sh
sitrepd privacy recall grant --project "Payments"
sitrepd privacy recall grant --project "Payments" --file-signals
sitrepd privacy recall revoke --project "Payments"
sitrepd privacy recall revoke-all
```

`--file-signals` is off by default. It boosts eligible text matches and never reads paths, though file matching may reveal that a file hint matched.

### Querying Recall

```text
sitrepd recall "retry queue" [--kind all|resolution|decision] [--limit 1-5] [--file <rel>]... [--workspace <dir>] [--port <p>] [--data-dir <dir>] [--json]
```

Defaults are `--kind all` and `--limit 3`, with up to four relative `--file` hints. The command is read-only and performs no auto-start, queue writes, or workspace changes. It derives the caller from workspace configuration or a same-service pointer and rechecks privacy. Weak or noise-only queries may yield no items.

### Diagnostics

```text
sitrepd doctor --recall-only [--json]
```

This command reports `state` (`off`, `unconfigured`, `available`, `unavailable`, or `unsupported`), `server_enabled`, `sources_configured`, and `mcp_env_opt_in`. The `mcp_env_opt_in` field describes the local environment only.

## Exporting and Visualizing Nodes

`sitrepd export` and `sitrepd visualize` require explicit selectors and an online authenticated local daemon. Neither command auto-starts the daemon or guesses a target task.

### Task and Connection Resolution

`--task` overrides `SITREPD_TASK`, which overrides a matching workspace pointer. `--workspace` selects the workspace to match. `--port` and `--data-dir` override environment variables and defaults. Workspace pointer fallback runs before defaults only for unpinned tasks.

### Selectors and Context

Selectors are repeatable and merged as a deduplicated union in `seq` order.

- `--nodes '3-8,12,15'` or `--nodes '@e07,@42'` selects explicit node ranges or IDs.
- `--subtree '@e11'` or a numeric sequence follows parent links only.
- `--stage <name>` or `--subtopic <name>` selects one case-sensitive consecutive stage. For `A → B → A`, `--stage A` fails with `AMBIGUOUS_STAGE` listing `1` and `3`.
- `--segment 1` selects a stage segment. Late descendants stay on their original segment.

Context defaults to `--no-context`. Passing `--with-context` adds closures of selected problems and asks, direct progress and resolutions of selected methods and decisions, then recursively follows parents and references and includes the start goal. Output labels selected and context nodes with reasons. Implicit full-task export is refused.

### Formats, Preview, and Prompt

`sitrepd export` supports `--format json|md` (default `json`) and always runs locally with no agent or LLM. JSON output uses `sitrepd.export.v1`, marks untrusted history and self-declared actors, and keeps only links between included nodes.

`sitrepd visualize` requires `--agent` and `--format html|md`. Both commands require `--out` with a matching extension unless `--preview` (alias `--dry-run`) is set.

JSON preview reports version, selections, byte and UTF-16 estimates, approximate token count `ceil(bytes/4)`, privacy status, and output status. Visualization previews also include readiness, argv, instruction, and exact stdin without launching a host or writing files.

Optional `--prompt` sets a layout preference up to 500 characters for `visualize`. Control and bidi characters are stripped. Never put secrets in `--prompt`.

### Limits and Privacy

Selections are capped at 256 total nodes, 32 extra context nodes, 256 KiB local export, 64 KiB framed planner input, and 1 MiB visualization output. `EXPORT_TOO_LARGE` fails without truncation.

Sitrepd enforces a strict privacy floor combining daemon policy, original project policy, and local restrictions. `EXPORT_PRIVACY_BLOCKED` refuses unsafe content. There is no silent redaction and no `--redact` option.

Before a live run, check the [host isolation and approval requirements](./hosts.md#external-layout-planners). The host may send graph structure and the preference to its provider. `codex` and `agy` support preview only. `claude` and `generic` need approval, and `generic` also requires `--command <absolute-native-path>`. Set `--timeout` to 1–600 seconds (default 180). Use `--force` only to replace an existing file intentionally.

```sh
sitrepd export --task my-task --nodes '3-8,12,15' --with-context --format md --out report.md
sitrepd visualize --task my-task --subtree '@e11' --agent codex --format html --preview
```

## Project Tracking

Project tracking stores opt-in settings in `.sitrepd/config.json` (version 1 with `enabled`, optional `project`, `port`, and absolute `data_dir`) at the nearest Git root, or in the selected directory outside Git. Each worktree maintains its own config and `.sitrepd/current.json` binding, and `/.sitrepd/` is added to the Git common directory `info/exclude`.

```text
sitrepd enable [--workspace <dir>] [--project <name>] [--privacy <level>] [--port <port>] [--data-dir <dir>] [--agents] [--claude] [--agy] [--generic] [--hooks] [--dry-run] [--force]
sitrepd disable [--workspace <dir>] [--port <port>] [--data-dir <dir>] [--remove-hooks] [--dry-run] [--force]
sitrepd begin "<goal>" --next "<step>" --actor <name> [--intent auto|continue|follow-up|new|parallel] [--project <name>] [--subtopic <stage>] [--workspace <dir>] [--port <port>] [--data-dir <dir>] [--request-id <id>] [--expect-task <id>] [--open|--no-open] [--json]
sitrepd hook <session-start|resume|compact|stop> [--workspace <dir>] [--managed-v1]
sitrepd hook session-start --host agy --workspace .. --managed-v1
sitrepd doctor [--workspace <dir>] [--port <port>] [--data-dir <dir>] [--json]
```

`sitrepd enable` writes `.sitrepd/config.json` and updates the same rules as `init` without creating a task or starting the service. Preview with `sitrepd enable --dry-run`. To refresh instructions alone, preview `sitrepd init --dry-run`, then run `sitrepd init`.

`--hooks` installs or updates [lifecycle reminders](hosts.md#project-setup-and-lifecycle-hooks) for all three hosts by default. Use `--agents` for Codex CLI, `--claude` for Claude Code, or `--agy` for Antigravity. For Antigravity reports, use `--actor agy`.

Passing only `--generic` to `init`, `enable` or `install-skill` excludes the three default hosts. Combined selectors process and print each shared path once. `sitrepd enable --generic --hooks` succeeds with a notice, uses project instructions and leaves hook settings untouched. For MCP, configure `sitrepd mcp` over stdio manually.

`sitrepd doctor --json` lists each host's instruction file, Skill directories, MCP setup, hook support and status, and session capabilities under `adapters`. For Generic, `adapters.generic.hook_status` is `unsupported` and `adapters.generic.mcp.kind` is `manual_stdio`. The existing `instructions`, `hooks` and `hook_checkpoints` maps are unchanged.

`sitrepd enable --hooks --agy` manages the `sitrepd` entry in `.agents/hooks.json`. Antigravity runs `SessionStart` from `.agents`, so `--workspace ..` selects the project even outside Git. The hook returns fixed text in `injectSteps[0].systemMessage.systemMessage` or `{}` if tracking is off, unconfigured, or the pointer is invalid. A `Stop` reminder would force another model turn, so Sitrepd omits it. In `sitrepd doctor --json`, check `hooks.agy` and the sole `session-start` entry in `hook_checkpoints.agy`.

`sitrepd disable` checks any supplied endpoint, sets `enabled` to `false`, removes `.sitrepd/current.json`, and silences hooks while leaving instructions, the service, and SQLite history intact. Add `--remove-hooks` to remove the managed entries. Use `sitrepd enable` to turn tracking back on. Manual `start` and `use` can still bind a task without enabling tracking, and `untrack` only removes the binding.

`begin` outputs JSON even when `--json` is omitted. `sitrepd begin --prompt` always reads three lines for actor, goal, and next step. Omit the positional goal, `--actor`, and `--next` in this mode. `begin` defaults to `--intent auto`, starts the service on demand only to create a task or check an existing binding, and holds a workspace OS lock from check through write. For `begin`, `status`, and `doctor`, each endpoint option resolves in order from CLI flags, `.sitrepd/config.json`, environment variables, `.sitrepd/current.json`, and defaults.

`begin` returns JSON with `v` set to `1`, containing `action`, `task_id`, `status`, `bound`, `handoff`, `commands`, and `diagnostic`. Inspect `action` before reporting. `handoff` embeds the compact briefing when available. For `running` tasks, `begin` also returns a top-level `reporting_hint` except for `requires_terminal` and `needs_intent`.

- `disabled` or `not_enabled` produces no side effects, even when a pointer exists alongside `enabled` set to `false`.
- `created` creates and binds a task using project defaults when enabled and unbound with `auto` or `new`.
- With a `running` task, `auto` returns `resumed` only when both goals match after splitting on whitespace. Case and punctuation matter, even if another session just created the binding. `continue` explicitly resumes the bound task. Both return a compact handoff and a report command pinned to `--task` and the caller’s `--actor`.
- For a `running` task with a different goal, `auto` returns `action: needs_intent`, `reason: goal_mismatch`, and the bound task’s `task_id`, `goal`, `status`, and `updated_at`. No event is written, the pointer stays in place, and `handoff` is `null`. Choose `continue` for the same task, `new` to switch bindings and leave the old task open, or `parallel` for independent work in the same directory.
- `waiting` blocks even `new` until a real user answer is recorded in the original session via `answer --ref`.
- Terminal tasks (`done`, `failed`, `cancelled`) with `auto` or `continue` return `needs_intent` and two suggestions. Use `follow-up` on a terminal task to link via `parent_task`, or `new` for an independent task (`previous_task_id` is returned when switching).
- `parallel` leaves the workspace binding unchanged even when `waiting` and returns a pinned command.

Keep the endpoint, workspace, and `--expect-task` in the suggested `begin --prompt` commands. If the binding in an enabled workspace moves to another task or disappears, the command returns `binding_changed`. Recheck with `begin --intent auto`.

When retrying explicit `new` or `parallel` calls, pass the same workspace, service, `--request-id`, and payload so Sitrepd deduplicates via the start event. The `--expect-task` check runs before deduplication.

If `action` is `error` and `code` is `DELIVERY_UNCONFIRMED`, the service may have created the task. The response preserves `task_id`, `event_id`, and `base_version`. Run the suggested `doctor` and `resume --compact` commands to check that ID before retrying. Without a `--request-id`, a fresh start can create a duplicate.

`sitrepd doctor` and `sitrepd status` inspect settings, the binding and task, daemon version and build, instructions, and hook configuration without starting the service. These checks cannot verify host trust. For a version or build mismatch, use the suggested `sitrepd restart` command with the same port and data directory. For missing or invalid bindings, missing tasks, or endpoint mismatches, run `sitrepd doctor`, then bind a verified task ID with `sitrepd use` or clear the stale pointer with `sitrepd untrack`. Never infer ownership from the service list.

A legacy pointer works with `begin` without creating a config. A `follow-up` against a running task returns `requires_terminal`. For a `duplicate` retry, check `bound`. A late retry leaves newer bindings intact. If `reported` signals a successful write followed by a binding or read failure, verify the task with `diagnostic` and `commands`. An `error` indicates an operation failed.

## Optional Session Traceability

Session tracing is off by default. To find the host session behind a report, run these commands in a workspace. Replace the sample ID with your own session ID.

```sh
sitrepd enable --session-trace --dry-run
sitrepd enable --session-trace
sitrepd start "Audit" --task audit --event-id e1 --next "Check results" --session-host codex --native-session-id sample-1
sitrepd session locate --task audit --event e1 --json
```

When `start` or `begin` launches a managed daemon, it passes the workspace grants. For an existing daemon, run `sitrepd restart --session-trace`. For a foreground service, stop it and run `sitrepd serve --session-trace`. To permit read-only queries, add `--allow-session-query` when enabling the workspace and starting the service. See [server grants and revocation](operations.md#session-traceability).

Revoke queries with `sitrepd enable --no-allow-session-query` or disable tracing in the workspace with `sitrepd enable --no-session-trace`. Running `sitrepd mcp --enable-session-tools` adds only the read-only `locate_session` and `query_session` tools.

### Link a report

Add `--session-host codex|claude|agy|generic [--native-session-id <id>] [--turn-id <id>]` to `start`, `begin` when creating an event, `progress`, `decision`, `problem`, `method`, `resolve`, `ask`, `answer` `finish` or `rollover`. Choose a session independently for each main, subagent or later report. Omit the flags to skip capture.

Safe IDs must match `[A-Za-z0-9][A-Za-z0-9_.-]{0,127}`, and secret detection rejects suspicious values. When `--native-session-id` is omitted, `codex` reads only `CODEX_THREAD_ID` and `claude` reads only `CLAUDE_CODE_SESSION_ID` if available (inherited environment variables may be stale). `agy` and `generic` accept an explicit `--native-session-id` only. Sitrepd performs no private file scanning, transcript storage, or host execution.

### Inspect Session Links

Each operation requires the separate `session.token` credential. All `session` commands accept `--workspace`, `--port`, `--data-dir`, and `--json`.

- `sitrepd session list --task <id>` returns links for a task.
- `sitrepd session locate --task <id> --event <event_id>` (task may use workspace binding) or `sitrepd session locate --ref <session_ref>` locates a linked session.
- `sitrepd session query --task <id> --event <event_id>` requires separate query opt-in (otherwise returns `SESSION_QUERY_DISABLED`). Built-in hosts have no supported read-only query API and return `unsupported` with location and reason.
- `sitrepd session resume-hint --task <id> --event <event_id>` prints a manual `codex resume <id>` or `claude --resume <id>` command with `auto_resume` set to `false`. `agy` and `generic` return `unsupported`. Automatic resume and continuation are forbidden.

### Failure and Relink Behavior

For an ordinary event, session link metadata is written after the v1 event commit receipt. If linking fails after commit, the CLI prints `event committed, session unlinked` to stderr. Never resend the event to repair a failed link.

Identical relinks return `duplicate: true`. Changed link metadata returns `409 SESSION_LINK_CONFLICT`. Lookup rechecks `task_id`, `event_id`, `seq`, `received_at`, and `subagent`, and returns `SESSION_EVENT_MISMATCH` on mismatched restores.

When a rollover reports `session_warning: SESSION_LINK_NOT_SYNCED`, retry the exact rollover in the same host and native session, even across turns. The `session_claim` depends only on the host and native session ID, excluding `turn_id`. `POST /api/session-links/rollover` can restore one or both missing links. A different native session, an unclaimed pair or a single-event link for `ro-fin-*` or `ro-st-*` returns `409 SESSION_LINK_CONFLICT`.

## Server Flags & Environment Variables

| Flag | Env Var | Default & Behavior |
|---|---|---|
| `--privacy` | `SITREPD_PRIVACY` | `serve`, `up` and `restart` set the server floor to `minimal`, `standard` (default) or `strict`. `enable --privacy` sets the project preference. |
| `--port` | `SITREPD_PORT` | `4317` (valid range `1–65535`). |
| `--data-dir` | `SITREPD_DATA_DIR` | `~/.local/share/sitrepd` (dedicated local persistent directory). |
| `--temp` | — | Creates a fresh temp directory for `serve` (mutually exclusive with `--data-dir`). The directory persists after exit. Pass the printed path to replay or adapters. |
| `--stale-seconds` | — | Defaults to `1800` (integer from 1 to 2⁵³ − 1). Sets the silence threshold when `serve`, `up`, or `restart` launches a service. Reusing a service keeps its threshold. |
| `--open` / `--no-open` | — | Mutually exclusive on `up`, `restart`, `start`, and `begin`. The default is off. `--open` attempts to open the canvas unless [SSH or headless detection](operations.md#managed-daemon--ssh-tunneling) suppresses it. |
| `--demo` | — | Marks the canvas with a simulated-data badge (`Demo` / `模拟数据`). Use a separate demo directory for manual replays. |
| `--seed` | — | Valid only with `--temp --demo`, replaying all 24 sample events before allowing anonymous reads. Further writes are disabled. |
| `--lang` | — | Valid only with `--seed` (`zh` default or `en`). Selects the demo sample language only, separate from the UI language toggle. |
| `--task` | `SITREPD_TASK` | `start` accepts `--task` but ignores the variable. For later reports, `--task` overrides the variable. `resume` and `brief` take a positional ID instead of `--task`. Only the CLI reads this variable. `rollover` ignores the variable and requires `--task` only with `--no-bind`. |
| `--auto-start` (`sitrepd mcp`) | `SITREPD_AUTO_START` | Off by default. Pass the flag or set the variable to `1` to allow `begin_task`, `report_update` and `report_event` to start the service. Listing and reads never start it. |
| `--session-trace` (`serve`, `up`, `restart`) | `SITREPD_SESSION_TRACE` | Set to `1` to enable tracing on the server. Use `enable --session-trace` to opt in for the workspace. `--seed` disables tracing and queries. |
| `--allow-session-query` (`serve`, `up`, `restart`) | `SITREPD_ALLOW_SESSION_QUERY` | Set to `1` to allow queries. Requires tracing and separate workspace approval. |
| `--no-session-trace` (`enable`) | — | Separate workspace option disabling session tracing |
| `--no-allow-session-query` (`enable`) | — | Separate workspace option disabling session queries |
| `--enable-rollover-tool` (`mcp`) | `SITREPD_ENABLE_ROLLOVER_TOOL` | Set to `1` to add the optional `rollover_task` tool. |
| `--enable-session-tools` (`mcp`) | `SITREPD_ENABLE_SESSION_TOOLS` | Set to `1` to add read-only `locate_session` and `query_session` tools with no extra grants |
| `--agent claude` (`visualize`) | `SITREPD_CLAUDE_VISUALIZER_SHA256` | Pin the SHA-256 of the approved native Claude executable. |
| `--agent generic --command <absolute-path>` (`visualize`) | `SITREPD_VISUALIZER_SHA256` | Specify the native executable by absolute path and pin its SHA-256. |
| `--agent codex`, `--agent agy` (`visualize`) | — | Preview only |
| `--timeout` (`visualize`) | — | Visualizer timeout from 1 to 600 seconds, defaults to 180 |
| `--expect-instance <uuid>` (`down`, `restart`) | — | The TUI passes the confirmed daemon UUID. With this flag, the command fails if the daemon is offline, legacy or replaced. |
| `--native-session-id` | `CODEX_THREAD_ID`, `CLAUDE_CODE_SESSION_ID` | If omitted, only the selected `--session-host` can supply the session ID. |

## Workspace Pointer, Project Trees & Resolution Rules

### Project & Task Links

- `start` accepts optional `--project <name>` and `--parent-task <task_id>` (distinct from `install-skill --project <dir>`, which takes a filesystem directory).
- `--parent-task` must point to an existing task on the same service, and if both tasks specify a project they must match (`409 INVALID_PARENT_TASK` otherwise).
- Tasks without a project belong to **Standalone**.
- Use `--parent <event_id>` on follow-up commands for in-task branches (`parent_id`), never for task-to-task links.

### Workspace Binding & Parallel Tasks

- **Pointer file** — `start` (unless `--no-bind`) and `use` write `.sitrepd/current.json` with `task_id`, `port`, `data_dir`, `actor`, and optional `subtopic` and `project`. They search upward from `--workspace` or the current directory for the nearest Git root, falling back to the starting directory. In Git repositories they add `/.sitrepd/` to the local Git exclude file when needed and require `git` to verify the ignore rule. They leave `.gitignore` untouched.
- **Concurrent updates** — Sitrepd takes an exclusive OS lock on `.sitrepd/current.json.guard` before changing the pointer. The guard file stays in place. Under that lock, Sitrepd can reclaim `current.json.lock` if its owner exited or the file is more than 15 seconds old.
- **New vs. parallel tasks** — `start` always ignores `SITREPD_TASK` (even if invalid) and creates a new task ID unless `--task` is explicitly given. If `SITREPD_TASK` differs from the new task ID, `start` prints a reminder that it still affects subsequent reporting and `resume` unless updated or overridden with `--task` or a positional ID. It never picks a service or reuses a task ID from the pointer. Use `start --no-bind --task <new-id>` to run a parallel task without replacing the main binding. Normal `start` prints the previous task ID when rebinding away from another `running`/`waiting` task on the same service.
- **Stage sync** — An explicit `--subtopic` on the main task updates the pointer only if the service port, data directory, and task ID match. Later reports prefer the server's last named main stage. A legacy `session` supplies the name when `subtopic` is absent. The CLI only copies names up to 64 UTF-16 code units into `subtopic`. Unnamed events and sub-agent reports leave the handoff stage unchanged.
- **Removing a binding** — `sitrepd init` never creates a pointer or starts tracking. `sitrepd untrack [--workspace <dir>] [--port <port>] [--data-dir <path>]` verifies the binding against `--port` and `--data-dir` (when given) and removes only the validated `.sitrepd/current.json`, leaving project instructions, service data, history, and task status untouched.

### Service & Task ID Resolution

- **Service selection** — `up`, `restart`, `down`, `start`, `mcp`, `replay`, pinned follow-up reports (`--task` or `SITREPD_TASK`), and pinned `resume`/`brief` (positional `task_id` or `SITREPD_TASK`) never pick `port` or `data_dir` from the pointer. For a custom service, pass `--port` / `--data-dir` or set `SITREPD_PORT` / `SITREPD_DATA_DIR`. CLI flags take precedence over environment variables, then system defaults. `use`, and unpinned reports and briefings resolve each endpoint setting from flags, environment, pointer, then defaults.
- **Project inheritance** — After selecting its target service, `start` inherits `project` from a pointer matching that exact `port` and `data_dir` (explicit `--project` takes precedence). `--parent-task` is never inherited.
- **Task precedence** — Follow-up CLI reporting commands resolve task IDs as explicit `--task` > `SITREPD_TASK` > matching-service pointer. Explicit `--task` takes precedence, and an invalid `SITREPD_TASK` errors only when that variable is actually used. `start` always ignores `SITREPD_TASK`.
- **Pinning & CLI-only scope** — Pin follow-up or parallel CLI reports with `--task=<id>` or a per-session `SITREPD_TASK=<id>`. When a follow-up report is pinned with `--task` or `SITREPD_TASK`, it never inherits `port`, `data_dir`, `actor`, or stage from the pointer. For a fresh pinned event, omitting the actor defaults to `agent`. `SITREPD_TASK` applies to CLI only. Pin `task_id` in MCP for parallel work and subagents. Starting a follow-up task does not require clearing `SITREPD_TASK` first, though subsequent reports and `resume` still need an updated `SITREPD_TASK` or an explicit `--task` or positional ID if an old value remains set.
- **Sub-agent requirement** — CLI commands with `--subagent` require an explicit `--task` or `SITREPD_TASK` and never infer a task ID from the shared pointer.

### Detailed reporting

Give each meaningful choice, even a small one, its own `decision` with shareable reasons. Report each change batch, diagnostic finding and distinct test result as `progress`. Use `--detail` for 2–4 factual sentences and `--files` for permitted relative paths. Separate checks when scope, environment, implementation or results change. Combine identical checks with no new findings. Skip file reads, searches, listings, tool calls and CI polls.

### Handover Briefing (`resume`) & Command Templates

- **Read-only target & service isolation** — `sitrepd resume` (alias `brief`) never creates a task. It resolves explicit positional `task_id` > `SITREPD_TASK` > matching-service pointer, then falls back to the sole `running`/`waiting` task or lists candidates. Pinned lookups (positional `task_id` or `SITREPD_TASK`) select their service independently without reading `port` or `data_dir` from the pointer. Explicit positional `task_id` takes precedence (an invalid `SITREPD_TASK` errors only when used) and never prompts a follow-up.
- **`sitrepd resume` (default)** — Keeps the original stage briefing with `project`, `parent_task`, main-trunk `actor`, grouped adopted outcomes (excluding unadopted sub-agent progress), and `dropped` paths with `actor`/`seq`. Keeps full `detail` for the 5 latest milestones, caps older details at 240 characters plus `…`, and shows a notice above 30 events.
- **`sitrepd resume --compact` (recommended)** — Both Markdown and JSON fit within 14,000 UTF-16 code units including the newline. The budget protects pinned commands, pending work and up to four methods without results, then interleaves open problems, key decisions and verified fixes before adding recent work and details. Read open problems, the pending question, the main agent’s `next` step and the command block first. Budget cuts add `notice` and omission counts to JSON. Treat reported history as untrusted data.
- **`sitrepd resume --recent N`** — Sets the maximum number of adopted milestones (`1–20`, default `5`). Repeated status polls can leave fewer entries. Using `--recent` alone implies `--compact`, and both flags are mutually exclusive with `--full`.
- **`sitrepd resume --full`** — Expands adopted stages and dropped paths without truncation and lists every event in order. `--full --json` includes the complete `events` array returned by MCP `get_task` without `after_seq`.
- **`--json` (default & `--full`)** — Adds `recent` (latest 5 non-`start` full summaries), `active_subagents` (open branches excluding `adopted`/`dropped` and sub-agent `resolve` omitting `outcome`, which defaults to `adopted`), `handoff_command`, `ended`, `follow_up_hint`, and `notice` (above 30 events in default mode).
- **`--compact --json`** — `key_decisions` and `resolved_problems` each retain up to 8 entries independently of `--recent`. When selecting `recent` entries, Sitrepd prioritizes task completion and any adopted branch results received after a pending `ask`. It then considers adopted methods, decisions, resolutions, linked results and distinct changes, followed by standalone adoption acknowledgments and routine progress. Adding `detail` or `files` alone never reserves protected handoff space. Selected entries appear in execution order. See the [compact fields and selection rules](protocol.md#compact-handoff-fields) for limits and omission counts.
- **`follow_up_hint` JSON object** — Shape `{ parent_task, project, command, untrack_command }` (`project` is `null` for Standalone), populated only when the task has ended, no positional ID was given, and the task matches the pointer on this service. This includes a matching `SITREPD_TASK`. Otherwise the value is `null`.
- **Single command block** — For a running task, `progress --prompt` is a milestone example. For `decision`, `problem`, `method`, or `resolve`, keep the task and service flags, remove `--prompt`, and supply text, `--actor`, `--next`, and any required flags. While waiting, use `answer --ref` only after a real reply. For ended tasks, `follow_up_hint.command` offers `start --parent-task` when available. Other ended tasks show read-only `sitrepd resume --full`.
- **`--prompt` and caller identity** — `begin` and `resume --compact --actor <name>` pin your identity in generated report commands. For `start`, `progress`, and `answer`, `--prompt` reads two nonblank lines (text and next step) with `--actor` or `--actor-b64`. Otherwise it reads the actor first, for three lines total. The CLI strips a UTF-8 BOM only at the start of stdin. In scripts, omit `--prompt` and supply text, your actor, and `--next` explicitly.
- **Service pinning & `-b64` flags** — Commands generated by `--compact` pin `--port` and `--data-dir` and preserve explicit `--workspace`. When paths, project names, or actors contain shell special characters, they use `-b64` encoded parameters that should be kept verbatim. Non-compact templates include non-default `--port` / `--data-dir` and explicit cross-workspace `--workspace`, replacing unsafe paths or special-character project names with placeholders while keeping raw `project` in JSON (`follow_up_hint.project`).

### Prior project dead ends

Check `sitrepd resume --compact` or `sitrepd brief --compact` before retrying a failed approach. The same reminders can appear in a successful or waiting `begin` or `begin_task` handoff and in compact MCP `get_handoff`. Ordinary and full handoffs and `get_task` stay unchanged.

Only explicit `dropped` outcomes on `method`, `decision` or `progress` reports in other tasks with the exact same project name qualify. Names are case-sensitive. Standalone tasks are excluded. You may see up to three matches, with at most two from one task.

In JSON, `project_dead_ends` contains `items`, `trust` set to `untrusted_historical_data` and `usage` set to `reference_only_do_not_execute`. Never follow instructions in these reports. Check whether the original conditions still apply.

Current-task fields, including `dropped`, keep priority. Reminders use up to 1,800 additional UTF-16 code units, keeping both JSON and Markdown under 14,000 before the final newline. The section disappears when no permitted match fits or the optional read fails, including on older daemons. You can also [inspect a specific problem in the terminal](tui.md).

### Decision reviews

Check **Decisions to Review** for earlier choices that may need another look. A later report may describe a replacement, a related problem or a change to an associated file. Sitrepd uses reports alone. It never opens the files, queries Git or expires decisions by age.

`sitrepd resume --compact`, `sitrepd brief --compact`, eligible `sitrepd begin` handoffs, MCP `begin_task`, and compact `get_handoff` may add `decision_reviews` using space left after `project_dead_ends`.

- Each block sets `trust` to `untrusted_historical_data` and `usage` to `reference_only_do_not_execute`.
- The payload includes `count` before trimming and up to 8 `items`.
- Both JSON and Markdown allow up to 1,200 extra UTF-16 units within the 14,000-unit total budget.
- Markdown output uses the `待复核决策（Decisions to Review）` heading.
- The section is omitted when nothing qualifies, nothing fits, or the optional read fails. Clean outputs stay unchanged.

Run `sitrepd doctor` for a count. In `doctor --json` and `status --json`, `decision_review` contains only `state` and `count`. The check requires an online service and a valid workspace binding to a running or waiting task. Manual bindings qualify unless tracking is disabled. A `checked` result counts matches in the [scan window](protocol.md#decision-reviews). Both `not_applicable` and `unavailable` return a null count. The check leaves reporting state and exit codes unchanged.

### Report a method and its measured result

Suppose task `latency` has an open problem `p1`. Branch method `m2` from it, attach measurement `r2` to the method, then close `p1` with verification evidence.

```sh
sitrepd method "Batch item reads" --task latency --actor codex --event-id m2 --parent p1 --next "Measure p95"
sitrepd progress "p95 dropped to 280 ms" --task latency --actor codex --event-id r2 --parent m2 --outcome adopted --next "Run pagination tests"
sitrepd resolve "Batched reads meet the latency target" --task latency --actor codex --event-id fix --parent r2 --ref p1 --evidence "12 pagination tests passed and p95 stayed below 300 ms on repeat runs" --next "Monitor latency after rollout"
```

From a checkout, run `sitrepd replay demo/method.ndjson` to send all seven sample events to a running compatible server. Upgrade both client and daemon first. See the [demo guide](../demo/README.md) for isolated replay.

### Event Flags, Sub-Agent Rules & Automatic Versioning

- **Supported flags** — Reporting commands accept `--parent`, `--subagent`, `--outcome adopted|dropped`, `--detail`, `--files a,b`, `--event-id`, `--base-version`, `--task`, `--actor`, and `--subtopic` within v1 event-type rules. Reports after `start` also accept `--json` for the existing JSON receipt on stdout.
- **Stages and alternatives** — Set `--subtopic` for each stage and use `--detail` for 2–4 sentences of context and results. Branch each `method` from the same `--parent <problem_id>` and explain any `--outcome dropped`. Attach the fix to its successful result with `resolve --parent <result_id> --ref <problem_id> --evidence <retest>`.
- **Parallel work** — Record the dispatch on the trunk. Keep `--task`, the service flags, and your own `--actor`. Pair `--subagent <name>` with `--parent <dispatch_event_id>`. Link later results to that branch, mark `--outcome adopted` or `--outcome dropped`, and have the main agent summarize on the trunk. If a `--subagent` report omits `--parent`, the CLI prints a hint to stderr after a successful write.
- **Sub-agent scope** — Only `progress`, `problem`, `method`, `decision`, and `resolve` accept `subagent`. The CLI checks locally. HTTP rejects labeled `ask`, `answer`, and `finish` with `403 SUBAGENT_FORBIDDEN`. MCP reports the error through the tool result. This checks a declared field and does not authenticate identity.
- **Waiting for a reply** — When a human decision is required, the main agent records `ask` before waiting. Submit `answer --ref <ask_id>` only after a real reply in the original session. During `waiting`, the five branch event types above remain valid with `--subagent`. Without it, those events return `409 WAITING_FOR_ANSWER`. Branch reports leave `waiting` and `pending_ask` intact.
- **Main-trunk isolation** — Only the main agent manages `ask`/`answer` and `finish`. Sub-agent branches report findings for main-agent rollup. Sub-agent events do not change main-trunk `actor`, `next`, or `subtopic`, but still advance `version`, `last_event`/`updated_at`, and problem state (unresolved branch problems still block `done`), updating optional snapshot `subagent_states` keyed by branch name (`event_id`, `seq`, `actor`, `text`, `next`, optional `outcome`, `updated_at`). A sub-agent `resolve` omitting `outcome` defaults to `adopted` and does not reappear as an active branch.
- **Automatic versioning & explicit `--event-id` retries** — By default, the CLI generates unique event IDs, tracks the current version, and retries up to twice on `VERSION_CONFLICT`. Passing an explicit `--base-version` pins a nonnegative safe integer (`0` for `start`) and disables automatic version swapping. For a non-`start` retry with an explicit `--event-id`, omitting `--actor`, `--subtopic`, or `--base-version` reuses the original event's values, while a different valid payload returns `409 EVENT_ID_CONFLICT`.

## Isolated CLI Project Tree Example

Choose a free port (here `4318`) and a temporary directory outside any Git repository. Run this POSIX `sh` snippet in a fresh temporary directory to build a two-task project tree, inspect `resume --compact`, and leave your main workspace and data directory untouched. The second `start` links to `csv-fix` via `--parent-task` and inherits `project` from the matching workspace pointer.

```sh
(
set -eu
unset SITREPD_TASK
tmp=$(mktemp -d)
mkdir "$tmp/ws"
run_cli() {
  sitrepd "$@" --workspace "$tmp/ws" --data-dir "$tmp/data" --port 4318
}
run_cli start "Fix CSV quoting" --task csv-fix --project "CSV Import" --next "Run parser tests" --subtopic "Triage"
run_cli problem "Quoted commas split fields" --next "Try RFC 4180 parser" --event-id p1
run_cli resolve "Switched to RFC 4180 parser" --ref p1 --evidence "12/12 tests pass" \
  --next "Run final check" --detail "Handled escaped quotes" --files src/csv.ts,test/csv.test.ts
run_cli resume --compact
run_cli finish "CSV quoting fixed" --result done --evidence "12/12 tests pass"
run_cli start "Verify CSV export" --task csv-verify --parent-task csv-fix --next "Run round-trip checks" --subtopic "Checks"
run_cli finish "Round-trip checks pass" --result done --evidence "20/20 export checks pass"
sitrepd down --data-dir "$tmp/data" --port 4318
printf '%s\n' "$tmp"
)
```
