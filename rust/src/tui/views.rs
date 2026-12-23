use super::app::{App, FILTERS, Item, Modal};
use crate::{
    daemon::{ServiceAction, ServiceState},
    security::terminal::TerminalText,
};
use ratatui::text::Line;
use ratatui::{
    Frame,
    layout::Rect,
    style::{Color, Stylize},
    widgets::{Block, Paragraph, Wrap},
};

const HELP: &str = "Tab / Shift+Tab   Cycle panes
↑↓ / j k          Move or scroll
←→ / h l          Collapse, expand or move
Enter             Open task or inspect node
/                 Search visible text
c                 Recall shared experience
1 2 3 4           Problem, method, decision, dropped
0                 Clear filters
Space             Toggle selection
e / v             Export / visualize selected nodes
o                 Open Web canvas
s / x / R         Start, stop or restart service
d / r             Doctor / refresh
Esc               Back or cancel
?                 Toggle help
q / Ctrl+C        Exit";

fn panel(title: &str, active: bool) -> Block<'_> {
    Block::bordered()
        .title(title)
        .border_style(if active { Color::Cyan } else { Color::DarkGray })
}

fn pages(area: Rect, focus: usize) -> impl Iterator<Item = (usize, Rect)> {
    let n = if area.width >= 100 {
        3
    } else if area.width >= 64 {
        2
    } else {
        1
    };
    let start = focus.min(3 - n);
    (0..n).map(move |i| {
        let split = |k| (area.width as usize * k / n) as u16;
        (
            start + i,
            Rect::new(
                area.x + split(i),
                area.y,
                split(i + 1) - split(i),
                area.height,
            ),
        )
    })
}

fn overlay(frame: &mut Frame, area: Rect, title: &str, body: String, scroll: u16) {
    frame.render_widget(
        Paragraph::new(body)
            .wrap(Wrap { trim: false })
            .scroll((scroll, 0))
            .block(panel(title, true)),
        area,
    );
}

fn list(
    frame: &mut Frame,
    area: Rect,
    title: &str,
    active: bool,
    cursor: usize,
    count: usize,
    mut row: impl FnMut(usize) -> Line<'static>,
) {
    let height = area.height.saturating_sub(2) as usize;
    let first = cursor
        .saturating_sub(height / 2)
        .min(count.saturating_sub(height));
    let lines: Vec<_> = (first..(first + height).min(count))
        .map(|i| {
            let line = row(i);
            if cursor != i {
                line
            } else if active {
                line.black().on_cyan().bold()
            } else {
                line.white().on_dark_gray()
            }
        })
        .collect();
    frame.render_widget(Paragraph::new(lines).block(panel(title, active)), area);
}

fn tasks(frame: &mut Frame, area: Rect, app: &App) {
    let tree = &app.tree;
    list(
        frame,
        area,
        " Projects / Tasks ",
        app.focus == 0,
        tree.cursor,
        tree.rows.len(),
        |i| {
            let row = &tree.rows[i];
            let mark = if !row.branch {
                " "
            } else if tree.closed.contains(&row.item) {
                "▸"
            } else {
                "▾"
            };
            match &row.item {
                Item::Group(name) => Line::from(format!(
                    "{} {}",
                    mark,
                    TerminalText::new(name.as_deref().unwrap_or("Standalone"))
                ))
                .cyan()
                .bold(),
                Item::Id(id) => {
                    let status = &tree.tasks[row.task.unwrap()].status;
                    let (icon, color) = match status.as_str() {
                        "done" => ("✓", Color::Green),
                        "running" => ("●", Color::Cyan),
                        "waiting" => ("?", Color::Yellow),
                        _ => ("×", Color::Red),
                    };
                    Line::from(format!(
                        "{}{mark}{icon} {}",
                        "  ".repeat(row.depth.min(6)),
                        TerminalText::task_id(id)
                    ))
                    .fg(color)
                }
            }
        },
    );
}

fn nodes(frame: &mut Frame, area: Rect, app: &App) {
    let Some(b) = &app.browser else {
        frame.render_widget(panel(" Execution nodes ", app.focus == 1), area);
        return;
    };
    let title = format!(
        " Nodes · {} · {} selected ",
        FILTERS[b.filter],
        b.selected.len()
    );
    list(
        frame,
        area,
        &title,
        app.focus == 1,
        b.cursor,
        b.visible.len(),
        |i| {
            let n = &b.snapshot.nodes()[b.visible[i]];
            let chosen = if b.selected.contains(&n.seq) {
                "◆"
            } else {
                " "
            };
            if n.restricted {
                return Line::from(format!("  #{:02} [restricted]", n.seq)).dark_gray();
            }
            let mut text = format!(
                "{chosen}{:02}·#{:02} {}",
                n.segment,
                n.seq,
                n.kind.as_deref().unwrap_or_default()
            );
            if app.reviews.reason(n).is_some() {
                text.push_str(" ⚠ review");
            }
            if let Some(outcome) = &n.outcome {
                text.push_str(&format!(" {outcome}"));
            }
            if let Some(agent) = &n.subagent {
                text.push_str(&format!(" @{agent}"));
            }
            if let Some(parent) = n.parent_seq {
                text.push_str(&format!(" ←#{parent}"));
            }
            text.push_str(&format!("  {}", n.text.as_deref().unwrap_or_default()));
            let line = Line::from(text);
            match n.kind.as_deref() {
                Some("problem" | "ask") => line.yellow(),
                Some("finish") if matches!(n.result.as_deref(), Some("failed" | "cancelled")) => {
                    line.red()
                }
                Some("resolve" | "finish") => line.green(),
                Some("method" | "decision") => line.light_blue(),
                _ => line,
            }
        },
    );
}

fn details(app: &App) -> String {
    let Some(d) = app.browser.as_ref().and_then(|b| b.detail()) else {
        return String::new();
    };
    let n = d.summary;
    if n.restricted {
        return format!("#{} [restricted]", n.seq);
    }
    let review = app.reviews.reason(&n);
    let mut lines = vec![
        format!("#{}  {}", n.seq, n.kind.as_deref().unwrap_or_default()),
        n.text.unwrap_or_default(),
        String::new(),
    ];
    if let Some(reason) = review {
        lines.extend([
            "Needs review · 待复核".into(),
            reason.into(),
            "Original decision retained.".into(),
            String::new(),
        ]);
    }
    for (label, text) in [
        ("Detail", d.detail),
        ("Evidence", d.evidence),
        ("Files", (!d.files.is_empty()).then(|| d.files.join(", "))),
        ("Actor", d.actor),
        ("Agent", n.subagent),
        ("Next", d.next),
        ("Result", n.result),
        ("Outcome", n.outcome),
        ("Stage", d.stage.map(|s| format!("{:02} {s}", n.segment))),
    ] {
        if let Some(text) = text {
            lines.push(format!("{label}  {text}"));
        }
    }
    for (label, seq) in [
        ("Parent", n.parent_seq),
        ("Ref", n.ref_seq),
        ("Closed by", n.closure_seq),
    ] {
        if let Some(seq) = seq {
            lines.push(format!("{label}  #{seq}"));
        }
    }
    lines.extend_from_slice(&app.reminders.lines);
    lines.join("\n")
}

pub fn can_confirm(size: Rect) -> bool {
    size.width >= 40 && size.height >= 10
}

pub fn render(frame: &mut Frame, app: &App) {
    let size = frame.area();
    if !can_confirm(size)
        && matches!(
            app.modal,
            Modal::Web(_) | Modal::Confirm(_) | Modal::Form(_)
        )
    {
        frame.render_widget(
            Paragraph::new("Resize to 40×10 to confirm · Esc Back").wrap(Wrap { trim: false }),
            size,
        );
        return;
    }
    if size.height < 3 {
        return;
    }
    let body = Rect::new(0, 1, size.width, size.height - 2);
    let status = match &app.service {
        Some(ServiceState::Online { .. }) => "Online",
        Some(ServiceState::Offline) => "Offline",
        Some(ServiceState::Unverified) => "Unverified",
        None if app.managing => "Managing…",
        None => "Connecting…",
    };
    let readonly = app.service.is_some() && !app.can_manage;
    let mut heading = format!(
        " Sitrepd  {status}  {}{}",
        if readonly { "Read-only  " } else { "" },
        app.endpoint.split(' ').next().unwrap_or_default()
    );
    if let Some(t) = app.tree.current() {
        heading.push_str(&format!(
            "  {}  v{}",
            TerminalText::new(&t.status),
            t.version
        ));
        if let Some(n) = t.problems {
            heading.push_str(&format!("  {n} open"));
        }
        if let Some(n) = t.stages.or_else(|| {
            app.browser
                .as_ref()
                .map(|b| b.snapshot.segments().len() as u64)
        }) {
            heading.push_str(&format!("  {n} stages"));
        }
        if let Some(goal) = app
            .browser
            .as_ref()
            .and_then(|b| b.snapshot.nodes().first())
            .and_then(|n| n.text.as_deref())
        {
            heading.push_str(&format!("  {goal}"));
        }
    }
    frame.render_widget(
        Paragraph::new(heading).black().on_cyan().bold(),
        Rect::new(0, 0, size.width, 1),
    );
    let mut footer =
        " ? Help   q Quit   Tab Focus   Space Select   e Export   v Visualize   o Web   d Doctor   c Recall"
            .to_owned();
    if !app.message.is_empty() {
        footer = app.message.clone();
    }
    if !matches!(app.modal, Modal::None | Modal::Search) {
        footer = " Esc Back   ↑↓ Scroll   q Quit".into();
    }
    if let Modal::Recall(state) = &app.modal {
        footer = state.footer().into();
    }
    if let Modal::Form(form) = &app.modal
        && form.editing()
    {
        footer = " Delete Clear   Enter / Esc End edit".into();
    }
    if matches!(app.modal, Modal::Search)
        && let Some(b) = &app.browser
    {
        footer = format!(" / {}▏  Enter Done", TerminalText::new(&b.query));
    }
    frame.render_widget(
        Paragraph::new(footer).cyan(),
        Rect::new(0, size.height - 1, size.width, 1),
    );
    match &app.modal {
        Modal::Recall(state) => {
            return overlay(
                frame,
                body,
                " Recall · Untrusted references ",
                state.text(),
                state.scroll,
            );
        }
        Modal::Form(form) => {
            return overlay(
                frame,
                body,
                " Selection preview ",
                form.lines().join("\n"),
                form.scroll,
            );
        }
        Modal::Running(stage) => {
            return overlay(
                frame,
                body,
                " Publication ",
                format!("{stage}\n\nEsc Cancel"),
                0,
            );
        }
        Modal::Web(pair) => {
            return overlay(
                frame,
                body,
                " Pair Web Execution Canvas ",
                pair.text(),
                app.scroll,
            );
        }
        Modal::Help => {
            return overlay(
                frame,
                body,
                " Keyboard • Esc to close ",
                HELP.into(),
                app.scroll,
            );
        }
        Modal::Doctor => {
            let mut lines = vec![app.endpoint.clone()];
            if readonly {
                lines.push("Read-only • select --port and --data-dir explicitly".into());
            }
            if app.inspecting {
                lines.push("Inspecting…".into());
            } else {
                lines.extend(app.report.iter().map(ToString::to_string));
            }
            return overlay(
                frame,
                body,
                " Doctor / Configuration ",
                lines.join("\n"),
                app.scroll,
            );
        }
        Modal::Confirm(action) => {
            let verb = if *action == ServiceAction::Down {
                "Stop"
            } else {
                "Restart"
            };
            return overlay(
                frame,
                body,
                " Confirm service action ",
                format!(
                    "{verb} the managed daemon?\n\n{}\n\nEnter Confirm    Esc Cancel",
                    app.endpoint
                ),
                app.scroll,
            );
        }
        _ => {}
    }
    if matches!(
        app.service,
        Some(ServiceState::Offline | ServiceState::Unverified)
    ) {
        let hint = if readonly {
            "Read-only. Specify --port and --data-dir to manage this service."
        } else if app.service == Some(ServiceState::Offline) {
            "No local service running.\n[s] Start daemon"
        } else {
            "Service identity could not be verified. Administrative actions disabled."
        };
        return overlay(
            frame,
            body,
            " Service ",
            format!("{hint}\n[r] Retry   [d] Doctor\n\n{}", app.endpoint),
            0,
        );
    }
    for (i, area) in pages(body, app.focus) {
        match i {
            0 => tasks(frame, area, app),
            1 => nodes(frame, area, app),
            _ => frame.render_widget(
                Paragraph::new(details(app))
                    .wrap(Wrap { trim: false })
                    .scroll((app.scroll, 0))
                    .block(panel(" Inspector ", app.focus == 2)),
                area,
            ),
        }
    }
}
