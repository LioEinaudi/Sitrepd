English | [简体中文](zh/operations.md)

# Daemon, Security & Storage

This guide covers managed daemon operations, remote SSH access, upgrades, local security boundaries, SQLite WAL storage, cold backups, and MCP transport retries.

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
- **`sitrepd status`** — Displays online daemon info (including `version` and `build` fingerprint), the workspace binding if it matches the service, and up to 10 recent tasks. Prompts you to run `sitrepd restart` with the same port and data directory when `/api/health` reports a missing or mismatched `version` or `build`.
- **`sitrepd down`** — Verifies managed instance identity via `daemon.json` and `/api/health` before stopping only the managed Sitrepd process.
- **Foreground mode** — Run `sitrepd serve` for an attached foreground service, or `sitrepd replay <file.ndjson> [--from N] [--to M]` to send NDJSON events to an existing service.

The server listens on `127.0.0.1` only. `up`, `restart`, and `start` open the canvas only with `--open`. If `SSH_TTY`, `SSH_CLIENT`, or `SSH_CONNECTION` is set, Sitrepd prints a tunnel hint and skips opening the browser. Outside Windows and macOS it does the same when neither `DISPLAY` nor `WAYLAND_DISPLAY` has a value. Run the tunnel on your local machine. `begin --open` also skips opening the browser in these environments. Its output stays JSON-only, without a tunnel hint.

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 user@host
```

Replace `user@host` with your SSH target and open `http://127.0.0.1:4317/` locally. If you use a custom port, update **both** the local and remote ports in the tunnel command because the server validates the port in the HTTP `Host` header. Only SSH needs to be reachable from your machine.

## Upgrading & Restarting the Daemon

Version 0.3.x reuses the v0.2.0 SQLite database at `~/.local/share/sitrepd/sitrepd.sqlite`, `write.token`, and existing `.sitrepd/current.json` bindings in place. The schema stays at `PRAGMA user_version = 1`. Stop the old service with `sitrepd down` or press `Ctrl+C` in its foreground terminal. Make a [cold backup](#cold-backup--restore) before replacing the binary.

Re-run the one-line installer (`install.sh` / `install.ps1`), run `brew upgrade sitrepd`, or extract the new release archive, and update any MCP host that previously used a Node entry point to [run the native adapter](hosts.md#configure-the-mcp-adapter). For a managed daemon using a custom endpoint, pass the same `--port` and `--data-dir` as before:

```sh
sitrepd restart
sitrepd status
sitrepd install-skill --all
```

Run `sitrepd init` in each tracked repository to refresh the fenced instruction block, then restart the host session and refresh the browser to load the new adapter and UI.

- **Health version & build checks** — `GET /api/health` returns `ok`, `pid`, `port`, `data_dir`, `instance`, `started_at`, `version`, and `build` (a 12-character lowercase hex SHA-256 fingerprint embedded at compile time from the Rust sources, build inputs, and Web assets, compatible with older services omitting either field). `sitrepd up` and `sitrepd status` display both values and prompt you to run `sitrepd restart` with the same port and data directory if either is missing or mismatches.

## Security & Trust Boundary

On first start, Sitrepd initializes the data directory, `write.token` (32 random hex-encoded bytes), and `sitrepd.sqlite` (plus `daemon.json` and `daemon.log` when managed via `up`). On Unix/Linux, new directories are created with mode `0700` and new tokens with `0600` (keep pre-existing directories restricted to your user; Windows relies on directory ACLs). CLI commands and MCP adapters read `write.token` from disk on every write and send it in `Authorization: Bearer <token>`. Never embed the token in configs, CLI flags, URLs, logs, events, or Git. Rotate the token by stopping the service, removing `write.token`, and restarting.

The read-only canvas loads only local assets under a strict `Content-Security-Policy` and renders report fields as text. Any local process that can reach the loopback port can read task reports without a token. Holding a valid write token does not verify who authored a report or whether its contents are accurate. Run Sitrepd only on a trusted single-user machine and keep secrets, personal data, and sensitive paths out of reported events.

- Send exactly one `Host` with `127.0.0.1` or `localhost` and the service port (omit the port for HTTP port 80). If present, `Origin` must be `http://` followed by that exact host and port. A nonempty `Sec-Fetch-Site` must be `same-origin` or `none`. Duplicate origin or fetch-site headers are rejected.
- All POSTs require the Bearer token and reject any `Origin` or nonempty `Sec-Fetch-Site`. Managed shutdown also requires `X-Sitrepd-Instance` to match the running instance.

To report a security vulnerability privately, see [SECURITY.md](../SECURITY.md).

## SQLite WAL Storage & Schema Versioning

SQLite runs in `WAL` journal mode with `synchronous = FULL`. Every write executes inside a single `BEGIN IMMEDIATE` transaction (1-second `busy_timeout`) that checks idempotency and version, appends the event, and updates the task snapshot atomically before returning a receipt.

Only **one** foreground or managed HTTP service is allowed per data directory at a time—Sitrepd enforces this via a SQLite exclusive lock on local disk (do not share a data directory across hosts on network storage), and the service must be shut down cleanly before taking a cold backup. History is retained until manually archived, and opening a task loads its full event history (suited for concise milestone briefings).

Schema versioning uses `PRAGMA user_version` (currently `1`, where empty databases initialize to `1` and unknown versions refuse to start). Updates that remain on `PRAGMA user_version = 1` need no manual migration and can follow [Upgrading & Restarting the Daemon](#upgrading--restarting-the-daemon). Before a major upgrade or future schema change, stop the service, back up the database files, verify the new build against a **copy** of your data directory, and roll back using the previous build and pre-upgrade backup if incompatible.

## Cold Backup & Restore

Stop incoming writes, shut down Sitrepd cleanly (`sitrepd down` for a managed daemon or `Ctrl+C` in foreground mode), and verify the process has exited. If it crashed earlier, start once against the same directory and shut down cleanly first. Always copy the database together with any companion `-wal` and `-shm` files rather than copying only the main file while live. See the [SQLite WAL documentation](https://www.sqlite.org/wal.html#the_wal_file).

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
restored=$(mktemp -d "$HOME/sitrepd-restore.XXXXXX")
cp -p "$backup"/sitrepd.sqlite* "$restored/"
sitrepd serve --data-dir "$restored" --port 4318
)
```

Starting against a restored directory generates a fresh `write.token`. Verify task versions, latest events, and history on the restore port before pointing host adapters or workspace pointers at the restored directory and port. Read cursors, UI language (`sitrepd:lang`), and module preferences live in browser storage.

## MCP Transport Retry Policy

On unconfirmed deliveries (timeout, disconnect, or dropped receipt), the `sitrepd mcp` stdio adapter performs up to **3 attempts** (`2 s` HTTP timeout per attempt, `150 ms` and `450 ms` backoff). If delivery still cannot be confirmed, it returns `DELIVERY_UNCONFIRMED`. Resend with the exact original `event_id` and payload once the service recovers—the server checks `(task_id, event_id)` inside the write transaction before version and state checks, making identical retries safely idempotent.

The transport returns definite `4xx` errors to the caller immediately. On `VERSION_CONFLICT`, `report_update` can refresh the version and retry twice with the same `event_id`. An explicit `base_version` disables this behavior. `report_event` never changes the version. See [Event Protocol v1](protocol.md#rejections-and-retries) for error codes.
