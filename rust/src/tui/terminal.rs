use std::{
    io::{self, IsTerminal, Write},
    panic,
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
    thread,
    time::Duration,
};

use crossterm::{
    cursor::{Hide, Show},
    event::{self, DisableBracketedPaste, EnableBracketedPaste, Event},
    execute,
    terminal::{EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode},
};
use ratatui::Terminal;
use ratatui_crossterm::CrosstermBackend;
use tokio::sync::mpsc;

use super::{app::App, views};

pub(super) fn interactive() -> bool {
    io::stdin().is_terminal() && io::stdout().is_terminal()
}

const RAW: u8 = 1;
const ALT: u8 = 2;
const HIDDEN: u8 = 4;
const PASTE: u8 = 8;

type Hook = dyn Fn(&panic::PanicHookInfo<'_>) + Send + Sync;

// Keep partial initialization covered even before the backend and worker exist.
// The panic hook may run on a different thread. Only one caller unwinds the modes.
struct Modes {
    active: Arc<AtomicU8>,
    previous: Arc<Hook>,
}

impl Modes {
    fn enter() -> io::Result<Self> {
        if thread::panicking() {
            return Err(io::Error::other("cannot enter terminal during unwinding"));
        }
        let modes = Self {
            active: Arc::default(),
            previous: panic::take_hook().into(),
        };
        let active = modes.active.clone();
        let previous = modes.previous.clone();
        panic::set_hook(Box::new(move |info| {
            restore(&active);
            previous(info);
        }));

        enable_raw_mode()?;
        modes.active.store(RAW, Ordering::Release);
        let mut out = io::stdout();
        execute!(out, EnterAlternateScreen)?;
        modes.active.fetch_or(ALT, Ordering::Release);
        execute!(out, Hide)?;
        modes.active.fetch_or(HIDDEN, Ordering::Release);
        match execute!(out, EnableBracketedPaste) {
            Ok(()) => {
                modes.active.fetch_or(PASTE, Ordering::Release);
            }
            Err(err) if err.kind() == io::ErrorKind::Unsupported => {}
            Err(err) => return Err(err),
        }
        Ok(modes)
    }
}

fn restore(active: &AtomicU8) {
    let flags = active.swap(0, Ordering::AcqRel);
    let mut out = io::stdout();
    if flags & PASTE != 0 {
        let _ = execute!(out, DisableBracketedPaste);
    }
    if flags & HIDDEN != 0 {
        let _ = execute!(out, Show);
    }
    if flags & ALT != 0 {
        let _ = execute!(out, LeaveAlternateScreen);
    }
    if flags & RAW != 0 {
        let _ = disable_raw_mode();
    }
    let _ = out.flush();
}

impl Drop for Modes {
    fn drop(&mut self) {
        restore(&self.active);
        if !thread::panicking() {
            let previous = self.previous.clone();
            panic::set_hook(Box::new(move |info| previous(info)));
        }
    }
}

pub(super) struct TerminalGuard {
    pub input: mpsc::Receiver<io::Result<Event>>,
    worker: Option<thread::JoinHandle<()>>,
    screen: Terminal<CrosstermBackend<io::Stdout>>,
    modes: Modes,
}

impl TerminalGuard {
    pub fn enter() -> io::Result<Self> {
        let modes = Modes::enter()?;
        let screen = Terminal::new(CrosstermBackend::new(io::stdout()))?;
        let (tx, input) = mpsc::channel(64);
        let worker = thread::Builder::new().spawn(move || {
            while !tx.is_closed() {
                let event = match event::poll(Duration::from_millis(50)) {
                    Ok(false) => continue,
                    Ok(true) => event::read(),
                    Err(error) => Err(error),
                };
                let failed = event.is_err();
                if tx.blocking_send(event).is_err() || failed {
                    break;
                }
            }
        })?;
        Ok(Self {
            input,
            worker: Some(worker),
            screen,
            modes,
        })
    }

    pub fn draw(&mut self, app: &App) -> io::Result<()> {
        if self.modes.active.load(Ordering::Acquire) == 0 {
            return Err(io::Error::other("terminal session interrupted"));
        }
        self.screen.draw(|frame| views::render(frame, app))?;
        Ok(())
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        // Wake a blocked sender before joining, even when the input queue is full.
        self.input.close();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(all(test, unix))]
pub(crate) fn panic_fixture() -> ! {
    let _guard = TerminalGuard::enter().unwrap();
    panic!("panic after terminal setup");
}
