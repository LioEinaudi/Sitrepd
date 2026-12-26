English | [简体中文](zh/operations.md)

# Daemon, Security & Storage

This guide covers managed daemon operations, remote SSH access, upgrades, local security boundaries, SQLite WAL storage, cold backups, and MCP transport retries.

## Install a pinned version or try the binary directly

The commands below install `v0.6.1`. If you are upgrading, [stop the service and back up your data](hosts.md#upgrading-from-v040) before updating the CLI and daemon together.

### Linux GNU

Prebuilt `x86_64` and ARM64 binaries require **glibc >= 2.39**. Ubuntu 24.04+, Debian 13+ and Fedora 40+ meet this minimum. Check the service host with `LC_ALL=C getconf GNU_LIBC_VERSION`. The `install.sh` script pinned to `v0.6.1` checks glibc on Linux and exits before downloading any release files if the version is too old, missing or unrecognized.

In earlier tests, running the `x86_64` binary directly on glibc 2.35–2.38 could trigger a loader warning about a weak dependency on `GLIBC_2.39` even when the command succeeded. This occurred on Debian 12 (2.36). Below 2.35, missing required symbol versions can prevent startup. Debian 11 (2.31) cannot load the binary because it lacks `GLIBC_2.32` through `GLIBC_2.34`. Version 2.34 itself is untested and unsupported.

If the host uses an older glibc or a different libc such as musl, [build from source](#build-from-source) with a compatible toolchain.

### Pinned installer scripts

Download and inspect the pinned script before running it.

```sh
curl -fsSLO https://raw.githubusercontent.com/LioEinaudi/Sitrepd/v0.6.1/install.sh
less install.sh
sh install.sh --version v0.6.1
```

```powershell
Invoke-WebRequest -Uri https://raw.githubusercontent.com/LioEinaudi/Sitrepd/v0.6.1/install.ps1 -OutFile install.ps1
Get-Content install.ps1
.\install.ps1 -Version v0.6.1
```

The current installers still default to the latest release and always check `SHA256SUMS.txt`. For releases with build provenance, add `--verify-attestation` or `-VerifyAttestation`. With this option, installers exit before extraction if `gh` is unavailable or verification fails.

### Without an installer script

Manual release download and checksum verification in a fresh directory (Linux `x86_64` example).

```sh
(
  set -eu
  work=$(mktemp -d)
  cd "$work"
  tag=v0.6.1
  base="https://github.com/LioEinaudi/Sitrepd/releases/download/$tag"
  archive="sitrepd-$tag-x86_64-unknown-linux-gnu.tar.gz"
  curl -fsSLO "$base/$archive"
  curl -fsSLO "$base/SHA256SUMS.txt"
  awk -v name="*$archive" '$2 == name' SHA256SUMS.txt | sha256sum --check --strict
  # gh attestation verify "$archive" --repo LioEinaudi/Sitrepd
  tar -xzf "$archive"
  "./${archive%.tar.gz}/sitrepd" --help
)
```

To verify build provenance before extraction, install the GitHub CLI (`gh`) and uncomment the `gh attestation verify` line.

Homebrew is another installation option.

```sh
brew install LioEinaudi/tap/sitrepd
```

### Build from source

To build from a clean checkout, use a compatible local toolchain with Node.js 22.19+, npm, stable Rust and a C compiler. Generate the web assets before compiling the binary.

```sh
npm ci && npm run build:web && cargo build --release --locked --manifest-path rust/Cargo.toml
```

The built binary is at `rust/target/release/sitrepd` (`sitrepd.exe` on Windows).

## Safe recovery and history purge

Start with `sitrepd install-skill --project .` and `sitrepd enable` in the repository. Preview removal with `sitrepd uninstall --dry-run`. `sitrepd uninstall` keeps the daemon and history intact. Only `--global-skills` includes global Skills.

Project mutations snapshot under Git-excluded `.sitrepd/backups/<id>/` with `manifest.json` and raw originals (`0700`/`0600` on Unix or Windows private ACL), tracked by `.sitrepd/managed.json`. Global Skill backups stay under `~/.local/share/sitrepd/skill-backups/` with `managed-skills.json` in the parent directory. Raw originals may contain secrets and must stay private.

Use `sitrepd rollback [--workspace <dir>] [--list] [--dry-run] [--id <id>]` to restore project files from the latest or named snapshot. Rollback refuses all changes when post-change hashes or expected absence mismatch.

History deletion is offline and never runs automatically. Stop the managed daemon first, then preview and purge using the same explicit `--port` and `--data-dir`.

```sh
sitrepd down --port <port> --data-dir <dir>
sitrepd purge-history --confirm --port <port> --data-dir <dir> --dry-run
sitrepd purge-history --confirm --port <port> --data-dir <dir>
```

`purge-history` requires `--confirm` even with `--dry-run`. It deletes `sitrepd.sqlite` with its `-wal` and `-shm` files and any `session-links.sqlite` with its `-wal`, `-shm` and `-journal` files, along with queued reports. Scoped tokens are preserved.

In `sitrepd doctor --json`, `security` includes `tokens` (presence only), `permissions`, `git_excluded`, `managed_conflicts` relative paths, `backups_count`, `read_auth`, `legacy_write_token`, and `privacy`. Output omits token values and backup contents.

## Repository Security Settings Checklist

Maintainers can configure these protections in GitHub. The workflow does not change repository settings.

- Enable [Immutable Releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases).
- Use a tag ruleset to restrict `v*` tag creation to trusted publishers and block tag updates and deletions.
- Protect `main` with required PR review and passing CI.
- Enable Secret Scanning and Push Protection.
- Enable Dependabot alerts and security updates.

## CI and release job notes

- All GitHub Actions are pinned to commit SHAs.
- CI runs `cargo metadata --locked --offline` to check that external Rust dependencies for the build platform come from `crates.io`. CI runs no advisory scan.
- Pushing a `v*` tag verifies `SHA256SUMS.txt` before isolated build provenance attestation over release archives and the manifest, then verifies again before publish.
- Release publishing runs `gh release create --draft --verify-tag` to upload assets across multiple API requests, followed by `gh release edit --draft=false`.

## Managed Daemon & SSH Tunneling

Stop any foreground demo (`Ctrl+C`) before reusing its port. For a custom service, supply its `--port` and `--data-dir` on every command. `status` can fall back to a workspace pointer, while `up`, `restart`, and `down` cannot.

Project defaults in `.sitrepd/config.json` can set `project`, `port`, and an absolute `data_dir`. `begin`, `status`, and `doctor` resolve each endpoint option in order from CLI flags, config, environment, binding, and defaults. When reports are missing, run `sitrepd status` or `sitrepd doctor` to inspect settings, pointer state, task status, daemon version and build, instructions, installed hooks, and suggested recovery commands without starting the service. Neither command confirms host trust.

Workspaces with only a legacy `.sitrepd/current.json` upgrade safely without writing `.sitrepd/config.json`. `sitrepd resume --compact` stays read-only, and the existing event protocol, explicit `task_id` handling in `report_event` and `get_task`, and SQLite `user_version` 1 schema remain unchanged.

```sh
sitrepd up --open
sitrepd status
sitrepd down
```

- **`sitrepd up [--port 4317] [--data-dir <path>] [--stale-seconds 1800] [--open|--no-open]`** — Starts the local service silently on demand or reuses an existing matching instance without opening a browser by default. The existing service may be a foreground `serve`. Launching a managed daemon creates `daemon.json` for metadata and `daemon.log` for logs.
- **`sitrepd restart [--port 4317] [--data-dir <path>] [--stale-seconds 1800] [--open|--no-open]`** — Starts the managed daemon directly when offline. When online, verifies managed instance identity before restarting only that managed daemon. Never stops a foreground `serve` instance.
- **`sitrepd status`** — Displays online daemon info (including `version` and `build` fingerprint), the workspace binding if it matches the service, and up to 10 recent tasks. Prompts you to run `sitrepd restart` with the same port and data directory when `/api/health/full` reports a missing or mismatched `version` or `build`.
- **`sitrepd down`** — Verifies managed instance identity via `daemon.json` and `/api/health/full` before stopping only the managed Sitrepd process.
- **Foreground mode** — Run `sitrepd serve` for an attached foreground service, or `sitrepd replay <file.ndjson> [--from N] [--to M]` to send NDJSON events to an existing service.

The server listens on `127.0.0.1` only. `up`, `restart`, and `start` open the canvas only with `--open`. If `SSH_TTY`, `SSH_CLIENT`, or `SSH_CONNECTION` is set, Sitrepd prints a tunnel hint and skips opening the browser. Outside Windows and macOS it does the same when neither `DISPLAY` nor `WAYLAND_DISPLAY` has a value. Run the tunnel on your local machine. `begin --open` also skips opening the browser in these environments. Its output stays JSON-only, without a tunnel hint.

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host
```

Replace `user@host` with your SSH target and open `http://127.0.0.1:4317/` locally. If you use a custom port, update **both** the local and remote ports in the tunnel command because the server validates the port in the HTTP `Host` header. Only SSH needs to be reachable from your machine.

### Managing the service from the terminal

Opening the terminal interface never starts a service automatically. Endpoint resolution follows `doctor`, and pressing `d` opens a read-only view of doctor and project configuration while `r` refreshes live state.

When the workspace selects a different service from the one resolved using flags, environment variables and defaults, the terminal interface stays read-only. To manage a service from the terminal, pass both a trusted `--port` and `--data-dir`. Unverified endpoints disable administrative actions. Press `s` to start an offline service. Stopping with `x` and restarting with uppercase `R` apply only to managed services and require verifying the displayed endpoint before pressing `Enter` to confirm.

Outside preview, pressing `o` opens the loopback Web canvas. On an authenticated desktop session, the terminal shows only newly issued browser pairing codes for up to 120 seconds and never approves codes automatically. If several codes appear, select one with arrow keys, compare it visually, and press `Enter` only if the code matches your browser to grant read-only access. Seeded anonymous demo sessions require no pairing. Over SSH, the interface displays a port-forwarding hint and instructs running `sitrepd pair CODE` on the service host.

Press `q` or `Ctrl+C` to quit the terminal interface without stopping the background daemon, and press `Esc` to cancel prompts or return to the previous view.

## Upgrading & Restarting the Daemon

Before upgrading from v0.3.x or v0.4.0 to v0.5+, stop writes and close host adapters.

- Press `Ctrl+C` for a foreground service. For a managed v0.3.x daemon, use the old binary to run `sitrepd down --port <port> --data-dir <dir>` before replacement. Substitute the active port and data directory.
- You can stop v0.4.0 with its own binary too. The newer CLI can use `down` or `restart` with legacy `write.token` only when the PID, port, directory and start time match the private managed v0.4.0 `daemon.json`. The CLI waits for the listener and SQLite lock to be released.
- Wait for the process to exit and make a [cold backup](#cold-backup--restore). SQLite schema v1 is unchanged. An in-place upgrade leaves `write.token` untouched. The new server ignores it and `sitrepd doctor` reports it.

<a name="windows-upgrade"></a>

### Windows upgrade

Check the data directory and the workspace’s `.sitrepd` separately. The owner must be your user or the default elevated owner, `Administrators`. The DACL may grant access only to your user, `SYSTEM` and `Administrators`. In PowerShell, set `$dir` to the full path of each affected directory. Check the owner and look for inherited entries marked `(I)`.

```powershell
(Get-Acl -LiteralPath $dir).Owner
icacls $dir
```

Only proceed if ownership is correct, the contents are trusted, credentials have stayed private and the only issue is excess inherited permissions.

```powershell
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls $dir /grant:r "*${sid}:(OI)(CI)F" /inheritance:r
icacls $dir
```

[`icacls`](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/icacls) grants your account full control and disables inheritance, removing inherited entries. Recheck the directory and its children because explicit grants to other accounts remain. Never apply this to an entire user profile or repository.

#### Cold restore into a clean private directory

Use this path when an existing directory is unsafe, shared, or contains untrusted files.

1. Create a new, empty private data directory outside Git and restore only a trusted offline backup into it.
2. Copy `sitrepd.sqlite` along with its matching `-wal`, `-shm`, and `-journal` files if present. When session linking is used, copy `session-links.sqlite` and its companion files from the same snapshot.
3. Leave tokens, the outbox, daemon metadata and old ACLs behind. Sitrepd generates fresh scoped credentials on startup.
4. If the workspace’s `.sitrepd` is also untrusted, recreate the settings in a clean private directory. Avoid reusing suspect files or links.

### Start and verify

Re-run the pinned installer (`install.sh` / `install.ps1`), run `brew upgrade sitrepd`, or extract the new release archive, and update any MCP host that previously used a Node entry point to [run the native adapter](hosts.md#configure-the-mcp-adapter). Replace the placeholders with the same port and chosen data directory throughout.

```sh
sitrepd up --port <port> --data-dir <dir>
sitrepd status --port <port> --data-dir <dir>
sitrepd doctor --port <port> --data-dir <dir>
```

Verify task history and reapply privacy settings. If the data directory moved, update host settings and workspace bindings before resuming writes.

In each tracked repository, run `sitrepd install-skill --project .` and `sitrepd init` to refresh the Skill and fenced instructions. If you installed the Skill globally, update it once with `sitrepd install-skill` instead. Restart the host session and refresh the browser to load the new adapter and UI.

After upgrading from v0.3.x or v0.4.0 and after each restart or reload, pair each read-only tab once. On the daemon host, replace all placeholders and run `sitrepd pair <CODE> --port <port> --data-dir <dir>` yourself within 120 seconds using the matching browser code. Keep the code out of model prompts. Fresh `--temp --demo --seed` runs skip pairing.

- `GET /api/health` is public and returns only `ok`, `version`, `build`, `demo`, `auth_v` (`2`) and `read_auth`.
- `GET /api/health/full` requires `read.token` or `admin.token` and adds `pid`, `port`, `data_dir`, `instance`, `started_at`, `privacy_policy` and privacy metadata.

## Security & Trust Boundary

Sitrepd runs on `127.0.0.1` as a single-account local daemon. Under the data directory, Unix sets `0700` on the directory and `0600` on each token file, while Windows applies restricted ACLs. Other processes under the same OS user can ordinarily read user-owned files. Keep keys out of config, URLs, logs, prompts, tool arguments, events and Git.

Three default credentials separate local authority. `read.token` reads `/api/tasks`, `/api/tasks/{id}` and `/api/health/full`. `report.token` posts to `/api/events`. `admin.token` manages shutdown, web pairing approval or revocation and privacy policy updates. Clients verify `GET /api/auth/proof` on the same direct HTTP/1.1 connection before sending credentials. Approval also requires proof of Read access.

On desktop, run `sitrepd open`, confirm the browser code matches the terminal, and press Enter. Over SSH or noninteractive shells, forward the same loopback port, open the URL, and run `sitrepd pair <CODE>` on the host within 120 seconds. Sessions last up to 12 hours or until daemon restart, and reload requires pairing.

The copied command includes a non-default port and keeps the host path private. If you started Sitrepd with `--data-dir`, append that same directory on the service host. In this example, open the service URL after `up`, then replace `CODE` with the code shown in the browser and run `pair` within 120 seconds.

```sh
sitrepd up --port 5400 --data-dir "$HOME/sitrepd-data"
sitrepd pair CODE --port 5400 --data-dir "$HOME/sitrepd-data"
```

Each read requires both an `HttpOnly` cookie and `X-Sitrepd-Tab` held in tab memory. Pair each tab separately. Locking the canvas signs out all tabs sharing that cookie. Only a fresh `serve --temp --demo --seed` allows anonymous reads after seeding and rejects further event writes. `--demo` alone still requires authentication.

- Send exactly one `Host` with `127.0.0.1` or `localhost` and the service port (omit the port for HTTP port 80). If present, `Origin` must be `http://` followed by that exact host and port. A nonempty `Sec-Fetch-Site` must be `same-origin` or `none`. Duplicate origin or fetch-site headers are rejected.
- Event and admin requests reject `Origin` and `Sec-Fetch-Site`. Browsers use same-origin JSON requests to start, poll or log out of a read-only session.

To report a security vulnerability privately, see [SECURITY.md](../SECURITY.md).

### Privacy policies

`serve`, `up` and `restart` accept `--privacy`. Set the persisted server floor in `privacy.json` with `--privacy minimal|standard|strict` (default `standard`) or `SITREPD_PRIVACY`. Store project policy via `sitrepd enable --project <name> --privacy <level>`, which syncs immediately when online. If offline, run `sitrepd privacy apply` when the daemon is available.

- `minimal` rejects high-confidence secrets in any string with `400 SECRET_DETECTED`. Check your input first. Detection can miss secrets.
- `standard` also rejects sensitive files such as `.env` and `*.key`, absolute paths, home paths and paths escaping the workspace in `files` with `400 PRIVACY_BLOCKED`.
- `strict` also checks prose for filesystem paths while allowing routes such as `/help/account/reset`.

The `privacy` object in `.sitrepd/config.json` takes `policy` and optional `allow_files`, `allow_detail`, `detail_max`, `evidence_max` and `retention_days`. Run `sitrepd privacy apply` after editing. A task keeps its original `start` project. The strictest of the server floor, registered project and optional `X-Sitrepd-Privacy` header applies. Any denial wins and the smallest length cap applies in UTF-16 code units. `doctor` shows `retention_days` as metadata only. No history is deleted. Rejected events never change stored payloads. Exact retries of accepted events still return `duplicate: true` after policy tightening.

## Private Git sync operations

Source builds provide opt-in private Git event history synchronization through the `sitrepd sync` CLI. Sync is manual and disabled by default. Only explicit `sitrepd sync` invocations run Git, while the daemon stays bound to `127.0.0.1` with no background auto-sync.

### Setup and directory boundaries

Prepare an empty, dedicated private Git repository controlled by trusted collaborators. Sync requires Git 2.30 or newer on each participating device.

Choose an empty private local vault directory on each device. No existing working copy is required. The vault, the Sitrepd data directory, and the workspace must be physically disjoint with no symlinks or reparse points. Never place a vault inside a project Git worktree.

```bash
sitrepd sync init --vault "$HOME/.sitrepd-vault" --remote https://example.org/team/private-vault.git --project Payments
sitrepd sync status --json
sitrepd sync run
```

Replace the placeholder host, path, and vault location with your own private remote and local directory.

### Storage format and Git plumbing

Synced vaults use format `sitrepd-sync-v1`. Each commit stores an exact `manifest.json` and immutable LF-normalized NDJSON files under `v1/tasks/<k2>/<task_key>/<seq_start_10d>-<seq_end_10d>-<sha256_16>.ndjson`. `task_key` is the SHA-256 hash of the UTF-8 task ID and `k2` is its first two hex digits.

Format limits apply to every segment.

- Canonical payload up to 16 KiB
- Single NDJSON line up to 20 KiB
- JSON nesting depth up to 4
- Each segment has at most 2,048 rows and occupies at most 4 MiB

Sitrepd writes Git objects by streaming through stdin with `hash-object` and `update-index` against a temporary index. Only `100644` blobs are written, using the anonymous commit identity `sitrepd <sitrepd@localhost>`. Pushes verify fast-forward ancestry, preserve old segments, and use a non-force refspec with an expected `--force-with-lease` check. Git hooks and working tree checkouts are never used.

### Vault ownership, generations, and execution modes

Each vault stores an `owner.json` proof bound to the physical handle of its data directory. Copying `sync.json` or the data directory cannot transfer ownership and triggers `VAULT_ALREADY_BOUND`.

Data directory locks and vault locks serialize concurrent operations. Fetches populate a new `generations/<id>` bare repository, while unchanged pulls reuse the active generation. `sync.json` in the data directory atomically selects the verified generation and watermarks, and `sync.intent` pins a target across interrupted SQLite commits. Do not delete vault or sync metadata files by hand.

Online sync verifies `/api/auth/proof` on the same loopback connection before sending the Admin credential. The index pins server instance, database, policy revision, and target versions, reading up to 64 items per slice and rechecking anchors before export. Import requests up to 32 KiB spool to one private temporary file per service with a 30s idle expiry and no write lock held during upload. Each component commits in one SQLite `IMMEDIATE` transaction that checks versions, parents, and rollover pairs, with per-component limits of 128 MiB and 65,536 events.

Offline sync holds the startup guard and checks for a running owner on any port before opening SQLite directly.

### Security, trust, privacy, and conflicts

Git repositories store plain text, and synced report content and historical file hints may be sensitive. Trust the initial remote history and every collaborator with write access, while treating individual report payloads as untrusted data.

Sync preserves canonical v1 payloads, local event sequences, and UTC millisecond `received_at` timestamps even across clock skew. Database copies, credentials, native session links, privacy files, recall grants, outbox queues, and workspace pointers are excluded. Local recall grants remain bound to the local database and must be granted separately on each device.

Both import and export enforce current local policies and secret screening. The `Standard` policy still permits eligible detail, files, and evidence. A policy failure, fork (including a 1 ms timestamp difference), missing parent, or competing successor blocks or skips the entire `parent_task` and rollover chain. `retention_days` evaluates the latest activity in that component.

Sitrepd performs no renumbering, overwriting, or automatic merge. Keep both histories intact, inspect each trusted copy, and reconcile in a separate task. Tightening policies, retention expiration, and `purge-history` cannot erase already published remote history. Rotate any exposed credentials and follow your Git host's history removal procedures if sensitive data is published.

### Transports and authentication

Accepted production remote URLs use `https://`, `ssh://`, or `[user@]host:path`. Sitrepd rejects HTTP userinfo, embedded passwords, query strings, fragments, local paths, and insecure schemes.

Authentication relies on your global Git credential helpers, TLS CA settings, and SSH agent. Configure credentials before running sync. When `--non-interactive` or `--json` is set, or stdin is redirected, Sitrepd applies `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `SSH_ASKPASS_REQUIRE=never`, empty `GIT_ASKPASS` and `SSH_ASKPASS`, `-c core.askPass=`, and SSH `-o BatchMode=yes`.

Both `git remote get-url --all origin` and `git remote get-url --push --all origin` must resolve to the single validated URL unchanged. Extra `pushurl` values or Git URL rewrites fail with `REMOTE_URL_MISMATCH`.

HTTPS transfers pass through a local CONNECT meter with end-to-end TLS, and plain HTTP upstream CONNECT proxies can be chained. SSH transfers connect directly with `ControlMaster` and `ControlPath` disabled, and the metering `ProxyCommand` takes precedence over custom `ProxyJump` or `ProxyCommand` settings.

### Resource budgets and process limits

Size and count limits protect the vault from excessive transfers. Check for `VAULT_BUDGET_EXCEEDED` or `GIT_TIMEOUT` if Git stops before completing a transfer. Diagnostics output is capped at 4 MiB.

Seven inbound limits govern fetched data.

- Raw received bytes up to 96 MiB, including protocol overhead and encrypted handshakes
- Generation disk usage up to 128 MiB
- Cumulative uncompressed payload size up to 128 MiB
- Up to 131,072 objects and 65,536 segments
- Single object size up to 4 MiB with no tags
- JSON nesting depth up to 4
- Wall time up to 30s per local Git command and 120s per network command

Outbound budgets cap disk usage including pack indexes at 48 MiB, total uncompressed size at 48 MiB, object count at 65,536, and segment count at 32,768.

OS resource guards enforce additional process limits. Windows uses a Job Object capped at 256 MiB process and job memory and 10s job user CPU. Linux sets `RLIMIT_AS` to 1 GiB. Linux and macOS set per-process `RLIMIT_FSIZE` to 128 MiB and `RLIMIT_CPU` to 10s, and sample Unix process group RSS at 256 MiB and directory size approximately every 35 ms (sampling may miss transient peaks). Exact directory size checks run after fetch and after repack and prune. Sitrepd scans all object headers including unreachable objects before `fsck` and requires zero unreachable objects after cleanup.

### Recovery

Recovery compares event prefixes, preserves concurrent local appends, and advances only confirmed components.

- `OUTBOX_PENDING` clears when you pass `--flush` online or run `sitrepd flush`.
- `REMOTE_PUSH_FAILED` after `run` imports leaves `local_committed: true` and `push_pending: true`. Inspect `sitrepd sync status --json` and retry `sitrepd sync run`.
- `LEASE_RACE` stops `push` on concurrent remote updates. `run` automatically re-pulls, audits, and re-plans at most once.
- `REMOTE_HISTORY_CHANGED` blocks remote history rewrites. Verify the remote branch before resuming sync.
- `HISTORY_RESET_DETECTED` and `SYNC_COMMIT_UNCONFIRMED` require backing up and inspecting both local and remote histories first. Use `sitrepd sync pull --restore` to recheck the full target and restore missing prefixes even after a fast-forward, or `sitrepd sync push --adopt-database` to accept the current database as local baseline without erasing remote history so a later `pull` can reimport it.

### Design credits

Three open-source projects informed this design.

- [kirill-sviridov/handoff-mcp](https://github.com/kirill-sviridov/handoff-mcp) (MIT License) for an opt-in private Git vault directory and explicit `init`, `pull`, and `push` plain-text handoff.
- [entireio/cli](https://github.com/entireio/cli) (MIT License) for Git-native checkpoint storage separate from main project branches and LF normalization.
- [Gregor-von-Vitek/agent-sessions-sync](https://github.com/Gregor-von-Vitek/agent-sessions-sync) for private Windows and Linux Git synchronization, non-destructive conflict handling, and isolating local runtime state and credentials.


## Operating Cross-Project Recall

### Daemon Read Scope and Isolation

`read.token` is daemon-wide and grants `/api/tasks` access even for unshared projects. Recall filtering only controls `/api/recall`. Use separate `--data-dir` instances and distinct ports under appropriately protected accounts for mutually untrusted readers.

### Grants, Revocation, and Restarts

Recall defaults to off and stays off across automatic startups. Enable it with `sitrepd up --enable-recall` on a stopped service, `sitrepd restart --enable-recall` on a running managed daemon, or `sitrepd serve --enable-recall` in the foreground. Never combine `--enable-recall` with `--seed` or `--demo`. Restarting without `--enable-recall` disables recall and retains grants.

Private grants are stored in `privacy.json` inside the data directory and tied to the database identity. Workspace settings never store grants. Replacing the database or changing registered project privacy requires a fresh grant, while reapplying an identical policy preserves the existing grant. Unshared projects, standalone tasks, and the supplied caller project cannot contribute. Whole-event checks cover hidden fields under a strict floor combined with source, caller workspace, and registered caller restrictions.

Grant a reviewed source with `sitrepd privacy recall grant --project "Payments"`. Revoke source access with `sitrepd privacy recall revoke --project "<name>"` or `sitrepd privacy recall revoke-all`. Revocation works even while recall is off. Pass explicit `--port` and `--data-dir` for nondefault services.

Share only reviewed material. Although metadata is omitted, ordinary prose may still identify projects or contain malicious instructions. Treat output as untrusted reference data and never execute it.

### Troubleshooting with Doctor States

Run `sitrepd doctor --recall-only` (optionally with `--json`) to check `state`, `server_enabled`, `sources_configured`, and `mcp_env_opt_in`. The `mcp_env_opt_in` field describes the local environment only.

- `off` means the daemon is running without `--enable-recall`.
- `unconfigured` means recall is enabled on the daemon while no eligible source project is granted.
- `available` means recall is enabled and at least one source grant is active.
- `unavailable` means recall cannot currently be served, because the service is unreachable or its status cannot be verified.
- `unsupported` means the target daemon does not expose recall status.

## Export and Visualization Operations

### Output Protection and Safe Publication

`--out` requires an existing ordinary parent directory and an extension matching `--format`. Sitrepd rejects symlinks, junctions, hardlinks, devices, path traversal, and protected data, Git, or managed config paths.

Output is written to a private staging file, checked again for target identity, and published atomically. Existing targets fail with `EXPORT_OUTPUT_CONFLICT`. Choose a new path or pass `--force` to replace an ordinary single-link file.

### Timeouts and Cancellation

`sitrepd visualize` accepts `--timeout` from 1 to 600 seconds (default 180). Pressing `Ctrl+C` cancels the run. Exceeding `--timeout` or the output cap (1 MiB stdout or 64 KiB stderr) terminates the supervised process tree, leaves any existing destination unchanged, and hides stderr.

### Error Codes and Recovery

- `AMBIGUOUS_STAGE` indicates repeated exact stage names. Narrow the target with `--segment` or `--nodes`.
- `EXPORT_TOO_LARGE` means the selection exceeded node or byte limits without truncation. Reduce the selection or use `--no-context`.
- `EXPORT_PRIVACY_BLOCKED` means selected content violated daemon, original project, or local privacy rules. Exclude blocked nodes or verify the applicable policy.
- `EXPORT_OUTPUT_CONFLICT` means the destination already exists. Pick a new file or add `--force` for an ordinary single-link file.
- `AGENT_UNAVAILABLE` and `AGENT_ISOLATION_UNSUPPORTED` mean the host is missing, preview-only, or lacks a valid [profile pin](./hosts.md#external-layout-planners). Run `--preview`, or verify isolation before pinning an approved executable.
- `AGENT_INVALID_RESPONSE` means stdout was not one valid `sitrepd.view.v1` object covering every sequence once. Inspect preview stdin and verify the native host protocol.
- `AGENT_TIMEOUT` and `AGENT_OUTPUT_LIMIT` mean the host exceeded `--timeout` or the stdout/stderr limit. Narrow the graph or increase `--timeout` up to 600 seconds.

## Session Traceability

Session tracing is off by default. The optional workspace setting in `.sitrepd/config.json` is `"session_trace": {"enabled": false, "allow_read_query": false}`. Run `sitrepd enable --session-trace` to allow location. Add `--allow-session-query` to grant read-only queries. Preview changes with `--dry-run`. Use `--no-allow-session-query` to revoke queries only or `--no-session-trace` to revoke both. `sitrepd disable` stops tracking and preserves history.

Enable tracing on `serve`, `up` or `restart` with `--session-trace` or `SITREPD_SESSION_TRACE=1`. Queries additionally require `--allow-session-query` or `SITREPD_ALLOW_SESSION_QUERY=1`. When `start` or `begin` launches a managed daemon, it forwards the workspace grants. A server can opt in without a workspace setting. CLI and MCP honor explicit restrictions in their current workspace. To revoke access across the service, unset the relevant environment variables and restart the managed daemon or relaunch foreground `serve` with the desired flags.

In `sitrepd doctor --json`, `session_trace.state` and `session_trace.server` show the local and server settings. `security.tokens.session` reports whether the separate `session.token` exists. `security.permissions` covers credentials and session files. Diagnostics omit token values and native IDs.

The first valid link creates `session-links.sqlite` (WAL mode, `synchronous=FULL`, schema 1). References use `sref_` plus 32 lowercase hex digits. Lookups recheck `task_id`, `event_id`, `seq`, `received_at` and `subagent`. On `SESSION_EVENT_MISMATCH`, restore both databases and their companion files from a matching offline snapshot.

## SQLite WAL Storage & Schema Versioning

SQLite runs in `WAL` journal mode with `synchronous = FULL`. Every write executes inside a single `BEGIN IMMEDIATE` transaction (1-second `busy_timeout`) that checks idempotency and version, appends the event, and updates the task snapshot atomically before returning a receipt.

Only **one** foreground or managed HTTP service is allowed per data directory at a time—Sitrepd enforces this via a SQLite exclusive lock on local disk (do not share a data directory across hosts on network storage), and the service must be shut down cleanly before taking a cold backup. History is retained until manually archived, and opening a task loads its full event history (suited for concise milestone briefings).

Schema versioning uses `PRAGMA user_version` (currently `1`, where empty databases initialize to `1` and unknown versions refuse to start). Updates that remain on `PRAGMA user_version = 1` need no manual migration and can follow [Upgrading & Restarting the Daemon](#upgrading--restarting-the-daemon). Before a major upgrade or future schema change, stop the service, back up the database files, verify the new build against a **copy** of your data directory, and roll back using the previous build and pre-upgrade backup if incompatible.

## Cold Backup & Restore

Stop incoming writes, shut down Sitrepd cleanly (`sitrepd down` for a managed daemon or `Ctrl+C` in foreground mode), and verify the process has exited. If it crashed earlier, start once against the same directory and shut down cleanly first. Always copy the database together with any companion `-wal` and `-shm` files rather than copying only the main file while live. See the [SQLite WAL documentation](https://www.sqlite.org/wal.html#the_wal_file).

Back up `sitrepd.sqlite` and `session-links.sqlite` together from the same offline point, including their sidecar files, and store the backup privately.

```sh
# Linux — adjust `data` to your actual data directory.
# Both backup and restore use fresh private directories (mode 0700).
(
set -eu
umask 077
data="$HOME/.local/share/sitrepd"
test -f "$data/sitrepd.sqlite"
backup=$(mktemp -d "$HOME/sitrepd-backup.XXXXXX")
cp -p "$data"/sitrepd.sqlite* "$backup/"
if test -f "$data/session-links.sqlite"; then
  cp -p "$data"/session-links.sqlite* "$backup/"
fi
restored=$(mktemp -d "$HOME/sitrepd-restore.XXXXXX")
cp -p "$backup"/sitrepd.sqlite* "$restored/"
if test -f "$backup/session-links.sqlite"; then
  cp -p "$backup"/session-links.sqlite* "$restored/"
fi
sitrepd serve --data-dir "$restored" --port 4318
)
```

Starting against a restored directory generates fresh scoped credentials. Verify task versions, latest events, and history on the restore port before pointing host adapters or workspace pointers at the restored directory and port. Read cursors, UI language (`sitrepd:lang`), and module preferences live in browser storage.

## Rollover Retries and Recovery

Before the first CLI or MCP request, save the source task, database ID, version and request ID. The client makes at most three attempts with identical content and never changes `base_version`. Rollover does not auto-start the service or write to the offline queue. When the original write succeeded, replaying the exact same payload returns the original receipts even after a service restart or successor progress. Session link retries must reuse the same host and native session across turns.

Project names are case-sensitive for rollover and recall. Use `sitrepd enable --project <Name>` before creating the task.

Clients verify `same_dir(endpoint.data_dir, server_dir)`, `sitrepd.sqlite` identity, `expected_database_id`, and health `database_id`. Offline service or another directory on the port gives `503 SERVICE_UNAVAILABLE`, while database replacement or wrong HTTP pin gives `409 DATABASE_CHANGED`.

Let `A` denote the source, `B` its successor and `C` any other task. A fresh bound write requires the pointer to name the source `A` (`409 MISSING_BINDING` if absent, `409 BINDING_CHANGED` for uncommitted `B` or unrelated `C`). Replay with `B`, `C`, or no pointer requires `A` finished via its derived event at `base_version+1`. A successful replay moves `A` to `B` or keeps `B` (`bound` `true`), leaves `C` or absent untouched (`DUPLICATE_NOT_REBOUND`), and reports `BINDING_NOT_SYNCED` with receipts, eight coordinates, and `sitrepd use <B>` on save failure.

Bound rollover holds `WorkspaceLock`, checks the endpoint first (`409 ENDPOINT_MISMATCH`), queries `GET /api/tasks/{A}?after_seq={base_version}` before `Queue::lock`, and releases only the client outbox lock before `POST`. A confirmed duplicate skips the queue check. The service uses the existing `startup.guard` in `server_dir`, creating it at startup if absent. Without an outbox, fresh commits lock it shared and recheck, while the first writer locks it exclusively to create the directory. For an existing queue, the service takes a nonblocking shared lock on `<server_dir>/outbox/guard` with `File::try_lock_shared` and holds it through `tx.commit()`. Duplicate keys in a record block a fresh write. The service cannot inspect queues that raw HTTP callers keep outside `server_dir`.

If the first attempt lost its receipt, a later refusal cannot rule out a commit. When `DELIVERY_UNCONFIRMED` is returned, reconcile the outcome against service history using the eight coordinates in the error payload (`request_id`, `previous_task_id`, `task_id`, `base_version`, `expected_database_id`, `finish_event_id`, `start_event_id`, and `session_claim`) before deciding whether to retry.

- `PENDING_DELIVERY` signals a busy, pending, or corrupt queue. Inspect history and run `sitrepd flush` before retrying.
- `REQUEST_ID_CONFLICT` means the same `request_id` was sent with a different payload. Do not reuse the ID for a modified request.
- For `SESSION_LINK_NOT_SYNCED`, retry the identical rollover in the same host and native session, even across turns.

## Outbox Storage, Maintenance, and Transport Recovery

Pending semantic facts are stored unencrypted in the owner-private `<data_dir>/outbox/` directory using Unix `0700` directory and `0600` file permissions or a private Windows DACL. Keep `<data_dir>` outside repositories. Enqueue and replay require safe storage outside repositories, high-confidence secret and credential-shaped value checks, and project plus authenticated policy checks.

Queue bounds are fixed at 64 entries, 1 MiB total size, and 16 KiB per canonical event. Additional enqueue attempts fail with `OUTBOX_FULL`. Each entry carries a 24-hour TTL from initial enqueue that is never extended. Maintenance operations remove expired entries, while read-only inspection (`doctor`, `status`) never mutates the queue.

Exclude `<data_dir>/outbox/` from backups and cold restores. For offline cleanup, run `sitrepd purge-history --confirm --dry-run` to preview outbox removal, and `sitrepd purge-history --confirm` to delete both history and queued entries.

Each event submission makes up to three identical attempts with a 3-second timeout and 150 ms then 450 ms backoff. If delivery ends in `DELIVERY_UNCONFIRMED`, run `sitrepd flush` against the original workspace and endpoint to reconcile pending entries in order, then verify task history before retrying any unconfirmed write.

The transport returns definite `4xx` errors to the caller immediately. On `VERSION_CONFLICT`, `report_update` can refresh the version and retry twice with the same `event_id`. An explicit `base_version` disables this behavior. `report_event` never changes the version. See [Event Protocol v1](protocol.md#rejections-and-retries) for error codes.
