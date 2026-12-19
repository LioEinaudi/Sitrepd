pub mod auth;
pub mod privacy;
pub mod web;
#[cfg(windows)]
mod windows;

pub fn unsafe_diagnostic(text: &str) -> bool {
    text.split(|c: char| !c.is_ascii_hexdigit())
        .any(|s| s.len() >= 64)
        || privacy::sensitive(text)
}
