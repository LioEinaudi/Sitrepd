//! Only a writer may create the directory or guard. A reader takes a
//! shared lock on an existing private handle or reports unknown.
use super::{Entry, now};
use crate::{
    security::{auth, config_guard},
    workspace,
};
use anyhow::{Context, Result, bail, ensure};
use std::{
    fs::{self, File, OpenOptions, TryLockError},
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    time::Duration,
};

#[cfg(test)]
mod tests;

const MAX_ENTRIES: usize = 64;
const MAX_BYTES: usize = 1024 * 1024;
const MAX_RECORD: usize = 20 * 1024;
const STAGE_PREFIX: &str = ".pending-";
const STAGE_RANDOM: usize = 16;
// The existing persistent launcher guard also serializes creation of
// the first queue directory. Never hold it across a client HTTP request.
const INIT_GUARD: &str = "startup.guard";

// Foreground services may not have a launcher. Prepare the same guard
// without taking the launcher's lock or creating files during rollover.
pub(crate) fn prepare_rollover(data: &Path) -> Result<()> {
    let path = data.join(INIT_GUARD);
    match workspace::guard_options().create_new(true).open(&path) {
        Ok(guard) => same_handle(&path, &guard),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            auth::open_regular(&path)?.context("missing initialization guard")?;
            Ok(())
        }
        Err(e) => Err(e.into()),
    }
}

fn publish(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    auth::publish_with(
        path,
        bytes,
        replace,
        tempfile::Builder::new()
            .prefix(STAGE_PREFIX)
            .rand_bytes(STAGE_RANDOM),
    )
}

// A later rebase can add 15 digits to base_version, and replacing null
// with the longest quoted blocking reason adds 17 bytes. Reserve space
// for every accepted entry, even if they all need both changes.
const REPLACEMENT_HEADROOM: usize = 40;
#[derive(Debug, thiserror::Error)]
#[error("OUTBOX_FULL")]
pub(super) struct Full;

pub(super) struct Record {
    path: PathBuf,
    bytes: usize,
    pub entry: Entry,
}
pub(crate) struct Queue {
    guard: File,
    dir: PathBuf,
    pub(super) records: Vec<Record>,
    bytes: usize,
    pub(super) interrupted: bool,
}

fn validate(dir: &Path) -> Result<()> {
    config_guard::directories(dir)?;
    auth::verify_dir(dir)?;
    // Refuse repository storage even if a user has added an ignore rule.
    for p in dir.ancestors() {
        ensure!(
            !p.file_name()
                .is_some_and(|s| s.eq_ignore_ascii_case(".sitrepd"))
        );
        ensure!(workspace::entry(&p.join(".git"))?.is_none());
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = workspace::directory_component(p, dir)?.context("missing ancestor")?;
            ensure!(meta.uid() == 0 || meta.uid() == nix::unistd::geteuid().as_raw());
            let mode = meta.mode();
            ensure!(mode & 0o022 == 0 || mode & 0o1000 != 0);
        }
    }
    Ok(())
}

fn same_handle(path: &Path, guard: &File) -> Result<()> {
    let f = auth::open_regular(path)?.context("missing guard")?;
    ensure!(workspace::handle_identity(&f)? == workspace::handle_identity(guard)?);
    Ok(())
}

fn pin_dir(dir: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(nix::libc::O_DIRECTORY | nix::libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::*;
        options
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
    }
    let pinned = options.read(true).open(dir)?;
    auth::verify_dir(dir)?;
    Ok(pinned)
}

fn same_dir(dir: &Path, pinned: &File) -> Result<()> {
    ensure!(workspace::handle_identity(&pin_dir(dir)?)? == workspace::handle_identity(pinned)?);
    Ok(())
}

#[cfg(unix)]
fn create_guard(pinned: &File, _path: &Path) -> std::io::Result<File> {
    use nix::libc;
    use std::os::fd::{AsRawFd, FromRawFd};
    let flags = libc::O_CREAT | libc::O_EXCL | libc::O_RDWR | libc::O_CLOEXEC | libc::O_NOFOLLOW;
    // SAFETY: the directory handle stays live and the fixed name is one
    // NUL-terminated component, independent of any rename of the directory.
    let fd = unsafe {
        libc::openat(
            pinned.as_raw_fd(),
            c"guard".as_ptr(),
            flags,
            0o600 as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: openat returned a fresh descriptor owned by this call.
    Ok(unsafe { File::from_raw_fd(fd) })
}

#[cfg(not(unix))]
fn create_guard(_pinned: &File, path: &Path) -> std::io::Result<File> {
    // On Windows pin_dir denies delete sharing until acquisition completes.
    workspace::guard_options().create_new(true).open(path)
}

fn write_guard(dir: &Path, pinned: &File, path: &Path) -> Result<File> {
    // An interrupted first writer may leave only the private directory.
    // Never reconstruct a lost high-water mark beside existing records.
    if auth::open_regular(path)?.is_none() && fs::read_dir(dir)?.next().transpose()?.is_none() {
        same_dir(dir, pinned)?;
        match create_guard(pinned, path) {
            Ok(file) => return Ok(file),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
    }
    // A competing initializer may have won. Open without creation and keep
    // this exact handle for every retry, even if its name disappears.
    Ok(workspace::guard_options().open(path)?)
}

impl Queue {
    // A brand new queue has no guard yet. Coordinate its first creation
    // in the parent directory, then check the queue again under this lock
    // in case another process created it before we acquired the lock.
    pub(super) fn guard_absence(data: &Path) -> Result<Option<File>> {
        config_guard::directories(data)?;
        if workspace::entry(&data.join("outbox"))?.is_some() {
            return Ok(None);
        }
        auth::verify_dir(data)?;
        let path = data.join(INIT_GUARD);
        let guard = auth::open_regular(&path)?.context("missing initialization guard")?;
        guard.try_lock_shared()?;
        same_handle(&path, &guard)?;
        Ok(Some(guard))
    }

    async fn create_dir(data: &Path, dir: &Path) -> Result<()> {
        for _ in 0..500 {
            if workspace::entry(dir)?.is_some() {
                return auth::verify_dir(dir);
            }
            let path = data.join(INIT_GUARD);
            if let Some(guard) = workspace::try_guard(&path)? {
                same_handle(&path, &guard)?;
                return config_guard::private_dir(dir);
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        bail!("OUTBOX_BUSY")
    }

    pub(super) fn inspect(data: &Path) -> Result<Option<Self>> {
        let dir = data.join("outbox");
        config_guard::directories(data)?;
        if workspace::entry(&dir)?.is_none() {
            return Ok(None);
        }
        validate(data)?;
        auth::verify_dir(&dir)?;
        let path = dir.join("guard");
        let guard = auth::open_regular(&path)?.context("missing guard")?;
        guard.try_lock_shared()?;
        same_handle(&path, &guard)?;
        Self::load(dir, guard, false).map(Some)
    }

    pub(super) async fn lock(data: &Path, create: bool) -> Result<Option<Self>> {
        Self::lock_inner(data, create, true).await
    }

    // A rollover takes the writer lock for its preflight, but must never
    // create a missing guard or collect an interrupted publication.
    pub(super) async fn lock_preflight(data: &Path) -> Result<Option<Self>> {
        Self::lock_inner(data, false, false).await
    }

    async fn lock_inner(data: &Path, create: bool, recover: bool) -> Result<Option<Self>> {
        let dir = data.join("outbox");
        if !create && workspace::entry(&dir)?.is_none() {
            return Ok(None);
        }
        validate(data)?;
        if create {
            Self::create_dir(data, &dir).await?;
        }
        let pinned = pin_dir(&dir)?;
        let path = dir.join("guard");
        let guard = if recover {
            write_guard(&dir, &pinned, &path)?
        } else {
            auth::open_regular(&path)?.context("missing guard")?
        };
        same_handle(&path, &guard)?;
        for _ in 0..500 {
            match guard.try_lock() {
                Ok(()) => {
                    same_dir(&dir, &pinned)?;
                    same_handle(&path, &guard)?;
                    return Self::load(dir, guard, recover).map(Some);
                }
                Err(TryLockError::WouldBlock) => {
                    tokio::time::sleep(Duration::from_millis(20)).await
                }
                Err(TryLockError::Error(e)) => return Err(e.into()),
            }
        }
        bail!("OUTBOX_BUSY")
    }

    fn load(dir: PathBuf, guard: File, recover: bool) -> Result<Self> {
        ensure!(matches!(guard.metadata()?.len(), 0 | 8));
        let mut bytes = 0;
        let mut records = Vec::new();
        let mut stage = None;
        for item in fs::read_dir(&dir)? {
            let path = item?.path();
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .context("invalid entry name")?;
            if name == "guard" {
                continue;
            }
            // The exclusive guard permits at most one unfinished publish.
            // Never parse an unpublished body, even if it looks complete.
            if let Some(random) = name.strip_prefix(STAGE_PREFIX) {
                ensure!(
                    stage.is_none()
                        && random.len() == STAGE_RANDOM
                        && random.bytes().all(|b| b.is_ascii_alphanumeric())
                );
                let file = auth::open_regular(&path)?.context("missing staging file")?;
                ensure!(file.metadata()?.len() <= MAX_RECORD as u64);
                stage = Some((path, file));
                continue;
            }
            ensure!(name.strip_suffix(".json").is_some_and(|s| auth::hex(s, 32)));
            ensure!(records.len() < MAX_ENTRIES);
            let file = auth::open_regular(&path)?.context("missing entry")?;
            let mut raw = Vec::new();
            file.take(MAX_RECORD as u64 + 1).read_to_end(&mut raw)?;
            bytes += raw.len();
            ensure!(raw.len() <= MAX_RECORD && bytes <= MAX_BYTES);
            // An ambiguous nested task_id could otherwise hide a pending delivery.
            let object = crate::security::privacy::decode_object(&raw).context("invalid record")?;
            let entry: Entry = serde_json::from_value(object)?;
            entry.validate()?;
            records.push(Record {
                path,
                entry,
                bytes: raw.len(),
            });
        }
        records.sort_unstable_by_key(|r| r.entry.order);
        ensure!(
            records
                .windows(2)
                .all(|r| r[0].entry.order < r[1].entry.order)
        );
        let queue = Self {
            dir,
            guard,
            records,
            bytes,
            interrupted: stage.is_some(),
        };
        if recover && let Some((path, file)) = stage {
            queue.check()?;
            same_handle(&path, &file)?;
            fs::remove_file(path)?;
        }
        Ok(queue)
    }

    fn check(&self) -> Result<()> {
        validate(self.dir.parent().unwrap())?;
        auth::verify_dir(&self.dir)?;
        same_handle(&self.dir.join("guard"), &self.guard)
    }

    // A high-water mark survives a fully drained queue. A crash between
    // reserving an order and publishing the entry leaves a harmless gap.
    fn reserve(&mut self) -> Result<u64> {
        let mut high = [0; 8];
        if self.guard.metadata()?.len() != 0 {
            self.guard.rewind()?;
            self.guard.read_exact(&mut high)?;
        }
        let order = u64::from_le_bytes(high)
            .max(self.records.last().map_or(0, |r| r.entry.order))
            .checked_add(1)
            .context("order overflow")?;
        self.guard.rewind()?;
        self.guard.write_all(&order.to_le_bytes())?;
        self.guard.sync_all()?;
        Ok(order)
    }

    pub(super) fn insert(&mut self, mut entry: Entry) -> Result<()> {
        self.check()?;
        let time = now();
        for i in (0..self.records.len()).rev() {
            if self.records[i].entry.expired(time) {
                self.remove(i)?;
            }
        }
        for r in &self.records {
            if r.entry.same_id(&entry) {
                ensure!(
                    r.entry.event == entry.event
                        && r.entry.database == entry.database
                        && r.entry.anchor == entry.anchor
                );
                return Ok(());
            }
        }
        ensure!(self.records.len() < MAX_ENTRIES, Full);
        entry.order = self.reserve()?;
        entry.validate()?;
        let raw = serde_json::to_vec(&entry)?;
        let reserved = (self.records.len() + 1) * REPLACEMENT_HEADROOM;
        ensure!(
            raw.len() + REPLACEMENT_HEADROOM <= MAX_RECORD
                && self.bytes + raw.len() + reserved <= MAX_BYTES,
            Full
        );
        let path = self
            .dir
            .join(format!("{:032x}.json", rand::random::<u128>()));
        publish(&path, &raw, false)?;
        self.bytes += raw.len();
        self.records.push(Record {
            path,
            bytes: raw.len(),
            entry,
        });
        Ok(())
    }

    pub(super) fn replace(&mut self, i: usize, entry: Entry) -> Result<()> {
        self.check()?;
        entry.validate()?;
        let r = &mut self.records[i];
        let raw = serde_json::to_vec(&entry)?;
        let size = self.bytes - r.bytes + raw.len();
        ensure!(raw.len() <= MAX_RECORD && size <= MAX_BYTES, Full);
        ensure!(auth::open_regular(&r.path)?.is_some());
        publish(&r.path, &raw, true)?;
        self.bytes = size;
        r.bytes = raw.len();
        r.entry = entry;
        Ok(())
    }

    pub(super) fn remove(&mut self, i: usize) -> Result<()> {
        self.check()?;
        let r = &self.records[i];
        ensure!(auth::open_regular(&r.path)?.is_some());
        fs::remove_file(&r.path)?;
        self.bytes -= r.bytes;
        self.records.remove(i);
        Ok(())
    }

    pub(crate) fn purge(&mut self, dry: bool) -> Result<()> {
        if self.interrupted {
            println!(
                "{} interrupted outbox publication",
                if dry { "[dry-run] delete" } else { "Deleted" }
            );
        }
        if !self.records.is_empty() {
            let count = self.records.len();
            if !dry {
                while !self.records.is_empty() {
                    self.remove(0)?;
                }
            }
            println!(
                "{} {count} outbox entries",
                if dry { "[dry-run] delete" } else { "Deleted" }
            );
        }
        Ok(())
    }
}
