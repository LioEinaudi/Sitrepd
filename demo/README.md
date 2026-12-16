English | [简体中文](../docs/zh/demo.md)

# Help Center Migration Demo

Run `npm ci` and `npm run demo` from the repository root. Once all 15 briefings finish replaying, open the [local canvas](http://127.0.0.1:4317/). Both the [light screenshot](../docs/dashboard.png) and [dark screenshot](../docs/dashboard-dark.png) show the completed graph for task `docs-move`. Every node is a simulated self-report submitted directly from [`fusion.ndjson`](fusion.ndjson) via MCP—no LLM or human input is required.

> **Note:** The sample dataset (`fusion.ndjson`) and current canvas UI labels are in Chinese; the table below summarizes each phase in English so you can follow along node by node.

| Sub-Topic | Nodes | What to Inspect |
|---|---|---|
| Migration Prep (`迁移准备`) | `#1–#2` | Confirms the goal: migrate 240 articles while preserving legacy URLs, images, and site search. |
| Fix Broken Links (`修复失效链接`) | `#3–#7` | Click `#3` to compare two options. Title matching misrouted 6 duplicate-title pages and stopped at `#5` (`dropped`). Rebuilding redirects by article ID (`#6 → #7`) fixed all 36 broken links and merged into `#8`. |
| Parallel QA & Release (`并行验收与发布`) | `#8–#15` | Click `#8` to compare three parallel sub-agent tracks. Link Check (`#10`, 862 references verified) and Image Audit (`#12`, 518 images matched) both fan into `#15`. Fuzzy search expansion (`#14`, 8 false positives) was `dropped`, preserving exact search. |

Try navigating with the keyboard: click result `#10` inside `#8`'s comparison list, press `↓` to jump to `#12`, and press `↓` again for `#14`. Press `↑` to step back up parallel lanes, and `←` / `→` to step sequentially by commit order. Click **全图** (Fit All) to return to the full graph. Collapse the branches on `#3` or `#8` to restore a straight trunk, then expand again to see how only adopted results fan into downstream nodes.

## Step-by-Step Replay from an Empty Store

To watch live updates, unread counters, silence warnings, and idempotent retries unfold in real time, open two terminals at the repository root.

**Terminal 1** — start `sitrepd` with a fresh demo directory and a 15-second silence threshold, then open [`http://127.0.0.1:4318/`](http://127.0.0.1:4318/):

```sh
npm run dev -- --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```

**Terminal 2** — replay the NDJSON file in batches. Each invocation launches a real MCP stdio client, calls `report_event` line by line, and verifies state with `get_task`:

```sh
# 1. Title-matching option is dropped; original problem #3 remains open.
#    Wait >15 seconds to observe the agent-silence banner ("状态未知").
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --to 5

# 2. Idempotent retry of line 5: expect seq=5, version=5, duplicate=true.
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 5 --to 5

# 3. Fix broken links (#6-#7) and dispatch three parallel QA tracks (#8).
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 6 --to 8

# 4. All three sub-agents report outcomes; task is still running.
#    Click the unread badge in the top-left corner to mark nodes 1-14 read.
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 9 --to 14

# 5. Final release (#15): both adopted QA branches merge in; canvas shows +1 unread node.
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 15
```

Line numbers are 1-based and inclusive. Omit `--from` and `--to` to replay an entire file, or supply your own UTF-8 NDJSON file with one JSON event per line. Replaying identical bytes returns the original `seq` with `duplicate: true`; reusing an `event_id` with modified fields triggers `EVENT_ID_CONFLICT`. Replay stops on the first error while keeping all previously acknowledged lines intact.

## Disconnect & Recovery Drill

After replaying through line 14, press `Ctrl+C` in **Terminal 1** to stop the service:

1. The browser canvas keeps its last rendered graph visible and displays a disconnect banner while retrying in the background.
2. In **Terminal 2**, attempt to replay line 15 (`--from 15`). The MCP adapter performs up to 3 bounded attempts before returning `DELIVERY_UNCONFIRMED` (`"未送达"`).
3. Restart the service in **Terminal 1** using the exact same port and data directory:

```sh
npm start -- --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```

4. Wait for the canvas indicator to reconnect, then re-run line 15 verbatim in **Terminal 2** to complete the task.
