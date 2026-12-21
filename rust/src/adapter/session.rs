use super::{HostId, NativeSessionCapability, SessionIdCapability, SessionLocator};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeSessionContext {
    pub host: String,
    pub native_session_id: String,
    pub turn_id: Option<String>,
}

pub enum SessionQueryOutput {
    Unsupported,
    // Only the test driver implements native queries so far.
    #[cfg_attr(not(test), allow(dead_code))]
    Supported(Value),
}

pub trait SessionDriver {
    fn explicit(&self, id: &str, turn: Option<&str>) -> Option<NativeSessionContext>;
    fn capture_from_env(&self) -> Option<NativeSessionContext> {
        None
    }
    fn resume_hint(&self, _native_session_id: &str) -> Option<String> {
        None
    }
    fn read_only_query(&self, _locator: &SessionLocator) -> Result<SessionQueryOutput> {
        Ok(SessionQueryOutput::Unsupported)
    }
}

// The same allowlist applies to incoming IDs and IDs restored from storage.
fn safe_id(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

impl HostId {
    pub(super) fn session_id(self) -> Option<SessionIdCapability> {
        // Codex exec-server README (Command metadata) and Claude Code env-vars.
        // A tool call ID does not identify the enclosing turn.
        let env_vars: &[_] = match self {
            Self::Codex => &["CODEX_THREAD_ID"],
            Self::Claude => &["CLAUDE_CODE_SESSION_ID"],
            Self::Agy | Self::Generic => return None,
        };
        Some(SessionIdCapability {
            env_vars,
            explicit_flag_supported: true,
        })
    }

    fn resume_command(self) -> Option<&'static str> {
        match self {
            Self::Codex => Some("codex resume"),
            Self::Claude => Some("claude --resume"),
            Self::Agy | Self::Generic => None,
        }
    }

    pub(super) fn native_session(self) -> NativeSessionCapability {
        NativeSessionCapability {
            can_locate: true,
            can_emit_resume_hint: self.resume_command().is_some(),
            ..Default::default()
        }
    }

    fn capture(self, get: impl Fn(&str) -> Option<String>) -> Option<NativeSessionContext> {
        let id = self
            .session_id()?
            .env_vars
            .iter()
            .find_map(|name| get(name))?;
        self.explicit(&id, None)
    }
}

impl SessionDriver for HostId {
    fn explicit(&self, id: &str, turn: Option<&str>) -> Option<NativeSessionContext> {
        (safe_id(id) && turn.is_none_or(safe_id)).then(|| NativeSessionContext {
            host: self.name().to_owned(),
            native_session_id: id.to_owned(),
            turn_id: turn.map(str::to_owned),
        })
    }

    fn capture_from_env(&self) -> Option<NativeSessionContext> {
        self.capture(|name| std::env::var(name).ok())
    }

    fn resume_hint(&self, native_session_id: &str) -> Option<String> {
        let command = self.resume_command()?;
        safe_id(native_session_id).then(|| format!("{command} {native_session_id}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::AdapterRegistry;

    #[test]
    fn builtin_drivers_match_advertised_capabilities() -> Result<()> {
        let registry = AdapterRegistry::builtin();
        assert!(registry.find("unknown").is_none());
        for (name, command) in [
            ("codex", Some("codex resume abc_1.2-3")),
            ("claude", Some("claude --resume abc_1.2-3")),
            ("agy", None),
            ("generic", None),
        ] {
            let host = registry.find(name).unwrap();
            let caps = host.capabilities().native_session;
            let driver = host.session().unwrap();
            let locator = driver.explicit("abc_1.2-3", Some("turn-1")).unwrap();
            assert_eq!(locator.host, name);
            assert_eq!(locator.turn_id.as_deref(), Some("turn-1"));
            assert!(caps.can_locate);
            assert!(!caps.can_read_only_query);
            assert!(matches!(
                driver.read_only_query(&locator)?,
                SessionQueryOutput::Unsupported
            ));
            assert_eq!(caps.can_emit_resume_hint, command.is_some());
            assert_eq!(
                driver.resume_hint(&locator.native_session_id).as_deref(),
                command
            );
        }
        Ok(())
    }

    #[test]
    fn only_reads_documented_host_variables() {
        for (id, variable) in [
            (HostId::Codex, "CODEX_THREAD_ID"),
            (HostId::Claude, "CLAUDE_CODE_SESSION_ID"),
        ] {
            let captured = id.capture(|key| {
                assert_eq!(key, variable);
                Some("session-1".into())
            });
            assert_eq!(captured, id.explicit("session-1", None));
            assert_eq!(id.capture(|_| None), None);
            assert_eq!(id.capture(|_| Some("--last".into())), None);
        }
        for id in [HostId::Agy, HostId::Generic] {
            assert_eq!(id.capture(|_| panic!("unexpected environment read")), None);
        }
    }

    #[test]
    fn unsafe_ids_never_reach_a_command() {
        assert!(safe_id(&"a".repeat(128)));
        for bad in [
            "",
            "--last",
            "-r",
            ".file",
            "a b",
            "a\n",
            "a\0b",
            "a\tb",
            "a&b",
            "a|b",
            "a;b",
            "a%var%",
            "a$(cmd)",
            "a\"b",
            "a'b",
            "a/b",
            "a\\b",
            "a\x60cmd\x60",
            "a中",
            &"a".repeat(129),
        ] {
            for host in AdapterRegistry::builtin().hosts() {
                let driver = host.session().unwrap();
                assert_eq!(driver.explicit(bad, None), None);
                assert_eq!(driver.explicit("safe", Some(bad)), None);
                assert_eq!(driver.resume_hint(bad), None);
            }
        }
    }
}
