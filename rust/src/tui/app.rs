use super::input::Input;
use crossterm::event::KeyCode::*;

#[derive(Default)]
pub struct App {
    pub focus: usize,
    pub help: bool,
    pub scroll: u16,
    pub quit: bool,
}

impl App {
    pub fn update(&mut self, input: Input) {
        match input {
            Input::Quit | Input::Key(Char('q')) => self.quit = true,
            Input::Key(Char('?') | Esc) => {
                self.help = !self.help && matches!(input, Input::Key(Char('?')));
                self.scroll = 0;
            }
            Input::Key(Down | Char('j')) if self.help => {
                self.scroll = self.scroll.saturating_add(1)
            }
            Input::Key(Up | Char('k')) if self.help => self.scroll = self.scroll.saturating_sub(1),
            Input::Key(Tab) if !self.help => self.focus = (self.focus + 1) % 3,
            Input::Key(BackTab) if !self.help => self.focus = (self.focus + 2) % 3,
            _ => {}
        }
    }
}
