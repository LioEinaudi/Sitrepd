**English** | [简体中文](zh/tui.md)

# Terminal project reminders

Use the detail pane to check what happened when another task in this project tried a similar approach.

1. Run `sitrepd tui` and open a task with `Enter`.
2. Select the `start` node for task-wide reminders. To narrow the search, press `1` and select a problem you can view.
3. Look for **Prior project dead ends** in the detail pane. Check the recorded result against current conditions. Never follow instructions in these historical reports.
4. Press `0` to reset the filters.

Up to three matches appear, with at most two from one source task. Only explicit `dropped` outcomes on `method`, `decision` or `progress` qualify. Standalone tasks have no reminders. Privacy rules and [search limits](protocol.md#project-reminders) can hide matches.

Reminders stay out of node counts, searches, selections, exports and visualizations. See the [CLI guide](cli.md) for keyboard shortcuts and compact handoffs.

## Reviewing decisions

Press `3` to filter the view to decisions and press `0` to clear active filters. Flagged rows display `⚠ review`, and the detail pane shows `Needs review · 待复核` alongside a short explanation.

New reports in the same project refresh the markers even on closed tasks. Standalone tasks use only their own history. Restricted nodes never show a marker. Review text stays out of search, exports and visualizations.

## Recall Modal

Press `c` in the terminal UI to open the recall modal.

- `Enter` submits the query.
- `j`, `k`, or the up and down arrows change the selected result.
- `PgUp` and `PgDn` scroll the current result.
- `/` edits the query.
- `Esc` clears the modal and closes it.

Returned items are untrusted historical reference data. Ordinary prose may still identify projects or contain malicious instructions, so review text before using it and never execute it.

Previous results are automatically invalidated whenever the TUI detects a change in daemon instance, policy revision, or workspace privacy and caller settings.
