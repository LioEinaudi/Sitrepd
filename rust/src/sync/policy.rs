//! Screen both sides with the local authority. Never redact an event in place.
use crate::{
    protocol::AppError,
    security::{
        self,
        auth::{self, Keys},
        privacy::{self, Registry},
        terminal,
    },
};
use anyhow::{Context, Result, ensure};
use chrono::Utc;
use serde_json::Value;
use std::{path::Path, sync::LazyLock};

pub(crate) fn check(
    keys: &Keys,
    registry: &Registry,
    project: Option<&str>,
    event: &Value,
) -> Result<(), AppError> {
    keys.reject_credentials(event)?;
    screen(registry, project, event)
}

fn screen(registry: &Registry, project: Option<&str>, event: &Value) -> Result<(), AppError> {
    registry.check(event, project, None)?;
    let blocked = || AppError::new(403, "PRIVACY_BLOCKED", "Restricted event");
    static UNVERIFIED: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
        r"(?i)\[restricted\]|\[unverified\]|unverified[ _-]summary|summary[ _-]unverified|未(?:经)?(?:核实|核验|验证)(?:的)?摘要"
    ).unwrap()
    });
    for (key, value) in event.as_object().ok_or_else(blocked)? {
        if matches!(key.as_str(), "task_id" | "parent_task")
            && value.as_str().is_some_and(security::request_task_id)
        {
            continue;
        }
        if auth::any_string(value, &|s| {
            terminal::restricted(s, |text| {
                privacy::sensitive(text)
                    || privacy::restricted_resource(text)
                    || UNVERIFIED.is_match(text)
            })
        }) {
            return Err(blocked());
        }
    }
    Ok(())
}

pub(super) struct Policy {
    keys: Option<Keys>,
    existing: Vec<String>,
    registry: Registry,
    projects: Value,
    now: i64,
}

impl Policy {
    pub fn read(dir: &Path, floor: &str) -> Result<Self> {
        let preview = floor.is_empty();
        let registry = match auth::read_private(&dir.join("privacy.json"))? {
            Some(bytes) => {
                let registry: Registry = serde_json::from_value(
                    privacy::decode_object(&bytes).context("POLICY_CHANGED")?,
                )?;
                ensure!(
                    (preview || registry.floor() == floor)
                        && serde_json::to_vec_pretty(&registry)? == bytes,
                    "POLICY_CHANGED"
                );
                registry
            }
            None if preview => Registry::default(),
            None => anyhow::bail!("POLICY_CHANGED"),
        };
        let mut existing = Vec::new();
        let keys = if preview {
            for name in ["read", "report", "admin", "session", "write"] {
                existing.extend(auth::credential(dir, name)?);
            }
            None
        } else {
            Some(Keys::init(dir, false)?)
        };
        let projects = registry.metadata()["projects"].take();
        Ok(Self {
            keys,
            existing,
            registry,
            projects,
            now: Utc::now().timestamp_millis(),
        })
    }

    pub fn permits(&self, project: Option<&str>, event: &Value) -> bool {
        match &self.keys {
            Some(keys) => check(keys, &self.registry, project, event).is_ok(),
            None => {
                !auth::any_string(event, &|s| self.existing.iter().any(|key| s.contains(key)))
                    && screen(&self.registry, project, event).is_ok()
            }
        }
    }

    pub fn expired(&self, project: Option<&str>, latest: i64) -> bool {
        project
            .and_then(|p| self.projects[p]["retention_days"].as_i64())
            .is_some_and(|days| latest < self.now - days * 86_400_000)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::security::auth::{Scope, prepare_dir, write_private};
    use serde_json::json;

    #[test]
    fn evaluates_current_limits_without_projecting_the_payload() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("private");
        prepare_dir(&dir)?;
        let legacy = auth::random();
        write_private(&dir.join("write.token"), legacy.as_bytes())?;
        let keys = Keys::init(&dir, true)?;
        let mut registry = Registry::load(&dir, None)?;
        let event = json!({"detail":"/tmp/a.log","files":["src/a.rs"],"evidence":"result"});
        let policy = Policy::read(&dir, "standard")?;
        assert!(policy.permits(Some("demo"), &event));
        for scope in [Scope::Read, Scope::Report, Scope::Admin, Scope::Session] {
            let key = keys.key(scope).unwrap();
            assert!(!policy.permits(None, &json!({"files":[key]})));
        }
        for s in [
            legacy.as_str(),
            "admin.token",
            "authorization: header",
            "[Unverified]",
            "未核验摘要",
        ] {
            assert!(!policy.permits(None, &json!({"actor":s})));
        }
        registry.apply(json!({"project":"demo","privacy":{"policy":"standard","allow_files":false,"retention_days":2}}))?;
        let policy = Policy::read(&dir, "standard")?;
        assert!(!policy.permits(Some("demo"), &event));
        assert!(policy.expired(Some("demo"), 0));
        assert!(!policy.expired(Some("demo"), policy.now));
        Ok(())
    }
}
