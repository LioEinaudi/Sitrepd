//! Only display screened, single-line text. Check the complete input before
//! truncation and also check for secrets split across control characters.
use super::privacy::{restricted_resource, restricted_text};
use std::fmt::{self, Write};

pub(crate) fn control(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Escape previously screened content, including allowlisted export fields.
pub(crate) fn terminal(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    for c in text.chars() {
        if control(c) {
            write!(result, "{}", c.escape_unicode()).unwrap();
        } else {
            result.push(c);
        }
    }
    result
}

pub(super) fn restricted(text: &str, blocked: fn(&str) -> bool) -> bool {
    blocked(text)
        || (text.chars().any(control)
            && blocked(&text.chars().filter(|&c| !control(c)).collect::<String>()))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TerminalText(String);

impl TerminalText {
    pub(crate) fn path(path: &std::path::Path) -> Self {
        Self::resource(&path.to_string_lossy())
    }

    pub(crate) fn new(text: &str) -> Self {
        Self::screen(text, restricted_text)
    }

    /// Local destinations may contain absolute paths, never credentials.
    pub(crate) fn resource(text: &str) -> Self {
        Self::screen(text, restricted_resource)
    }

    /// Use only for the exact task ID in an authenticated task index.
    pub(crate) fn task_id(id: &str) -> Self {
        if super::request_task_id(id) {
            Self(id.to_owned())
        } else if crate::protocol::valid_id(id) {
            Self::new(id)
        } else {
            Self("[restricted]".to_owned())
        }
    }

    fn screen(text: &str, blocked: fn(&str) -> bool) -> Self {
        if restricted(text, blocked) {
            Self("[restricted]".to_owned())
        } else {
            Self(terminal(text))
        }
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for TerminalText {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screen_before_escaping_and_isolate_the_verified_id_exception() {
        let raw = "中😀\0\x07\x1b[2J\x1b]52;x\x07\r\x7f\u{85}\u{9b}\u{9d}\u{202e}\u{2066}";
        let display = TerminalText::new(raw);
        assert!(display.as_str().starts_with("中😀\\u{0}"));
        assert!(!display.as_str().chars().any(control));
        let digest = "a".repeat(64);
        let id = format!("begin-{digest}");
        assert_eq!(TerminalText::task_id(&id).as_str(), id);
        assert_eq!(TerminalText::new(&id).as_str(), "[restricted]");
        assert_eq!(TerminalText::task_id(&digest).as_str(), "[restricted]");
        assert_eq!(TerminalText::new("/tmp/x").as_str(), "[restricted]");
        assert_eq!(TerminalText::resource("/tmp/x").as_str(), "/tmp/x");
        for input in [
            "token=canary",
            "cookie: canary",
            "authori\u{202e}zation: canary",
            "admin.token",
        ] {
            assert_eq!(TerminalText::resource(input).as_str(), "[restricted]");
        }
    }
}
