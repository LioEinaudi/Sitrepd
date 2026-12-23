English | [简体中文](../docs/zh/demo.md)

# Sitrepd · Help Center Migration Demo

Run `sitrepd serve --temp --demo --seed --lang en` with the [standalone executable](../README.md). From a source checkout you can also run `npm ci` and `npm run demo:en`. Wait until the terminal prints `Replayed all 24 demo reports. Open docs-move in Help Center Migration to explore 15 nodes across 3 stages.`, then open the [local Project Task Map](http://127.0.0.1:4317/) or jump directly to `docs-move`'s L2 Execution Canvas at [`http://127.0.0.1:4317/?task=docs-move`](http://127.0.0.1:4317/?task=docs-move).

The demo creates a fresh temporary store and replays all 24 English self-reported events from [`project-en.ndjson`](project-en.ndjson) over MCP with no LLM or human input required. Opening the root URL lands on the **Help Center Migration** L1 Project Task Map by default. To run the Chinese project (**帮助中心迁移**, 15 events from [`fusion.ndjson`](fusion.ndjson) plus 9 from [`project-zh.ndjson`](project-zh.ndjson)), run `sitrepd serve --temp --demo --seed`, which uses its own fresh temporary store so datasets never mix.

The Web UI defaults to English and follows the top-right `中` / `EN` preference saved in `localStorage` under `sitrepd:lang`, while `--lang zh|en` only selects the sample data language and defaults to `zh`. Switching the UI never translates agent reports.

Reference screenshots: [Project Map (Light)](../docs/project-map.png) · [Project Map (Dark)](../docs/project-map-dark.png) · [Execution Canvas (Light)](../docs/dashboard.png) · [Execution Canvas (Dark)](../docs/dashboard-dark.png).

The map and canvas open at 100% zoom on the latest visible card. Choose **Fit** on the map to find `docs-move`. Its canvas opens on `#15`. Choose **Fit** again or double-click empty space to see earlier reports such as `#3` and `#8`.

## L1 · Project Task Map (`Help Center Migration`)

| Task | Lines | Parent Task | Status | What to Inspect |
|---|---|---|---|---|
| `docs-move` | `1–15` | — | `done` | 15 nodes across 3 stages (`Preparation`, `Link repair`, `QA and release`) moving 240 help articles and preserving old URLs, images, and search. |
| `docs-index` | `16–18` | `docs-move` | `done` | 3 nodes across 2 stages (`Navigation design`, `Navigation checks`) launching role-based menus with all 240 articles reachable in two clicks or fewer. |
| `docs-suggest` | `19–21` | `docs-move` | `cancelled` | 3 nodes across 2 stages (`Recommendations`, `Evaluation`) cancelling title-based recommendations after 7 of 30 sampled guides pointed to the wrong role. |
| `docs-localize` | `22–24` | `docs-index` | `running` | 3 nodes across 2 stages (`Content inventory`, `Translation checks`) with 32 English guides in preview and 1 open problem (3 guides still link to Chinese). |

Click any task card to enter its **Execution Canvas** (L2), or click the eye button or right-click a card to preview its summary. Inside L2, click the top-left `Help Center Migration` breadcrumb to return to the task map.

## L2 · Execution Canvas (`docs-move`)

Every node in `docs-move` pairs a concise summary (`text`) with a 2–3 sentence description (`detail`) across 3 stages.

| Stage | Nodes | What to Inspect |
|---|---|---|
| `Preparation` | `#1–#2` | Confirms the goal of moving 240 help articles while keeping old URLs working, checking images, and testing common searches. |
| `Link repair` | `#3–#7` | Click `#3` (`36 old URLs return 404`) to compare two options. Title matching sent 6 links to wrong pages and stopped at `#5` (`dropped`). Matching by article ID (`#6 → #7`) fixed all 36 broken links and merged into `#8`. |
| `QA and release` | `#8–#15` | Click `#8` (`Run checks in parallel`) to compare three parallel tracks. `Links` (`#10`, all 862 links work) and `Images` (`#12`, all 518 images match) both fan into `#15` (`240 articles published`). `Search` (`#14`, 8 wrong top results) was `dropped`, keeping exact search (50/50 queries passed). |

Try navigating with the keyboard by clicking result `#10` inside `#8`'s comparison list in the **Node Inspector** (L3), pressing `↓` to jump to `#12`, and pressing `↓` again for `#14`. Press `↑` to step back up parallel lanes, and `←` / `→` to step sequentially by report sequence. Press `Esc` once to close the Node Inspector or popovers, press `Esc` again to fit the full graph, and press `Esc` a third time to return to the Project Task Map. Stage headers show only the stage name and time range, with compact SVG dashed borders wrapping nodes tightly. Use the mouse wheel, horizontal drag, or left and right arrows when the bottom-right stage rail overflows. Click **Fit** to return to the full graph, or collapse branches on `#3` or `#8` to restore a straight trunk and expand again to trace adopted fan-in merges.

## Step-by-Step Replay from an Empty Store

To watch live updates, unread counters, silence warnings, idempotent retries, and project tree assembly unfold in real time, open two terminals at the repository root with `sitrepd` on PATH. The interactive replay commands read the checked-in NDJSON files. The seeded demo above embeds them.

In **Terminal 1**, start Sitrepd with a fresh demo directory and a 15-second silence threshold, then open [`http://127.0.0.1:4318/?task=docs-move`](http://127.0.0.1:4318/?task=docs-move).

```sh
sitrepd serve --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```

This run omits `--seed`, so each read-only tab needs approval. In **Terminal 2** on the daemon host, replace `<CODE>` with the matching code from the browser and run the command yourself within 120 seconds. Keep the code out of model prompts. Repeat with a fresh code after a reload or restart.

```sh
sitrepd pair <CODE> --port 4318 --data-dir .sitrepd/walkthrough
```

In **Terminal 2**, replay `demo/project-en.ndjson` in batches. Each invocation launches a real MCP stdio client, calls `report_event` line by line, and verifies state with `get_task`.

```sh
# 1. Title-matching option is dropped while original problem #3 remains open.
#    Wait >15 seconds to observe the agent-silence banner.
sitrepd replay demo/project-en.ndjson --port 4318 --data-dir .sitrepd/walkthrough --to 5

# 2. Idempotent retry of line 5 returns seq=5, version=5, duplicate=true.
sitrepd replay demo/project-en.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 5 --to 5

# 3. Fix broken links (#6-#7) and dispatch three parallel QA tracks (#8).
sitrepd replay demo/project-en.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 6 --to 8

# 4. All three sub-agents report outcomes while docs-move is still running.
#    Click the unread badge in the top-left corner to mark nodes 1-14 read.
sitrepd replay demo/project-en.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 9 --to 14

# 5. Final release (#15) merges both adopted QA branches and shows +1 new on docs-move.
#    Pass --to 15 so lines 16-24 wait for the next step.
sitrepd replay demo/project-en.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 15 --to 15

# 6. Replay the remaining 3 project tasks (docs-index, docs-suggest, docs-localize),
#    then click the top-left Help Center Migration breadcrumb to inspect the full L1 Project Task Map.
sitrepd replay demo/project-en.ndjson --port 4318 --data-dir .sitrepd/walkthrough --from 16
```

Line numbers are 1-based and inclusive. Omit `--from` and `--to` to replay an entire file, or supply your own UTF-8 NDJSON file with one JSON event per line (including optional `project`, `parent_task`, `detail`, and `files` fields within the 16 KiB limit). Keep two `--from` / `--to` rules in mind for multi-task files:

- Because `demo/project-en.ndjson` holds all 24 lines across 4 tasks, pass `--from 15 --to 15` to isolate `docs-move`'s finish event (omitting `--to` replays through line 24).
- Replay prerequisite tasks before child tasks that specify `parent_task`: `docs-move` (line 1) must exist before `docs-index` (line 16) or `docs-suggest` (line 19), and `docs-index` (line 16) must exist before `docs-localize` (line 22), otherwise the server stops replay with `409 INVALID_PARENT_TASK`.

Replaying identical bytes returns the original `seq` with `duplicate: true`, while reusing an `event_id` with modified fields triggers `EVENT_ID_CONFLICT`. Replay stops on the first error while keeping all previously acknowledged lines intact.

## Replay two methods side by side

Leave the isolated service above running. From the repository root, replay [method.ndjson](method.ndjson) with a client and daemon that support `method`. These seven events are separate from `--seed`.

```sh
sitrepd replay demo/method.ndjson --port 4318 --data-dir .sitrepd/walkthrough
```

Open [method-latency](http://127.0.0.1:4318/?task=method-latency) to compare the two paths. Order history started at 800 ms p95. The index reached 736 ms (`dropped`) and batched reads reached 280 ms (`adopted`). The final `resolve` closes the problem after 12 pagination tests passed and three repeat runs stayed below 300 ms.

## Handover Brief & CLI Inspection

At any point during or after the walkthrough, inspect the service status or print a structured handover brief from **Terminal 2** using the unified CLI.

```sh
sitrepd status --port 4318 --data-dir .sitrepd/walkthrough
sitrepd resume docs-move --port 4318 --data-dir .sitrepd/walkthrough
sitrepd resume docs-localize --port 4318 --data-dir .sitrepd/walkthrough
```

`resume` (alias `brief`, optional `--json`) fetches full history and prints `project`, `parent_task`, `base_version`, grouped adopted achievements by stage, falsified paths (`#5`, `#14` in `docs-move`), unresolved problems, pending questions, and `next` (whereas MCP `get_task` returns raw `version` and `events`). You can also try direct CLI reporting (`start "<goal>" --project "<name>" --next "<first step>"`, follow-up `start ... --parent-task <id>`, `progress --detail ... --files ...`, `finish`) with an isolated `--workspace`, `--data-dir`, and `--port` without modifying your main repository binding or data store.

## Disconnect & Recovery Drill

After replaying through line 14, press `Ctrl+C` in **Terminal 1** to stop the service.

1. The browser canvas keeps its last rendered graph visible and displays a disconnect banner while retrying in the background.
2. In **Terminal 2**, attempt to replay line 15 (`--from 15 --to 15`). Confirm that delivery fails while the service is offline.
3. Restart the service in **Terminal 1** using the exact same port and data directory.

```sh
sitrepd serve --demo --data-dir .sitrepd/walkthrough --port 4318 --stale-seconds 15
```

4. In **Terminal 2**, replace `<CODE>` with the new code shown in the tab and re-pair within 120 seconds.

```sh
sitrepd pair <CODE> --port 4318 --data-dir .sitrepd/walkthrough
```

5. Once the canvas reconnects, re-run `--from 15 --to 15` verbatim in **Terminal 2** to complete `docs-move` (and run `--from 16` if you want to load the remaining 3 tasks).
