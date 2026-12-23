//! A single owner renders frames and dispatches keyboard actions.
mod actions;
mod app;
mod decision_reviews;
mod input;
mod pair;
mod publish;
mod recall;
mod reminders;
mod terminal;
#[cfg(test)]
mod tests;
mod views;

use crate::{args::Args, doctor, security::terminal::TerminalText};
use actions::Actions;
use anyhow::{Context, Result, ensure};
use app::App;
use terminal::TerminalGuard;
#[cfg(all(test, unix))]
pub(crate) use terminal::panic_fixture;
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
    let (opts, target) = tokio::task::spawn_blocking(move || {
        let target = doctor::resolve(&opts, doctor::InspectionMode::Tui).ok();
        (opts, target)
    })
    .await?;
    let target = target.context("Unable to resolve service or workspace")?;
    ensure!(
        target.root.to_str().is_some() && target.endpoint.data_dir.to_str().is_some(),
        "Invalid endpoint path"
    );
    let path = target.endpoint.data_dir.to_string_lossy();
    let display = TerminalText::resource(&path);
    let mut app = App {
        endpoint: format!("127.0.0.1:{}  {display}", target.endpoint.port),
        can_manage: target.can_manage && display.as_str() == path,
        ..App::default()
    };
    let mut actions = Actions::new(target, opts);
    let result = tokio::select! {
        biased;
        signal = interrupt() => Ok(signal?),
        result = session(&mut app, &mut actions) => result,
    };
    actions.shutdown().await;
    result
}

fn ticker(ms: u64) -> time::Interval {
    let mut interval = time::interval(Duration::from_millis(ms));
    interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
    interval.reset();
    interval
}

async fn session(app: &mut App, actions: &mut Actions) -> Result<()> {
    let mut guard = TerminalGuard::enter()?;
    guard.draw(app)?;
    let mut dirty = false;
    let mut pairing = ticker(500);
    let mut online = ticker(2000);
    let mut offline = ticker(3000);
    let mut frame = ticker(34);
    app.refresh();
    while !app.quit {
        app.schedule(|work| actions.start(work));
        let deadline = app.due.unwrap_or_else(time::Instant::now);
        let reminders = app.reminder_deadline();
        let reviews = app.review_deadline();
        tokio::select! {
            event = guard.input.recv() => {
                if let Some(input) = input::translate(event.context("Terminal input closed")??) {
                    if let Some(work) = app.update(input) { actions.start(work); }
                    dirty = true;
                }
            }
            Some(reply) = actions.requests.join_next() => {
                actions.complete(app, reply?);
                dirty = true;
            }
            _ = time::sleep_until(deadline), if app.due.is_some() && !app.previewing => {
                if let Some(work) = app.preview() { actions.start(work); }
            }
            _ = time::sleep_until(reminders.unwrap_or_else(time::Instant::now)), if reminders.is_some() => {
                if let Some(work) = app.request_reminders() { actions.start(work); }
            }
            _ = time::sleep_until(reviews.unwrap_or_else(time::Instant::now)), if reviews.is_some() => {
                if let Some(work) = app.request_reviews() { actions.start(work); }
            }
            Some(stage) = actions.progress.recv(), if matches!(app.modal, app::Modal::Running(_)) => {
                app.progress(stage);
                dirty = true;
            }
            _ = pairing.tick(), if matches!(&app.modal, app::Modal::Web(p) if p.waiting && !p.approving) => {
                if let Some(work) = app.poll_pair() { actions.start(work); }
                else if matches!(app.modal, app::Modal::None) { dirty = true; }
            }
            _ = online.tick(), if app.online() => app.refresh(),
            _ = offline.tick(), if !app.online() => app.refresh(),
            _ = frame.tick(), if dirty => {
                app.presented = guard.draw(app)?;
                dirty = false;
                frame.reset();
            }
        }
    }
    Ok(())
}
