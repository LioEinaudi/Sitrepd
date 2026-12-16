English | [简体中文](../docs/zh/demo.md)

# Help Center Migration Demo

Run `npm ci` and `npm run demo` (or `node dist/src/cli.js serve --temp --demo --seed` after `npm run build`) from the repository root. Once replay finishes, open the [local canvas](http://127.0.0.1:4317/) or jump directly to [`http://127.0.0.1:4317/?task=docs-move`](http://127.0.0.1:4317/?task=docs-move). The default demo replays the 15 self-reported `docs-move` events from [`fusion.ndjson`](fusion.ndjson) over MCP with no LLM or human input required, organizing them into 3 sub-topic frames where every node pairs a short summary (`text`) with a 2–3 sentence description (`detail`). Both the [light screenshot](../docs/dashboard.png) and [dark screenshot](../docs/dashboard-dark.png) show the completed graph in the Chinese UI.

> The canvas UI switches between English and Chinese via the top-right `EN / 中` toggle (following browser language on first open and saved in `sitrepd:lang`), while agent-reported text is never translated. The sample dataset (`fusion.ndjson`) remains in Chinese, and the table below summarizes each phase in English so you can follow along node by node.

| Sub-Topic | Nodes | What to Inspect |
|---|---|---|
| Migration Prep (`迁移准备`) | `#1–#2` | Confirms the goal of migrating 240 articles while preserving legacy URLs, images, and site search. |
| Fix Broken Links (`修复失效链接`) | `#3–#7` | Click `#3` to compare two options. Title matching misrouted 6 duplicate-title pages and stopped at `#5` (`dropped`). Rebuilding redirects by article ID (`#6 → #7`) fixed all 36 broken links and merged into `#8`. |
| Parallel QA & Release (`并行验收与发布`) | `#8–#15` | Click `#8` to compare three parallel sub-agent tracks. Link Check (`#10`, 862 references verified) and Image Audit (`#12`, 518 images matched) both fan into `#15`. Fuzzy search expansion (`#14`, 8 false positives) was `dropped`, preserving exact search. |

Try navigating with the keyboard by clicking result `#10` inside `#8`'s comparison list, pressing `↓` to jump to `#12`, and pressing `↓` again for `#14`. Press `↑` to step back up parallel lanes, and `←` / `→` to step sequentially by report sequence. Click any node to inspect its **Summary** and optional **Description**. Use the mouse wheel, horizontal drag, or left and right arrows when the bottom-right sub-topic rail overflows. Click **Fit** (or **全图**) to return to the full graph. Collapse the branches on `#3` or `#8` to restore a straight trunk, then expand again to see how only adopted results fan into downstream nodes.

## Step-by-Step Replay from an Empty Store

To watch live updates, unread counters, silence warnings, and idempotent retries unfold in real time, open two terminals at the repository root.

In **Terminal 1**, start `sitrepd` with a fresh demo directory and a 15-second silence threshold, then open [`http://127.0.0.1:4318/?task=docs-move`](http://127.0.0.1:4318/?task=docs-move).

```sh
npm run dev -- --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```

In **Terminal 2**, replay the NDJSON file in batches. Each invocation launches a real MCP stdio client, calls `report_event` line by line, and verifies state with `get_task`.

```sh
# 1. Title-matching option is dropped while original problem #3 remains open.
#    Wait >15 seconds to observe the agent-silence banner ("状态未知").
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --to 5

# 2. Idempotent retry of line 5 returns seq=5, version=5, duplicate=true.
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 5 --to 5

# 3. Fix broken links (#6-#7) and dispatch three parallel QA tracks (#8).
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 6 --to 8

# 4. All three sub-agents report outcomes while the task is still running.
#    Click the unread badge in the top-left corner to mark nodes 1-14 read.
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 9 --to 14

# 5. Final release (#15) merges both adopted QA branches and shows +1 unread node.
npm run replay -- demo/fusion.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 15
```

Line numbers are 1-based and inclusive. Omit `--from` and `--to` to replay an entire file, or supply your own UTF-8 NDJSON file with one JSON event per line (including optional `detail` and `files` fields within the 16 KiB limit). Replaying identical bytes returns the original `seq` with `duplicate: true`, while reusing an `event_id` with modified fields triggers `EVENT_ID_CONFLICT`. Replay stops on the first error while keeping all previously acknowledged lines intact.

## Handover Brief & CLI Inspection

At any point during or after the walkthrough, inspect the service status or print a structured handover brief from **Terminal 2** using the unified CLI.

```sh
node dist/src/cli.js status --port 4318 --data-dir .sitrepd/walkthrough
node dist/src/cli.js resume docs-move --port 4318 --data-dir .sitrepd/walkthrough
```

`resume` (alias `brief`, optional `--json`) fetches full history and prints `base_version`, grouped adopted achievements by stage, falsified paths (`#5`, `#14`), unresolved problems, pending questions, and `next` (whereas MCP `get_task` returns raw `version` and `events`). You can also try direct CLI reporting (`start "<goal>" --next "<first step>" --open`, `progress --detail ... --files ...`, `finish`) with an isolated `--workspace`, `--data-dir`, and `--port` without modifying your main repository binding or data store.

## Disconnect & Recovery Drill

After replaying through line 14, press `Ctrl+C` in **Terminal 1** to stop the service.

1. The browser canvas keeps its last rendered graph visible and displays a disconnect banner while retrying in the background.
2. In **Terminal 2**, attempt to replay line 15 (`--from 15`). The MCP adapter performs up to 3 bounded attempts before returning `DELIVERY_UNCONFIRMED` (`"未送达"`).
3. Restart the service in **Terminal 1** using the exact same port and data directory.

```sh
npm start -- --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```

4. Wait for the canvas indicator to reconnect, then re-run line 15 verbatim in **Terminal 2** to complete the task.
