//! Local authority is split by operation. Only the server loads all scopes.
use crate::{protocol::AppError, workspace};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use subtle::ConstantTimeEq;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    Read,
    Report,
    Admin,
    Session,
}

#[cfg(windows)]
const MAIN_FILES: [&str; 4] = [
    "sitrepd.sqlite",
    "sitrepd.sqlite-wal",
    "sitrepd.sqlite-shm",
    "sitrepd.sqlite-journal",
];
pub const SESSION_FILES: [&str; 4] = [
    "session-links.sqlite",
    "session-links.sqlite-wal",
    "session-links.sqlite-shm",
    "session-links.sqlite-journal",
];
const SCOPES: [Scope; 4] = [Scope::Read, Scope::Report, Scope::Admin, Scope::Session];
impl Scope {
    pub fn name(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Report => "report",
            Self::Admin => "admin",
            Self::Session => "session",
        }
    }
    pub fn parse(name: &str) -> Option<Self> {
        SCOPES.into_iter().find(|s| s.name() == name)
    }
    pub fn load(self, dir: &Path) -> Result<String> {
        credential(dir, self.name())?.context("missing local credential")
    }
}

#[cfg(unix)]
fn permissions(meta: &fs::Metadata, mode: u32) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    ensure!(
        meta.uid() == nix::unistd::geteuid().as_raw() && meta.mode() & 0o7777 == mode,
        "private owner and permissions required"
    );
    Ok(())
}

pub fn verify_dir(dir: &Path) -> Result<()> {
    let meta = workspace::entry(dir)?.context("missing data directory")?;
    ensure!(meta.is_dir());
    #[cfg(unix)]
    permissions(&meta, 0o700)?;
    #[cfg(windows)]
    super::windows::directory(dir, false)?;
    Ok(())
}

pub fn prepare_dir(dir: &Path) -> Result<()> {
    super::config_guard::directories(dir)?;
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(dir)?;
    #[cfg(windows)]
    if verify_dir(dir).is_err() {
        // Another launcher can secure the directory and create startup.guard
        // while we scan it. Only a verified private ACL permits that handoff.
        initialize_dir(dir).or_else(|_| verify_dir(dir))?;
    }
    verify_dir(dir)?;
    // A restored Windows file may carry explicit access rules even inside
    // a private directory. Validate each handle without reading log or DB
    // contents or changing a pre-existing file's explicit permissions.
    #[cfg(windows)]
    for name in MAIN_FILES
        .into_iter()
        .chain(SESSION_FILES)
        .chain(["daemon.log", "session.token"])
    {
        let path = dir.join(name);
        if let Some(meta) = workspace::entry(&path)? {
            ensure!(meta.is_file());
            drop(open_regular(&path)?);
        }
    }
    Ok(())
}

#[cfg(windows)]
fn initialize_dir(dir: &Path) -> Result<()> {
    // A cold restore may include both databases and their journals.
    // Never adopt orphan journals, unrelated files or credentials.
    let main = workspace::entry(&dir.join(MAIN_FILES[0]))?.is_some();
    let session = main && workspace::entry(&dir.join(SESSION_FILES[0]))?.is_some();
    for item in fs::read_dir(dir)? {
        let path = item?.path();
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .context("invalid file name")?;
        ensure!(
            name == "daemon.log"
                || (main && MAIN_FILES.contains(&name))
                || (session && SESSION_FILES.contains(&name))
        );
        ensure!(workspace::single_file(
            &path,
            &workspace::entry(&path)?.context("missing file")?
        )?);
    }
    super::windows::directory(dir, true)
}

pub fn read_private(path: &Path) -> Result<Option<Vec<u8>>> {
    read_bounded(path, u64::MAX)
}

pub(super) fn read_bounded(path: &Path, limit: u64) -> Result<Option<Vec<u8>>> {
    let dir = path.parent().context("missing parent")?;
    super::config_guard::directories(dir)?;
    let Some(meta) = workspace::entry(path)? else {
        return Ok(None);
    };
    verify_dir(dir)?;
    ensure!(meta.is_file());
    let Some(file) = open_regular(path)? else {
        return Ok(None);
    };
    let mut data = Vec::new();
    file.take(limit.saturating_add(1)).read_to_end(&mut data)?;
    ensure!(data.len() as u64 <= limit);
    Ok(Some(data))
}

// A managed daemon can remove its registration after the directory
// entry check. Validate link count and permissions on the open handle.
pub(crate) fn open_regular(path: &Path) -> Result<Option<fs::File>> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let f = match opts.open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let actual = f.metadata()?;
    ensure!(actual.is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        permissions(&actual, 0o600)?;
        if actual.nlink() == 0 {
            return Ok(None);
        }
        ensure!(actual.nlink() == 1);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(actual.file_attributes() & 0x400 == 0);
        let links = winapi_util::file::information(&f)?.number_of_links();
        if links == 0 {
            return Ok(None);
        }
        ensure!(links == 1);
        super::windows::verify(&f, false)?;
    }
    Ok(Some(f))
}

fn publish(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    publish_with(path, bytes, replace, &tempfile::Builder::new())
}

pub(crate) fn publish_with(
    path: &Path,
    bytes: &[u8],
    replace: bool,
    builder: &tempfile::Builder<'_, '_>,
) -> Result<()> {
    let parent = path.parent().context("missing parent")?;
    verify_dir(parent)?;
    let mut file = builder.tempfile_in(parent)?;
    #[cfg(windows)]
    super::windows::verify(file.as_file(), false)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    if replace {
        file.persist(path)?;
    } else {
        file.persist_noclobber(path)?;
    }
    Ok(())
}

pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    read_private(path)?;
    publish(path, bytes, true)
}

pub fn hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub fn random() -> String {
    format!(
        "{:032x}{:032x}",
        rand::random::<u128>(),
        rand::random::<u128>()
    )
}

pub fn credential(dir: &Path, name: &str) -> Result<Option<String>> {
    let Some(bytes) = read_private(&dir.join(format!("{name}.token")))? else {
        return Ok(None);
    };
    let token = std::str::from_utf8(&bytes)?.trim();
    ensure!(hex(token, 64), "invalid local credential");
    Ok(Some(token.to_owned()))
}

pub struct Keys {
    scoped: [Option<String>; SCOPES.len()],
    inactive_session: Option<String>,
    legacy: Option<String>,
    dir: PathBuf,
}
impl Keys {
    // Caller already holds the exclusive SQLite lock. Publish each file
    // without replacement, so interrupted initialization is recoverable.
    pub fn init(dir: &Path, trace: bool) -> Result<Self> {
        let legacy = credential(dir, "write")?;
        // Keep a previous credential on the denylist even after opt-out.
        let inactive_session = if trace {
            None
        } else {
            credential(dir, "session")?
        };
        let mut scoped = [const { None }; SCOPES.len()];
        for scope in SCOPES {
            if scope == Scope::Session && !trace {
                continue;
            }
            let name = scope.name();
            let key = match credential(dir, name)? {
                Some(key) => key,
                None => {
                    publish(
                        &dir.join(format!("{name}.token")),
                        random().as_bytes(),
                        false,
                    )?;
                    scope.load(dir)?
                }
            };
            ensure!(
                legacy.as_ref() != Some(&key)
                    && inactive_session.as_ref() != Some(&key)
                    && !scoped.iter().flatten().any(|k| k == &key),
                "credentials must be independent"
            );
            scoped[scope as usize] = Some(key);
        }
        Ok(Self {
            scoped,
            inactive_session,
            legacy,
            dir: dir.to_path_buf(),
        })
    }
    pub fn key(&self, scope: Scope) -> Option<&str> {
        self.scoped[scope as usize].as_deref()
    }
    pub fn identify(&self, auth: &[u8]) -> Option<Scope> {
        let key = auth.strip_prefix(b"Bearer ")?;
        SCOPES.into_iter().find(|&s| {
            self.key(s)
                .is_some_and(|k| bool::from(key.ct_eq(k.as_bytes())))
        })
    }
    pub fn reject_credentials(&self, value: &Value) -> Result<(), AppError> {
        let contains = |s: &str| {
            self.scoped
                .iter()
                .flatten()
                .chain(self.legacy.iter())
                .chain(self.inactive_session.iter())
                .any(|k| s.contains(k))
        };
        // A stopped legacy daemon may leave a file after startup. Only
        // consult disk on potential matches, outside the SQLite transaction.
        let candidate = |s: &str| {
            s.split(|c: char| !c.is_ascii_hexdigit())
                .any(|run| run.len() >= 64)
        };
        if any_string(value, &contains)
            || (any_string(value, &candidate)
                && credential(&self.dir, "write")
                    .map_err(|_| AppError::internal())?
                    .is_some_and(|legacy| any_string(value, &|s| s.contains(&legacy))))
        {
            return Err(AppError::new(400, "SECRET_DETECTED", "sitrepd_credential"));
        }
        Ok(())
    }
}
pub fn any_string(v: &Value, check: &impl Fn(&str) -> bool) -> bool {
    match v {
        Value::String(s) => check(s),
        Value::Array(values) => values.iter().any(|v| any_string(v, check)),
        Value::Object(map) => map.iter().any(|(k, v)| check(k) || any_string(v, check)),
        _ => false,
    }
}

// The key is the 64 ASCII bytes on disk, exactly one SHA-256 block.
fn mac(key: &str, msg: &str) -> String {
    let mut inner = [0x36; 64];
    let mut outer = [0x5c; 64];
    for (i, b) in key.bytes().enumerate() {
        inner[i] ^= b;
        outer[i] ^= b;
    }
    let digest = Sha256::new()
        .chain_update(inner)
        .chain_update(msg)
        .finalize();
    format!(
        "{:x}",
        Sha256::new()
            .chain_update(outer)
            .chain_update(digest)
            .finalize()
    )
}
pub fn proof(key: &str, scope: Scope, nonce: &str, port: u16) -> String {
    mac(
        key,
        &format!("sitrepd-v2-proof:{}:{nonce}:{port}", scope.name()),
    )
}
pub fn delegation(key: &str, code: &str, port: u16) -> String {
    mac(key, &format!("sitrepd-v2-approve:{code}:{port}"))
}

#[cfg(test)]
#[test]
fn missing_registration_between_metadata_check_and_open_is_absent() -> Result<()> {
    let root = tempfile::tempdir()?;
    let dir = root.path().join("data");
    prepare_dir(&dir)?;
    let path = dir.join("daemon.json");
    write_private(&path, b"{}")?;
    ensure!(workspace::entry(&path)?.unwrap().is_file());
    fs::remove_file(&path)?;
    assert!(open_regular(&path)?.is_none());
    Ok(())
}

#[cfg(all(test, windows))]
#[test]
fn paired_cold_restore_accepts_only_database_files_before_protecting_directory() -> Result<()> {
    let root = tempfile::tempdir()?;
    let dir = root.path().join("data");
    fs::create_dir(&dir)?;
    // Force the initialization path even when TEMP is already private.
    let icacls = PathBuf::from(std::env::var_os("SystemRoot").context("SystemRoot")?)
        .join("System32/icacls.exe");
    ensure!(
        std::process::Command::new(icacls)
            .arg(&dir)
            .args(["/grant", "*S-1-5-19:(OI)(CI)R"])
            .output()?
            .status
            .success()
    );
    assert!(verify_dir(&dir).is_err());
    for name in MAIN_FILES
        .into_iter()
        .chain(SESSION_FILES.into_iter().skip(1))
    {
        fs::File::create_new(dir.join(name))?;
    }
    assert!(prepare_dir(&dir).is_err());
    let sidecar = dir.join(SESSION_FILES[0]);
    fs::hard_link(dir.join(MAIN_FILES[0]), &sidecar)?;
    assert!(prepare_dir(&dir).is_err());
    fs::remove_file(&sidecar)?;
    fs::File::create_new(sidecar)?;
    for name in ["session.token", "unrelated"] {
        let file = dir.join(name);
        fs::File::create_new(&file)?;
        assert!(prepare_dir(&dir).is_err());
        assert!(verify_dir(&dir).is_err());
        fs::remove_file(file)?;
    }
    prepare_dir(&dir)?;
    verify_dir(&dir)?;
    for name in MAIN_FILES.into_iter().chain(SESSION_FILES) {
        assert!(open_regular(&dir.join(name))?.is_some());
    }
    Ok(())
}

#[cfg(all(test, windows))]
#[test]
fn restored_files_with_explicit_nonprivate_access_are_rejected_before_use() -> Result<()> {
    let root = tempfile::tempdir()?;
    let dir = root.path().join("data");
    prepare_dir(&dir)?;
    let icacls = PathBuf::from(std::env::var_os("SystemRoot").context("SystemRoot")?)
        .join("System32/icacls.exe");
    for name in MAIN_FILES
        .into_iter()
        .chain(SESSION_FILES)
        .chain(["daemon.log", "session.token"])
    {
        let file = dir.join(name);
        fs::File::create_new(&file)?;
        // Grant an unrelated principal (Local Service) read access only to
        // this empty fixture. A private parent cannot override the grant.
        ensure!(
            std::process::Command::new(&icacls)
                .arg(&file)
                .args(["/grant", "*S-1-5-19:R"])
                .output()?
                .status
                .success()
        );
        assert!(prepare_dir(&dir).is_err());
        assert_eq!(fs::metadata(&file)?.len(), 0);
        fs::remove_file(file)?;
    }
    Ok(())
}
