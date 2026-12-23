//! Policy checks for admission and explicit disclosure. Historical payloads
//! remain byte-for-byte replayable regardless of later changes to rules.
use super::auth::{read_private, write_private};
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

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Registry {
    #[serde(skip)]
    path: PathBuf,
    floor: Level,
    projects: BTreeMap<String, Privacy>,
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

pub(crate) struct HistoricalPolicy {
    registry: Registry,
    project: Option<String>,
    local: Option<String>,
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
}

impl Registry {
    pub(crate) fn current(&self) -> bool {
        let Ok(Some(bytes)) = super::auth::read_bounded(&self.path, 1024 * 1024) else {
            return false;
        };
        serde_json::from_slice::<Self>(&bytes).is_ok_and(|disk| disk.metadata() == self.metadata())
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
            &read_private(&dir.join("privacy.json"))?.context("missing privacy policy")?,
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
        let mut registry: Self = match read_private(&path)? {
            Some(bytes) => serde_json::from_slice(&bytes)
                .ok()
                .context("Invalid privacy.json")?,
            None => Self::default(),
        };
        registry.path = path;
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
        json!(self)
    }

    fn persist(&self) -> Result<()> {
        write_private(&self.path, &serde_json::to_vec_pretty(self)?)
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

#[cfg(test)]
mod tests {
    use super::*;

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
