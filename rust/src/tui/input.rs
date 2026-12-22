use crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers};

pub enum Input {
    Key(KeyCode),
    Paste(String),
    Resize,
    Quit,
}

pub fn translate(event: Event) -> Option<Input> {
    use KeyCode::*;
    match event {
        Event::Resize(..) => Some(Input::Resize),
        Event::Paste(text) => Some(Input::Paste(text)),
        Event::Key(k) if k.kind != KeyEventKind::Release => {
            // AltGr can arrive as Ctrl+Alt. Treat printable characters as
            // text only, so they cannot trigger commands or confirmations.
            if k.modifiers - KeyModifiers::SHIFT == (KeyModifiers::CONTROL | KeyModifiers::ALT) {
                return match k.code {
                    Char(c) if !crate::security::terminal::control(c) => {
                        Some(Input::Paste(c.into()))
                    }
                    _ => None,
                };
            }
            if k.modifiers.contains(KeyModifiers::CONTROL) && k.code == Char('c') {
                return Some(Input::Quit);
            }
            if !(k.modifiers - KeyModifiers::SHIFT).is_empty()
                || (k.kind == KeyEventKind::Repeat
                    && !matches!(
                        k.code,
                        Up | Down | Left | Right | Backspace | Char('j' | 'k')
                    ))
            {
                return None;
            }
            Some(Input::Key(k.code))
        }
        _ => None,
    }
}
