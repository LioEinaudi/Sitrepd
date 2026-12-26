mod adapter;
mod args;
mod assets;
mod begin;
mod boundary;
mod client;
mod commands;
mod config;
mod daemon;
mod decision_reviews;
mod doctor;
mod export;
mod hooks;
mod lifecycle;
mod mcp;
mod outbox;
#[cfg(test)]
#[path = "../tests/fixtures/pinned_admin.rs"]
mod pinned_admin;
mod project;
mod protocol;
mod purge;
mod recall;
mod reminders;
mod replay;
mod resume;
mod rollover;
mod security;
mod server;
mod session;
mod skill;
mod store;
mod sync;
mod tracking;
mod transport;
mod tui;
#[cfg(all(test, unix))]
#[path = "../tests/fixtures/tui_pty.rs"]
mod tui_pty;
mod workspace;

const USAGE: &str = include_str!("usage.txt");

fn dispatch(argv: &[String], interactive: bool) -> (&str, &[String]) {
    match argv.split_first() {
        None if interactive => ("tui", argv),
        Some((s, _)) if s == "--help" || s == "-h" => ("--help", &[]),
        Some((cmd, rest)) if !cmd.starts_with('-') => (cmd, rest),
        _ => ("serve", argv),
    }
}

async fn run() -> anyhow::Result<()> {
    // Invalid OS strings must never be included in an argument conversion panic.
    let argv = std::env::args_os()
        .skip(1)
        .map(|arg| arg.into_string())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| {
            if std::env::args_os().any(|arg| arg == "--json") {
                anyhow::anyhow!(r#"{{"error":"INVALID_OPTIONS","ok":false}}"#)
            } else {
                anyhow::anyhow!("INVALID_OPTIONS")
            }
        })?;
    use std::io::IsTerminal;
    let interactive =
        argv.is_empty() && std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    let (command, args) = dispatch(&argv, interactive);
    match command {
        "tui" => Box::pin(tui::run(args)).await,
        "--help" => {
            print!("{USAGE}");
            Ok(())
        }
        "hook" => {
            hooks::run(args);
            Ok(())
        }
        "enable" | "disable" => project::configure(command == "enable", args).await,
        "flush" => outbox::run(args).await,
        "sync" => Box::pin(sync::run(args)).await,
        "export" | "visualize" => export::run(command, args).await.map_err(Into::into),
        "purge-history" => purge::run(args).await,
        "uninstall" => lifecycle::uninstall(args).await,
        "rollback" => lifecycle::rollback(args),
        "privacy" => project::privacy(args).await,
        "recall" => recall::commands::run(args).await,
        "open" | "pair" => daemon::pair(command, args).await,
        "serve" => server::serve(args).await,
        "session" => session::run(args).await,
        "begin" => begin::run(args).await,
        "rollover" => Box::pin(rollover::run(args)).await,
        "status" | "doctor" => doctor::run(command, args).await,
        "up" | "down" | "restart" => daemon::run(command, args).await,
        "mcp" => mcp::run(args).await,
        "replay" => replay::run(args).await,
        "start" | "progress" | "method" | "decision" | "problem" | "resolve" | "ask" | "answer"
        | "finish" | "resume" | "brief" | "use" | "init" | "untrack" | "install-skill" => {
            commands::run(command, args).await
        }
        _ => anyhow::bail!("{USAGE}"),
    }
}

#[test]
fn dispatch_reserves_only_bare_interactive_invocations() {
    for stdin in [true, false] {
        for stdout in [true, false] {
            let tty = stdin && stdout;
            assert_eq!(dispatch(&[], tty).0, if tty { "tui" } else { "serve" });
            for arg in ["-h", "--help"] {
                assert_eq!(dispatch(&[arg.into()], tty), ("--help", &[][..]));
            }
            let flags = ["--temp", "--demo", "--seed"].map(String::from);
            assert_eq!(dispatch(&flags, tty), ("serve", &flags[..]));
            for name in ["serve", "tui", "status", "mcp", "resume"] {
                let named = [name, "--port", "12345"].map(String::from);
                assert_eq!(dispatch(&named, tty), (name, &named[1..]));
            }
        }
    }
}

#[tokio::main(worker_threads = 2)]
async fn main() -> std::process::ExitCode {
    match run().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            #[cfg(windows)]
            if e.is::<security::windows::DirectoryAcl>() {
                eprintln!("{}", security::windows::DirectoryAcl);
                return std::process::ExitCode::FAILURE;
            }
            let verified = e
                .downcast_ref::<commands::Unconfirmed>()
                .and_then(|retry| retry.verified_task.as_deref())
                .or_else(|| {
                    e.downcast_ref::<rollover::DeliveryError>()
                        .map(|r| r.source_id())
                });
            let message = e.to_string();
            if security::unsafe_task_diagnostic(&message, verified) {
                eprintln!("操作失败，已隐藏敏感诊断信息。");
            } else if message == USAGE || message.starts_with("{\"error\":") {
                eprintln!("{message}");
            } else {
                eprintln!("{}", security::terminal::terminal(&message));
            }
            std::process::ExitCode::FAILURE
        }
    }
}
