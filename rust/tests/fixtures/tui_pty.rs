// Run the panic path in a separate test process. No production fault-injection flag.
#[test]
fn panic_restores_terminal_before_diagnostics() {
    if std::env::var_os("SITREPD_TEST_PTY_PANIC").is_some() {
        crate::tui::panic_fixture();
    }
    let status = std::process::Command::new("python3")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tui_pty.py"
        ))
        .arg(std::env::current_exe().unwrap())
        .arg("--panic")
        .status()
        .unwrap();
    assert!(status.success());
}
