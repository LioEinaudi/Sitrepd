# Sitrepd backend comparison

> **Historical v0.2.0 measurements.** The local tag `v0.2.0-dual-archive` preserves the paired TypeScript and Rust campaign and its tools. The recommendation and build sizes below describe that experiment. [Sitrepd v0.3.0](rust-migration.md) uses only Rust for the backend. For new measurements use the [single-binary benchmark](../benchmarks/README.md).

**Recommendation B. Keep TypeScript as the default and offer Rust for frequent CLI calls, memory-constrained hosts and single-file distribution.** The Rust build halved the wait for daemon readiness on this Windows host and used about a fifth of the idle memory. TypeScript had higher median durable write throughput across every tested client count. Changing the default would also require cross-platform validation and a plan for keeping two implementations of the protocol and CLI in sync.

## Results

The improvement column uses TypeScript as the denominator. Positive values mean less time or memory, or more operations per second. These are medians unless a percentile is specified. A peak is the median of three per-process high-water marks. All timings include the caller's wait for a response.

| Metric | TypeScript | Rust | Rust improvement |
|---|---:|---:|---:|
| Daemon to healthy | 229.5 ms | 120.3 ms | +47.6% |
| Mixed CLI P50 | 149.6 ms | 55.3 ms | +63.0% |
| Mixed CLI P95 | 155.7 ms | 78.7 ms | +49.4% |
| Idle RSS | 53.57 MiB | 10.82 MiB | +79.8% |
| Mean RSS under load | 205.24 MiB | 15.30 MiB | +92.5% |
| Peak RSS | 518.75 MiB | 46.36 MiB | +91.1% |
| HTTP writes, 10,000 individual commits | 483.6/s | 375.8/s | −22.3% |
| HTTP queries, one new event | 3,658.9/s | 4,665.5/s | +27.5% |
| MCP initialization | 191.5 ms | 70.0 ms | +63.5% |
| MCP get_task P50 | 0.875 ms | 0.323 ms | +63.1% |
| MCP report_event P50 | 3.186 ms | 2.765 ms | +13.2% |
| MCP reads | 1,085.3/s | 2,407.6/s | +121.8% |
| MCP writes | 308.3/s | 335.4/s | +8.8% |

![Per-row comparison of startup, CLI latency, resident memory, HTTP throughput and MCP read latency](../benchmarks/results/comparison.svg)

### Calling the service

Health became available in 222–232 ms for TypeScript and 117–126 ms for Rust. Waiting for the entire `up` command took 248 and 182 ms respectively. Every CLI call starts a process. Avoiding a new Node runtime and module imports is consistent with the roughly 94 ms gap on all three commands, including read-only status. The median progress, resume and status calls took 150.6, 149.7 and 148.1 ms in TypeScript and 55.9, 54.2 and 54.2 ms in Rust.

Keeping MCP connected removes repeated launch costs. SDK validation, stdio framing and a loopback HTTP round trip still apply. The Rust MCP reader had a lower median but a higher P99 (2.416 vs 1.704 ms). MCP writes use smaller, separate histories and an adapter in each process. Their throughput ranking should not be extrapolated to a long stream of direct HTTP commits.

### History, memory and CPU

| 100,000-event task, P50 | TypeScript | Rust |
|---|---:|---:|
| Recover missing snapshot fields | 882.5 ms | 340.7 ms |
| Fetch full history | 1,371.2 ms | 955.1 ms |
| Fetch last ten events | 0.361 ms | 0.279 ms |
| Launch CLI and generate compact resume | 1,349.5 ms | 1,041.9 ms |

Incremental reads benefit from a sequence range and a small response. Full results require copying and parsing the history in the driver. At 10,000 events even the median full read was slightly faster in TypeScript (43.1 vs 45.0 ms). Compact resume limits the output but still pays for full history. A future bounded handoff query could benefit both backends if it preserves historical context.

| Daemon measurement | TypeScript | Rust |
|---|---:|---:|
| Idle CPU during sample | 0% | 0% |
| CPU during mixed workload | 40.67% | 33.49% |
| Total CPU time through last sample | 23.27 s | 19.22 s |
| CPU during 10,000 commits | 30.03% | 24.35% |
| CPU time during 10,000 commits | 6.20 s | 6.58 s |
| Mean RSS during 10,000 commits | 89.69 MiB | 14.03 MiB |

Zero means no measurable CPU increment during the short idle window. Mixed averages include waits for child processes and different numbers of conflict retries. The fixed write interval exposes why a lower CPU percentage can be misleading. Rust took longer to finish the median batch and its median CPU seconds were slightly higher. The mixed RSS mean depends on workload order and retained memory after large reads. Peak ranges were 518.65–529.57 and 46.30–46.39 MiB respectively.

### Persistence and contention

The 10,000-event batch took 20.68 s in TypeScript and 26.61 s in Rust. Rates ranged from 477.8–484.2/s and 370.2–486.5/s. Rust matched the faster end in one run. Both versions serialize durable commits on one SQLite connection. FULL WAL synchronization puts disk flushes on the acknowledgement path. Rust also crosses a Tokio blocking-task boundary for database access. The experiment cannot apportion the gap among scheduling, SQLite versions, filesystem and protocol costs. Neither backend batches multiple reports in one transaction.

| Final concurrent matrix, all three rounds | TypeScript | Rust |
|---|---:|---:|
| Logical commits verified | 13,440 / 13,440 | 13,440 / 13,440 |
| HTTP attempts | 34,971 | 36,145 |
| Accepted per attempt | 38.43% | 37.18% |
| Version conflicts per attempt | 61.57% | 62.82% |
| Retries after conflicts | 21,531 | 22,705 |
| Independent tasks, 32 clients, short | 504.2/s | 424.1/s |
| Shared task, 32 clients, short | 228.4/s | 209.7/s |
| Shared task, 32 clients, long | 186.6/s | 178.6/s |

![Short reports per second for 1 to 32 clients. Independent tasks sustain higher throughput as contention grows.](../benchmarks/results/concurrency.svg)

All independent writes succeeded on the first attempt. On one shared task with 32 writers and short reports, 93.93% and 94.28% of attempts hit a stale version. P95 time to commit reached 493.0 and 512.5 ms. Immediate rebasing can repeatedly favor one writer. The driver bounds retries by workload size to measure eventual throughput. A real CLI automatic write allows just two rebases, so a 100% logical completion rate here does not imply guaranteed CLI success. No duplicate, missing, misattributed or out-of-sequence report was found in the readbacks. The [full matrix](../benchmarks/results/details.md#concurrent-commits) separates long detail, task ownership and client counts.

## Optimization experiment

| Rust measurement | Before | After |
|---|---:|---:|
| Daemon to healthy | 2,165.7 ms | 120.3 ms |
| Peak RSS | 252.00 MiB | 46.36 MiB |
| 100,000-event full read P50 | 1,155.8 ms | 955.1 ms |
| Sequential 10,000 writes | 445.4/s | 375.8/s |
| Single-event reads | 5,321.3/s | 4,665.5/s |

Two changes targeted measured bottlenecks. On Windows the initial probe of a closed loopback port waited for Winsock to retransmit. The new probe requests zero SYN retries on its own socket and retains the instance, credential and refusal checks. History encoding now appends one decoded row at a time into a single output buffer. This avoids keeping the entire JSON object graph alongside the response. The final buffer still grows with the response. The cheaper startup and lower peak were repeatable across the three trials. The short request rates declined between campaigns, including a smaller read decline in the TypeScript control (3,881.7 to 3,658.9/s). No broad request-throughput gain is established by these optimizations.

## Distribution and upkeep

| Measured on this host | TypeScript | Rust |
|---|---:|---:|
| Backend physical source lines | 2,373 | 4,668 |
| Direct production dependencies | 2 | 23 |
| Installed npm entries or native Cargo package IDs | 95 | 162 |
| All locked entries | 100 | 209 |
| Compiler wall time, one run | 2.13 s | 66.19 s plus shared build |
| Uncompressed bytes with required application runtime | 100,524,957 | 11,117,056 |
| Incremental bytes on a host with Node | 15,256,493 | 11,117,056 |

The [build measurements](../benchmarks/results/build.json) count blanks and comments, exclude tests and shared Web code, and list Rust's 47 build-script lines and 208 schema/help lines separately. The Node total includes 14,953,047 bytes of production modules and an 85,268,464-byte node.exe. Cargo links the native dependencies into the executable. The Cargo count includes procedural macros. Lockfiles also cover other platforms and development tools. Debug sidecars, operating system libraries and filesystem allocation overhead are excluded.

The TypeScript compiler builds the repository including the shared Web assets. A fresh offline Cargo Release build used a separate target directory after this step. Downloads and toolchain installation are excluded. A Rust-only deployment can distribute a single platform-specific executable. Its build and release process still needs Node for Web assets, a Rust toolchain and a C compiler. Keeping both implementations adds protocol, SDK, CLI help and platform testing work. Run the [shared verification suite](rust-migration.md#verification-commands) on each contract change. Revisit the default after measuring other supported systems, reducing the write variance and resolving or explicitly accepting the [parser differences](rust-migration.md#validation-and-residual-differences).

## Experimental design

Measurements on 2026-12-16 used one Windows x64 machine (build 26200, i9-14900HX, 32 logical CPUs, 31.6 GiB RAM), one local NTFS temporary volume and loopback HTTP/1.1. The reference backend is the compiled TypeScript from `ad34cd2` on Node 22.19.0. The candidate is the locked MSVC Release build from `52f2bd0`. Node bundles SQLite 3.50.4 and rusqlite bundles 3.51.1. Both use the v1 schema, exclusive service ownership, foreign keys, WAL, synchronous FULL and one immediate transaction per report. Version, runtime, allocator, HTTP stack, SQLite build and filesystem effects all contribute to these measurements.

Each campaign comprised three paired trials in alternating order. Each trial starts a fresh daemon on a new port with a closed copy of the same synthetic legacy database. Histories of 100, 1,000, 10,000 and 100,000 rows share a seed and initial database hash. The fixture is generated offline. No two measured backends run together. The OS page cache stays warm. Commands launch Node with the production JavaScript entry point or the Rust executable directly. No npm, Cargo or build times are included in request latency.

The independent Node driver includes transfer, JSON decoding and acknowledgement checks. Timings describe client-visible operations. Startup is measured from launching `up` until an external health probe succeeds, with a 25 ms timeout per attempt and a 5 ms wait after each failure before the next attempt. Idle and load statistics come from a separate psutil sampler, with a 25 ms interval and a roughly 1.05 s initial idle period. RSS is Windows working set, with the process high-water counter for peak. CPU is daemon user plus kernel time, where 100% means one logical CPU. The generator, CLI processes and MCP adapters are outside daemon memory and CPU totals.

Rates, startup and resource figures use the median of three runs. Latency percentiles use pooled samples and nearest ranks. Ranges are observed minima and maxima, with no confidence interval implied. Each round measures ten calls per CLI command after two warmups. Each of five new MCP clients issues 80 measured reads and 40 measured writes after warmup. The HTTP series uses 800 single-event incremental reads after 50 warmups and separate batches of 100, 1,000 and 10,000 durable writes after 200 warmups. See [the exact workload](../benchmarks/README.md), [full tables with P50/P95/P99 and sample counts](../benchmarks/results/details.md), [raw baseline](../benchmarks/results/baseline.json), [raw final campaign](../benchmarks/results/optimized.json) and [computed statistics](../benchmarks/results/summary.json).

## Scope

The browser remained unchanged. Timing excludes browser rendering and canvas layout. The first high-cursor GET on an old snapshot measures reconstruction plus request overhead. Warm full and tail reads include JSON processing at both ends. CLI compact resume still fetches full history. Cold startup is a fresh process with an existing database. No reboot or OS cache flush was performed.

The pre-optimization Rust implementation is `e2657de`. Review fixes for client field filtering, port parsing and a NUL in a parent project preceded the optimization commit. The baseline Node fingerprint changes once because two optional npm scripts were added to package metadata. Its backend JavaScript remained identical. The final campaign ran with stable build fingerprints, one per backend. The final harness adds a 25 ms absolute timeout to the existing startup polling timeout, checks receipt versions and samples the 10,000-write interval separately. The isolated baseline and final environments used the same machine and filesystem. Differences between campaigns cannot isolate the effect of one code change.

Only synthetic workloads on this host were measured. Short loopback calls can be dominated by the load generator, OS scheduling and process creation. Disk flush variance is visible in the write range. Small samples such as startup and the very largest resume runs are especially sensitive to outliers. The numbers do not characterize an SSH link, a different disk or an install on Linux or macOS.
