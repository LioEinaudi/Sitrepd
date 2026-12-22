pub mod auth;
pub mod config_guard;
pub mod privacy;
pub(crate) mod terminal;
pub mod web;
#[cfg(windows)]
pub(crate) mod windows;

pub fn request_task_id(id: &str) -> bool {
    id.strip_prefix("begin-")
        .is_some_and(|hash| auth::hex(hash, 64))
}

pub fn unsafe_diagnostic(text: &str) -> bool {
    unsafe_task_diagnostic(text, None)
}

// A verified ID can recur in a recovery command, a URL and the handoff.
// Match the entire run, including the prefix. Bare digests and longer runs
// still fail, and the secret rules always see the original string.
pub fn unsafe_task_diagnostic(text: &str, verified_id: Option<&str>) -> bool {
    use regex::Regex;
    use std::sync::LazyLock;

    static DIGEST: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?:begin-)?[0-9A-Fa-f]{64,}").unwrap());
    let allowed = verified_id.filter(|id| request_task_id(id));
    DIGEST.find_iter(text).any(|m| Some(m.as_str()) != allowed) || privacy::sensitive(text)
}

#[test]
fn only_the_verified_identifier_is_safe_in_diagnostics() {
    let digest = "a".repeat(64);
    let id = format!("begin-{digest}");
    let unsafe_text = |s: &str| unsafe_task_diagnostic(s, Some(&id));
    assert!(!unsafe_text(&format!("resume -- {id} ?task={id}")));
    assert!(unsafe_diagnostic(&id));
    assert!(unsafe_text(&digest));
    assert!(unsafe_text(&format!("{id}0")));
    assert!(unsafe_text(&format!("{id} begin-{}", "c".repeat(64))));
    assert!(unsafe_text(&format!("password={id}")));
    assert!(unsafe_task_diagnostic(&digest, Some(&digest)));
}
