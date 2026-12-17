# Sitrepd local benchmark

> The local Git tag `v0.2.0-dual-archive` preserves the [paired TypeScript and Rust campaign](../docs/benchmark.md) from before the v0.3.0 cutover. The checked-in files directly under `results/` belong to that experiment. Current runs measure the single Rust executable and write to the ignored `results/current/` directory.

## Smoke check

From the repository root, with Rust stable, a C compiler and Node.js 22.19+ installed, run

```sh
npm ci
npm run build:rust
node benchmarks/scripts/bench.mjs --smoke
node benchmarks/scripts/summarize.mjs smoke
```

This checks a 100-event legacy history, daemon readiness, HTTP, CLI, MCP, a short write batch and 1- and 4-client workloads. It skips process sampling and requires no Python. Use it to validate the harness. Its small sample counts do not support performance conclusions.

## Full run

Use an otherwise idle system. Full runs use an external Python process with psutil for CPU and memory sampling. Set `PYTHON` to choose the interpreter if needed. Node and Python are measurement tools only.

```sh
python -m pip install psutil
node benchmarks/scripts/bench.mjs --rounds 3 --out local
node benchmarks/scripts/summarize.mjs local
node benchmarks/scripts/footprint.mjs
node benchmarks/scripts/build.mjs
```

Each completed round updates `results/current/local.json`. Use a fresh lowercase name with letters, digits or hyphens to retain previous runs. The name `build` is reserved. The summarizer checks the round count and build fingerprint and creates `local.summary.json`, `local.details.md` and `local.concurrency.svg`. It reports pooled nearest-rank P50/P95/P99 latencies and per-round rates with ranges.

The footprint command reports backend lines, dependency counts and uncompressed binary size. The build command measures Web compilation followed by a fresh offline locked Cargo build. It uses a disposable target and writes `results/current/build.json`. Run this after installing dependencies, separately from timed requests.

## Workload

- A Node driver generates deterministic v1 fixtures with `node:sqlite` offline, then copies the closed database into each temporary home. Histories have 100, 1,000, 10,000 and 100,000 events. Use `--max 10000` to omit the largest. A high-cursor request forces read-only recovery before warmed full and last-ten-event reads and compact resume.
- Each round launches `rust/target/release/sitrepd` directly (with `.exe` on Windows). The port and data directory are isolated. Startup ends at the first matching health response. `upMs` also includes waiting for CLI exit. The system page cache stays warm.
- Two warmups precede ten fresh CLI calls per command. Five new stdio clients each measure 80 reads after ten warmups and 40 writes after five warmups. One HTTP series measures 800 incremental reads after 50 warmups.
- After 200 warmup writes, sequential batches of 100, 1,000 and 10,000 reports each use one FULL synchronous WAL transaction per event. Durations include loopback, serialization, acknowledgement checks and durable commit.
- For 1, 4, 8, 16 and 32 clients the driver submits 128 reports to a shared task or 320 reports across independent tasks. Long events add 3,200 UTF-16 code units. A definitive version conflict triggers a bounded rebase with the original event ID. The harness allows up to the finite workload size in retries. The production CLI allows two automatic rebases.
- Effective throughput counts acknowledged logical writes per second including retries. Readback checks ownership, payloads, contiguous sequences, duplicates and trunk actor. An unexpected error aborts the run.
- Process sampling is daemon-only at about 25 ms. CPU percentages use one logical CPU as 100%. Peak memory uses the Windows high-water counter where available and sampled RSS elsewhere. Raw times use milliseconds and memory uses bytes.
