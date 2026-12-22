//! Capture a destination before starting any work that might take time.
//! Never read the previous payload or create a staging file during preview.
use super::ExportError::{self, InvalidOutput, OutputConflict, PrivacyBlocked, WriteFailed};
use crate::{
    config,
    security::{config_guard, privacy},
    workspace,
};
use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    path::{Component, Path, PathBuf},
    time::SystemTime,
};

pub struct OutputOptions {
    pub path: PathBuf,
    pub force: bool,
}

#[cfg(windows)]
mod platform {
    use super::*;
    use crate::security::windows;
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::*;

    pub(super) fn open(path: &Path, directory: bool) -> io::Result<File> {
        let mut opts = OpenOptions::new();
        opts.access_mode(FILE_READ_ATTRIBUTES | if directory { FILE_LIST_DIRECTORY } else { 0 })
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        if directory {
            opts.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
        }
        let file = opts.open(path)?;
        use std::os::windows::fs::MetadataExt;
        if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(file)
    }

    pub(super) struct Stage {
        pub file: File,
        published: bool,
    }

    impl Stage {
        pub fn new(destination: &Destination) -> Result<Self> {
            let path = destination
                .path
                .with_file_name(format!(".{}.tmp", uuid::Uuid::new_v4()));
            // Deny sharing from creation until the DACL is protected and
            // the content has been synced and published through this handle.
            let file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | WRITE_DAC | DELETE)
                .share_mode(0)
                .open(path)
                .map_err(|_| WriteFailed)?;
            let stage = Self {
                file,
                published: false,
            };
            windows::verify(&stage.file, true)
                .and_then(|_| windows::verify(&stage.file, false))
                .map_err(|_| WriteFailed)?;
            Ok(stage)
        }

        pub fn rename(mut self, path: &Path, replace: bool) -> io::Result<()> {
            let name = path.as_os_str().encode_wide().collect::<Vec<_>>();
            let len = name.len() * size_of::<u16>();
            let size = size_of::<FILE_RENAME_INFO>() + len;
            let mut buffer = vec![0usize; size.div_ceil(size_of::<usize>())];
            let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFO>();
            // SAFETY: the aligned, zeroed buffer has room for the entire
            // header, UTF-16 path and NUL. The exclusive handle is live.
            let ok = unsafe {
                (*info).Anonymous.ReplaceIfExists = replace;
                (*info).FileNameLength = len as u32;
                let start = std::ptr::addr_of_mut!((*info).FileName).cast::<u16>();
                std::ptr::copy_nonoverlapping(name.as_ptr(), start, name.len());
                SetFileInformationByHandle(
                    self.file.as_raw_handle(),
                    FileRenameInfo,
                    info.cast(),
                    size as u32,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            self.published = true;
            Ok(())
        }
    }

    impl Drop for Stage {
        fn drop(&mut self) {
            if !self.published {
                let delete = FILE_DISPOSITION_INFO { DeleteFile: true };
                // SAFETY: the handle owns the unpublished file and has DELETE access.
                unsafe {
                    SetFileInformationByHandle(
                        self.file.as_raw_handle(),
                        FileDispositionInfo,
                        (&raw const delete).cast(),
                        size_of::<FILE_DISPOSITION_INFO>() as u32,
                    );
                }
            }
        }
    }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use nix::libc;
    use std::{
        ffi::CString,
        os::unix::{
            ffi::OsStrExt,
            fs::OpenOptionsExt,
            io::{AsRawFd, FromRawFd},
        },
    };

    pub(super) fn open(path: &Path, directory: bool) -> io::Result<File> {
        OpenOptions::new()
            .read(true)
            .custom_flags(
                libc::O_NOFOLLOW | libc::O_NONBLOCK | if directory { libc::O_DIRECTORY } else { 0 },
            )
            .open(path)
    }

    pub(super) struct Stage {
        pub file: File,
        dir: File,
        name: CString,
        published: bool,
    }

    impl Stage {
        pub fn new(destination: &Destination) -> Result<Self> {
            let dir = destination.parent.try_clone().map_err(|_| WriteFailed)?;
            let name = CString::new(format!(".{}.tmp", uuid::Uuid::new_v4())).unwrap();
            let flags =
                libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW;
            // SAFETY: the path is a single NUL-terminated component. The
            // directory descriptor is pinned across stage, rename and cleanup.
            let fd = unsafe {
                libc::openat(dir.as_raw_fd(), name.as_ptr(), flags, 0o600 as libc::c_uint)
            };
            if fd < 0 {
                return Err(WriteFailed);
            }
            // SAFETY: openat returned a new, valid descriptor.
            let file = unsafe { File::from_raw_fd(fd) };
            Ok(Self {
                file,
                dir,
                name,
                published: false,
            })
        }

        fn still_owned(&self) -> bool {
            let mut opened = std::mem::MaybeUninit::<libc::stat>::uninit();
            let mut named = std::mem::MaybeUninit::<libc::stat>::uninit();
            // SAFETY: the metadata outputs are only read after both calls succeed.
            unsafe {
                if libc::fstat(self.file.as_raw_fd(), opened.as_mut_ptr()) != 0
                    || libc::fstatat(
                        self.dir.as_raw_fd(),
                        self.name.as_ptr(),
                        named.as_mut_ptr(),
                        libc::AT_SYMLINK_NOFOLLOW,
                    ) != 0
                {
                    return false;
                }
                let (a, b) = (opened.assume_init(), named.assume_init());
                (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino)
            }
        }

        pub fn rename(mut self, path: &Path, replace: bool) -> io::Result<()> {
            if !self.still_owned() {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
            let dst = CString::new(path.file_name().unwrap().as_bytes())?;
            let fd = self.dir.as_raw_fd();
            let src = self.name.as_ptr();
            // SAFETY: both leaf names are NUL-terminated and the same pinned
            // directory is used for both sides of the atomic operation.
            let status = unsafe {
                if replace {
                    libc::renameat(fd, src, fd, dst.as_ptr())
                } else {
                    #[cfg(target_os = "linux")]
                    {
                        libc::renameat2(fd, src, fd, dst.as_ptr(), libc::RENAME_NOREPLACE)
                    }
                    #[cfg(target_os = "macos")]
                    {
                        libc::renameatx_np(fd, src, fd, dst.as_ptr(), libc::RENAME_EXCL)
                    }
                    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
                    {
                        return Err(io::ErrorKind::Unsupported.into());
                    }
                }
            };
            if status != 0 {
                return Err(io::Error::last_os_error());
            }
            self.published = true;
            Ok(())
        }
    }

    impl Drop for Stage {
        fn drop(&mut self) {
            if !self.published && self.still_owned() {
                // SAFETY: the pinned directory and NUL-terminated name are live.
                unsafe {
                    libc::unlinkat(self.dir.as_raw_fd(), self.name.as_ptr(), 0);
                }
            }
        }
    }
}

type Result<T> = std::result::Result<T, ExportError>;

fn validate_component(name: &str) -> Result<()> {
    if privacy::restricted_resource(name) {
        return Err(PrivacyBlocked);
    }
    let lower = name.to_lowercase();
    let stem = lower.split('.').next().unwrap().trim_end();
    if name.ends_with(['.', ' '])
        || name.contains([':', '\\', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(crate::security::terminal::control)
        || matches!(
            stem,
            "con" | "prn" | "aux" | "nul" | "clock$" | "conin$" | "conout$"
        )
        || ["com", "lpt"].iter().any(|prefix| {
            stem.strip_prefix(prefix)
                .is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n))
        })
        || matches!(
            lower.as_str(),
            ".git"
                | ".sitrepd"
                | ".agents"
                | ".claude"
                | ".codex"
                | ".gemini"
                | ".mcp.json"
                | "agents.md"
                | "agents.override.md"
                | "claude.md"
                | "claude.local.md"
                | "gemini.md"
                | "skill.md"
                | ".ssh"
                | ".aws"
                | ".gnupg"
                | "outbox"
        )
        || [".env", "credentials", "id_rsa", "sitrepd.sqlite"]
            .iter()
            .any(|p| lower.starts_with(p))
        || [".pem", ".key", ".token"]
            .iter()
            .any(|p| lower.ends_with(p))
    {
        return Err(InvalidOutput);
    }
    Ok(())
}

fn validate_path(path: &Path) -> Result<()> {
    // A destination leaf can be an 8.3 alias of a managed file. Parent
    // aliases (common in TEMP) are expanded and checked again below.
    if cfg!(windows)
        && path.file_name().is_some_and(|name| {
            name.as_encoded_bytes()
                .windows(2)
                .any(|p| p[0] == b'~' && p[1].is_ascii_digit())
        })
    {
        return Err(InvalidOutput);
    }
    for part in path.components() {
        match part {
            Component::Normal(name) => validate_component(name.to_str().ok_or(InvalidOutput)?)?,
            Component::ParentDir => return Err(InvalidOutput),
            Component::Prefix(prefix)
                if !matches!(prefix.kind(), std::path::Prefix::Disk(_)) || !path.is_absolute() =>
            {
                return Err(InvalidOutput);
            }
            _ => (),
        }
    }
    Ok(())
}

fn identity(file: &File) -> Result<(u64, u64, u64)> {
    workspace::handle_identity(file).map_err(|_| InvalidOutput)
}

fn outside_data_dir(dir: &Path, data_dir: &Path) -> Result<()> {
    let protected = data_dir.to_string_lossy().to_lowercase();
    for ancestor in dir.ancestors() {
        let candidate = ancestor.to_string_lossy().to_lowercase();
        if candidate == protected
            || candidate
                .replace('\\', "/")
                .ends_with("/.local/share/sitrepd")
        {
            return Err(InvalidOutput);
        }
    }
    Ok(())
}

// Keep the original file open to prevent inode reuse after an intervening unlink.
struct Target {
    file: File,
    len: u64,
    modified: SystemTime,
}

impl Target {
    fn inspect(path: &Path) -> Result<Option<Self>> {
        let Some(meta) = workspace::entry(path).map_err(|_| InvalidOutput)? else {
            return Ok(None);
        };
        if !meta.is_file() {
            return Err(InvalidOutput);
        }
        let file = platform::open(path, false).map_err(|_| InvalidOutput)?;
        let meta = file.metadata().map_err(|_| InvalidOutput)?;
        if !meta.is_file() || identity(&file)?.2 != 1 {
            return Err(InvalidOutput);
        }
        Ok(Some(Self {
            file,
            len: meta.len(),
            modified: meta.modified().map_err(|_| InvalidOutput)?,
        }))
    }
}

pub(super) struct Destination {
    path: PathBuf,
    parent: File,
    expected: Option<Target>,
}

impl Destination {
    pub fn check(options: &OutputOptions, extension: &str, data_dir: &Path) -> Result<Self> {
        validate_path(&options.path)?;
        if !matches!(extension, "json" | "md" | "html")
            || options.path.extension().and_then(|e| e.to_str()) != Some(extension)
            || options
                .path
                .to_str()
                .is_none_or(|s| s.ends_with(['/', '\\', '.']))
        {
            return Err(InvalidOutput);
        }
        let path = config::absolute(&options.path).map_err(|_| InvalidOutput)?;
        validate_path(&path)?;
        let dir = path.parent().ok_or(InvalidOutput)?;
        outside_data_dir(dir, data_dir)?;
        config_guard::directories(dir).map_err(|_| InvalidOutput)?;
        let canonical = dir.canonicalize().map_err(|_| InvalidOutput)?;
        for part in canonical.components() {
            if let Component::Normal(name) = part {
                validate_component(name.to_str().ok_or(InvalidOutput)?)?;
            }
        }
        let protected = data_dir.canonicalize().map_err(|_| InvalidOutput)?;
        outside_data_dir(&canonical, &protected)?;
        let parent = platform::open(dir, true).map_err(|_| InvalidOutput)?;
        if !parent.metadata().map_err(|_| InvalidOutput)?.is_dir() {
            return Err(InvalidOutput);
        }
        let expected = Target::inspect(&path)?;
        if expected.is_some() && !options.force {
            return Err(OutputConflict);
        }
        Ok(Self {
            path,
            parent,
            expected,
        })
    }

    fn unchanged(&self) -> Result<()> {
        let dir = self.path.parent().unwrap();
        config_guard::directories(dir).map_err(|_| OutputConflict)?;
        let current = platform::open(dir, true).map_err(|_| OutputConflict)?;
        let (dev, ino, _) = identity(&current)?;
        let (volume, index, _) = identity(&self.parent)?;
        if (dev, ino) != (volume, index) {
            return Err(OutputConflict);
        }
        match (
            &self.expected,
            Target::inspect(&self.path).map_err(|_| OutputConflict)?,
        ) {
            (None, None) => Ok(()),
            (Some(old), Some(new))
                if old.len == new.len
                    && old.modified == new.modified
                    && identity(&old.file)? == identity(&new.file)? =>
            {
                Ok(())
            }
            _ => Err(OutputConflict),
        }
    }

    pub async fn verify_and_publish(
        self,
        bytes: &[u8],
        verify: impl Future<Output = Result<()>>,
        mut cancel: super::Cancellation,
    ) -> Result<()> {
        // Verification only reads service and policy state. Dropping it is safe.
        tokio::select! {
            _ = cancel.wait_for(|v| *v) => return Err(ExportError::Cancelled),
            result = verify => result?,
        }
        let check = || {
            if *cancel.borrow() || cancel.has_changed().is_err() {
                return Err(ExportError::Cancelled);
            }
            Ok(())
        };
        check()?;
        self.publish(bytes, check)
    }

    fn publish(self, bytes: &[u8], before_commit: impl FnOnce() -> Result<()>) -> Result<()> {
        self.unchanged()?;
        let mut stage = platform::Stage::new(&self)?;
        stage.file.write_all(bytes).map_err(|_| WriteFailed)?;
        stage
            .file
            .flush()
            .and_then(|_| stage.file.sync_all())
            .map_err(|_| WriteFailed)?;
        if identity(&stage.file)?.2 != 1 {
            return Err(OutputConflict);
        }
        self.unchanged()?;
        let replace = self.expected.is_some();
        drop(self.expected);
        before_commit()?;
        stage
            .rename(&self.path, replace)
            .map_err(|e| match e.kind() {
                io::ErrorKind::AlreadyExists => OutputConflict,
                _ => WriteFailed,
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn check(path: &Path, force: bool, data: &Path) -> Result<Destination> {
        Destination::check(
            &OutputOptions {
                path: path.to_owned(),
                force,
            },
            "md",
            data,
        )
    }

    #[tokio::test]
    async fn cancellation_during_verification_or_before_rename_leaves_no_artifacts()
    -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let data = tempfile::tempdir()?;
        let path = root.path().join("report.md");
        // Neither cancellation nor sender loss may wait for verification.
        for disconnect in [false, true] {
            let (tx, rx) = tokio::sync::watch::channel(false);
            let destination = check(&path, false, data.path())?;
            let verify = async move {
                if disconnect {
                    drop(tx);
                } else {
                    tx.send(true).unwrap();
                }
                std::future::pending().await
            };
            let write = destination.verify_and_publish(b"new", verify, rx);
            let result = tokio::time::timeout(std::time::Duration::from_secs(1), write).await?;
            assert!(matches!(result, Err(ExportError::Cancelled)));
            assert_eq!(fs::read_dir(root.path())?.count(), 0);
        }

        // Even if verification wins the select, cancellation before commit wins.
        let (tx, rx) = tokio::sync::watch::channel(false);
        let destination = check(&path, false, data.path())?;
        let verify = async {
            tx.send(true).unwrap();
            Ok(())
        };
        let result = destination.verify_and_publish(b"new", verify, rx).await;
        assert!(matches!(result, Err(ExportError::Cancelled)));
        assert_eq!(fs::read_dir(root.path())?.count(), 0);

        fs::write(&path, b"old")?;
        let replace = check(&path, true, data.path())?;
        assert!(matches!(
            replace.publish(b"new", || Err(ExportError::Cancelled)),
            Err(ExportError::Cancelled)
        ));
        assert_eq!(fs::read(&path)?, b"old");
        assert_eq!(fs::read_dir(root.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn preview_never_stages_and_publication_is_private() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let data = tempfile::tempdir()?;
        let file = root.path().join("报告.md");
        let plan = check(&file, false, data.path())?;
        assert_eq!(fs::read_dir(root.path())?.count(), 0);
        plan.publish(b"first", || Ok(()))?;
        assert!(matches!(
            check(&file, false, data.path()),
            Err(OutputConflict)
        ));
        check(&file, true, data.path())?.publish(b"second", || Ok(()))?;
        assert_eq!(fs::read(&file)?, b"second");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&file)?.permissions().mode() & 0o777, 0o600);
        }
        #[cfg(windows)]
        crate::security::windows::verify(&File::open(&file)?, false)?;
        assert_eq!(fs::read_dir(root.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn replacement_race_refuses_even_same_contents() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let data = tempfile::tempdir()?;
        let file = root.path().join("report.md");
        let plan = check(&file, true, data.path())?;
        fs::write(&file, "other")?;
        assert!(matches!(
            plan.publish(b"first", || Ok(())),
            Err(OutputConflict)
        ));
        let plan = check(&file, true, data.path())?;
        fs::rename(&file, root.path().join("previous.md"))?;
        fs::write(&file, "other")?;
        assert!(matches!(
            plan.publish(b"second", || Ok(())),
            Err(OutputConflict)
        ));
        assert_eq!(fs::read(&file)?, b"other");
        assert_eq!(fs::read_dir(root.path())?.count(), 2);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn swapped_stage_is_neither_published_nor_removed() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let data = tempfile::tempdir()?;
        let file = root.path().join("report.md");
        let destination = check(&file, false, data.path())?;
        let stage = platform::Stage::new(&destination)?;
        let name = fs::read_dir(root.path())?.next().unwrap()?.path();
        fs::remove_file(&name)?;
        fs::write(&name, "other")?;
        assert!(stage.rename(&file, false).is_err());
        assert!(!file.exists());
        assert_eq!(fs::read(&name)?, b"other");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn renamed_parent_cannot_redirect_publication() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let data = tempfile::tempdir()?;
        let dir = root.path().join("dest");
        fs::create_dir(&dir)?;
        let plan = check(&dir.join("view.md"), false, data.path())?;
        fs::rename(&dir, root.path().join("moved"))?;
        fs::create_dir(&dir)?;
        assert!(matches!(
            plan.publish(b"view", || Ok(())),
            Err(OutputConflict)
        ));
        assert_eq!(fs::read_dir(&dir)?.count(), 0);
        Ok(())
    }

    #[test]
    fn protected_names_and_aliases_are_rejected_before_opening() {
        #[cfg(windows)]
        {
            assert!(validate_path(Path::new(r"RUNNER~1\Temp\report.md")).is_ok());
            assert!(validate_path(Path::new(r"Temp\CLAUDE~1.md")).is_err());
        }
        for name in [
            "NUL.md",
            "com1.md",
            "lpt².md",
            "x:y.md",
            "abc. ",
            ".GiT",
            "AgEnts.Md",
            ".claude",
            "SKILL.md",
            ".mcp.json",
            "session-links.sqlite-wal.md",
            "admin.TOKEN.md",
            "read.token.md",
            ".sitrepd",
            "outbox",
            ".ssh",
            "safe\u{202e}.md",
        ] {
            assert!(validate_component(name).is_err(), "{name}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_short_parent_paths_still_check_the_long_directory_name() -> anyhow::Result<()> {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
        let root = tempfile::tempdir()?;
        let data = tempfile::tempdir()?;
        for (name, allowed) in [("ordinary user directory", true), (".sitrepd", false)] {
            let dir = root.path().join(name);
            fs::create_dir(&dir)?;
            let input: Vec<_> = dir.as_os_str().encode_wide().chain([0]).collect();
            let mut buf = [0u16; 1024];
            // SAFETY: input is NUL-terminated, output is writable for the supplied count.
            let n = unsafe { GetShortPathNameW(input.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) }
                as usize;
            // Volumes without a short alias can return the original long name.
            assert!(n > 0 && n < buf.len());
            let alias = PathBuf::from(std::ffi::OsString::from_wide(&buf[..n]));
            let plan = check(&alias.join("file.md"), false, data.path());
            if allowed {
                plan?.publish(b"saved", || Ok(()))?;
                assert_eq!(fs::read(dir.join("file.md"))?, b"saved");
            } else {
                assert!(plan.is_err());
            }
        }
        Ok(())
    }
}
