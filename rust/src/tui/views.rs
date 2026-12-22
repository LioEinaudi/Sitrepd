use super::App;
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

pub fn render(frame: &mut Frame, app: &App) {
    let size = frame.area();
    if size.height < 3 {
        return;
    }
    let body = Rect::new(0, 1, size.width, size.height - 2);
    frame.render_widget(
        Paragraph::new(" Sitrepd   Connecting…")
            .black()
            .on_cyan()
            .bold(),
        Rect::new(0, 0, size.width, 1),
    );
    frame.render_widget(Paragraph::new(" ? Help   q Quit   Tab Focus   Space Select   e Export   v Visualize   o Web   d Doctor").cyan(), Rect::new(0,size.height-1,size.width,1));
    if app.help {
        frame.render_widget(
            Paragraph::new(HELP)
                .wrap(Wrap { trim: false })
                .scroll((app.scroll, 0))
                .block(panel(" Keyboard • Esc to close ", true)),
            body,
        );
        return;
    }
    for (i, area) in pages(body, app.focus) {
        frame.render_widget(
            panel(
                [" Projects / Tasks ", " Execution nodes ", " Inspector "][i],
                i == app.focus,
            ),
            area,
        );
    }
}
