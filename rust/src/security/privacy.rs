//! Policy checks for admission and explicit disclosure. Historical payloads
//! remain byte-for-byte replayable regardless of later changes to rules.
use super::auth::{read_bounded, write_private};
use crate::protocol::{AppError, valid_text};
use anyhow::{Context, Result, ensure};
use regex::{Regex, RegexSet};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env,
    path::{Path, PathBuf},
    sync::LazyLock,
};

const RULES: &[(&str, &str)] = &[
    (
        "private_key",
        r"-----BEGIN (?:[A-Z0-9-]+ )*PRIVATE KEY(?: BLOCK)?-----",
    ),
    (
        "github",
        r"gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}",
    ),
    (
        "api_token",
        r"sk-(?:proj|ant)-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{48}",
    ),
    ("aws", r"(?:AKIA|ASIA)[0-9A-Z]{16}"),
    ("google", r"AIza[0-9A-Za-z_-]{35}"),
    ("slack", r"xox[baprs]-[0-9A-Za-z-]{24,}"),
    ("stripe", r"[rs]k_live_[0-9A-Za-z]{24,}"),
    ("gitlab", r"glpat-[A-Za-z0-9_-]{20,}"),
    ("huggingface", r"hf_[A-Za-z]{34}"),
    ("npm", r"npm_[A-Za-z0-9]{36}"),
    ("pypi", r"pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}"),
    (
        "auth_header",
        r"(?i)authorization\s*:\s*(?:bearer\s+\S{16,}|basic\s+[A-Za-z0-9+/=]{8,})",
    ),
    ("auth_header", r"(?i)bearer\s+[A-Za-z0-9._~+/-]{24,}"),
    (
        "jwt",
        r"eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
    ),
    (
        "credential_url",
        r"(?i)(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|https?)://[^/\s:@]+:[^/\s@]+@",
    ),
];

static SECRETS: LazyLock<RegexSet> =
    LazyLock::new(|| RegexSet::new(RULES.iter().map(|rule| rule.1)).unwrap());

static ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(?:api_key|api_secret|access_token|refresh_token|client_secret|private_key|db_password|password)\s*[:=]\s*["']?([^\s"']{12,})"#).unwrap()
});

fn secret_kind(text: &str) -> Option<&'static str> {
    if SECRETS.is_match(text) {
        return SECRETS.matches(text).iter().next().map(|i| RULES[i].0);
    }
    ASSIGNMENT
        .captures_iter(text)
        .any(|m| {
            let value = m[1].to_ascii_lowercase();
            !(value.starts_with('<') && value.ends_with('>')
                || ["redacted", "example", "dummy", "placeholder", "your_"]
                    .iter()
                    .any(|prefix| value.starts_with(prefix)))
        })
        .then_some("secret_assignment")
}

pub fn sensitive(text: &str) -> bool {
    secret_kind(text).is_some()
}

pub(crate) fn unsafe_file(path: &str) -> bool {
    // Check both syntaxes independent of the daemon's host OS. Never resolve
    // paths against the local disk. Allow internal normalization (src/../lib).
    let path = path.trim().to_ascii_lowercase();
    if path.starts_with(['/', '\\', '~']) || path.starts_with("file:") {
        return true;
    }
    let mut depth = 0;
    for part in path.split(['/', '\\']) {
        let part = part.trim_end_matches(' ');
        match part {
            "" | "." => continue,
            ".." if depth == 0 => return true,
            ".." => {
                depth -= 1;
                continue;
            }
            _ => depth += 1,
        }
        let name = part.trim_end_matches('.');
        if part.as_bytes().get(1) == Some(&b':')
            || matches!(name, ".ssh" | ".aws")
            || [".env", "id_rsa", "credentials"]
                .iter()
                .any(|p| name.starts_with(p))
            || [".pem", ".key", ".token"].iter().any(|p| name.ends_with(p))
        {
            return true;
        }
    }
    false
}

// Prose also contains routes and URLs. Prefer filesystem signals (home,
// drives, UNC, well-known roots, or absolute filenames) over a bare slash.
static PROSE_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)(?:^|[^a-z0-9_./\\-])(?:",
        r"file:/|~(?:[\w.-]*[/\\]|$|\s)|[a-z]:[/\\]|\\\\[^\\\s]+\\|\\users\\|",
        r"/(?:users|home|root|tmp|etc|var|opt|usr|private|volumes|applications|library|system|",
        r"mnt|media|srv|bin|sbin|lib|dev|proc|sys|run|boot|workspace|workspaces|data)(?:/|\s|$)|",
        r"/(?:[^/\s]+/)*[^/\s]*\.[a-z0-9]{1,10}\b)",
    ))
    .unwrap()
});

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Minimal,
    #[default]
    Standard,
    Strict,
}

impl Level {
    pub fn configured(flag: Option<&str>) -> Result<Option<Self>> {
        if let Some(value) = flag {
            return Self::parse(value).map(Some);
        }
        env::var_os("SITREPD_PRIVACY")
            .map(|value| Self::parse(value.to_str().context("Invalid SITREPD_PRIVACY")?))
            .transpose()
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "minimal" => Ok(Self::Minimal),
            "standard" => Ok(Self::Standard),
            "strict" => Ok(Self::Strict),
            _ => anyhow::bail!("Privacy must be minimal, standard or strict."),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Privacy {
    pub policy: Level,
    #[serde(skip_serializing_if = "Option::is_none")]
    allow_files: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    allow_detail: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail_max: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    evidence_max: Option<usize>,
    // Metadata only. Deleting individual events would create holes in seq.
    #[serde(skip_serializing_if = "Option::is_none")]
    retention_days: Option<u32>,
}

impl Privacy {
    pub(crate) fn hint(s: &str) -> Result<Self, AppError> {
        Level::parse(s)
            .map(|policy| Privacy {
                policy,
                ..Privacy::default()
            })
            .or_else(|_| serde_json::from_str(s))
            .map_err(|_| AppError::new(400, "INVALID_POLICY", "无效的隐私设置"))
    }

    fn permits(&self, event: &Value) -> bool {
        let within = |field: &str, cap: Option<usize>| {
            event[field]
                .as_str()
                .zip(cap)
                .is_none_or(|(s, n)| s.encode_utf16().count() <= n)
        };
        (self.allow_files != Some(false) || event.get("files").is_none())
            && (self.allow_detail != Some(false) || event.get("detail").is_none())
            && within("detail", self.detail_max)
            && within("evidence", self.evidence_max)
    }
}

const REGISTRY_LIMIT: u64 = 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct RecallGrants {
    v: u8,
    database_id: String,
    #[serde(default)]
    sources: BTreeMap<String, RecallSource>,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct RecallSource {
    #[serde(default)]
    pub file_signals: bool,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Registry {
    #[serde(skip)]
    path: PathBuf,
    floor: Level,
    projects: BTreeMap<String, Privacy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recall: Option<RecallGrants>,
}

pub fn valid_project(project: &str) -> bool {
    valid_text(project, 64) && !super::unsafe_diagnostic(project)
}

static CREDENTIAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:cookie|token|secret|password|authorization|tab_proof|sitrepd_(?:ro|pair)_\d+)\s*[:=]|\bbearer\s+\S+"
    ).unwrap()
});

/// Text-only checks, including for paths supplied as data. Never probe a
/// referenced resource, even if it appears to be a local credential.
pub(crate) fn restricted_resource(text: &str) -> bool {
    static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(?:read|report|admin|session|write)\.token|session-links\.sqlite|(?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]"#).unwrap()
    });
    PRIVATE.is_match(text) || CREDENTIAL.is_match(text) || super::unsafe_diagnostic(text)
}

pub(crate) fn restricted_text(text: &str) -> bool {
    restricted_resource(text) || PROSE_PATH.is_match(text)
}

/// File hints have their own policy. Prose must never carry paths through
/// the text projection, even on a host with different path separators.
pub(crate) fn restricted_recall_prose(text: &str) -> bool {
    static PRIVATE_NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:\.env|id_rsa|credentials|",
            r"(?:\.pem|\.key|\.token|\.ssh|\.aws)(?:$|[^a-z0-9_])|(?:^|[^\w])\.\.?/)"
        ))
        .unwrap()
    });
    static HTTP_VERSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^[^\x00-\x7F]*http/[0-9]+\.[0-9]+[^\x00-\x7F]*$").unwrap()
    });
    if text.chars().any(super::terminal::control)
        || super::terminal::restricted(text, restricted_text)
        || text.contains('\\')
        || PRIVATE_NAME.is_match(text)
    {
        return true;
    }
    // A single slash between prose words or numeric ratios is ambiguous.
    // Withhold absolute paths, nested paths and file-like components.
    if !text.contains('/') {
        return false;
    }
    // A Latin directory may touch Chinese prose on either side. Check both
    // word boundaries so a script change cannot hide a path.
    let path = |word: &str| {
        let token = word.trim_end_matches('.');
        let Some((dir, name)) = token.split_once('/') else {
            return false;
        };
        if HTTP_VERSION.is_match(token) {
            return false;
        }
        token != "/"
            && (dir.is_empty()
                || name.is_empty()
                || name.contains('/')
                || token.contains('.')
                || matches!(
                    dir.to_ascii_lowercase().as_str(),
                    "src" | "lib" | "bin" | "docs" | "config" | "tests"
                ))
    };
    text.split(|c: char| !(c.is_alphanumeric() || "._-/".contains(c)))
        .any(path)
        || text
            .split(|c: char| !(c.is_ascii_alphanumeric() || "._-/".contains(c)))
            .any(path)
}

pub(crate) struct HistoricalPolicy {
    registry: Registry,
    project: Option<String>,
    local: Option<String>,
    caller: Option<Privacy>,
}

impl HistoricalPolicy {
    pub fn new(health: &Value, project: Option<&str>, local: Option<&Privacy>) -> Result<Self> {
        let registry: Registry = serde_json::from_value(health["privacy"].clone())?;
        ensure!(
            registry.metadata() == health["privacy"]
                && health["privacy_policy"] == registry.floor()
                && registry.projects.keys().all(|p| valid_project(p))
                && project.is_none_or(valid_project)
        );
        Self::strict(registry, project, local)
    }

    pub fn from_registry(
        registry: &Registry,
        project: &str,
        local: Option<&Privacy>,
    ) -> Result<Self> {
        Self::for_task(registry, Some(project), local)
    }

    pub fn for_task(
        registry: &Registry,
        project: Option<&str>,
        local: Option<&Privacy>,
    ) -> Result<Self> {
        ensure!(project.is_none_or(valid_project));
        Self::strict(registry.clone(), project, local)
    }

    fn strict(
        mut registry: Registry,
        project: Option<&str>,
        local: Option<&Privacy>,
    ) -> Result<Self> {
        registry.floor = Level::Strict;
        Ok(Self {
            registry,
            project: project.map(str::to_owned),
            local: local.map(serde_json::to_string).transpose()?,
            caller: None,
        })
    }

    pub fn permits(&self, event: &Value) -> bool {
        self.registry
            .check(event, self.project.as_deref(), self.local.as_deref())
            .is_ok()
            && event.as_object().is_some_and(|fields| {
                fields.iter().all(|(key, value)| {
                    // The server-generated task binding never appears in any projection.
                    if key == "task_id" && value.as_str().is_some_and(super::request_task_id) {
                        return true;
                    }
                    !super::auth::any_string(value, &|s| {
                        super::terminal::restricted(s, restricted_text)
                    })
                })
            })
    }

    pub(crate) fn for_recall(
        registry: &Registry,
        project: &str,
        local: Option<&Privacy>,
        caller: Option<&str>,
    ) -> Result<Self> {
        ensure!(valid_project(project));
        // Copy just the two relevant policies, never the grant map.
        let mut source = Registry::default();
        if let Some(policy) = registry.projects.get(project) {
            source.projects.insert(project.to_owned(), policy.clone());
        }
        let mut policy = Self::strict(source, Some(project), local)?;
        policy.caller = caller.and_then(|name| registry.projects.get(name)).cloned();
        Ok(policy)
    }

    pub(crate) fn permits_recall(&self, event: &Value) -> bool {
        self.caller.as_ref().is_none_or(|p| p.permits(event))
            && self.permits(event)
            && event.as_object().is_some_and(|fields| {
                fields.iter().all(|(key, value)| {
                    if key == "task_id" && value.as_str().is_some_and(super::request_task_id) {
                        return true;
                    }
                    if key == "files" {
                        !super::auth::any_string(value, &|s| {
                            s.chars().any(super::terminal::control)
                        })
                    } else {
                        !super::auth::any_string(value, &restricted_recall_prose)
                    }
                })
            })
    }
}

impl Registry {
    pub(crate) fn current(&self) -> bool {
        let Ok(Some(bytes)) = read_bounded(&self.path, REGISTRY_LIMIT) else {
            return false;
        };
        // We always publish the same canonical private encoding. Comparing it
        // also detects duplicate keys and explicit nulls inserted on disk.
        serde_json::to_vec_pretty(self).is_ok_and(|expected| expected == bytes)
    }

    // Use only the registry returned by authenticated full health. An
    // out-of-date or unparseable local copy cannot authorize persistence.
    pub(crate) fn evaluate(
        dir: &Path,
        health: &Value,
        event: &Value,
        project: Option<&str>,
        local: Option<&Privacy>,
    ) -> Result<()> {
        let sensitive = || AppError::new(400, "SECRET_DETECTED", "Unsafe outbox content");
        ensure!(
            !super::auth::any_string(event, &|s| CREDENTIAL.is_match(s)),
            sensitive()
        );
        let policy: Self = serde_json::from_value(health["privacy"].clone())?;
        let disk: Self = serde_json::from_slice(
            &read_bounded(&dir.join("privacy.json"), REGISTRY_LIMIT)?
                .context("missing privacy policy")?,
        )?;
        ensure!(
            policy.metadata() == disk.metadata()
                && policy.projects.keys().all(|p| valid_project(p))
        );
        let hint = local.map(serde_json::to_string).transpose()?;
        policy.check(event, project, hint.as_deref())?;
        for (key, value) in event.as_object().context("invalid event")? {
            if key == "task_id" && value.as_str().is_some_and(super::request_task_id) {
                continue;
            }
            ensure!(
                !super::auth::any_string(value, &super::unsafe_diagnostic),
                sensitive()
            );
        }
        Ok(())
    }

    pub fn load(dir: &Path, floor: Option<Level>) -> Result<Self> {
        let path = dir.join("privacy.json");
        let mut registry: Self = match read_bounded(&path, REGISTRY_LIMIT)? {
            Some(bytes) => decode_object(&bytes)
                .and_then(|v| serde_json::from_value(v).ok())
                .context("Invalid privacy.json")?,
            None => Self::default(),
        };
        registry.path = path;
        if let Some(grants) = &registry.recall {
            ensure!(
                grants.v == 1
                    && super::auth::hex(&grants.database_id, 64)
                    && grants.sources.keys().all(|p| valid_source(p)),
                "Invalid recall grants"
            );
            if grants.sources.is_empty()
                || crate::outbox::database_id(dir).ok().as_ref() != Some(&grants.database_id)
            {
                registry.recall = None;
            }
        }
        ensure!(
            registry.projects.keys().all(|p| valid_project(p)),
            "Invalid project in privacy.json"
        );
        if let Some(level) = floor {
            registry.floor = level;
        }
        registry.persist()?;
        Ok(registry)
    }

    pub fn floor(&self) -> &'static str {
        match self.floor {
            Level::Minimal => "minimal",
            Level::Standard => "standard",
            Level::Strict => "strict",
        }
    }

    pub fn metadata(&self) -> Value {
        json!({"floor":self.floor,"projects":self.projects})
    }

    fn persist(&self) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(self)?;
        ensure!(
            bytes.len() as u64 <= REGISTRY_LIMIT,
            "Privacy registry exceeds 1 MiB"
        );
        write_private(&self.path, &bytes)
    }

    pub(crate) fn recall_sources(
        &self,
        database_id: &str,
    ) -> Option<&BTreeMap<String, RecallSource>> {
        self.recall
            .as_ref()
            .filter(|g| g.v == 1 && g.database_id == database_id && !g.sources.is_empty())
            .map(|g| &g.sources)
    }

    pub(crate) fn recall_configured(&self, database_id: &str) -> bool {
        self.recall_sources(database_id).is_some()
    }

    fn revoke(&mut self, project: &str) {
        if let Some(grants) = &mut self.recall {
            grants.sources.remove(project);
            if grants.sources.is_empty() {
                self.recall = None;
            }
        }
    }

    pub(crate) fn apply_recall(
        &mut self,
        body: Value,
        database_id: &str,
        enabled: bool,
    ) -> Result<bool, AppError> {
        #[derive(Deserialize)]
        #[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
        enum Change {
            Grant {
                project: String,
                #[serde(default)]
                file_signals: bool,
            },
            Revoke {
                project: String,
            },
            RevokeAll {},
        }
        let invalid = || AppError::new(400, "INVALID_POLICY", "Invalid recall grant");
        let change = serde_json::from_value(body).map_err(|_| invalid())?;
        let mut updated = self.clone();
        if updated.recall_sources(database_id).is_none() {
            updated.recall = None;
        }
        match change {
            Change::Grant {
                project,
                file_signals,
            } if valid_source(&project) => {
                if !enabled {
                    return Err(recall_disabled());
                }
                let grants = updated.recall.get_or_insert_with(|| RecallGrants {
                    v: 1,
                    database_id: database_id.to_owned(),
                    sources: BTreeMap::new(),
                });
                grants
                    .sources
                    .insert(project, RecallSource { file_signals });
            }
            Change::Revoke { project } if valid_source(&project) => updated.revoke(&project),
            Change::RevokeAll {} => updated.recall = None,
            _ => return Err(invalid()),
        }
        if !self.current() {
            return Err(recall_unavailable());
        }
        if self.recall == updated.recall {
            return Ok(false);
        }
        updated.persist().map_err(|_| AppError::internal())?;
        *self = updated;
        Ok(true)
    }

    pub fn apply(&mut self, body: Value) -> Result<Value, AppError> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Update {
            project: String,
            privacy: Privacy,
        }

        let invalid = || AppError::new(400, "INVALID_POLICY", "无效的项目或隐私设置");
        let Update { project, privacy } = serde_json::from_value(body).map_err(|_| invalid())?;
        if !valid_project(&project) {
            return Err(invalid());
        }
        // The caller holds the same store lock as event admission. Publish
        // before switching policies so a failed write cannot lower a limit.
        let mut updated = self.clone();
        if self.recall.is_some() && !self.current() {
            return Err(recall_unavailable());
        }
        if self.projects.get(&project) != Some(&privacy) {
            updated.revoke(&project);
        }
        updated.projects.insert(project, privacy);
        updated.persist().map_err(|_| AppError::internal())?;
        *self = updated;
        Ok(json!({"ok": true}))
    }

    pub fn check(
        &self,
        event: &Value,
        project: Option<&str>,
        hint: Option<&str>,
    ) -> Result<(), AppError> {
        // parse_payload established a flat v1 object of scalars + files[].
        let mut files = event["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str);
        if let Some(kind) = event
            .as_object()
            .ok_or_else(AppError::internal)?
            .values()
            .filter_map(Value::as_str)
            .chain(files.clone())
            .find_map(secret_kind)
        {
            return Err(AppError::new(400, "SECRET_DETECTED", kind));
        }
        let mut level = self.floor;
        let hint = hint.map(Privacy::hint).transpose()?;
        let registered = project.and_then(|p| self.projects.get(p));
        let blocked = || AppError::new(400, "PRIVACY_BLOCKED", "简报超出隐私策略允许的范围");
        // Conjunction implements AND on allowances and MIN on each cap.
        for privacy in registered.into_iter().chain(hint.as_ref()) {
            level = level.max(privacy.policy);
            if !privacy.permits(event) {
                return Err(blocked());
            }
        }
        if (level >= Level::Standard && files.any(unsafe_file))
            || (level == Level::Strict
                && ["text", "detail", "next", "evidence"]
                    .iter()
                    .any(|k| event[*k].as_str().is_some_and(|s| PROSE_PATH.is_match(s))))
        {
            return Err(blocked());
        }
        Ok(())
    }
}

/// Parsing into a map alone silently keeps the last of duplicate keys.
/// Count structural colons before and after decoding, including nested objects.
pub(crate) fn decode_object(bytes: &[u8]) -> Option<Value> {
    fn members(bytes: &[u8]) -> usize {
        let mut string = false;
        let mut iter = bytes.iter();
        let mut n = 0;
        while let Some(byte) = iter.next() {
            match byte {
                b'"' => string = !string,
                b'\\' if string => {
                    iter.next();
                }
                b':' if !string => n += 1,
                _ => {}
            }
        }
        n
    }
    let value: Value = serde_json::from_slice(bytes).ok()?;
    (value.is_object() && members(bytes) == members(&serde_json::to_vec(&value).ok()?))
        .then_some(value)
}

pub(crate) fn valid_source(project: &str) -> bool {
    valid_project(project)
        && project.trim() == project
        && !project.chars().any(super::terminal::control)
}

pub(crate) fn recall_disabled() -> AppError {
    AppError::new(
        403,
        "RECALL_DISABLED",
        "Cross-project recall is not enabled on this service.",
    )
}

pub(crate) fn recall_unavailable() -> AppError {
    AppError::new(
        503,
        "RECALL_UNAVAILABLE",
        "Recall history or policy changed.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recall_grants_are_private_bound_and_revocable() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("service");
        super::super::auth::prepare_dir(&dir)?;
        let path = dir.join("sitrepd.sqlite");
        std::fs::write(&path, "")?;
        let database = crate::outbox::database_id(&dir)?;
        let mut registry = Registry::load(&dir, None)?;
        let apply = json!({"project":"Vault","privacy":{"policy":"standard"}});
        registry.apply(apply.clone())?;
        let before = registry.metadata();
        let grant = json!({"op":"grant","project":"Vault","file_signals":true});
        assert_eq!(
            registry
                .apply_recall(grant.clone(), &database, false)
                .unwrap_err()
                .code,
            "RECALL_DISABLED"
        );
        assert!(registry.apply_recall(grant.clone(), &database, true)?);
        assert!(!registry.apply_recall(grant.clone(), &database, true)?);
        assert!(registry.current());
        assert_eq!(registry.metadata(), before);
        assert!(!registry.recall_configured("other"));
        registry.apply(apply)?;
        assert!(registry.recall_sources(&database).unwrap()["Vault"].file_signals);
        registry.apply(json!({"project":"Vault","privacy":{"policy":"strict"}}))?;
        assert!(!registry.recall_configured(&database));
        assert!(registry.apply_recall(grant, &database, true)?);
        let mut reloaded = Registry::load(&dir, None)?;
        assert!(reloaded.recall_configured(&database));
        assert!(reloaded.apply_recall(json!({"op":"revoke_all"}), &database, false)?);
        assert!(!registry.current());
        assert!(
            registry
                .apply_recall(json!({"op":"grant","project":"Other"}), &database, true)
                .is_err()
        );
        assert!(reloaded.apply_recall(
            json!({"op":"grant","project":"Another"}),
            &database,
            true
        )?);
        std::fs::rename(&path, dir.join("original"))?;
        std::fs::write(&path, "")?;
        assert!(Registry::load(&dir, None)?.recall.is_none());
        Ok(())
    }

    #[test]
    fn registry_size_and_ambiguous_input_fail_closed() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("service");
        super::super::auth::prepare_dir(&dir)?;
        let registry = Registry::load(&dir, None)?;
        let mut large = registry.clone();
        large
            .projects
            .insert("x".repeat(REGISTRY_LIMIT as usize), Privacy::default());
        assert!(large.persist().is_err());
        assert!(registry.current());
        write_private(&registry.path, &vec![b' '; REGISTRY_LIMIT as usize + 1])?;
        assert!(!registry.current());
        assert!(Registry::load(&dir, None).is_err());
        assert!(decode_object(br#"{"a":{"x":true,"\u0078":false}}"#).is_none());
        assert!(decode_object(br#"{"a":"a:b\"c"}"#).is_some());
        Ok(())
    }

    #[test]
    fn recall_screens_paths_hidden_fields_and_caller_policy() -> Result<()> {
        for s in [
            "foo/bar.rs",
            "修改了src/auth模块",
            "检查/etc配置",
            "Updated Src/auth",
            r"a\b\c.ts",
            "./script.sh",
            "../config.toml",
            "a/b/c",
            "查看.env.dev",
            "id_rsa.pub",
            "credentials.json",
            "backup.pem",
            "cert.key",
            "write.token",
            "/home/dev",
            "private\u{202e}data",
            "queue\x1b",
            "token=abc",
        ] {
            assert!(restricted_recall_prose(s), "{s}");
        }
        for s in [
            "p95 < 300 ms",
            "HTTP/1.1 read/write",
            "采用HTTP/1.1协议后延迟下降",
            "查看/修改",
            "读写延迟降低了 30%",
            "2/3 checks passed",
        ] {
            assert!(!restricted_recall_prose(s), "{s}");
        }
        let mut registry = Registry::default();
        registry.projects.insert(
            "Caller".into(),
            Privacy {
                allow_files: Some(false),
                ..Default::default()
            },
        );
        let policy = HistoricalPolicy::for_recall(&registry, "Source", None, Some("Caller"))?;
        assert!(policy.permits_recall(&json!({"text":"roll back"})));
        assert!(!policy.permits_recall(&json!({"files":["lib.rs"]})));
        assert!(!policy.permits_recall(&json!({"detail":"check foo/log.txt"})));
        Ok(())
    }

    #[test]
    fn strict_policy_accepts_all_bundled_fixtures() {
        let registry = Registry {
            floor: Level::Strict,
            ..Registry::default()
        };
        for reports in [
            include_str!("../../../demo/project-en.ndjson"),
            include_str!("../../../demo/project-zh.ndjson"),
            include_str!("../../../demo/fusion.ndjson"),
        ] {
            for line in reports.lines() {
                let event: Value = serde_json::from_str(line).unwrap();
                registry.check(&event, None, None).unwrap();
            }
        }
    }

    #[test]
    fn export_conjoins_strict_floor_original_project_and_workspace() {
        let mut health = json!({"privacy_policy":"minimal","privacy":{
            "floor":"minimal", "projects":{"original":{"policy":"minimal","allow_files":false}}
        }});
        let local = Privacy {
            detail_max: Some(2),
            ..Privacy::default()
        };
        let policy = HistoricalPolicy::new(&health, Some("original"), Some(&local)).unwrap();
        assert!(policy.permits(&json!({"detail":"🙂"})));
        assert!(!policy.permits(&json!({"detail":"🙂!"})));
        assert!(!policy.permits(&json!({"files":["lib.rs"]})));
        for text in [
            "private /home/name",
            "read.token",
            "ADMIN.TOKEN",
            "session.token",
            "write.token",
            "report.token",
            "session-links.sqlite-shm",
            "password=x",
            &"F".repeat(64),
        ] {
            assert!(!policy.permits(&json!({"actor":text})));
        }
        health["privacy"]["projects"]["original"]["allow_files"] = Value::Null;
        assert!(HistoricalPolicy::new(&health, None, None).is_err());
        assert!(HistoricalPolicy::new(&Value::Null, None, None).is_err());
    }

    #[test]
    fn failed_registry_write_does_not_relax_policy() {
        let tmp = tempfile::tempdir().unwrap();
        let mut registry = Registry {
            path: tmp.path().to_owned(), // a directory cannot be replaced as a private file
            ..Registry::default()
        };
        registry.projects.insert(
            "local".into(),
            Privacy {
                policy: Level::Strict,
                ..Privacy::default()
            },
        );
        assert!(
            registry
                .apply(json!({"project":"local","privacy":{"policy":"minimal"}}))
                .is_err()
        );
        assert_eq!(
            registry
                .check(&json!({"text":"位于/home/dev"}), Some("local"), None)
                .unwrap_err()
                .code,
            "PRIVACY_BLOCKED"
        );
    }
}
