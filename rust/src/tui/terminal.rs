use std::{
    io::{self, IsTerminal, Write},
    panic,
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
    thread,
    time::{Duration, Instant},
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

// Win32 delivers repeated key-down records as Press. Some consoles also
// strip paste delimiters. Don't confirm with an Enter arriving in a burst.
#[cfg(any(windows, test))]
#[derive(Default)]
struct ConsoleKeys {
    held: u8,
    previous: Option<Instant>,
}

#[cfg(any(windows, test))]
impl ConsoleKeys {
    fn filter(&mut self, mut event: Event, now: Instant) -> Event {
        use event::{KeyCode::*, KeyEventKind::*};
        if let Event::Key(key) = &mut event {
            let bit = match key.code {
                Enter => 1,
                Char('s' | 'S') => 2,
                Char('x' | 'X') => 4,
                Char('r' | 'R') => 8,
                _ => 0,
            };
            if key.kind == Release {
                self.held &= !bit;
            } else {
                let burst = self
                    .previous
                    .replace(now)
                    .is_some_and(|last| now.duration_since(last) < Duration::from_millis(30));
                if self.held & bit != 0 || (key.code == Enter && burst) {
                    key.kind = Repeat;
                }
                self.held |= bit;
            }
        }
        event
    }
}

impl TerminalGuard {
    pub fn enter() -> io::Result<Self> {
        let modes = Modes::enter()?;
        let screen = Terminal::new(CrosstermBackend::new(io::stdout()))?;
        let (tx, input) = mpsc::channel(64);
        let worker = thread::Builder::new().spawn(move || {
            #[cfg(windows)]
            let mut keys = ConsoleKeys::default();
            while !tx.is_closed() {
                let event = match event::poll(Duration::from_millis(50)) {
                    Ok(false) => continue,
                    Ok(true) => event::read(),
                    Err(error) => Err(error),
                };
                #[cfg(windows)]
                let event = event.map(|event| keys.filter(event, Instant::now()));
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

    pub fn draw(&mut self, app: &App) -> io::Result<bool> {
        if self.modes.active.load(Ordering::Acquire) == 0 {
            return Err(io::Error::other("terminal session interrupted"));
        }
        let screen = self.screen.draw(|frame| views::render(frame, app))?;
        Ok(views::can_confirm(screen.area))
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        // Wake a blocked sender before joining, even when the input queue is full.
        self.input.close();
        if let Some(worker) = self.worker.take() {
            // An interrupted escape sequence or a hung-up PTY can strand a
            // backend in read even after its poll timeout. Never let it
            // prevent terminal restoration and process exit.
            let start = Instant::now();
            while !worker.is_finished() {
                if start.elapsed() >= Duration::from_millis(150) {
                    return;
                }
                thread::sleep(Duration::from_millis(5));
            }
            let _ = worker.join();
        }
    }
}

#[cfg(all(test, unix))]
pub(crate) fn panic_fixture() -> ! {
    let _guard = TerminalGuard::enter().unwrap();
    panic!("panic after terminal setup");
}

#[test]
fn console_confirmation_waits_for_release_and_rejects_burst_enter() {
    use super::input::translate;
    use event::{KeyCode::*, KeyEvent, KeyEventKind::*, KeyModifiers};
    let mut keys = ConsoleKeys::default();
    let start = Instant::now();
    let mut accepted = |code, kind, ms| {
        let key = KeyEvent::new_with_kind(code, KeyModifiers::NONE, kind);
        translate(keys.filter(Event::Key(key), start + Duration::from_millis(ms))).is_some()
    };
    assert!(accepted(Char('x'), Press, 0));
    assert!(!accepted(Char('x'), Release, 1));
    assert!(!accepted(Enter, Press, 2));
    assert!(!accepted(Enter, Press, 100));
    assert!(!accepted(Enter, Release, 110));
    assert!(accepted(Enter, Press, 300));
    assert!(accepted(Char('R'), Press, 400));
    assert!(!accepted(Char('R'), Press, 500));
}
