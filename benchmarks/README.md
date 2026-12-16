# Local benchmark

Run from the repository root on an otherwise idle machine. The standalone driver uses Node, the SDK already in the lockfile, and Python with psutil for out-of-process memory and CPU sampling. These are measurement tools. The Rust server and CLI require none of them.

> **Keep the published results intact.** Even with a custom run name, `build.mjs` and `summarize.mjs` overwrite the tracked `build.json`, `summary.json`, `details.md`, `comparison.svg`, and `concurrency.svg` files. Use a separate worktree. Summaries require paired runs of both backends without `--smoke` or `--only`.

```sh
npm ci
npm run build:rust
python -m pip install psutil
node benchmarks/scripts/bench.mjs --smoke
node benchmarks/scripts/bench.mjs --rounds 3 --out local
node benchmarks/scripts/footprint.mjs
node benchmarks/scripts/build.mjs
node benchmarks/scripts/summarize.mjs local
```

Results go under `benchmarks/results/`. Use a fresh `--out` name to keep previous raw samples. `--only ts` or `--only rust` runs one implementation. `--max 10000` omits the largest history. The default is 100,000. `PYTHON` may point to a Python executable. The sampler runs separately at 25 ms intervals. It tracks only the daemon PID, reports the Windows process high-water mark when available, and uses sampled RSS elsewhere. CPU percentages are relative to one logical CPU.

## Experiment

- The driver creates a disposable v1 SQLite fixture using the reference schema and validated synthetic reports. Fixed identifiers, seed 4317 and fixed timestamps produce histories of 100, 1,000, 10,000 and 100,000 events. Older snapshots omit derived fields. Every trial starts from a byte copy of the closed fixture. No server shares a live database. Temporary homes, explicit ports, credentials and working directories are isolated.
- Trials alternate TS → Rust and Rust → TS. The harness launches Node with compiled `dist/src/cli.js` or the Release executable directly. Each fresh `up` includes process creation and endpoint checks. Startup ends on the first valid external health response. `upMs` also includes waiting for CLI exit. The OS page cache is left intact.
- After about one second idle, the first high-cursor detail request forces read-only legacy recovery. The warmed series then times full history, the last ten events and compact CLI handoff. Full reads include transfer and driver JSON decoding. History sizes are processed in ascending order.
- CLI samples start a fresh process for each progress, status and compact resume invocation. Two warmups precede ten timed calls per command. MCP initialization opens five independent stdio clients in sequence. Each measures 80 reads after ten warmups and 40 writes after five warmups.
- A 200-event write warmup precedes batches of 100, 1,000 and 10,000 sequential HTTP commits. Each report commits an event and a snapshot in one FULL synchronous WAL transaction. Batch time includes the server, SQLite, loopback, serialization and client validation. A separate warmed series measures 800 single-event incremental reads on a persistent connection.
- For 1, 4, 8, 16 and 32 concurrent writers the driver tests both a shared task and one task per client, each with short and long text. Long reports add 3,200 UTF-16 code units of detail. Each client submits one request at a time. After a definitive version conflict the driver reuses the event ID and updates the base from the response. Retries are capped by the number of logical writes in the finite workload. This measures sustained HTTP contention. Production CLI automatic rebasing remains capped at two retries.
- A shared cell submits 128 logical events. Independent cells submit 320. Each reported latency includes retries. The rate divides acknowledged logical writes by wall time before verification. The harness then checks all stored payloads, ownership, absence of duplicates, contiguous sequence numbers and trunk actor. Any unexpected failure aborts the run. Raw timings are in milliseconds, storage in bytes and throughput in operations per second.

See the [comparison and methodology](../docs/benchmark.md).

## Result files

- `baseline.json` and `optimized.json` hold the two measured campaigns. `times` arrays contain individual samples. Durations are rounded to 0.0001 ms for storage. Throughput uses the series wall clock. Each successful trial is persisted before starting the next.
- `build.mjs` measures TypeScript compilation followed by a fresh locked offline Cargo build using a disposable target directory under `rust/target`. It writes `build.json`, including the production footprint measured by `footprint.mjs`. Run it separately from the request benchmark.
- `summarize.mjs` reads the baseline and the named campaign (default `optimized`) and regenerates `summary.json`, `details.md`, `comparison.svg` and `concurrency.svg`. It expects complete paired results with a stable build per backend. Use a separate worktree to avoid replacing the checked-in summaries.
- Reported P50, P95 and P99 use nearest ranks across pooled calls. Per-round rates, CPU and memory use the median and range of the three observations. A round begins with fresh processes and a closed fixture. Initial steady-state calls are discarded as documented above.
