//! Serialize edits with other workspace writers. Keep the initial bytes and
//! identity together, and verify both again after staging each replacement.
use super::auth;
use crate::workspace;
use anyhow::{Context, Result, bail, ensure};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub const MANAGED: &str = ".sitrepd/managed.json";
const GLOBAL: &str = ".local/share/sitrepd/managed-skills.json";
const BACKUPS: &str = ".sitrepd/backups";
const GLOBAL_BACKUPS: &str = ".local/share/sitrepd/skill-backups";

// SHA-256 of fenced blocks, including both marker strings and using LF.
// v0.3.0/v0.3.1, v0.4.0 and PR #28. The block at 6981c2a is byte-for-byte
// identical to v0.4.0, unlike the bundled Skill. See the init upgrade test.
pub(crate) const SHIPPED_BLOCKS: [&str; 5] = [
    "c575fca9e39216c65097143576d9cad91087adb1e910b13bfdad25e64642e8bb",
    "dc4028f6d061b60db6d6d0cf78448507f58137c64c37f9bcd6c7443dd78f2b8b",
    "8f2a2cf3016d47c9b78971ead61435a4d289a02121776d5994903d2c1b4cf2c2",
    "92baf411a4e4f8fc97cbac788adf772eec89002834595db823c729bf36a069a4", // v0.5.0 / v0.5.1
    "6acb07da7a934636fd099bd7965255c389ab2882d1aac96744a6ada36b283259",
];

// Exact LF bytes in v0.3.0/v0.3.1, v0.4.0, 6981c2a and PR #28.
pub(crate) const SHIPPED_SKILLS: [&str; 6] = [
    "68b9fe5d63174bb087c73d598a1d412539c32031d8f015707a7a104a2c2ffc3f",
    "d0c9d9469bcbf652e431c0245a4ff92908411703ee95fb79266e1f7c3c057f1e",
    "3d72a872d079f0f44a34fb52787f8d1aefa3f4d60a036e826842601524e6282f",
    "095ba33a94fd126ae3e8617e394fc578d060ae7c4dc096374fd8e4810b06227c",
    "2af1acd1b712d3f099c8c16949ebdaa53750375be5b9da0c86768428b3df36fe", // v0.5.0 / v0.5.1
    "b24452b381030bd3284e17af53540a58d80a72eec237007aed046ee1a16f74aa",
];

pub fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

// Reject redirects even when a leaf does not exist. Check parents first.
pub fn directories(dir: &Path) -> Result<()> {
    for p in dir.ancestors().collect::<Vec<_>>().into_iter().rev() {
        ensure!(
            workspace::directory_component(p, dir)
                .context("必须使用普通目录，不能是符号链接")?
                .is_none_or(|m| m.is_dir()),
            "必须使用普通目录 {}",
            p.display()
        );
    }
    Ok(())
}

pub(crate) fn private_dir(dir: &Path) -> Result<()> {
    directories(dir)?;
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let mut builder = builder;
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(dir) {
        Ok(()) => {
            #[cfg(windows)]
            super::windows::directory(dir, true)?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e.into()),
    }
    auth::verify_dir(dir)
}

#[derive(Clone, PartialEq)]
pub struct State {
    pub path: String,
    pub bytes: Option<Vec<u8>>,
    identity: Option<(u64, u64, u64)>,
    mode: u32,
}

impl State {
    pub fn read(root: &Path, name: &str) -> Result<Self> {
        let path = root.join(name);
        directories(path.parent().context("Missing parent")?)?;
        let Some(meta) = workspace::entry(&path)? else {
            return Ok(Self {
                path: name.into(),
                bytes: None,
                identity: None,
                mode: 0o600,
            });
        };
        ensure!(meta.is_file(), "必须是普通文件 {name}");
        let identity = workspace::file_identity(&path, &meta)?;
        ensure!(identity.2 == 1, "必须是普通文件，不能是硬链接 {name}");
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(
                windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT,
            );
        }
        let mut file = options.open(&path)?;
        ensure!(
            file.metadata()?.is_file() && workspace::handle_identity(&file)? == identity,
            "File changed: {name}"
        );
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            file.metadata()?.permissions().mode() & 0o777
        };
        #[cfg(windows)]
        let mode = 0o600;
        // Bound reads of untrusted project files, including during doctor.
        const LIMIT: u64 = 16 * 1024 * 1024;
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() as u64 <= LIMIT,
            "Managed file too large: {name}"
        );
        ensure!(
            workspace::handle_identity(&file)? == identity,
            "File changed: {name}"
        );
        Ok(Self {
            path: name.into(),
            bytes: Some(bytes),
            identity: Some(identity),
            mode,
        })
    }

    fn verify(&self, root: &Path) -> Result<()> {
        ensure!(
            Self::read(root, &self.path)? == *self,
            "conflict: {} changed during operation",
            self.path
        );
        Ok(())
    }

    fn apply(&self, root: &Path, after: Option<&[u8]>, mode: u32) -> Result<()> {
        let path = root.join(&self.path);
        let parent = path.parent().context("Missing parent")?;
        directories(parent)?;
        if let Some(bytes) = after {
            fs::create_dir_all(parent)?;
            directories(parent)?;
            let mut staged = tempfile::NamedTempFile::new_in(parent)?;
            #[cfg(windows)]
            super::windows::protect_file(staged.as_file())?;
            staged.write_all(bytes)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                staged
                    .as_file()
                    .set_permissions(fs::Permissions::from_mode(mode))?;
            }
            #[cfg(windows)]
            let _ = mode;
            staged.as_file().sync_all()?;
            self.verify(root)?;
            if self.bytes.is_some() {
                staged.persist(&path)?;
            } else {
                staged.persist_noclobber(&path)?;
            }
        } else {
            self.verify(root)?;
            fs::remove_file(path)?;
        }
        Ok(())
    }
}

struct Edit {
    before: State,
    after: Option<Vec<u8>>,
    mode: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    path: String,
    existed: bool,
    mode: u32,
    pre_sha256: Option<String>,
    post_sha256: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    id: String,
    timestamp: String,
    operation: String,
    files: Vec<Saved>,
}

type Managed = BTreeMap<String, String>;

pub struct Batch {
    pub root: PathBuf,
    pub dry: bool,
    pub force: bool,
    edits: Vec<Edit>,
    messages: Vec<String>,
    manifest: State,
    managed: Managed,
    _workspace: Option<workspace::WorkspaceLock>,
    _global: Option<File>,
}

impl Batch {
    pub fn open(root: &Path, global: bool, dry: bool, force: bool) -> Result<Self> {
        let mut project_lock = None;
        let mut skill_lock = None;
        let name = if global { GLOBAL } else { MANAGED };
        let path = root.join(name);
        let dir = path.parent().unwrap();
        directories(dir)?;
        if !dry {
            if global {
                fs::create_dir_all(dir.parent().unwrap())?;
                private_dir(dir)?;
                let guard = dir.join("managed-skills.guard");
                skill_lock = Some(workspace::try_guard(&guard)?.context("Global skills are busy")?);
            } else {
                workspace::prepare(root, false)?;
                project_lock = Some(workspace::lock(root, 1200)?);
                auth::verify_dir(dir).context("Expected private .sitrepd directory")?;
            }
        }
        let manifest = State::read(root, name)?;
        let managed = if let Some(bytes) = &manifest.bytes {
            ensure!(
                auth::read_private(&path)?.as_ref() == Some(bytes),
                "Unsafe ownership manifest"
            );
            serde_json::from_slice(bytes)
                .ok()
                .context("Invalid ownership manifest")?
        } else {
            Managed::new()
        };
        Ok(Self {
            root: root.to_owned(),
            dry,
            force,
            edits: vec![],
            messages: vec![],
            manifest,
            managed,
            _workspace: project_lock,
            _global: skill_lock,
        })
    }

    pub fn owns(&self, name: &str, digest: &str) -> bool {
        self.managed.get(name).is_some_and(|v| v == digest)
    }

    pub fn fence_metadata(&self, name: &str) -> Option<&str> {
        self.managed
            .get(&format!("fence:{name}"))
            .map(String::as_str)
    }

    pub fn record_fence(&mut self, name: &str, metadata: String) {
        self.managed.insert(format!("fence:{name}"), metadata);
    }

    pub fn record(&mut self, name: &str, content: Option<&[u8]>) {
        if let Some(bytes) = content {
            self.managed.insert(name.into(), hash(bytes));
        } else {
            self.managed.remove(name);
            self.managed.remove(&format!("fence:{name}"));
        }
    }

    pub fn report(&mut self, message: String) {
        let message = super::terminal::TerminalText::resource(&message).to_string();
        if self.dry {
            println!("[dry-run] {message}");
        } else {
            self.messages.push(message);
        }
    }

    pub fn change(&mut self, before: State, after: Option<Vec<u8>>) {
        let mode = if before.path.starts_with(".sitrepd/") {
            0o600
        } else {
            before.mode
        };
        if before.bytes != after {
            self.edits.push(Edit {
                before,
                after,
                mode,
            });
        }
    }

    pub fn commit(self, operation: &str) -> Result<()> {
        Self::commit_all(vec![self], operation)
    }

    pub fn commit_all(mut batches: Vec<Self>, operation: &str) -> Result<()> {
        // Prepare every selected scope before applying any of them.
        let mut pending = Vec::new();
        for batch in &mut batches {
            if let Some(snapshot) = batch.snapshot(operation)? {
                pending.push(snapshot);
            }
        }
        let mut changes = Vec::new();
        for batch in &batches {
            if !batch.dry {
                batch.manifest.verify(&batch.root)?;
                changes.extend(batch.edits.iter().map(|edit| (batch.root.as_path(), edit)));
            }
        }
        // Keep recoverable private bytes on disk before touching any target.
        // Only a committed edit may become the latest rollback candidate.
        let mut snapshots = Vec::new();
        for (temp, final_dir) in pending {
            directories(temp.path())?;
            auth::verify_dir(temp.path())?;
            snapshots.push((temp.keep(), final_dir));
        }
        apply(&changes)?;
        for (dir, dest) in snapshots {
            directories(&dir)?;
            auth::verify_dir(&dir)?;
            fs::rename(dir, dest)
                .context("Changes applied. Private backup retained under its pending name")?;
        }
        for batch in batches {
            for message in batch.messages {
                println!("{message}");
            }
        }
        Ok(())
    }

    fn snapshot(&mut self, operation: &str) -> Result<Option<(tempfile::TempDir, PathBuf)>> {
        if self.dry {
            return Ok(None);
        }
        let data = if self.managed.is_empty() {
            None
        } else {
            Some(serde_json::to_vec_pretty(&self.managed)?)
        };
        let global = self.manifest.path == GLOBAL;
        self.manifest.verify(&self.root)?;
        if self.manifest.bytes != data {
            self.edits.push(Edit {
                before: self.manifest.clone(),
                after: data,
                mode: 0o600,
            });
        }
        if self.edits.is_empty() {
            return Ok(None);
        }
        let base = self
            .root
            .join(if global { GLOBAL_BACKUPS } else { BACKUPS });
        if !global {
            workspace::check_private(&self.root)?;
        }
        private_dir(&base)?;
        let now = Utc::now();
        let id = format!("{}-{}", now.format("%Y%m%dT%H%M%S%9fZ"), Uuid::new_v4());
        let final_dir = base.join(&id);
        let mut builder = tempfile::Builder::new();
        builder.prefix(".pending-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let temp = builder.tempdir_in(&base)?;
        let dir = temp.path();
        #[cfg(windows)]
        super::windows::directory(dir, true)?;
        auth::verify_dir(dir)?;
        let mut files = Vec::new();
        for (i, edit) in self.edits.iter().enumerate() {
            let old = &edit.before;
            old.verify(&self.root)?;
            if let Some(bytes) = &old.bytes {
                auth::write_private(&dir.join(format!("{i}.bin")), bytes)?;
            }
            files.push(Saved {
                path: old.path.clone(),
                existed: old.bytes.is_some(),
                mode: old.mode,
                pre_sha256: old.bytes.as_deref().map(hash),
                post_sha256: edit.after.as_deref().map(hash),
            });
        }
        let snapshot = Snapshot {
            id,
            timestamp: now.to_rfc3339(),
            operation: operation.into(),
            files,
        };
        auth::write_private(
            &dir.join("manifest.json"),
            &serde_json::to_vec_pretty(&snapshot)?,
        )?;
        Ok(Some((temp, final_dir)))
    }
}

fn apply(edits: &[(&Path, &Edit)]) -> Result<()> {
    // Check the entire set before the first change. Stage and check again
    // immediately before each atomic rename or unlink.
    for &(root, edit) in edits {
        edit.before.verify(root)?;
    }
    for (n, &(root, edit)) in edits.iter().enumerate() {
        if let Err(error) = edit.before.apply(root, edit.after.as_deref(), edit.mode) {
            // Never compensate over another writer's intervening edit.
            for &(root, done) in edits[..n].iter().rev() {
                if let Ok(now) = State::read(root, &done.before.path)
                    && now.bytes == done.after
                {
                    let _ = now.apply(root, done.before.bytes.as_deref(), done.before.mode);
                }
            }
            return Err(error);
        }
    }
    Ok(())
}

fn ids(root: &Path) -> Result<Vec<String>> {
    let base = root.join(BACKUPS);
    directories(&base)?;
    if workspace::entry(&base)?.is_none() {
        return Ok(vec![]);
    }
    auth::verify_dir(&base)?;
    let mut ids = vec![];
    for child in fs::read_dir(&base)? {
        let child = child?;
        let id = child
            .file_name()
            .into_string()
            .ok()
            .context("Invalid backup id")?;
        if id.len() == 62
            && id.is_ascii()
            && id.as_bytes()[25] == b'-'
            && Uuid::parse_str(&id[26..]).is_ok()
        {
            auth::verify_dir(&child.path())?;
            ids.push(id);
        }
    }
    ids.sort_unstable();
    Ok(ids)
}

pub fn backups_count(root: &Path) -> usize {
    ids(root).map_or(0, |v| v.len())
}

pub fn rollback(
    root: &Path,
    allowed: &BTreeSet<String>,
    id: Option<&str>,
    list: bool,
    dry: bool,
) -> Result<()> {
    let _guard = if list || dry {
        None
    } else {
        directories(&root.join(".sitrepd"))?;
        Some(workspace::lock(root, 1200)?)
    };
    workspace::check_private(root)?;
    let ids = ids(root)?;
    let selected = if list {
        None
    } else {
        Some(
            id.or_else(|| ids.last().map(String::as_str))
                .context("No backups")?,
        )
    };
    for key in ids.iter().rev() {
        if selected.is_some_and(|s| s != key) {
            continue;
        }
        let dir = root.join(BACKUPS).join(key);
        let bytes =
            auth::read_private(&dir.join("manifest.json"))?.context("Missing backup manifest")?;
        let snapshot: Snapshot = serde_json::from_slice(&bytes)
            .ok()
            .context("Invalid backup manifest")?;
        let stamp = chrono::DateTime::parse_from_rfc3339(&snapshot.timestamp)?;
        ensure!(
            snapshot.id == *key
                && key[..25] == stamp.format("%Y%m%dT%H%M%S%9fZ").to_string()
                && matches!(
                    snapshot.operation.as_str(),
                    "init" | "enable" | "disable" | "install-skill" | "uninstall"
                ),
            "Invalid backup metadata"
        );
        let mut seen = BTreeSet::new();
        let mut edits = vec![];
        for (i, file) in snapshot.files.iter().enumerate() {
            let path = &file.path;
            ensure!(
                allowed.contains(path)
                    && seen.insert(path.as_str())
                    && file.mode <= 0o777
                    && file.existed == file.pre_sha256.is_some()
                    && (file.existed || file.post_sha256.is_some()),
                "Invalid backup entry"
            );
            if list {
                continue;
            }
            let before = State::read(root, path)?;
            ensure!(
                before.bytes.as_deref().map(hash) == file.post_sha256,
                "rollback conflict: {path} changed after backup. No files restored."
            );
            let after = auth::read_private(&dir.join(format!("{i}.bin")))?;
            ensure!(
                after.as_deref().map(hash) == file.pre_sha256,
                "Damaged backup for {path}"
            );
            let mode = if path.starts_with(".sitrepd/") {
                0o600
            } else {
                file.mode
            };
            edits.push(Edit {
                before,
                after,
                mode,
            });
        }
        if list {
            println!(
                "{} {key} {} {}",
                stamp.to_rfc3339(),
                snapshot.operation,
                seen.into_iter().collect::<Vec<_>>().join(" ")
            );
            continue;
        }
        if !dry {
            apply(&edits.iter().map(|edit| (root, edit)).collect::<Vec<_>>())?;
        }
        for edit in edits {
            println!(
                "{}{} {}",
                if dry { "[dry-run] " } else { "" },
                if edit.after.is_some() {
                    "restore"
                } else {
                    "delete"
                },
                edit.before.path
            );
        }
        return Ok(());
    }
    if !list {
        bail!("Unknown backup id")
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_commit_keeps_the_previous_rollback_candidate() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = &temp.path().canonicalize()?;
        let mut first = Batch::open(root, false, false, false)?;
        first.change(State::read(root, "rules")?, Some(b"v1".to_vec()));
        first.commit("init")?;
        let previous = ids(root)?;
        let mut second = Batch::open(root, false, false, false)?;
        second.change(State::read(root, "new")?, Some(b"v2".to_vec()));
        // Force the second write to fail during apply, after preflight.
        second.change(State::read(root, "new/child")?, Some(b"conflict".to_vec()));
        assert!(second.commit("init").is_err());
        assert_eq!(ids(root)?, previous);
        assert!(!root.join("new").exists());
        assert_eq!(fs::read(root.join("rules"))?, b"v1");
        rollback(root, &BTreeSet::from(["rules".into()]), None, false, false)?;
        assert!(!root.join("rules").exists());
        Ok(())
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn system_temporary_aliases_do_not_exempt_nested_symlinks() -> Result<()> {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir_in("/tmp")?;
        directories(root.path())?;
        symlink("/private/tmp", root.path().join("alias"))?;
        assert!(directories(&root.path().join("alias/subdir")).is_err());
        Ok(())
    }
}
