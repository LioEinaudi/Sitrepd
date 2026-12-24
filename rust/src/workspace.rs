//! Local selection and Git privacy checks. Only a receipt can update a phase,
//! and the service and task are checked again under the pointer lock.

use std::{
    fs::{self, File, Metadata, OpenOptions, TryLockError},
    io::{self, Write},
    path::{Path, PathBuf},
    process::{self, Command},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    config::{Endpoint, absolute, same_dir},
    protocol::{safe_integer, valid_id, valid_text},
};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct Pointer {
    pub task_id: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub actor: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtopic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

impl Pointer {
    fn valid(&self) -> bool {
        let path = self.data_dir.to_string_lossy();
        valid_id(&self.task_id)
            && self.port > 0
            && self.data_dir.is_absolute()
            && !path.contains('\0')
            && (!cfg!(windows) || path.as_bytes().get(1) == Some(&b':'))
            && valid_text(&self.actor, 64)
            && self.subtopic.as_deref().is_none_or(|s| valid_text(s, 64))
            && self.project.as_deref().is_none_or(|s| valid_text(s, 64))
    }

    pub fn endpoint(&self) -> Endpoint {
        Endpoint {
            port: self.port,
            data_dir: self.data_dir.clone(),
        }
    }

    pub fn matches(&self, endpoint: &Endpoint) -> bool {
        self.port == endpoint.port && same_dir(&self.data_dir, &endpoint.data_dir)
    }
}

pub fn entry(path: &Path) -> Result<Option<Metadata>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    #[cfg(windows)]
    let redirected = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    };
    #[cfg(not(windows))]
    let redirected = metadata.is_symlink();
    ensure!(!redirected, "不允许使用符号链接 {}", path.display());
    Ok(Some(metadata))
}

#[cfg(windows)]
pub(crate) fn file_identity(path: &Path, _: &Metadata) -> Result<(u64, u64, u64)> {
    handle_identity(&File::open(path)?)
}

#[cfg(windows)]
pub(crate) fn handle_identity(file: &File) -> Result<(u64, u64, u64)> {
    let info = winapi_util::file::information(file)?;
    Ok((
        info.volume_serial_number(),
        info.file_index(),
        info.number_of_links(),
    ))
}

#[cfg(unix)]
pub(crate) fn file_identity(_: &Path, info: &Metadata) -> Result<(u64, u64, u64)> {
    Ok(unix_identity(info))
}

#[cfg(unix)]
pub(crate) fn handle_identity(file: &File) -> Result<(u64, u64, u64)> {
    Ok(unix_identity(&file.metadata()?))
}

#[cfg(unix)]
fn unix_identity(info: &Metadata) -> (u64, u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (info.dev(), info.ino(), info.nlink())
}

pub fn single_file(path: &Path, info: &Metadata) -> Result<bool> {
    Ok(info.is_file() && file_identity(path, info)?.2 == 1)
}

pub fn root(dir: Option<&str>) -> Result<PathBuf> {
    let start = absolute(Path::new(dir.unwrap_or(".")))?;
    for parent in start.ancestors() {
        if entry(&parent.join(".git"))?.is_some() {
            return Ok(parent.to_owned());
        }
    }
    Ok(start)
}

pub fn tracking_root(dir: Option<&str>) -> Result<PathBuf> {
    checked_dir(dir)?;
    root(dir)
}

// macOS supplies these aliases on the system volume. Accept only the
// specific OS mapping for an ancestor. Never exempt a user-selected leaf
// or a redirect inside the workspace or data directory.
pub(crate) fn directory_component(path: &Path, leaf: &Path) -> Result<Option<Metadata>> {
    #[cfg(target_os = "macos")]
    if path != leaf
        && matches!(path.to_str(), Some("/var" | "/tmp" | "/etc"))
        && let Ok(target) = fs::read_link(path)
    {
        let private = Path::new("/private");
        let expected = private.join(path.file_name().unwrap());
        ensure!(
            Path::new("/").join(target) == expected && entry(private)?.is_some_and(|m| m.is_dir()),
            "Unsafe system path"
        );
        return entry(&expected);
    }
    let _ = leaf;
    entry(path)
}

pub fn checked_dir(dir: Option<&str>) -> Result<PathBuf> {
    let start = dir.unwrap_or(".");
    ensure!(!start.trim().is_empty(), "--workspace 目录不能为空。");
    let path = absolute(Path::new(start))?;
    for part in path.ancestors() {
        ensure!(
            directory_component(part, &path)?.is_some_and(|m| m.is_dir()),
            "工作区目录不存在或无效 {}",
            part.display()
        );
    }
    Ok(path)
}

fn git(root: &Path, args: &[&str]) -> Result<String> {
    let mut git = Command::new("git");
    // Keep user configuration, but do not let environment overrides redirect
    // check-ignore to a different repository or index.
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_PREFIX",
    ] {
        git.env_remove(key);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        git.creation_flags(0x08000000);
    }
    let output = git
        .current_dir(root)
        .args(["-c", "core.fsmonitor=false"])
        .args(args)
        .output()?;
    ensure!(output.status.success(), "Git 元数据检查失败。");
    Ok(String::from_utf8(output.stdout)?
        .trim_end_matches(['\r', '\n'])
        .to_owned())
}

pub fn check_private(root: &Path) -> Result<()> {
    let marker = root.join(".git");
    let Some(info) = entry(&marker)? else {
        return Ok(());
    };
    if info.is_dir() && entry(&marker.join("HEAD"))?.is_none() {
        return Ok(());
    }
    const UNCONFIRMED: &str =
        "Git 未确认工作区指针和锁文件已忽略，请检查 Git 命令、已跟踪文件和忽略规则。";
    const FILES: [&str; 7] = [
        ".sitrepd/",
        ".sitrepd/managed.json",
        ".sitrepd/backups/",
        ".sitrepd/config.json",
        ".sitrepd/current.json",
        ".sitrepd/current.json.lock",
        ".sitrepd/current.json.guard",
    ];
    // check-ignore exits successfully if *any* path is ignored. A tracked
    // lock or an exception in .gitignore must also stop stale-file eviction.
    let mut args = vec!["check-ignore", "--"];
    args.extend(FILES);
    let ignored = git(root, &args).context(UNCONFIRMED)?;
    ensure!(
        ignored.lines().eq(FILES) && git(root, &["ls-files", "--", ".sitrepd/"])?.is_empty(),
        UNCONFIRMED
    );
    Ok(())
}

fn exclude(root: &Path, rule: &str, preview: bool) -> Result<()> {
    let marker = root.join(".git");
    let Some(meta) = entry(&marker)? else {
        return Ok(());
    };
    let common = if meta.is_dir() {
        marker
    } else {
        let path = PathBuf::from(git(
            root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )?);
        ensure!(
            path.is_absolute() && entry(&path)?.is_some_and(|m| m.is_dir()),
            "Git 元数据目录无效。"
        );
        path
    };
    let info_dir = common.join("info");
    if entry(&info_dir)?.is_none() && !preview {
        fs::create_dir_all(&info_dir)?;
    }
    let file = info_dir.join("exclude");
    let rules = if let Some(info) = entry(&file)? {
        ensure!(
            single_file(&file, &info)?,
            "Git info/exclude 必须是普通文件"
        );
        fs::read_to_string(&file)?
    } else {
        String::new()
    };
    if !rules.lines().any(|line| line == rule) {
        let nl = if rules.contains("\r\n") { "\r\n" } else { "\n" };
        let prefix = if rules.is_empty() || rules.ends_with('\n') {
            ""
        } else {
            nl
        };
        if preview {
            println!(
                "[dry-run] append {}\n{rule}",
                crate::security::terminal::TerminalText::path(&file)
            );
            return Ok(());
        }
        let mut dest = OpenOptions::new().append(true).create(true).open(file)?;
        write!(dest, "{prefix}{rule}{nl}")?;
    }
    Ok(())
}

const INVALID: &str = "工作区 .sitrepd/current.json 无效，请用 sitrepd use <task_id> 重新绑定。";

pub fn pointer(root: &Path) -> Result<Option<Pointer>> {
    let dir = root.join(".sitrepd");
    if entry(&dir)?.is_none() {
        return Ok(None);
    }
    let file = dir.join("current.json");
    let Some(info) = entry(&file)? else {
        return Ok(None);
    };
    check_private(root)?;
    read_pointer(&file, &info).map(Some)
}

// SessionStart can validate a binding locally without Git or endpoint lookup.
// Return only presence to the reminder, never the task or service fields.
pub fn hook_pointer_present(root: &Path) -> Result<bool> {
    let file = root.join(".sitrepd/current.json");
    let Some(info) = entry(&file)? else {
        return Ok(false);
    };
    read_pointer(&file, &info).map(|_| true)
}

fn read_pointer(file: &Path, info: &Metadata) -> Result<Pointer> {
    ensure!(
        single_file(file, info)? && info.len() <= 64 * 1024,
        "{INVALID}"
    );
    // Do not expose invalid or potentially sensitive fields via parse errors.
    let raw = fs::read(file)?;
    let mut data: Value = serde_json::from_slice(&raw).ok().context(INVALID)?;
    let port = safe_integer(&data["port"]).context(INVALID)?;
    data["port"] = port.into();
    ensure!(
        ["project", "subtopic"]
            .iter()
            .all(|key| data.get(*key).is_none_or(Value::is_string)),
        "{INVALID}"
    );
    let pointer: Pointer = serde_json::from_value(data).ok().context(INVALID)?;
    ensure!(pointer.valid(), "{INVALID}");
    Ok(pointer)
}

fn create(path: &Path, mode: u32) -> io::Result<File> {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode);
    }
    #[cfg(windows)]
    let _ = mode;
    options.write(true).create_new(true).open(path)
}

pub fn replace(file: &Path, contents: &[u8], mode: u32) -> Result<()> {
    let temp = file.with_file_name(format!("{}.tmp", Uuid::new_v4()));
    let mut output = create(&temp, mode)?;
    let result = output.write_all(contents);
    drop(output);
    if let Err(err) = result.and_then(|()| fs::rename(&temp, file)) {
        let _ = fs::remove_file(&temp);
        return Err(err.into());
    }
    Ok(())
}

#[cfg(unix)]
fn confirmed_dead(pid: u32) -> bool {
    use nix::{errno::Errno, sys::signal::kill, unistd::Pid};
    kill(Pid::from_raw(pid as i32), None) == Err(Errno::ESRCH)
}

#[cfg(windows)]
fn confirmed_dead(pid: u32) -> bool {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let pid = Pid::from_u32(pid);
    let own = Pid::from_u32(process::id());
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid, own]),
        true,
        ProcessRefreshKind::nothing(),
    );
    // Require a positive control when PID enumeration might be unavailable.
    system.process(own).is_some() && system.process(pid).is_none()
}

#[derive(PartialEq)]
struct Lock {
    bytes: Vec<u8>,
    identity: (u64, u64, u64),
    modified: SystemTime,
    changed: Option<SystemTime>,
}

impl Lock {
    fn load(path: &Path) -> Result<Option<Self>> {
        let Some(info) = entry(path)? else {
            return Ok(None);
        };
        ensure!(
            info.is_file() && info.len() <= 4096,
            "工作区锁必须是普通小文件，不能是链接。"
        );
        let identity = file_identity(path, &info)?;
        ensure!(identity.2 == 1, "工作区锁必须是普通小文件，不能是链接。");
        let bytes = fs::read(path)?;
        Ok(Some(Self {
            bytes,
            identity,
            modified: info.modified()?,
            changed: info.created().ok(),
        }))
    }

    fn stale(&self) -> bool {
        if self
            .modified
            .elapsed()
            .is_ok_and(|d| d > Duration::from_secs(15))
        {
            return true;
        }
        // Empty or incomplete fresh locks may still be under construction.
        let Ok(value) = serde_json::from_slice::<Value>(&self.bytes) else {
            return false;
        };
        let Some(pid @ 1..=2147483647) = value.as_u64().or_else(|| value["pid"].as_u64()) else {
            return false;
        };
        pid as u32 != process::id() && confirmed_dead(pid as u32)
    }

    fn remove_stale(path: &Path) -> Result<()> {
        if let Some(held) = Self::load(path)?
            && held.stale()
            && Self::load(path)?.as_ref() == Some(&held)
        {
            fs::remove_file(path)?;
        }
        Ok(())
    }
}

fn tolerate_missing(result: Result<()>) -> Result<()> {
    match result {
        Err(err)
            if err
                .downcast_ref::<io::Error>()
                .is_some_and(|e| e.kind() == io::ErrorKind::NotFound) =>
        {
            Ok(())
        }
        other => other,
    }
}

pub(crate) fn guard_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(nix::libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_OPEN_REPARSE_POINT and FILE_SHARE_READ | FILE_SHARE_WRITE.
        options.custom_flags(0x0020_0000).share_mode(3);
    }
    options
}

// All writers lock the same persistent file. Never truncate or unlink it:
// waiters must still coordinate on that inode after a crash or handoff.
pub(crate) fn try_guard(path: &Path) -> Result<Option<File>> {
    const INVALID_GUARD: &str = "工作区保护锁必须是普通文件，不能是链接。";
    ensure!(entry(path)?.is_none_or(|m| m.is_file()), INVALID_GUARD);
    let file = guard_options().create(true).open(path)?;
    let id = handle_identity(&file)?;
    ensure!(id.2 == 1, INVALID_GUARD);
    match file.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => return Ok(None),
        Err(TryLockError::Error(err)) => return Err(err.into()),
    }
    let info = entry(path)?.context(INVALID_GUARD)?;
    ensure!(
        info.is_file() && file_identity(path, &info)? == id,
        INVALID_GUARD
    );
    Ok(Some(file))
}

// Keep the OS guard for the entire read/modify/write operation. In particular,
// begin must hold it across async service checks and the start receipt.
pub struct WorkspaceLock {
    _guard: File,
    #[cfg(unix)]
    _pin: File,
    path: PathBuf,
    identity: (u64, u64, u64),
    owner: String,
}

/// Keep the same guard across pointer validation, delivery and rebind.
/// A workspace without metadata can only replay, and never gets a new pointer.
pub(crate) struct RolloverBinding {
    guard: Option<WorkspaceLock>,
    pub current: Option<Pointer>,
}

impl RolloverBinding {
    pub async fn read(root: &Path) -> Result<Self, crate::protocol::AppError> {
        use crate::protocol::AppError;
        let invalid = || AppError::new(400, "INVALID_POINTER", "Check the workspace binding.");
        let Some(meta) = entry(&root.join(".sitrepd")).map_err(|_| invalid())? else {
            return Ok(Self {
                guard: None,
                current: None,
            });
        };
        if !meta.is_dir() {
            return Err(invalid());
        }
        let dir = root.to_owned();
        let guard = tokio::task::spawn_blocking(move || lock(&dir, 100))
            .await
            .map_err(|_| AppError::internal())?
            .map_err(|_| AppError::new(409, "WORKSPACE_BUSY", "Cannot lock the workspace."))?;
        Ok(Self {
            guard: Some(guard),
            current: pointer(root).map_err(|_| invalid())?,
        })
    }

    pub fn validate_source(
        &self,
        source: &str,
        committed: bool,
    ) -> Result<(), crate::protocol::AppError> {
        use crate::protocol::AppError;
        match &self.current {
            _ if committed => Ok(()),
            None => Err(AppError::new(409, "MISSING_BINDING", "No current task.")),
            Some(p) if p.task_id != source => Err(AppError::new(
                409,
                "BINDING_CHANGED",
                "The current task changed.",
            )),
            Some(_) => Ok(()),
        }
    }

    pub fn rebind(&self, root: &Path, source: &str, successor: &Pointer) -> Result<bool> {
        match self.current.as_ref().map(|p| p.task_id.as_str()) {
            Some(id) if id == successor.task_id => Ok(true),
            Some(id) if id == source => {
                // A non-cooperating filesystem writer must not be overwritten.
                ensure!(
                    pointer(root)?
                        .is_some_and(|p| p.task_id == source && p.matches(&successor.endpoint()))
                );
                self.guard
                    .as_ref()
                    .context("Missing workspace lock")?
                    .save_pointer(successor)?;
                Ok(true)
            }
            _ => Ok(false),
        }
    }
}
impl WorkspaceLock {
    fn release(&self) -> Result<()> {
        if Lock::load(&self.path)?.is_some_and(|held| {
            held.identity == self.identity && held.bytes == self.owner.as_bytes()
        }) {
            fs::remove_file(&self.path)?;
        }
        Ok(())
    }

    pub fn save_pointer(&self, value: &Pointer) -> Result<()> {
        let file = self.path.with_file_name("current.json");
        if let Some(meta) = entry(&file)? {
            ensure!(single_file(&file, &meta)?, "{INVALID}");
        }
        save(&file, value)
    }
}
impl Drop for WorkspaceLock {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

pub fn lock(root: &Path, attempts: usize) -> Result<WorkspaceLock> {
    ensure!(
        entry(&root.join(".sitrepd"))?.is_some_and(|m| m.is_dir()),
        "工作区配置目录无效"
    );
    check_private(root)?;
    let file = root.join(".sitrepd/current.json");
    let path = file.with_file_name("current.json.lock");
    let guard_path = file.with_file_name("current.json.guard");
    let owner = json!({
        "pid": process::id(),
        "created_at": SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis(),
        "nonce": Uuid::new_v4().to_string()
    })
    .to_string();
    for attempt in 0..=attempts {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(10));
        }
        let Some(_guard) = try_guard(&guard_path)? else {
            continue;
        };
        tolerate_missing(Lock::remove_stale(&path))?;
        let mut lock = match create(&path, 0o600) {
            Ok(lock) => lock,
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.into()),
        };
        lock.write_all(owner.as_bytes())?;
        let identity = handle_identity(&lock)?;
        // On Unix pin the inode until release to prevent inode number reuse.
        // Windows needs the handle closed for immediate deletion and recreation.
        #[cfg(windows)]
        drop(lock);
        return Ok(WorkspaceLock {
            _guard,
            #[cfg(unix)]
            _pin: lock,
            path,
            identity,
            owner,
        });
    }
    Err(io::Error::from(io::ErrorKind::AlreadyExists).into())
}

fn mutate<T>(root: &Path, change: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let _lock = lock(root, 100)?;
    change(&root.join(".sitrepd/current.json"))
}

fn save(path: &Path, pointer: &Pointer) -> Result<()> {
    ensure!(pointer.valid(), "{INVALID}");
    let mut content = serde_json::to_vec(pointer)?;
    content.push(b'\n');
    replace(path, &content, 0o600)
}

pub fn write(root: &Path, value: &Pointer) -> Result<()> {
    ensure!(
        value.valid(),
        "--actor 和 --subtopic 须为非空短文本，最多 64 个字符。"
    );
    prepare(root, false)?;
    lock(root, 100)?.save_pointer(value)
}

pub fn prepare(root: &Path, preview: bool) -> Result<()> {
    let dir = root.join(".sitrepd");
    if entry(&dir)?.is_none() {
        if preview {
            println!(
                "[dry-run] mkdir {}",
                crate::security::terminal::TerminalText::path(&dir)
            );
        } else {
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.recursive(true).create(&dir)?;
            #[cfg(windows)]
            crate::security::windows::directory(&dir, true)?;
        }
    }
    if preview {
        println!(
            "[dry-run] lock {} (persistent guard, temporary current.json.lock)",
            crate::security::terminal::TerminalText::path(&dir.join("current.json.guard"))
        );
    }
    exclude(root, "/.sitrepd/", preview)
}

pub fn protect_private_file(root: &Path, rel_path: &str, dry: bool) -> Result<()> {
    let path = rel_path.trim_start_matches('/');
    exclude(root, &format!("/{path}"), dry)?;
    if !dry && entry(&root.join(".git"))?.is_some() {
        ensure!(
            git(root, &["check-ignore", "--", path])? == path,
            "Private host settings are tracked or not ignored"
        );
    }
    Ok(())
}

pub fn sync_subtopic(root: &Path, expected: &Pointer, phase: &str) -> Result<()> {
    if !has_pointer(root)? {
        return Ok(());
    }
    mutate(root, |file| {
        let Some(mut current) = pointer(root)? else {
            return Ok(());
        };
        if current.task_id == expected.task_id
            && current.matches(&expected.endpoint())
            && current.subtopic.as_deref() != Some(phase)
        {
            current.subtopic = Some(phase.to_owned());
            save(file, &current)?;
        }
        Ok(())
    })
}

pub fn remove(root: &Path, port: Option<u16>, data_dir: Option<&Path>) -> Result<bool> {
    if !has_pointer(root)? {
        return Ok(false);
    }
    mutate(root, |file| {
        let Some(current) = pointer(root)? else {
            return Ok(false);
        };
        if port.is_some_and(|p| p != current.port)
            || data_dir.is_some_and(|d| !same_dir(d, &current.data_dir))
        {
            bail!("指定的服务与工作区绑定不匹配，未移除指针。")
        }
        fs::remove_file(file)?;
        Ok(true)
    })
}

// Avoid creating a persistent guard in an empty, unbound directory.
// The pointer itself is always re-read under the guard.
fn has_pointer(root: &Path) -> Result<bool> {
    let dir = root.join(".sitrepd");
    Ok(entry(&dir)?.is_some() && entry(&dir.join("current.json"))?.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn example(root: &Path) -> Pointer {
        Pointer {
            task_id: "first".into(),
            actor: "main".into(),
            data_dir: root.join("data"),
            port: 5180,
            subtopic: None,
            project: None,
        }
    }

    #[test]
    fn locks_and_late_receipts() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let one = example(root);
        write(root, &one)?;
        let lock = root.join(".sitrepd/current.json.lock");
        fs::write(&lock, "")?;
        assert!(!Lock::load(&lock)?.unwrap().stale());
        OpenOptions::new()
            .write(true)
            .open(&lock)?
            .set_modified(SystemTime::now() - Duration::from_secs(20))?;
        let other = Pointer {
            port: 5181,
            ..one.clone()
        };
        write(root, &other)?;
        sync_subtopic(root, &one, "stale")?;
        assert!(pointer(root)?.unwrap().subtopic.is_none());
        assert!(remove(root, None, None)?);
        sync_subtopic(root, &one, "stale")?;
        assert!(pointer(root)?.is_none());
        mutate(root, |_| {
            fs::write(&lock, "successor")?;
            Ok(())
        })?;
        assert_eq!(fs::read_to_string(lock)?, "successor");
        Ok(())
    }

    #[test]
    fn concurrent_stale_recovery_preserves_each_winner() -> Result<()> {
        use std::sync::{
            Barrier,
            atomic::{AtomicBool, Ordering::SeqCst},
        };

        const WORKERS: usize = 16;
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let lock = root.join(".sitrepd/current.json.lock");
        fs::create_dir(root.join(".sitrepd"))?;
        let expire = || -> io::Result<()> {
            OpenOptions::new()
                .write(true)
                .open(&lock)?
                .set_modified(SystemTime::now() - Duration::from_secs(30))
        };
        let inside = AtomicBool::new(false);
        let file = root.join(".sitrepd/current.json");
        fs::write(&file, "0")?;
        for round in 1..=3 {
            fs::write(&lock, "")?;
            expire()?;
            let gate = Barrier::new(WORKERS);
            thread::scope(|scope| {
                for _ in 0..WORKERS {
                    scope.spawn(|| {
                        gate.wait();
                        mutate(root, |file| {
                            assert!(!inside.swap(true, SeqCst), "overlapping pointer writers");
                            let owner = Lock::load(&lock)?.unwrap();
                            let count: usize = fs::read_to_string(file)?.parse()?;
                            // Simulate a long pause while holding the kernel lock.
                            expire()?;
                            thread::sleep(Duration::from_millis(2));
                            let current = Lock::load(&lock)?.unwrap();
                            assert_eq!(current.identity, owner.identity);
                            assert_eq!(current.bytes, owner.bytes);
                            fs::write(file, (count + 1).to_string())?;
                            inside.store(false, SeqCst);
                            Ok(())
                        })
                        .unwrap();
                    });
                }
            });
            assert!(!lock.exists());
            assert_eq!(fs::read_to_string(&file)?, (round * WORKERS).to_string());
        }
        Ok(())
    }

    #[test]
    fn release_preserves_a_replacement_even_with_identical_bytes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        fs::create_dir(root.join(".sitrepd"))?;
        let lock = root.join(".sitrepd/current.json.lock");
        mutate(root, |_| replace(&lock, &fs::read(&lock)?, 0o600))?;
        assert!(lock.exists());
        Ok(())
    }

    #[test]
    fn guard_is_exclusive_persistent_and_rejects_links() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        fs::create_dir(root.join(".sitrepd"))?;
        let path = root.join(".sitrepd/current.json.guard");
        fs::write(&path, "persistent")?;
        let guard = try_guard(&path)?.unwrap();
        let identity = handle_identity(&guard)?;
        let err = write(root, &example(root)).unwrap_err();
        assert_eq!(
            err.downcast_ref::<io::Error>().unwrap().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert!(!root.join(".sitrepd/current.json.lock").exists());
        drop(guard);
        write(root, &example(root))?;
        assert_eq!(handle_identity(&File::open(&path)?)?, identity);
        assert_eq!(fs::read_to_string(&path)?, "persistent");

        let target = root.join("other");
        fs::hard_link(&path, &target)?;
        assert!(remove(root, None, None).is_err());
        #[cfg(unix)]
        {
            fs::remove_file(&path)?;
            std::os::unix::fs::symlink(&target, &path)?;
            assert!(remove(root, None, None).is_err());
        }
        assert!(pointer(root)?.is_some());
        assert_eq!(fs::read_to_string(target)?, "persistent");
        Ok(())
    }

    #[test]
    fn active_and_abandoned_pid_locks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let one = example(root);
        write(root, &one)?;
        let lock = root.join(".sitrepd/current.json.lock");
        let mut child = Command::new("git")
            .current_dir(root)
            .args(["hash-object", "--stdin"])
            .stdin(process::Stdio::piped())
            .stdout(process::Stdio::null())
            .spawn()?;
        let pid = child.id();
        fs::write(&lock, pid.to_string())?;
        let active = Lock::load(&lock)?.unwrap();
        let alive = !active.stale();
        child.wait()?;
        assert!(alive);
        assert!(active.stale());
        write(root, &one)?;
        assert!(!lock.exists());
        fs::write(&lock, json!({"pid":pid}).to_string())?;
        assert!(remove(root, None, None)?);
        assert!(!lock.exists());
        Ok(())
    }

    #[test]
    fn private_git_rules_and_pointer_visibility() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        git(root, &["init", "-q"])?;
        let one = example(root);
        let exclude = root.join(".git/info/exclude");
        fs::create_dir_all(root.join(".git/info"))?;
        fs::write(&exclude, "# local\r\n*.tmp")?;
        fs::write(root.join(".gitignore"), "!/.sitrepd/\n")?;
        assert!(write(root, &one).is_err());
        let file = root.join(".sitrepd/current.json");
        assert!(!file.exists());
        assert!(!remove(root, None, None)?);
        assert!(!root.join(".sitrepd/current.json.guard").exists());
        fs::write(root.join(".gitignore"), "/.sitrepd/\n")?;
        write(root, &one)?;
        assert_eq!(
            fs::read_to_string(exclude)?,
            "# local\r\n*.tmp\r\n/.sitrepd/\r\n"
        );
        git(root, &["add", "-f", "--", ".sitrepd/current.json"])?;
        let original = fs::read(&file)?;
        assert!(pointer(root).is_err());
        assert!(write(root, &one).is_err());
        assert!(remove(root, None, None).is_err());
        assert_eq!(fs::read(file)?, original);
        Ok(())
    }

    #[test]
    fn tracked_preferences_or_locks_prevent_workspace_writes() -> Result<()> {
        for name in [
            ".sitrepd/config.json",
            ".sitrepd/current.json.lock",
            ".sitrepd/current.json.guard",
        ] {
            let dir = tempfile::tempdir()?;
            let root = dir.path();
            git(root, &["init", "-q"])?;
            fs::create_dir(root.join(".sitrepd"))?;
            let tracked = root.join(name);
            fs::write(&tracked, "tracked")?;
            git(root, &["add", "-f", "--", name])?;
            OpenOptions::new()
                .write(true)
                .open(&tracked)?
                .set_modified(SystemTime::now() - Duration::from_secs(30))?;
            assert!(write(root, &example(root)).is_err());
            assert_eq!(fs::read_to_string(tracked)?, "tracked");
            assert!(!root.join(".sitrepd/current.json").exists());
        }
        Ok(())
    }

    #[test]
    fn pointer_rejects_unknown_or_null_fields() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let one = example(root);
        write(root, &one)?;
        for (field, val) in [
            ("extra", json!(1)),
            ("subtopic", Value::Null),
            ("project", json!(" ")),
        ] {
            let mut value = json!(&one);
            value[field] = val;
            fs::write(root.join(".sitrepd/current.json"), value.to_string())?;
            assert!(remove(root, None, None).is_err());
        }
        Ok(())
    }

    #[test]
    fn write_sync_and_remove_each_recover_stale_or_legacy_locks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let data = example(root);
        let lock = root.join(".sitrepd/current.json.lock");
        fs::create_dir(root.join(".sitrepd"))?;
        let mut child = Command::new("git")
            .current_dir(root)
            .arg("--version")
            .stdout(process::Stdio::null())
            .spawn()?;
        let dead = child.id();
        child.wait()?;
        let now = SystemTime::now();
        let ms = now.duration_since(UNIX_EPOCH)?.as_millis();
        for (raw, expired) in [
            (json!({"pid":dead, "created_at":ms}).to_string(), false),
            (dead.to_string(), false),
            (
                json!({"pid":process::id(), "created_at":ms}).to_string(),
                true,
            ),
            ("{".into(), true),
        ] {
            let stale = || -> Result<()> {
                fs::write(&lock, &raw)?;
                if expired {
                    OpenOptions::new()
                        .write(true)
                        .open(&lock)?
                        .set_modified(now - Duration::from_secs(30))?;
                }
                Ok(())
            };
            stale()?;
            write(root, &data)?;
            assert_eq!(json!(pointer(root)?), json!(data));
            assert!(!lock.exists());
            stale()?;
            sync_subtopic(root, &data, "验收")?;
            assert_eq!(pointer(root)?.unwrap().subtopic.as_deref(), Some("验收"));
            assert!(!lock.exists());
            stale()?;
            assert!(remove(root, None, None)?);
            assert!(!lock.exists());
        }
        Ok(())
    }

    #[test]
    fn removal_preserves_live_and_incomplete_locks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let data = example(root);
        let lock = root.join(".sitrepd/current.json.lock");
        write(root, &data)?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
        let owner = json!({"pid":process::id(), "created_at":now}).to_string();
        for raw in [owner.as_str(), ""] {
            fs::write(&lock, raw)?;
            let err = remove(root, None, None).unwrap_err();
            assert_eq!(
                err.downcast_ref::<io::Error>().unwrap().kind(),
                io::ErrorKind::AlreadyExists
            );
            assert_eq!(fs::read_to_string(&lock)?, raw);
            assert_eq!(json!(pointer(root)?), json!(data));
            fs::remove_file(&lock)?;
        }
        Ok(())
    }

    #[test]
    fn release_tolerates_a_missing_lock_and_respects_a_new_nonce() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        write(root, &example(root))?;
        let lock = root.join(".sitrepd/current.json.lock");
        for replace in [false, true] {
            mutate(root, |_| {
                let mut owner: Value = serde_json::from_slice(&fs::read(&lock)?)?;
                assert_eq!(owner["pid"], process::id());
                assert!(safe_integer(&owner["created_at"]).is_some());
                assert!(!owner["nonce"].as_str().unwrap().is_empty());
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    assert_eq!(fs::metadata(&lock)?.mode() & 0o777, 0o600);
                }
                fs::remove_file(&lock)?;
                if replace {
                    owner["nonce"] = "successor".into();
                    fs::write(&lock, owner.to_string())?;
                }
                Ok(())
            })?;
            if replace {
                let successor: Value = serde_json::from_slice(&fs::read(&lock)?)?;
                assert_eq!(successor["nonce"], "successor");
            } else {
                assert!(!lock.exists());
            }
        }
        Ok(())
    }

    #[test]
    fn late_receipt_cannot_overwrite_rebound_removed_or_damaged_pointers() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let mut data = example(root);
        let file = root.join(".sitrepd/current.json");
        for changed in [
            Pointer {
                task_id: "other".into(),
                ..data.clone()
            },
            Pointer {
                port: 5181,
                ..data.clone()
            },
            Pointer {
                data_dir: root.join("other"),
                ..data.clone()
            },
        ] {
            write(root, &changed)?;
            sync_subtopic(root, &data, "验收")?;
            assert_eq!(json!(pointer(root)?), json!(changed));
        }
        assert!(remove(root, None, None)?);
        sync_subtopic(root, &data, "验收")?;
        assert!(pointer(root)?.is_none());
        fs::write(&file, "{bad")?;
        let err = sync_subtopic(root, &data, "验收").unwrap_err();
        assert!(err.to_string().contains("无效"));
        assert_eq!(fs::read_to_string(file)?, "{bad");
        write(root, &data)?;
        sync_subtopic(root, &data, "验收")?;
        data.subtopic = Some("验收".into());
        assert_eq!(json!(pointer(root)?), json!(data));
        Ok(())
    }
}
