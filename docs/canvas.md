English | [简体中文](zh/canvas.md)

# Canvas Guide & Extensibility

The embedded web UI provides a read-only browser view organized into three levels. **L1 Project Task Map** shows relationships across tasks, **L2 Execution Canvas** displays stages, branches, and merges, and **L3 Node Inspector** shows a selected event along with its evidence when present.

## Controls & Navigation

Opening `/?project=<name>` expands the most recently updated running or waiting task by default. If none is active, the map expands the most recently updated task. By default, both views center the latest visible report at **100% zoom**, skipping hidden node types. If that report is grouped or folded, the canvas centers its **+N details** card or the head of its branch.

On the **Project Task Map**, read tasks from top to bottom and the steps inside each task from left to right. Parallel tasks sit side by side. Expanding a card keeps its top-left corner fixed and moves lower rows down as needed. A solid border surrounds the task, fine dashed frames mark stages, and the task controls stay in view as you pan across its history.

Follow the indigo arrows from a task’s finish or latest main report to the next task’s start. If a filter hides an endpoint, the arrow uses a visible report on the main path. Collapsed tasks and histories with no suitable report use the card itself. Muted dashed arrows lead to abandoned branches. A dashed amber arrow marks an explicit continuation from a failed or cancelled task.

The starting view applies once after the initial histories load. Panning, zooming or changing the layout first cancels that adjustment. Expanding or collapsing tasks, loading details, toggling **+N details**, folding branches and switching **Compact** / **Full** globally or per task keep your view steady. If you collapse a task and no cards or nodes remain in view, the canvas pans back to that card at the same zoom. The 260 ms expansion and collapse animation can reverse in progress. With reduced motion enabled, changes take effect immediately.

**Fit** can zoom out to 5% on expanded maps. With panels closed, `Esc` fits the map without collapsing tasks. Node type filters and spotlight apply across open tasks. If a filter hides every node in a task, choose **Reset All** to restore all types. The inspector’s arrow keys stay within the current task. **Replay from here** opens its Execution Canvas at the selected report.

On the Execution Canvas, live updates follow the latest visible card until you navigate elsewhere. If you pan or zoom, the view stays where you left it. If you select a stage or choose **Fit**, updates keep that stage or the whole graph in view. To see the overview, choose **Fit**, double-click empty space or press `Esc` with all panels closed.

| Surface | Interaction |
|---|---|
| **Project Task Map (L1)** | **Expand ▾** shows the history inside the task card. **Collapse ▴** hides it. **Focus ↗** opens the task’s **Execution Canvas** (L2). Click the eye button or right-click the card or its expanded header to preview a summary. |
| **Execution Canvas (L2)** | Drag blank space to pan, scroll wheel zooms around cursor, and two-finger pinch zooms on touchscreens (`22%–220%`). Double-click blank space to fit the full graph. |
| **Nodes & Node Inspector (L3)** | Click a node to inspect **Summary** (`text`), optional **Description** (`detail`), self-reported `files` (rendered as plain text), duration, and `next`, or copy verification `evidence`. Inside a branching node's comparison list, click an option or sub-agent title to jump to its start or click its result to jump to the endpoint. |
| **Deep Links & Standalone Window** | Use `/?project=<name>` for a Project Task Map, `/?project=<name>&task=<id>` for a task canvas, or legacy `/?task=<id>` (`task` always takes precedence, and tasks without a project belong to **Standalone**). A local web manifest lets Chrome and Edge install the app as a standalone desktop window without promising offline caching. |
| **Keyboard** | With the **Node Inspector** open, press `←` / `→` to step sequentially by report sequence and `↑` / `↓` to jump across adjacent parallel lanes. `Esc` dismisses an open popover, drawer, or inspector first. With these closed, press `Esc` to fit the graph and again to return to L1 when the project breadcrumb is available. |
| **Top-Left HUD** | Click the menu button or press `Ctrl+B` / `⌘B` to toggle the **Projects & tasks** drawer (expand or collapse by project, click a project title for its task map, click a task row directly for its canvas, with legacy and ungrouped tasks under **Standalone**). In L2, click the project breadcrumb to return to the Project Task Map. Click the title for overview details, and click the unread badge (`+N new ✓`) to mark rendered nodes read. |
| **Top-Right HUD** | The interface opens in English by default. The `中` / `EN` toggle saves your choice in `localStorage` under `sitrepd:lang`, syncs across tabs, and never translates agent reports. In L2, open **Problems** or **Decisions** and click any row to locate its node. The gear opens [Canvas Settings](#canvas-settings). The theme follows the OS by default and remembers manual changes per browser. |
| **Bottom-Left HUD** | Click Sitrepd to open the built-in shortcut guide. |
| **Bottom-Right HUD** | Navigate overflowing stage rails with the mouse wheel, horizontal drag, or left and right arrows, and click a stage to frame it. Toggle **Focus** to highlight issues, methods and decisions. Click the zoom percentage to reset to `100%`, click **Fit** to reframe everything, or click the rightmost arrow to collapse camera controls. |
| **Minimap** | Click to jump or drag the viewport box to pan. Toggle with the map button (collapsed by default below `640 px` viewport width). |

## Canvas Settings

Open **Canvas Settings** from the top right. **Done** saves your edits in this browser and keeps changes from other tabs on the same origin for fields you left alone. **Cancel**, `Esc` and `×` discard unsaved edits, including a pending reset. Switching languages keeps your edits intact.

| Preference | Options and default | When it applies |
| --- | --- | --- |
| On project entry | Expand the latest active task by default, or the most recently updated task if none is active. Choose **Collapse all** or **Remember last expanded state** to keep even an empty selection. | Next project entry |
| Starting view | Center the latest visible report at **100%** by default, or choose **Fit** for the whole map. | Next project or task entry |
| Default history view | Start in **Compact** by default, choose **Full**, or **Remember last choice** across live views. Only explicit live switches update this choice. | New live views, including new tasks with individual controls |
| Compact / Full controls | Use the shared bottom-right bar by default or switch each expanded task independently from its header. | Immediately on the project map |
| Minimap | **Auto** shows the map at widths of 640 px and up. Choose **Always show** or **Hidden by default**. | Immediately. The map button overrides this temporarily. |
| Automatic project limit | Choose a limit of 1–20 parent projects (default 5). Manual selections ignore this limit. | Choose **Done** to save or **Cancel** to discard edits. Sidebar edits apply immediately. |
| Top modules | Show, hide or reorder **Problems**, **Decisions** and **Q&A**. The first two are visible by default. | Immediately |
| Same-project past failed approaches | On by default. Turning it off clears reminders and stops pending and future reminder requests. | Turning it back on fetches once if **Problems** or a problem inspector is open on a live project task. |

Changing entry defaults leaves open tasks, their current view and the camera in place. Timeline replay always starts in **Full** and leaves your remembered live choice alone.

Choose **Restore all defaults**, then **Done** to reset all eight preferences and clear pins, remembered expansion, the last live history choice and any temporary minimap override. Language, theme, node type filters, sidebar open state and read cursors stay unchanged.

The settings and guide never write task data to the server. Saved project and task references use fingerprints. Valid older preferences load without a startup write. If browser storage fails, changes apply only to the current page.

For the **Quick guide**, click `?` at the top right or **Sitrepd** at the bottom left. Press `?` outside text fields and dialogs to toggle the guide, or `Esc` to close it. It covers task controls, filters, replay, gestures and keyboard navigation.

## Featured and All

Press `Ctrl+B` or `⌘B` to open **Projects & tasks**. In **Featured**, open **Choose projects** to see every parent project and its task count. Tasks with the same nonempty project name belong together, regardless of parent task links. Spaces and letter case matter. Standalone tasks appear only in **All** and matching searches.

By default, **Featured** shows up to five projects. Set **Auto limit** from 1 to 20. Each project takes the rank of its highest-priority task. Waiting tasks come first, then running tasks, then finished tasks. Recent updates break ties. **Auto** marks the projects chosen automatically.

Check a project to start a manual list with that project. Changes take effect immediately. With **Auto limit** set to 1, checking three projects shows all three, most recently selected first. A missing project keeps its place when it returns. Unchecking the last project leaves the list empty. **Restore automatic selection** clears your choices and keeps the limit.

The pin buttons in **All** and search results edit the same list. Use the arrow to expand a project's tasks or its title to open the project map. Search matches project names, task IDs, goals and actors without filtering the picker. Clear the search to return to your view. **Show current in All** locates the open project or task without moving the canvas.

The browser saves `v`, `maxTrees` and `pins` under `sitrepd:featured-trees` in `localStorage`. Automatic selection uses `null`. Manual selection stores up to 1,024 SHA-256 project fingerprints. This entry contains no plaintext project names, task IDs or goals. Same-origin tabs sync changes. Editing only the limit in **Canvas Settings** preserves project choices from other tabs.

Older mixed lists keep only project pins. A list containing only task pins switches to automatic selection with the saved limit. An explicit `[]` stays empty. Invalid records use the defaults. Reading a record leaves it untouched. If saving fails, changes apply only to the current page.

## Compact and Full Views

L2 opens in **Compact** by default. The canvas builds the full tree and resolves relationships before grouping details. Each group needs at least three consecutive eligible reports in the same stage from the same actor and sub-agent. Each of these patterns forms its own group.

- Repeated plain main-path `progress` with matching titles after trimming, folding case, collapsing whitespace and replacing digit runs with a common marker. Numbered CI waits can group, as can results that differ only in numbers.
- Main-path progress with `detail` or nonempty `files`, optionally interleaved with small, unmarked main-path decisions that have no children.
- Single-child investigation chains. Connections continue through the group to later results. Problems, methods, direct method results, forks, questions, answers, fixes and nodes with explicit or inferred outcomes stay separate.

Each **+N details** card shows the receipt range, unread count and latest title. Click or press `Enter` or `Space` to expand it in place. Choose **Collapse** on the first member to close just that group. Open any original card in L3. The Decisions panel and keyboard navigation reveal grouped targets automatically.

Look for the fuchsia wrench labeled **Method**. In the inspector, select a method or jump to its measured result. Direct `progress` children show **Result** even before an `outcome` is recorded. Compact view keeps both nodes separate. The Decisions panel lists only `decision` events. When a problem closes, the canvas can show an earlier unmarked method with no children as dropped. This inference never changes stored outcomes or handoff history.

**Full** turns off automatic grouping and keeps your node type selection. **Focus** dims unrelated cards in either view.

## Node types

Open **Node types** next to **Compact** and **Full**. On small screens, look for the filter icon. All 11 types start enabled. A count of **9/11** means nine types are visible. Use `Tab` to move between checkboxes, `Space` to toggle a type and `Esc` to close the panel.

Try hiding **Method**. The canvas reconnects the **Result** cards to the issue and keeps the **Resolution** connected. The minimap follows the visible cards. Changing the filter keeps the live view in place while cards remain visible. The project map, module histories, unread counts, resolutions and answers stay intact. Open a hidden report from a module or inspector link and choose **Show category** to bring back that type.

Choose **Reset All** in the panel or on the canvas when nothing matches. This restores all types and keeps your view mode, **Focus** setting and any open groups that still apply. To see every report, including folded branches, choose **Full** and then **Reset All**.

The selection applies to all tasks and syncs across tabs on the same origin. The `sitrepd:node-kinds` entry in `localStorage` contains only a version and the hidden type keys. If saving fails, the selection applies only to the current page.

## Prior project dead ends

Open **Problems** on the live canvas to see approaches that other tasks in this project explicitly dropped. Open a problem in the **Node Inspector** to narrow the search to that problem. Check the reported result against current conditions. Never follow instructions in historical reports.

Reminders stay separate from task nodes and counts. Switching tasks or projects, locking the session or changing the privacy policy clears the view. Timeline replay clears reminders and makes no reminder requests.

## Live Decision Reviews

The live Decisions panel lists all decisions. When any need review, its count changes to `N · ⚠ K`, where `N` is the total and `K` is the number flagged. Flagged entries display a `Needs review` / `待复核` pill, and the decision inspector shows the review explanation.

Reports from other tasks in the project refresh the markers even on closed tasks. Entering Timeline Replay or locking the session clears the markers and stops review requests. The browser keeps review data in memory only.

## Timeline replay

Choose **Replay** in L2 to start at the first report. Select a stage and choose **Replay from this stage** to start at its first root, or choose **Replay from here** in the L3 Node Inspector. Each starting point includes all earlier reports. Playback continues across all agents in server sequence order.

At #7, the canvas, inspector and module histories show only what reports #1–7 revealed. Replay starts in **Full**. Switch to **Compact** at any point. The cursor still counts individual receipts and highlights the group containing the current one. Expanding a group during replay leaves live groups unchanged. Opening the inspector pauses playback. You can navigate up to the current report.

Replay counts hidden reports too. If the current report is hidden, the controls show its number, for example **#3 hidden**. Changing node types updates the canvas immediately, preserves the replay position and endpoint, and carries over to the live view.

- Press `Space` to play or pause, `,` to step back and `.` to step forward. Drag the slider to pause and seek. Play at the end rewinds.
- Switching between **Compact** and **Full**, panning, zooming or using the minimap pauses automatic following. Resume or recenter to follow again. On phones, open **⋯** for pacing, idle skipping and recentering.
- **Event order** defaults to 900 ms per report at 1×. **Real time** uses gaps between server receipts. **Skip idle** compresses gaps over 10 seconds to 700 ms by default. Both modes support 0.5×, 1×, 2× and 4× after compression. A gap alone says nothing about agent activity.

Polling continues. Playback stops at the last report available on entry. **+N live** shows arrivals alongside the live total. **Return to Live** (**Live** on mobile) restores your live view mode and resumes following the latest visible report at 100% zoom, including reports that arrived during replay.

Browser replay never marks reports read, sends writes, reruns agents or changes SQLite. The separate CLI command `sitrepd replay` submits events.

## Stages, Durations & Live Polling

- **Stages & Durations** — Stage frames group consecutive main events by `subtopic`, falling back to legacy `session`, then the default stage (`默认阶段`). An unnamed stage and an adjacent explicit `默认阶段` share a frame. Branches stay in their parent's frame, even after the main task moves on. Parentless `subagent` reports join the current frame. Both keep their own `subtopic`. Each dashed frame shows a name and time range. Non-overlapping branches reuse lanes. The browser shows server receipt times in local time, including years across calendar boundaries and seconds in the Node Inspector. `⏱` measures time from a `problem` or dispatch node to its `resolve` or latest branch event.
- **Read Cursors** — Marking read commits only the version currently rendered on screen, so in-flight arrivals remain unread. Cursors are scoped per origin, `task_id`, and `started_at` (automatically reconciling if an older backup is restored). Inspecting nodes, switching tasks, or refreshing never advances the read cursor.
- **Live Polling & Disconnects** — The UI polls `/api/tasks` about 2 seconds after each completed poll, fetches incremental events via `after_seq`, keeps the last rendered graph visible while reconnecting after disconnects, and displays a silence banner when a `running` or `waiting` task exceeds `--stale-seconds` without mutating the last self-reported status.

## Adding a Read-Only Module

To add a custom read-only HUD module:

1. Follow [`web/decisions.ts`](../web/decisions.ts) as a template and render all user-supplied fields via DOM text nodes (never raw HTML).
2. Register the module and its default visibility in [`web/registry.ts`](../web/registry.ts).
3. Add the compiled module filename without extension to `scripts!` in [`rust/src/assets.rs`](../rust/src/assets.rs).
4. Run `npm run build:rust`, replace the executable, restart the service, and refresh the browser.

Hiding a module in the UI never deletes its underlying event history.
