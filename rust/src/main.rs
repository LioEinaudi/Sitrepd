mod args;
mod assets;
mod begin;
mod client;
mod commands;
mod config;
mod daemon;
mod doctor;
mod hooks;
mod mcp;
mod project;
mod protocol;
mod replay;
mod resume;
mod server;
mod skill;
mod store;
mod tracking;
mod workspace;

const USAGE: &str = include_str!("usage.txt");

async fn run() -> anyhow::Result<()> {
    let argv = std::env::args().skip(1).collect::<Vec<_>>();
    let (command, args) = match argv.split_first() {
        Some((s, _)) if s == "--help" || s == "-h" => {
            print!("{USAGE}");
            return Ok(());
        }
        Some((cmd, rest)) if !cmd.starts_with('-') => (cmd.as_str(), rest),
        _ => ("serve", argv.as_slice()),
    };
    match command {
        "hook" => {
            hooks::session_start(args);
            Ok(())
        }
        "enable" | "disable" => project::configure(command == "enable", args),
        "serve" => server::serve(args).await,
        "begin" => begin::run(args).await,
        "status" | "doctor" => doctor::run(command, args).await,
        "up" | "down" | "restart" => daemon::run(command, args).await,
        "mcp" => mcp::run(args).await,
        "replay" => replay::run(args).await,
        "start" | "progress" | "decision" | "problem" | "resolve" | "ask" | "answer" | "finish"
        | "resume" | "brief" | "use" | "init" | "untrack" | "install-skill" => {
            commands::run(command, args).await
        }
        _ => anyhow::bail!("{USAGE}"),
    }
}

#[tokio::main(worker_threads = 2)]
async fn main() -> std::process::ExitCode {
    match run().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            std::process::ExitCode::FAILURE
        }
    }
}
