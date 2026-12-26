//! The owner is bound to an open directory, not a path or a copy of sync.json.
//! Only the final checkpoint selects a generation. An intent pins its own target.
use super::{
    format::{self, History, Tree},
    plan::rows,
};
use crate::{
    config::absolute,
    security::{auth, config_guard, privacy},
    workspace,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::Read,
    path::{Path, PathBuf},
};
use url::Url;

pub(super) const RESET: &str = "HISTORY_RESET_DETECTED";
pub(super) const UNCERTAIN: &str = "SYNC_COMMIT_UNCONFIRMED";
const OWNER: &str = "VAULT_ALREADY_BOUND";
const UNSAFE: &str = "UNSAFE_PATH";
const INVALID: &str = "VAULT_INVALID";
const BUSY: &str = "SYNC_BUSY";
const REMOTE: &str = "INVALID_REMOTE";
type Identity = (u64, u64);
pub(super) type Marks = BTreeMap<String, u64>;

fn open_dir(path: &Path) -> Result<File> {
    let mut opts = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.read(true)
            .custom_flags(nix::libc::O_DIRECTORY | nix::libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::*;
        opts.access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(path)?;
    let meta = file.metadata()?;
    ensure!(meta.is_dir(), UNSAFE);
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(meta.file_attributes() & 0x400 == 0, UNSAFE);
    }
    Ok(file)
}

fn identity(file: &File) -> Result<Identity> {
    let (volume, index, _) = workspace::handle_identity(file)?;
    Ok((volume, index))
}

pub(crate) fn dir_identity(path: &Path) -> Result<Identity> {
    config_guard::directories(path)?;
    let before = workspace::entry(path)?.context(UNSAFE)?;
    ensure!(before.is_dir(), UNSAFE);
    let opened = open_dir(path)?;
    let id = identity(&opened)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(id == (before.dev(), before.ino()), UNSAFE);
    }
    config_guard::directories(path)?;
    ensure!(id == identity(&open_dir(path)?)?, UNSAFE);
    Ok(id)
}

pub(super) fn checked_path(path: &Path) -> Result<PathBuf> {
    ensure!(!path.as_os_str().is_empty(), UNSAFE);
    // Reject traversal before lexical normalization can erase a redirect.
    ensure!(
        !path
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir)),
        UNSAFE
    );
    let path = absolute(path)?;
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        ensure!(
            matches!(path.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_)|Prefix::VerbatimDisk(_))),
            UNSAFE
        );
        for part in path.components() {
            if let Component::Normal(part) = part {
                let name = part.to_str().context(UNSAFE)?;
                let stem = name
                    .split('.')
                    .next()
                    .unwrap_or("")
                    .trim_end()
                    .to_ascii_uppercase();
                ensure!(
                    !name.contains(':')
                        && !name.ends_with(['.', ' '])
                        && !matches!(
                            stem.as_str(),
                            "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$"
                        )
                        && !((stem.starts_with("COM") || stem.starts_with("LPT"))
                            && stem.len() == 4
                            && stem.as_bytes()[3].is_ascii_digit()),
                    UNSAFE
                );
            }
        }
    }
    config_guard::directories(&path).context(UNSAFE)?;
    Ok(path)
}

fn chain(path: &Path) -> Result<Vec<Identity>> {
    let mut ids = Vec::new();
    for p in path.ancestors() {
        #[cfg(target_os = "macos")]
        if p != path && matches!(p.to_str(), Some("/etc" | "/tmp" | "/var")) {
            workspace::directory_component(p, path)?;
            ids.push(dir_identity(&p.canonicalize()?)?);
            continue;
        }
        ids.push(dir_identity(p)?);
    }
    Ok(ids)
}

fn disjoint(paths: &[&Path]) -> Result<()> {
    let mut seen: Vec<Vec<Identity>> = Vec::new();
    for path in paths {
        let ids = chain(path)?;
        for other in &seen {
            ensure!(!other.contains(&ids[0]) && !ids.contains(&other[0]), UNSAFE);
        }
        seen.push(ids);
    }
    Ok(())
}

pub(super) fn local_remote(remote: &str) -> Option<PathBuf> {
    if std::env::var("SITREPD_TEST_LOCAL_REMOTE").as_deref() != Ok("1") {
        return None;
    }
    if remote.starts_with("file://") {
        let url = Url::parse(remote).ok()?;
        if url.host_str().is_some() || !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        return url.to_file_path().ok();
    }
    let path = Path::new(remote);
    path.is_absolute().then(|| path.to_path_buf())
}

fn host(s: &str) -> bool {
    !s.starts_with(['-', '.'])
        && !s.is_empty()
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
}

fn remote_path(path: &str) -> bool {
    let path = path.trim_start_matches('/');
    !path.is_empty()
        && !path.starts_with('-')
        && path.split('/').all(|p| !matches!(p, "." | ".."))
        && path
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"/.@_~-+".contains(&c))
}

fn validate_remote(remote: &str) -> Result<()> {
    ensure!(
        remote.len() <= 4096
            && !remote.starts_with('-')
            && !remote.contains(['?', '#'])
            && !remote.chars().any(char::is_control)
            && !privacy::restricted_resource(remote),
        REMOTE
    );
    if let Some(local) = local_remote(remote) {
        checked_path(&local).context(UNSAFE)?;
        return Ok(());
    }
    ensure!(
        !remote.contains(['\\', '%']) && !remote.chars().any(char::is_whitespace),
        REMOTE
    );
    if let Some((scheme, rest)) = remote.split_once("://") {
        ensure!(matches!(scheme, "ssh" | "https"), REMOTE);
        let (authority, path) = rest.split_once('/').context(REMOTE)?;
        // A URL parser can skip extra slashes and treat the first path
        // component as an authority. Require the literal authority as well.
        ensure!(!authority.is_empty() && remote_path(path), REMOTE);
        let u = Url::parse(remote).context(REMOTE)?;
        ensure!(
            u.password().is_none()
                && u.port() != Some(0)
                && remote_path(u.path())
                && !authority.ends_with(':')
                && (u.host_str().is_some_and(host) || matches!(u.host(), Some(url::Host::Ipv6(_)))),
            REMOTE
        );
        if scheme == "https" {
            ensure!(u.username().is_empty() && !authority.contains('@'), REMOTE);
        } else if authority.contains('@') {
            ensure!(
                host(u.username()) && authority.matches('@').count() == 1,
                REMOTE
            );
        }
    } else {
        let (authority, path) = remote.split_once(':').context(REMOTE)?;
        let server = if let Some((user, server)) = authority.split_once('@') {
            ensure!(host(user), REMOTE);
            server
        } else {
            authority
        };
        ensure!(
            host(server)
                && server.len() > 1
                && remote_path(path)
                && !matches!(server, "file" | "ext" | "http" | "https" | "ssh" | "git")
                || (authority.contains('@') && host(server) && remote_path(path)),
            REMOTE
        );
    }
    Ok(())
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(super) struct Config {
    pub owner_id: String,
    pub vault_dir: PathBuf,
    pub remote_url: String,
    pub branch: String,
    pub projects: Vec<String>,
    pub active_generation: Option<String>,
    pub last_verified_commit: Option<String>,
    pub manifest_digest: Option<String>,
    pub last_database_id: Option<String>,
    pub local_watermarks: Marks,
    pub local_prefix_digests: BTreeMap<String, String>,
}

fn oid(s: &str) -> bool {
    auth::hex(s, 40) || auth::hex(s, 64)
}

impl Config {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            auth::hex(&self.owner_id, 32)
                && self.active_generation.is_some() == self.last_verified_commit.is_some()
                && self.last_verified_commit.as_deref().is_none_or(oid)
                && self
                    .active_generation
                    .as_ref()
                    .is_none_or(|g| auth::hex(g, 32))
                && self.active_generation.is_some() == self.manifest_digest.is_some()
                && self.vault_dir.is_absolute(),
            INVALID
        );
        let branch = &self.branch;
        ensure!(
            !branch.is_empty()
                && branch.len() <= 200
                && !branch.starts_with('-')
                && !branch.contains("..")
                && branch != "HEAD"
                && branch
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b))
                && branch.split('/').all(|p| !p.is_empty()
                    && !p.starts_with('.')
                    && !p.ends_with('.')
                    && !p.ends_with(".lock"))
                && !privacy::restricted_resource(branch)
                && self
                    .projects
                    .iter()
                    .all(|p| privacy::valid_project(p) && !privacy::restricted_resource(p)),
            "INVALID_OPTIONS"
        );
        validate_remote(&self.remote_url)
    }

    pub fn reset(&self, database: &str, local: &History) -> bool {
        self.last_database_id
            .as_ref()
            .is_some_and(|d| d != database)
            || self.local_watermarks.iter().any(|(id, &seq)| {
                let task = rows(local, id);
                (task.len() as u64) < seq
                    || self.local_prefix_digests.get(id)
                        != Some(&format::prefix(&task[..seq as usize]))
            })
    }

    pub fn track(&mut self, id: &str, events: &[format::Record]) {
        if events.is_empty() {
            self.local_watermarks.remove(id);
            self.local_prefix_digests.remove(id);
        } else {
            self.local_watermarks
                .insert(id.to_owned(), events.len() as u64);
            self.local_prefix_digests
                .insert(id.to_owned(), format::prefix(events));
        }
    }

    pub fn reanchor(&mut self, database: &str) {
        self.last_database_id = Some(database.into());
        self.local_watermarks.clear();
        self.local_prefix_digests.clear();
    }
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Owner {
    owner_id: String,
    owner_proof: String,
}

impl Owner {
    fn new(id: &str, (volume, index): Identity) -> Self {
        let mut inner = [0x36; 64];
        let mut outer = [0x5c; 64];
        for (i, b) in id.bytes().enumerate() {
            inner[i] ^= b;
            outer[i] ^= b;
        }
        let msg = format!("{volume}:{index}");
        let digest = Sha256::new()
            .chain_update(inner)
            .chain_update(msg)
            .finalize();
        let proof = Sha256::new()
            .chain_update(outer)
            .chain_update(digest)
            .finalize();
        Self {
            owner_id: id.to_owned(),
            owner_proof: format!("{proof:x}"),
        }
    }
}

fn read<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    let Some(meta) = workspace::entry(path)? else {
        return Ok(None);
    };
    ensure!(meta.is_file() && meta.len() <= 128 * 1024 * 1024, UNSAFE);
    let before = workspace::file_identity(path, &meta)?;
    let mut f = auth::open_regular(path)?.context(UNSAFE)?;
    ensure!(workspace::handle_identity(&f)? == before, UNSAFE);
    let mut bytes = Vec::new();
    (&mut f).take(meta.len() + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 == meta.len()
            && before == workspace::file_identity(path, &workspace::entry(path)?.context(UNSAFE)?)?,
        UNSAFE
    );
    Ok(Some(serde_json::from_slice(&bytes)?))
}

fn publish(path: &Path, bytes: &[u8]) -> Result<()> {
    auth::publish_with(path, bytes, false, &tempfile::Builder::new())
}

pub(super) fn load(dir: &Path) -> Result<Option<Config>> {
    let path = dir.join("sync.json");
    if workspace::entry(&path).context(UNSAFE)?.is_none() {
        return Ok(None);
    }
    auth::verify_dir(dir).context(UNSAFE)?;
    read(&path).map_err(|error| {
        if error.is::<serde_json::Error>() {
            error.context(INVALID)
        } else {
            error.context(UNSAFE)
        }
    })
}

struct Guard {
    path: PathBuf,
    file: File,
}
impl Guard {
    fn lock(path: PathBuf) -> Result<Self> {
        let file = workspace::try_guard(&path).context(UNSAFE)?.context(BUSY)?;
        Ok(Self { path, file })
    }
    fn verify(&self) -> Result<()> {
        let meta = workspace::entry(&self.path)?.context(UNSAFE)?;
        ensure!(
            meta.is_file()
                && workspace::handle_identity(&self.file)?
                    == workspace::file_identity(&self.path, &meta)?,
            UNSAFE
        );
        Ok(())
    }
}

pub(super) struct Vault {
    pub data: PathBuf,
    vault: PathBuf,
    owner: Owner,
    data_id: Identity,
    vault_id: Identity,
    generation_id: Identity,
    guards: [Guard; 2],
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Locations {
    Preview,
    Create,
    Local,
    Transfer,
}

impl Vault {
    fn vacant(vault: &Path) -> Result<()> {
        ensure!(
            workspace::entry(&vault.join("owner.json"))?.is_none(),
            OWNER
        );
        for item in fs::read_dir(vault)? {
            let item = item?;
            ensure!(item.file_name() == "sitrepd-sync.lock", UNSAFE);
            let path = item.path();
            let meta = workspace::entry(&path)?.context(UNSAFE)?;
            ensure!(workspace::single_file(&path, &meta)?, UNSAFE);
        }
        Ok(())
    }

    pub fn paths(dir: &Path, cfg: &Config, root: &Path, mode: Locations) -> Result<()> {
        let vault = checked_path(&cfg.vault_dir)?;
        let data = checked_path(dir)?;
        let mut paths = vec![data.as_path(), vault.as_path(), root];
        let remote = local_remote(&cfg.remote_url);
        if mode != Locations::Local
            && let Some(remote) = &remote
        {
            ensure!(remote.is_dir(), "REMOTE_FETCH_FAILED");
            paths.push(remote.as_path());
        }
        for parent in vault.ancestors() {
            ensure!(
                workspace::entry(&parent.join(".git"))?.is_none()
                    && !(parent.join("HEAD").exists() && parent.join("objects").is_dir()),
                UNSAFE
            );
        }
        for (i, p) in paths.iter().enumerate() {
            for q in &paths[..i] {
                ensure!(!p.starts_with(q) && !q.starts_with(p), UNSAFE);
            }
        }
        if matches!(mode, Locations::Create | Locations::Preview) {
            // A missing leaf can still have an existing parent reached by
            // an alias of another root. Check before creating either leaf.
            let mut missing: Vec<(Identity, PathBuf)> = Vec::new();
            for path in &paths {
                let mut parent = *path;
                while !parent.try_exists()? {
                    parent = parent.parent().context(UNSAFE)?;
                }
                let ancestors = chain(parent)?;
                if parent != *path {
                    // Neither leaf has a handle yet. Compare missing components
                    // relative to the nearest physical ancestor shared by both.
                    let suffix = path.strip_prefix(parent)?;
                    #[cfg(any(windows, target_os = "macos"))]
                    let suffix = PathBuf::from(suffix.to_str().context(UNSAFE)?.to_uppercase());
                    #[cfg(not(any(windows, target_os = "macos")))]
                    let suffix = suffix.to_path_buf();
                    for (base, prior) in &missing {
                        if *base == ancestors[0] {
                            ensure!(
                                !suffix.starts_with(prior) && !prior.starts_with(&suffix),
                                UNSAFE
                            );
                        }
                    }
                    missing.push((ancestors[0], suffix));
                }
                for other in &paths {
                    if path != other && other.try_exists()? {
                        ensure!(!ancestors.contains(&dir_identity(other)?), UNSAFE);
                    }
                }
            }
            // Inspect before creating locks or preparing either directory.
            // Recheck under the locks before publishing an owner.
            if vault.try_exists()? {
                Self::vacant(&vault)?;
            }
            if mode == Locations::Preview {
                return Ok(());
            }
            auth::prepare_dir(&data)?;
            auth::prepare_dir(&vault)?;
        }
        disjoint(&paths)?;
        auth::verify_dir(&data)?;
        auth::verify_dir(&vault)
    }

    pub fn lock(dir: &Path, cfg: &Config, init: bool) -> Result<Self> {
        let vault = &cfg.vault_dir;
        let data_id = dir_identity(dir)?;
        let vault_id = dir_identity(vault)?;
        let guards = [
            Guard::lock(dir.join("sync.lock"))?,
            Guard::lock(vault.join("sitrepd-sync.lock"))?,
        ];
        let owner = Owner::new(&cfg.owner_id, data_id);
        let marker = vault.join("owner.json");
        let config = dir.join("sync.json");
        let generations = vault.join("generations");
        ensure!(
            dir_identity(dir)? == data_id && dir_identity(vault)? == vault_id,
            UNSAFE
        );
        if init {
            Self::vacant(vault)?;
            ensure!(workspace::entry(&config)?.is_none(), "ALREADY_CONFIGURED");
            config_guard::private_dir(&generations)?;
            publish(&marker, &serde_json::to_vec(&owner)?).context(OWNER)?;
            if let Err(e) = publish(&config, &serde_json::to_vec_pretty(cfg)?) {
                if dir_identity(vault)? == vault_id
                    && read::<Owner>(&marker)?.as_ref() == Some(&owner)
                    && !config.exists()
                {
                    fs::remove_file(&marker)?;
                    fs::remove_dir(&generations)?;
                }
                return Err(e);
            }
        } else {
            ensure!(
                read::<Owner>(&marker).context(OWNER)?.as_ref() == Some(&owner),
                OWNER
            );
            ensure!(
                serde_json::to_vec(&load(dir)?.context(INVALID)?)? == serde_json::to_vec(cfg)?,
                BUSY
            );
        }
        auth::verify_dir(&generations)?;
        let result = Self {
            data: dir.into(),
            vault: vault.clone(),
            owner,
            data_id,
            vault_id,
            generation_id: dir_identity(&generations)?,
            guards,
        };
        result.verify()?;
        Ok(result)
    }

    pub fn verify(&self) -> Result<()> {
        for guard in &self.guards {
            guard.verify()?;
        }
        let data_id = dir_identity(&self.data)?;
        ensure!(
            data_id == self.data_id
                && dir_identity(&self.vault)? == self.vault_id
                && Owner::new(&self.owner.owner_id, data_id) == self.owner
                && read::<Owner>(&self.vault.join("owner.json"))
                    .context(OWNER)?
                    .as_ref()
                    == Some(&self.owner),
            OWNER
        );
        ensure!(
            dir_identity(&self.vault.join("generations"))? == self.generation_id,
            UNSAFE
        );
        Ok(())
    }

    pub fn path(&self, generation: &str) -> Result<PathBuf> {
        ensure!(auth::hex(generation, 32), INVALID);
        self.verify()?;
        Ok(self.vault.join("generations").join(generation))
    }

    pub fn candidate(&self) -> Result<String> {
        let name = format!("{:032x}", rand::random::<u128>());
        let path = self.path(&name)?;
        ensure!(workspace::entry(&path)?.is_none(), UNSAFE);
        config_guard::private_dir(&path)?;
        self.verify()?;
        Ok(name)
    }

    pub fn intent(&self) -> Result<Option<Intent>> {
        self.verify()?;
        let intent: Option<Intent> = read(&self.data.join("sync.intent"))?;
        if let Some(i) = &intent {
            ensure!(
                i.previous
                    .as_ref()
                    .is_none_or(|p| i.reanchor && p.previous.is_none()),
                INVALID
            );
            ensure!(
                auth::hex(&i.target_gen, 32)
                    && oid(&i.target_commit)
                    && auth::hex(&i.manifest_digest, 64),
                INVALID
            );
        }
        Ok(intent)
    }

    pub fn save_intent(&self, intent: &Intent) -> Result<()> {
        self.verify()?;
        auth::write_private(&self.data.join("sync.intent"), &serde_json::to_vec(intent)?)
    }

    pub fn checkpoint(&self, cfg: &Config) -> Result<()> {
        self.verify()?;
        auth::write_private(
            &self.data.join("sync.json"),
            &serde_json::to_vec_pretty(cfg)?,
        )
    }

    pub fn clear_intent(&self) -> Result<()> {
        self.verify()?;
        let path = self.data.join("sync.intent");
        if workspace::entry(&path)?.is_some() {
            fs::remove_file(path)?;
        }
        Ok(())
    }

    // Consult persisted pointers even on an error path. A failed replace or
    // interrupted transaction must never expose the target to garbage collection.
    pub fn clean(&self) -> Result<()> {
        self.verify()?;
        let cfg = load(&self.data)?.context(INVALID)?;
        ensure!(
            cfg.owner_id == self.owner.owner_id && cfg.vault_dir == self.vault,
            OWNER
        );
        cfg.validate()?;
        let intent = self.intent()?;
        for entry in fs::read_dir(self.vault.join("generations"))? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_str().context(UNSAFE)?;
            if Some(name) == cfg.active_generation.as_deref()
                || Some(name) == intent.as_ref().map(|i| i.target_gen.as_str())
                || Some(name)
                    == intent
                        .as_ref()
                        .and_then(|i| i.previous.as_ref())
                        .map(|p| p.target_gen.as_str())
            {
                continue;
            }
            let path = self.path(name)?;
            let id = dir_identity(&path)?;
            auth::verify_dir(&path)?;
            // A terminated Git descendant on Windows may briefly retain its
            // current directory or a pack handle after the job has closed.
            let mut retries = if cfg!(windows) { 20 } else { 0 };
            loop {
                self.verify()?;
                ensure!(dir_identity(&path)? == id, UNSAFE);
                let Err(e) = fs::remove_dir_all(&path) else {
                    break;
                };
                if retries == 0 || !matches!(e.raw_os_error(), Some(5 | 32 | 33 | 145 | 303)) {
                    return Err(e.into());
                }
                retries -= 1;
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Serialize, Deserialize, Eq, PartialEq, Debug)]
pub(super) enum State {
    Pending,
    Attempting,
    Committed,
    RolledBack,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Component {
    pub pre_watermarks: Marks,
    pre_prefix_digests: BTreeMap<String, String>,
    pub target_watermarks: Marks,
    pub state: State,
}

impl Component {
    pub fn new(group: &[String], local: &History, target: &Tree) -> Self {
        let mut result = Self {
            pre_watermarks: Marks::new(),
            pre_prefix_digests: BTreeMap::new(),
            target_watermarks: Marks::new(),
            state: State::Pending,
        };
        for id in group {
            let task = rows(local, id);
            result.pre_watermarks.insert(id.clone(), task.len() as u64);
            result
                .pre_prefix_digests
                .insert(id.clone(), format::prefix(task));
            let end = rows(&target.tasks, id).len();
            // Locally ahead tasks are concurrency guards only. Do not claim
            // that their unpublished suffix has a copy in the vault.
            if end > task.len() {
                result.target_watermarks.insert(id.clone(), end as u64);
            }
        }
        result
    }

    fn outcome(&self, local: &History, target: &Tree) -> Result<Outcome> {
        ensure!(
            !self.target_watermarks.is_empty()
                && self
                    .target_watermarks
                    .keys()
                    .all(|k| self.pre_watermarks.contains_key(k)),
            INVALID
        );
        let (mut complete, mut fork) = (true, false);
        for (id, &pre) in &self.pre_watermarks {
            let have = rows(local, id);
            if pre > have.len() as u64
                || self.pre_prefix_digests.get(id) != Some(&format::prefix(&have[..pre as usize]))
            {
                return Ok(Outcome::Reset);
            }
            if let Some(&n) = self.target_watermarks.get(id) {
                let want = rows(&target.tasks, id);
                ensure!(
                    want.len() as u64 == n && n > pre && !target.forks.contains(id),
                    INVALID
                );
                let differs = have
                    .iter()
                    .zip(want)
                    .skip(pre as usize)
                    .any(|(a, b)| a != b);
                fork |= differs;
                complete &= have.starts_with(want);
            }
        }
        Ok(match self.state {
            State::Committed if !complete => Outcome::Reset,
            State::Committed => Outcome::Applied,
            State::Attempting if complete => Outcome::Applied,
            State::Attempting if !fork => Outcome::Unknown,
            _ => Outcome::Unapplied(fork),
        })
    }
}

#[derive(PartialEq, Debug)]
enum Outcome {
    Applied,
    Unapplied(bool),
    Reset,
    Unknown,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Intent {
    pub database_id: String,
    pub target_gen: String,
    pub target_commit: String,
    pub manifest_digest: String,
    pub components: Vec<Component>,
    pub reanchor: bool,
    // A failed restore must not discard the evidence that required it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<Box<Intent>>,
}

impl Intent {
    pub fn resolve(&mut self, database: &str, local: &History, target: &Tree) -> Result<usize> {
        ensure!(database == self.database_id, RESET);
        let mut uncertain = false;
        let mut forks = 0;
        for component in &mut self.components {
            match component.outcome(local, target)? {
                Outcome::Reset => bail!(RESET),
                Outcome::Unknown => uncertain = true,
                Outcome::Applied => component.state = State::Committed,
                Outcome::Unapplied(fork) => {
                    component.state = State::RolledBack;
                    forks += usize::from(fork);
                }
            }
        }
        ensure!(!uncertain, UNCERTAIN);
        Ok(forks)
    }

    // A preview needs exactly the checkpoint that recovery would persist.
    pub fn project(&self, cfg: &Config, target: &Tree) -> Result<Option<Config>> {
        ensure!(
            !self.components.iter().any(|c| c.state == State::Attempting),
            UNCERTAIN
        );
        let committed = self.components.iter().any(|c| c.state == State::Committed);
        if committed {
            let mut next = cfg.clone();
            if self.reanchor {
                next.reanchor(&self.database_id);
            }
            next.active_generation = Some(self.target_gen.clone());
            next.last_verified_commit = Some(self.target_commit.clone());
            next.manifest_digest = Some(self.manifest_digest.clone());
            next.last_database_id = Some(self.database_id.clone());
            for c in &self.components {
                for (id, &seq) in &c.pre_watermarks {
                    if c.state == State::Committed && c.target_watermarks.contains_key(id) {
                        next.track(id, &target.tasks[id]);
                    } else if seq > 0 {
                        next.local_watermarks.insert(id.clone(), seq);
                        next.local_prefix_digests
                            .insert(id.clone(), c.pre_prefix_digests[id].clone());
                    }
                }
            }
            return Ok(Some(next));
        }
        Ok(None)
    }

    pub fn finish(&self, vault: &Vault, cfg: &mut Config, target: &Tree) -> Result<bool> {
        let next = self.project(cfg, target)?;
        let committed = next.is_some();
        if let Some(next) = next {
            vault.checkpoint(&next)?;
            *cfg = next;
        }
        if !committed && let Some(previous) = &self.previous {
            vault.save_intent(previous)?;
        } else {
            vault.clear_intent()?;
        }
        vault.clean()?;
        Ok(committed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::format::fixture;
    #[test]
    fn ambiguous_commit_requires_prefix_proof() -> Result<()> {
        let target = Tree {
            tasks: History::from([("x".into(), (1..=3).map(|s| fixture("x", s)).collect())]),
            ..Default::default()
        };
        let mut local = History::from([("x".into(), vec![fixture("x", 1)])]);
        let mut c = Component::new(&["x".to_string()], &local, &target);
        assert_eq!(c.outcome(&local, &target)?, Outcome::Unapplied(false));
        c.state = State::Attempting;
        assert_eq!(c.outcome(&local, &target)?, Outcome::Unknown);
        let mut row = fixture("x", 2);
        row.received_at = "2026-10-01T00:00:00.124Z".into();
        local.get_mut("x").unwrap().push(row);
        assert_eq!(c.outcome(&local, &target)?, Outcome::Unapplied(true));
        c.state = State::Committed;
        assert_eq!(c.outcome(&local, &target)?, Outcome::Reset);
        let mut appended = target.tasks.clone();
        appended.get_mut("x").unwrap().push(fixture("x", 4));
        assert_eq!(c.outcome(&appended, &target)?, Outcome::Applied);
        let mut blank = Component::new(&["x".to_string()], &History::new(), &target);
        blank.state = State::Committed;
        assert_eq!(blank.outcome(&History::new(), &target)?, Outcome::Reset);
        for state in [
            State::Pending,
            State::RolledBack,
            State::Attempting,
            State::Committed,
        ] {
            c.state = state;
            assert_eq!(c.outcome(&History::new(), &target)?, Outcome::Reset);
        }
        Ok(())
    }

    #[test]
    fn handle_binding_detects_directory_swap_and_containment() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let data = root.join("local");
        let vault = root.join("vault");
        auth::prepare_dir(&data)?;
        auth::prepare_dir(&vault)?;
        let cfg = Config {
            owner_id: "1".repeat(32),
            vault_dir: vault.clone(),
            branch: "main".into(),
            remote_url: "git@example.org:team/vault".into(),
            ..Default::default()
        };
        assert!(disjoint(&[&root, &vault]).is_err());
        disjoint(&[&data, &vault])?;
        let session = Vault::lock(&data, &cfg, true)?;
        let candidate = session.candidate()?;
        let original = session.path(&candidate)?;
        drop(session);
        fs::rename(&data, root.join("old"))?;
        auth::prepare_dir(&data)?;
        auth::write_private(&data.join("sync.json"), &serde_json::to_vec(&cfg)?)?;
        assert!(Vault::lock(&data, &cfg, false).is_err());
        assert!(original.is_dir());
        Ok(())
    }

    #[test]
    fn cleanup_removes_readonly_packs_and_preserves_both_pinned_generations() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let data = root.join("data");
        let mut cfg = Config {
            owner_id: "1".repeat(32),
            vault_dir: root.join("vault"),
            branch: "main".into(),
            remote_url: "git@example.org:team/vault".into(),
            ..Default::default()
        };
        auth::prepare_dir(&data)?;
        auth::prepare_dir(&cfg.vault_dir)?;
        let vault = Vault::lock(&data, &cfg, true)?;
        let active = vault.candidate()?;
        let target = vault.candidate()?;
        let stale = vault.candidate()?;
        cfg.active_generation = Some(active.clone());
        cfg.last_verified_commit = Some("1".repeat(40));
        cfg.manifest_digest = Some("2".repeat(64));
        vault.checkpoint(&cfg)?;
        vault.save_intent(&Intent {
            database_id: "3".repeat(32),
            target_gen: target.clone(),
            target_commit: "4".repeat(40),
            manifest_digest: "5".repeat(64),
            components: vec![],
            reanchor: false,
            previous: None,
        })?;
        let pack =
            |id: &str| -> Result<PathBuf> { Ok(vault.path(id)?.join("objects/pack/history.pack")) };
        for id in [&active, &target, &stale] {
            let file = pack(id)?;
            fs::create_dir_all(file.parent().unwrap())?;
            fs::write(&file, id)?;
            let mut perms = file.metadata()?.permissions();
            perms.set_readonly(true);
            fs::set_permissions(&file, perms)?;
            assert!(file.metadata()?.permissions().readonly());
        }
        #[cfg(windows)]
        let release = {
            use std::os::windows::fs::OpenOptionsExt;
            let held = OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(pack(&stale)?)?;
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(120));
                drop(held);
            })
        };
        vault.clean()?;
        #[cfg(windows)]
        release.join().unwrap();
        assert!(!vault.path(&stale)?.try_exists()?);
        for id in [&active, &target] {
            assert_eq!(&fs::read_to_string(pack(id)?)?, id);
            assert!(pack(id)?.metadata()?.permissions().readonly());
        }
        Ok(())
    }

    #[test]
    fn only_explicit_authenticated_transports() {
        for url in [
            "ssh://git@host:2222/team/sync",
            "user@git.example:team/a.git",
            "https://example.org/x",
        ] {
            assert!(validate_remote(url).is_ok(), "{url}");
        }
        for url in [
            "http://h/x",
            "https://@h/x",
            "https://u@h/x",
            "https:///u@example.org/repo",
            "https:////u@example.org/repo",
            "https:///example.org",
            "https:///example.org/repo",
            "ssh:///u@example.org/repo",
            "ext::command",
            "git://h/x",
            "ssh://a:b@h/c",
            "-h:x",
            "ssh://-host/x",
            "host:../data",
            "h:/data",
            "git@host:-switch",
            "ssh://host/path?secret",
        ] {
            assert!(validate_remote(url).is_err(), "{url}");
        }
    }
}
