//! A single owner renders frames and dispatches keyboard actions.
mod app;
mod input;
mod terminal;
#[cfg(test)]
mod tests;
mod views;

use crate::args::Args;
use anyhow::{Context, Result, ensure};
use app::App;
use terminal::TerminalGuard;
use tokio::time::{self, Duration, MissedTickBehavior};

async fn interrupt() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate())?;
        let mut hangup = signal(SignalKind::hangup())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = term.recv() => Ok(()),
            _ = hangup.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await
}

pub(crate) async fn run(args: &[String]) -> Result<()> {
    ensure!(
        terminal::interactive(),
        "sitrepd tui requires interactive stdin and stdout (TTY)."
    );
    let opts = Args::parse_repeatable(args, &["workspace", "port", "data-dir"], &[], &[]).map_err(
        |_| anyhow::anyhow!("Expected tui [--workspace DIR] [--port PORT] [--data-dir DIR]"),
    )?;
    ensure!(opts.pos.is_empty(), "tui takes no positional arguments");
    let mut guard = TerminalGuard::enter()?;
    let mut app = App::default();
    guard.draw(&app)?;
    let mut dirty = false;
    let mut frame = time::interval(Duration::from_millis(34));
    frame.set_missed_tick_behavior(MissedTickBehavior::Skip);
    frame.reset();
    let signal = interrupt();
    tokio::pin!(signal);
    while !app.quit {
        tokio::select! {
            event = guard.input.recv() => {
                if let Some(input) = input::translate(event.context("Terminal input closed")??) {
                    app.update(input);
                    dirty = true;
                }
            }
            _ = frame.tick(), if dirty => {
                guard.draw(&app)?;
                dirty = false;
            }
            result = &mut signal => { result?; break; }
        }
    }
    Ok(())
}
