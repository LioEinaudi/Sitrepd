use super::{input::Input, *};
use crossterm::event::KeyCode::*;
use ratatui::{Terminal, backend::TestBackend};

fn draw(app: &App, width: u16, height: u16) -> String {
    let mut term = Terminal::new(TestBackend::new(width, height)).unwrap();
    term.draw(|f| views::render(f, app)).unwrap();
    let mut text = String::new();
    for cell in term.backend().buffer().content() {
        assert!(
            !cell
                .symbol()
                .chars()
                .any(crate::security::terminal::control)
        );
        text.push_str(cell.symbol());
    }
    assert!(!text.contains("CANARY"));
    text
}

#[test]
fn resize_help_and_keyboard_focus() {
    let mut app = App::default();
    for (width, height) in [(120, 40), (80, 24), (40, 12)] {
        assert!(draw(&app, width, height).contains("Projects"));
        app.update(Input::Key(BackTab));
        assert!(draw(&app, width, height).contains("Inspector"));
        app.update(Input::Key(Tab));
        app.update(Input::Key(Char('?')));
        assert!(draw(&app, width, height).contains("Keyboard"));
        app.update(Input::Key(Esc));
    }
}
