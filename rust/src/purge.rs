//! Standalone history deletion. Never take a destructive endpoint from a
//! workspace, follow links, create a database, or ask SQLite to recover it.
use crate::{args::Args, commands, config::Endpoint, security, transport::Connection, workspace};
use anyhow::{Context, Result, ensure};
use std::{
    fs::{self, File, OpenOptions},
    path::{Path, PathBuf},
    time::Duration,
};

// Keep the original v1 allowlist. The separate session history also
// includes its rollback journal. Never glob or delete credentials.
const HISTORY: [&str; 3] = ["sitrepd.sqlite", "sitrepd.sqlite-wal", "sitrepd.sqlite-shm"];
const BUSY: &str =
    "History is in use or the endpoint cannot be verified offline. Run sitrepd down first.";
const UNSAFE: &str = "Unsafe history file. Expected a regular file without symlinks or hardlinks.";

// File::try_lock uses flock on Unix. SQLite uses POSIX byte-range locks
// instead, so use F_SETLK over the entire file, including bytes beyond EOF.
// Do not reopen the file on Unix: closing another fd releases process locks.
#[cfg(unix)]
fn lock_history(file: &File) -> Result<()> {
    use nix::libc;
    use std::os::fd::AsRawFd;
    // SAFETY: flock is a C record of integers. A zero length means to EOF.
    // fcntl borrows the live fd and record only for this synchronous call.
    unsafe {
        let mut lock: libc::flock = std::mem::zeroed();
        lock.l_type = libc::F_WRLCK as _;
        lock.l_whence = libc::SEEK_SET as _;
        ensure!(
            libc::fcntl(file.as_raw_fd(), libc::F_SETLK, &lock) != -1,
            BUSY
        );
    }
    Ok(())
}

struct Target {
    path: PathBuf,
    handle: Option<File>,
}

impl Target {
    fn pin(path: PathBuf) -> Result<Self> {
        let Some(meta) = workspace::entry(&path)? else {
            return Ok(Self { path, handle: None });
        };
        ensure!(workspace::single_file(&path, &meta)?, UNSAFE);
        let mut opts = OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.write(true)
                .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::*;
            opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE);
        }
        let file = opts.open(&path).context(BUSY)?;
        let id = workspace::handle_identity(&file)?;
        ensure!(
            id.2 == 1
                && file.metadata()?.is_file()
                && id == workspace::file_identity(&path, &meta)?,
            UNSAFE
        );
        #[cfg(unix)]
        lock_history(&file)?;
        #[cfg(windows)]
        file.try_lock().context(BUSY)?;
        Ok(Self {
            path,
            handle: Some(file),
        })
    }

    fn check(&self) -> Result<()> {
        let current = workspace::entry(&self.path)?;
        let matches = match (&self.handle, current) {
            (None, None) => true,
            (Some(file), Some(meta)) if meta.is_file() => {
                let id = workspace::handle_identity(file)?;
                id.2 == 1 && workspace::file_identity(&self.path, &meta)? == id
            }
            _ => false,
        };
        ensure!(matches, "History file changed during purge. Aborting.");
        Ok(())
    }
}

fn check_dir(dir: &Path) -> Result<()> {
    security::config_guard::directories(dir)?;
    security::auth::verify_dir(dir).context("Expected an owner-private data directory")
}

pub async fn run(args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    commands::decode_options(&mut args)?;
    let opts = Args::parse(&args, &["port", "data-dir"], &["confirm", "dry-run"])?;
    ensure!(opts.pos.is_empty(), "Unexpected positional argument");
    let ep = Endpoint::resolve(opts.get("port"), opts.get("data-dir"), None)?;
    let dir = &ep.data_dir;
    let history = HISTORY.into_iter().chain(security::auth::SESSION_FILES);
    ensure!(
        !security::unsafe_diagnostic(&dir.to_string_lossy()),
        "Sensitive directory name withheld."
    );
    ensure!(
        opts.has("confirm"),
        "Requires --confirm to delete {} in {}",
        history.clone().collect::<Vec<_>>().join(", "),
        dir.display()
    );

    // Only an explicit connection refusal proves this port is offline. Never
    // send credentials, request shutdown, or treat a timeout as consent.
    let probe = tokio::time::timeout(Duration::from_secs(3), Connection::connect(ep.port)).await;
    ensure!(matches!(probe, Ok(Ok(None))), BUSY);
    if workspace::entry(dir)?.is_none() {
        println!("No history in {}", dir.display());
        return Ok(());
    }
    check_dir(dir)?;
    let targets = history
        .map(|name| Target::pin(dir.join(name)))
        .collect::<Result<Vec<_>>>()?;
    // Check the whole set before the first unlink. Holding the database lock
    // until all sidecars are gone also excludes servers on other ports.
    check_dir(dir)?;
    for target in &targets {
        target.check()?;
    }
    // Keep the outbox guard through database deletion. An in-flight writer
    // must prove the same database again after acquiring this guard.
    let _queue = crate::outbox::purge(dir, opts.has("dry-run"))
        .await
        .context("Unsafe or busy outbox")?;
    for target in targets.iter().rev().filter(|t| t.handle.is_some()) {
        if opts.has("dry-run") {
            println!("[dry-run] delete {}", target.path.display());
        } else {
            check_dir(dir)?;
            target.check()?;
            fs::remove_file(&target.path)?;
            println!("Deleted {}", target.path.display());
        }
    }
    println!(
        "Scoped tokens and all other files preserved in {}",
        dir.display()
    );
    Ok(())
}
