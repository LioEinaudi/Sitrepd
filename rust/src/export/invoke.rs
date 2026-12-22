//! Run a prevalidated native visualization profile. The driver provides
//! fixed arguments. All request data travels over the child's stdin.
use super::ExportError::{self, *};
use crate::{
    adapter::visualize::{InvocationSpec, IsolationRequirements, VisualizerStatus},
    security::{privacy, terminal::control},
    workspace,
};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    time::Instant,
};

pub type Cancellation = tokio::sync::watch::Receiver<bool>;
pub type ProgressSink = tokio::sync::mpsc::Sender<&'static str>;

/// Trust a deployment-approved, tool-isolated profile, never a PATH name
/// alone. The pin identifies the audited native build, not a provider key.
pub(super) struct Program {
    pub path: PathBuf,
    pub status: VisualizerStatus,
    approval: Option<(&'static str, String)>,
}

impl Program {
    pub fn resolve(
        spec: &InvocationSpec,
        custom: Option<&Path>,
        data_dir: &Path,
    ) -> Result<Self, ExportError> {
        use VisualizerStatus::*;
        let filename = format!("{}{}", spec.program, std::env::consts::EXE_SUFFIX);
        let path = if let Some(path) = custom {
            validate_path(path, data_dir)?;
            if workspace::entry(path)
                .map_err(|_| IsolationUnsupported)?
                .is_some_and(|m| !m.is_file())
            {
                return Err(IsolationUnsupported);
            }
            path.to_owned()
        } else {
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join(&filename))
                .find(|path| {
                    validate_path(path, data_dir).is_ok()
                        && workspace::entry(path).is_ok_and(|m| m.is_some_and(|v| v.is_file()))
                })
                .unwrap_or_else(|| PathBuf::from(filename))
        };
        let mut approval = None;
        let status = match spec.isolation {
            IsolationRequirements::PreviewOnly(reason) => PreviewOnly(reason),
            IsolationRequirements::ApprovedNative(_) if !path.is_absolute() || !path.is_file() => {
                Unavailable("Native executable not found")
            }
            IsolationRequirements::ApprovedNative(key) => {
                let hash = NativeImage::open(&path)?.digest()?;
                if approved(key, &hash) {
                    approval = Some((key, hash));
                    Ready
                } else {
                    PreviewOnly("Requires an approved tool-isolated native build")
                }
            }
        };
        Ok(Self {
            path,
            status,
            approval,
        })
    }

    pub fn verify(&self, data_dir: &Path) -> Result<NativeImage, ExportError> {
        if matches!(self.status, VisualizerStatus::Unavailable(_)) {
            return Err(AgentUnavailable);
        }
        let (key, pin) = self.approval.as_ref().ok_or(IsolationUnsupported)?;
        validate_path(&self.path, data_dir)?;
        let image = NativeImage::open(&self.path)?;
        if !approved(key, pin) || image.digest()? != *pin {
            return Err(IsolationUnsupported);
        }
        Ok(image)
    }
}

fn approved(key: &str, digest: &str) -> bool {
    std::env::var(key).is_ok_and(|pin| pin.eq_ignore_ascii_case(digest))
}

fn validate_path(path: &Path, data_dir: &Path) -> Result<(), ExportError> {
    let value = path.to_str().ok_or(IsolationUnsupported)?;
    if privacy::restricted_resource(value) || value.chars().any(control) {
        return Err(PrivacyBlocked);
    }
    let stem = path
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    if !path.is_absolute()
        || path.starts_with(data_dir)
        || value.to_ascii_lowercase().contains("sitrepd.sqlite")
        || path.components().any(|part| {
            let name = part.as_os_str().to_string_lossy().to_ascii_lowercase();
            matches!(name.as_str(), ".." | ".sitrepd" | "outbox" | ".git")
        })
        || matches!(
            stem.as_str(),
            "cmd"
                | "powershell"
                | "pwsh"
                | "sh"
                | "bash"
                | "dash"
                | "zsh"
                | "cscript"
                | "wscript"
                | "env"
                | "node"
                | "python"
                | "python3"
                | "ruby"
                | "perl"
        )
        || matches!(ext.as_str(), "cmd" | "bat" | "ps1" | "sh")
        || (cfg!(windows)
            && (ext != "exe" || value.starts_with(['\\', '/']) || value[2..].contains(':')))
    {
        return Err(IsolationUnsupported);
    }
    for part in path.ancestors().skip(1) {
        if workspace::directory_component(part, path).is_err()
            || crate::config::same_dir(part, data_dir)
        {
            return Err(IsolationUnsupported);
        }
    }
    Ok(())
}

pub(super) struct NativeImage {
    path: PathBuf,
    handle: fs::File,
    #[cfg(windows)]
    _directories: Vec<fs::File>,
}

impl NativeImage {
    fn open(path: &Path) -> Result<Self, ExportError> {
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
        }
        #[cfg(windows)]
        let directories = {
            use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
            use windows_sys::Win32::Storage::FileSystem::*;
            opts.share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
            let mut parents = Vec::new();
            for dir in path
                .ancestors()
                .skip(1)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
            {
                let handle = fs::OpenOptions::new()
                    .access_mode(FILE_READ_ATTRIBUTES)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                    .open(dir)
                    .map_err(|_| IsolationUnsupported)?;
                let meta = handle.metadata().map_err(|_| IsolationUnsupported)?;
                if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    return Err(IsolationUnsupported);
                }
                parents.push(handle);
            }
            parents
        };
        let handle = opts.open(path).map_err(|err| match err.kind() {
            std::io::ErrorKind::NotFound => AgentUnavailable,
            _ => IsolationUnsupported,
        })?;
        let image = Self {
            path: path.to_owned(),
            handle,
            #[cfg(windows)]
            _directories: directories,
        };
        image.check_identity()?;
        Ok(image)
    }

    fn check_identity(&self) -> Result<(), ExportError> {
        let path = &self.path;
        let metadata = workspace::entry(path)
            .map_err(|_| IsolationUnsupported)?
            .ok_or(AgentUnavailable)?;
        let opened = workspace::handle_identity(&self.handle).map_err(|_| IsolationUnsupported)?;
        if !metadata.is_file()
            || opened.2 != 1
            || workspace::file_identity(path, &metadata).map_err(|_| IsolationUnsupported)?
                != opened
        {
            return Err(IsolationUnsupported);
        }
        Ok(())
    }

    fn digest(&self) -> Result<String, ExportError> {
        use std::io::{Read, Seek};
        let mut file = &self.handle;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let metadata = file.metadata().map_err(|_| AgentUnavailable)?;
            if metadata.permissions().mode() & 0o111 == 0 {
                return Err(IsolationUnsupported);
            }
        }
        let mut magic = [0; 4];
        file.read_exact(&mut magic)
            .map_err(|_| IsolationUnsupported)?;
        let native = if cfg!(windows) {
            magic.starts_with(b"MZ")
        } else if cfg!(target_os = "macos") {
            matches!(
                u32::from_be_bytes(magic),
                0xcffaedfe | 0xfeedfacf | 0xcafebabe | 0xcafebabf
            )
        } else {
            magic == *b"\x7fELF"
        };
        if !native {
            return Err(IsolationUnsupported);
        }
        file.rewind().map_err(|_| AgentUnavailable)?;
        let mut hash = Sha256::new();
        std::io::copy(&mut file, &mut hash).map_err(|_| AgentUnavailable)?;
        Ok(format!("{:x}", hash.finalize()))
    }
}

fn private_dir(forbidden: &[PathBuf]) -> anyhow::Result<tempfile::TempDir> {
    // TMPDIR, TEMP etc. are inherited by Sitrepd and may point into a
    // project. Check the actual root *before* creating anything in it.
    let base = fs::canonicalize(std::env::temp_dir())?;
    for path in forbidden {
        anyhow::ensure!(!base.starts_with(fs::canonicalize(path)?));
    }
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let dir = builder.prefix("sitrepd-view-").tempdir_in(base)?;
    #[cfg(windows)]
    crate::security::windows::directory(dir.path(), true)?;
    crate::security::auth::verify_dir(dir.path())?;
    anyhow::ensure!(fs::read_dir(dir.path())?.next().is_none());
    Ok(dir)
}

fn isolated_command(
    image: &NativeImage,
    args: &[OsString],
    cwd: &Path,
) -> Result<Command, ExportError> {
    let program = &image.path;
    if !program.is_absolute() {
        return Err(IsolationUnsupported);
    }
    #[cfg(target_os = "linux")]
    let mut command = {
        use std::os::{fd::AsRawFd, unix::process::CommandExt};
        let mut cmd = Command::new(format!("/proc/self/fd/{}", image.handle.as_raw_fd()));
        cmd.as_std_mut().arg0(program);
        cmd
    };
    #[cfg(not(target_os = "linux"))]
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .env("HOME", cwd)
        .env("TMPDIR", cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    windows::configure(&mut command, cwd)?;
    Ok(command)
}

async fn bounded(reader: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>, ExportError> {
    let mut data = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|_| ExitFailed)?;
    if data.len() > limit {
        return Err(OutputLimit);
    }
    Ok(data)
}

async fn exchange(child: &mut Child, request: &str) -> Result<Vec<u8>, ExportError> {
    let mut input = child.stdin.take().ok_or(SpawnFailed)?;
    let output = child.stdout.take().ok_or(SpawnFailed)?;
    let diagnostic = child.stderr.take().ok_or(SpawnFailed)?;
    // Drain both pipes even on a broken stdin so an overflowing agent
    // cannot mask the cap by closing its input first.
    let (written, bytes, _) = tokio::try_join!(
        async move { Ok(input.write_all(request.as_bytes()).await) },
        bounded(output, 1024 * 1024),
        bounded(diagnostic, 64 * 1024),
    )?;
    written.map_err(|_| ExitFailed)?;
    if !child.wait().await.map_err(|_| ExitFailed)?.success() {
        return Err(ExitFailed);
    }
    Ok(bytes)
}

pub(super) async fn execute(
    program: &NativeImage,
    args: &[OsString],
    stdin: &str,
    timeout: Duration,
    mut cancel: Cancellation,
    progress: ProgressSink,
    forbidden: &[PathBuf],
) -> Result<Vec<u8>, ExportError> {
    if *cancel.borrow() || cancel.has_changed().is_err() {
        return Err(Cancelled);
    }
    let deadline = Instant::now() + timeout;
    let dir = private_dir(forbidden).map_err(|_| IsolationUnsupported)?;
    let mut command = isolated_command(program, args, dir.path())?;
    program.check_identity()?;
    let mut child = command.spawn().map_err(|_| SpawnFailed)?;
    let tree = match supervise(&child) {
        Ok(tree) => tree,
        Err(e) => {
            let _ = child.kill().await;
            return Err(e);
        }
    };
    let _ = progress.try_send("running");
    let result = tokio::select! {
        biased;
        _ = cancel.wait_for(|v| *v) => Err(Cancelled),
        _ = tokio::time::sleep_until(deadline) => Err(Timeout),
        result = exchange(&mut child, stdin) => result,
    };
    // Also terminate descendants when a successful child has already
    // exited. Dropping the execution future runs this same guard.
    drop(tree);
    if child.id().is_some() {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    result
}

#[cfg(unix)]
struct Group(nix::unistd::Pid);

#[cfg(unix)]
impl Drop for Group {
    fn drop(&mut self) {
        use nix::sys::signal::{Signal, killpg};
        let _ = killpg(self.0, Signal::SIGKILL);
    }
}

#[cfg(unix)]
fn supervise(child: &Child) -> Result<Group, ExportError> {
    let pid = child.id().ok_or(IsolationUnsupported)?;
    Ok(Group(nix::unistd::Pid::from_raw(pid as i32)))
}

#[cfg(windows)]
use windows::supervise;

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{
        os::windows::{
            ffi::OsStringExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        ptr,
    };
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        System::{
            Diagnostics::ToolHelp::*, JobObjects::*, SystemInformation::GetSystemWindowsDirectoryW,
            Threading::*,
        },
    };

    pub(super) fn configure(command: &mut Command, cwd: &Path) -> Result<(), ExportError> {
        let mut root = [0u16; 260];
        // SAFETY: the buffer is writable for the stated number of UTF-16 units.
        let n =
            unsafe { GetSystemWindowsDirectoryW(root.as_mut_ptr(), root.len() as u32) } as usize;
        if n == 0 || n >= root.len() {
            return Err(IsolationUnsupported);
        }
        crate::daemon::detach_pipes();
        command
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
            .env("SystemRoot", OsString::from_wide(&root[..n]));
        for key in ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"] {
            command.env(key, cwd);
        }
        Ok(())
    }

    pub(super) fn supervise(child: &Child) -> Result<OwnedHandle, ExportError> {
        let process = child.raw_handle().ok_or(IsolationUnsupported)?;
        let pid = child.id().ok_or(IsolationUnsupported)?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: create an unnamed, non-inheritable job. The new handle
        // has a single owner. The child and initialized limit structure
        // live through the assignment and the main thread remains suspended.
        unsafe {
            let handle = CreateJobObjectW(ptr::null(), ptr::null());
            if handle.is_null() {
                return Err(IsolationUnsupported);
            }
            let job = OwnedHandle::from_raw_handle(handle);
            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                ptr::from_ref(&info).cast(),
                size_of_val(&info) as u32,
            ) == 0
                || AssignProcessToJobObject(handle, process) == 0
            {
                return Err(IsolationUnsupported);
            }
            resume_primary(pid)?;
            Ok(job)
        }
    }

    // Tokio exposes only the process handle. Look up its suspended
    // primary thread, verifying ownership again after opening the handle.
    fn resume_primary(pid: u32) -> Result<(), ExportError> {
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        // SAFETY: valid snapshot and thread handles each transfer into
        // OwnedHandle once. The entry is sized and live for each OS call.
        unsafe {
            let raw = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if raw == INVALID_HANDLE_VALUE {
                return Err(IsolationUnsupported);
            }
            let snapshot = OwnedHandle::from_raw_handle(raw);
            let mut ok = Thread32First(snapshot.as_raw_handle(), &mut entry);
            while ok != 0 {
                if entry.th32OwnerProcessID == pid {
                    let raw = OpenThread(
                        THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                        0,
                        entry.th32ThreadID,
                    );
                    if raw.is_null() {
                        return Err(IsolationUnsupported);
                    }
                    let thread = OwnedHandle::from_raw_handle(raw);
                    if GetProcessIdOfThread(thread.as_raw_handle()) == pid
                        && ResumeThread(thread.as_raw_handle()) == 1
                    {
                        return Ok(());
                    }
                    return Err(IsolationUnsupported);
                }
                ok = Thread32Next(snapshot.as_raw_handle(), &mut entry);
            }
        }
        Err(IsolationUnsupported)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::{mpsc, watch};

    #[test]
    fn temporary_root_must_be_outside_project() {
        assert!(private_dir(&[std::env::temp_dir()]).is_err());
        let sandbox = tempfile::tempdir().unwrap();
        let dir = private_dir(&[sandbox.path().to_owned()]).unwrap();
        assert!(!dir.path().starts_with(sandbox.path()));
        crate::security::auth::verify_dir(dir.path()).unwrap();
        assert!(fs::read_dir(dir.path()).unwrap().next().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn native_symlink_is_an_isolation_error() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("planner");
        assert!(matches!(NativeImage::open(&link), Err(AgentUnavailable)));
        std::os::unix::fs::symlink(std::env::current_exe().unwrap(), &link).unwrap();
        assert!(matches!(
            NativeImage::open(&link),
            Err(IsolationUnsupported)
        ));
    }

    #[tokio::test]
    async fn pipe_limit_includes_the_last_byte() {
        let data = vec![1; 65537];
        assert_eq!(bounded(&data[..65536], 65536).await.unwrap().len(), 65536);
        assert!(matches!(bounded(&data[..], 65536).await, Err(OutputLimit)));
    }

    // Re-enter this one test with the native test binary as the child,
    // avoiding both a shell and a dependency on an installed agent.
    #[tokio::test]
    async fn isolated_environment_and_live_cancellation() {
        const MARKER: &str = "--skip=sitrepd-child-mode";
        if std::env::args().any(|arg| arg == MARKER) {
            let cwd = std::env::current_dir().unwrap().canonicalize().unwrap();
            assert!(fs::read_dir(&cwd).unwrap().next().is_none());
            for key in ["HOME", "TMPDIR"] {
                let path = std::env::var_os(key).unwrap();
                assert_eq!(fs::canonicalize(path).unwrap(), cwd);
            }
            for key in [
                "PATH",
                "SITREPD_TASK",
                "SITREPD_DATA_DIR",
                "CARGO_MANIFEST_DIR",
            ] {
                assert!(std::env::var_os(key).is_none());
            }
            let request = std::io::read_to_string(std::io::stdin()).unwrap();
            if request == "wait" {
                std::thread::sleep(Duration::from_secs(60));
            }
            assert_eq!(request, "request");
            println!("isolated-child-reply");
            return;
        }

        let native = NativeImage::open(&std::env::current_exe().unwrap()).unwrap();
        let args = [
            "--exact",
            "export::invoke::tests::isolated_environment_and_live_cancellation",
            MARKER,
            "--nocapture",
        ]
        .map(OsString::from);
        let deadline = Duration::from_secs(10);
        let (cancel, token) = watch::channel(false);
        let (progress, mut events) = mpsc::channel(1);
        let bytes = execute(
            &native,
            &args,
            "request",
            deadline,
            token.clone(),
            progress.clone(),
            &[],
        )
        .await
        .unwrap();
        assert!(
            String::from_utf8(bytes)
                .unwrap()
                .contains("isolated-child-reply")
        );
        assert_eq!(events.try_recv().unwrap(), "running");
        let running = execute(&native, &args, "wait", deadline, token, progress, &[]);
        let (result, ()) = tokio::join!(running, async {
            assert_eq!(events.recv().await, Some("running"));
            cancel.send(true).unwrap();
        });
        assert!(matches!(result, Err(Cancelled)));
    }
}
