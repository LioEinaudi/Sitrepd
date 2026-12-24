//! Session metadata never enters the event protocol. The daemon enforces its
//! own policy before opening the sidecar, independently of client preferences.
mod commands;
mod storage;

use crate::{
    adapter::{AdapterRegistry, HostAdapter, NativeSessionContext, SessionQueryOutput},
    args::Args,
    config::Endpoint,
    project::Config,
    protocol::{AppError, reserved_event_id, valid_id, valid_rollover_request},
    security::{self, auth},
    store::Store,
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use tokio::sync::OwnedMutexGuard;

pub use commands::{capture, post_commit, post_rollover, requested, rollover_claim, run, tool};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct Trace {
    pub enabled: bool,
    pub allow_read_query: bool,
}

pub fn disabled() -> AppError {
    AppError::new(
        403,
        "SESSION_TRACE_DISABLED",
        "Session tracing is disabled.",
    )
}

fn invalid() -> AppError {
    AppError::new(
        400,
        "INVALID_SESSION",
        "Invalid session host, identifier or selector.",
    )
}

impl Trace {
    pub fn server(opts: &Args) -> Result<Self> {
        let set = |flag, key| opts.has(flag) || std::env::var(key).as_deref() == Ok("1");
        let enabled = set("session-trace", "SITREPD_SESSION_TRACE");
        let allow_read_query = set("allow-session-query", "SITREPD_ALLOW_SESSION_QUERY");
        ensure!(
            enabled || !allow_read_query,
            "Session queries require --session-trace"
        );
        Ok(Self {
            enabled,
            allow_read_query,
        })
    }

    // Reads always require the selected server's own grants. An explicit
    // workspace restriction applies even to a different CLI or MCP endpoint.
    pub fn local(config: Option<&Config>) -> Option<Self> {
        let config = config?;
        if !config.enabled {
            return Some(Self::default());
        }
        config.session_trace
    }

    // Never forward project grants or capture host IDs for another service.
    pub fn workspace(config: Option<&Config>, endpoint: &Endpoint) -> Option<Self> {
        if config.is_some_and(|cfg| !cfg.matches(endpoint)) {
            return Some(Self::default());
        }
        Self::local(config)
    }

    pub fn health(info: &Value) -> Self {
        serde_json::from_value(info["session_trace"].clone()).unwrap_or_default()
    }

    pub fn state(self) -> &'static str {
        if !self.enabled {
            "disabled"
        } else if self.allow_read_query {
            "enabled (locate + read-query)"
        } else {
            "enabled (locate only)"
        }
    }

    pub fn locate(self) -> Result<(), AppError> {
        if self.enabled {
            Ok(())
        } else {
            Err(disabled())
        }
    }

    fn authorize(self, action: Action) -> Result<(), AppError> {
        self.locate()?;
        if action == Action::Query && !self.allow_read_query {
            return Err(AppError::new(
                403,
                "SESSION_QUERY_DISABLED",
                "Read-only session queries require separate permission.",
            ));
        }
        Ok(())
    }
}

pub fn configure(opts: &Args, current: &mut Option<Trace>) -> Result<()> {
    let mut trace = current.unwrap_or_default();
    let mut changed = false;
    for (flag, off, field) in [
        ("session-trace", "no-session-trace", &mut trace.enabled),
        (
            "allow-session-query",
            "no-allow-session-query",
            &mut trace.allow_read_query,
        ),
    ] {
        ensure!(
            !(opts.has(flag) && opts.has(off)),
            "Conflicting session flags"
        );
        if opts.has(flag) || opts.has(off) {
            *field = opts.has(flag);
            changed = true;
        }
    }
    if changed {
        ensure!(
            trace.enabled || !opts.has("allow-session-query"),
            "Enable session tracing before allowing queries"
        );
        trace.allow_read_query &= trace.enabled;
        *current = Some(trace);
    }
    Ok(())
}

fn context(host: &str, id: &str, turn: Option<&str>) -> Result<NativeSessionContext, AppError> {
    if [Some(host), Some(id), turn]
        .into_iter()
        .flatten()
        .any(security::unsafe_diagnostic)
    {
        return Err(AppError::new(
            400,
            "SECRET_DETECTED",
            "Sensitive session identifier.",
        ));
    }
    AdapterRegistry::builtin()
        .find(host)
        .and_then(|h| h.session())
        .and_then(|driver| driver.explicit(id, turn))
        .ok_or_else(invalid)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Link {
    task_id: String,
    event_id: String,
    host: String,
    native_session_id: String,
    turn_id: Option<String>,
}

fn link_conflict() -> AppError {
    AppError::new(409, "SESSION_LINK_CONFLICT", "该事件无法关联指定会话或轮次")
}

pub fn link(dir: &Path, store: &Store, body: Value) -> Result<Value, AppError> {
    let link: Link = serde_json::from_value(body).map_err(|_| invalid())?;
    if reserved_event_id(&link.event_id) {
        return Err(link_conflict());
    }
    if !valid_id(&link.task_id) || !valid_id(&link.event_id) {
        return Err(invalid());
    }
    let native = context(&link.host, &link.native_session_id, link.turn_id.as_deref())?;
    storage::link(dir, store, &link.task_id, &link.event_id, &native)
}

pub fn link_rollover(dir: &Path, store: &Store, body: Value) -> Result<Value, AppError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Pair {
        task_id: String,
        request_id: String,
        host: String,
        native_session_id: String,
        turn_id: Option<String>,
    }
    let pair: Pair = serde_json::from_value(body).map_err(|_| invalid())?;
    if !valid_id(&pair.task_id) || !valid_rollover_request(&pair.request_id) {
        return Err(invalid());
    }
    let native = context(&pair.host, &pair.native_session_id, pair.turn_id.as_deref())?;
    storage::link_rollover(dir, store, &pair.task_id, &pair.request_id, &native)
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Action {
    #[default]
    Locate,
    Query,
    ResumeHint,
}

#[derive(Default)]
pub struct Lookup {
    task: Option<String>,
    event: Option<String>,
    reference: Option<String>,
    action: Action,
}

impl Lookup {
    fn validate(&self) -> Result<(), AppError> {
        if self.task.as_deref().is_some_and(|s| !valid_id(s))
            || self.event.as_deref().is_some_and(|s| !valid_id(s))
            || self
                .reference
                .as_deref()
                .is_some_and(|s| !s.strip_prefix("sref_").is_some_and(|id| auth::hex(id, 32)))
            || (self.reference.is_some() && self.event.is_some())
            || (self.reference.is_none() && self.task.is_none())
            || (self.action != Action::Locate && self.event.is_none())
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub fn parse(uri: &hyper::Uri) -> Result<Self, AppError> {
        let mut lookup = Self::default();
        if let Some(reference) = uri.path().strip_prefix("/api/session-links/") {
            lookup.reference = Some(reference.to_owned());
        }
        for (key, value) in url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        {
            match key.as_ref() {
                "task_id" if lookup.task.is_none() => lookup.task = Some(value.into_owned()),
                "event_id" if lookup.event.is_none() => lookup.event = Some(value.into_owned()),
                "action" if lookup.action == Action::Locate => {
                    lookup.action = match value.as_ref() {
                        "query" => Action::Query,
                        "resume-hint" => Action::ResumeHint,
                        _ => return Err(invalid()),
                    }
                }
                _ => return Err(invalid()),
            }
        }
        lookup.validate()?;
        Ok(lookup)
    }

    pub fn execute(
        &self,
        dir: &Path,
        store: OwnedMutexGuard<Store>,
        trace: Trace,
    ) -> Result<Value, AppError> {
        self.execute_with(dir, store, trace, |name| {
            AdapterRegistry::builtin().find(name)
        })
    }

    fn execute_with<'a>(
        &self,
        dir: &Path,
        store: OwnedMutexGuard<Store>,
        trace: Trace,
        find_host: impl Fn(&str) -> Option<&'a dyn HostAdapter>,
    ) -> Result<Value, AppError> {
        trace.authorize(self.action)?;
        let rows = storage::find(
            dir,
            &store,
            self.task.as_deref(),
            self.event.as_deref(),
            self.reference.as_deref(),
        )?;
        // All rows are now verified against the same committed history.
        // No host operation should delay an unrelated report or task read.
        drop(store);
        let mut links = Vec::with_capacity(rows.len());
        for row in rows {
            let native = &row.native;
            // Validate again after a restore, before printing or delegating.
            let host = find_host(&native.host)
                .filter(|host| host.capabilities().native_session.can_locate)
                .ok_or_else(invalid)?;
            context(
                &native.host,
                &native.native_session_id,
                native.turn_id.as_deref(),
            )?;
            let mut location = json!(row);
            location["capabilities"] = json!(host.capabilities().native_session);
            if self.event.is_some() || self.reference.is_some() {
                return dispatch(trace, self.action, host, native, location);
            }
            links.push(location);
        }
        if self.event.is_some() || self.reference.is_some() {
            return Err(AppError::new(
                404,
                "SESSION_LINK_NOT_FOUND",
                "No session link for this event.",
            ));
        }
        Ok(json!({"links":links}))
    }
}

fn dispatch(
    trace: Trace,
    action: Action,
    host: &dyn HostAdapter,
    native: &NativeSessionContext,
    location: Value,
) -> Result<Value, AppError> {
    trace.authorize(action)?;
    let caps = host.capabilities().native_session;
    let driver = host
        .session()
        .filter(|_| caps.can_locate)
        .ok_or_else(invalid)?;
    match action {
        Action::Locate => Ok(location),
        Action::Query => {
            if caps.can_read_only_query
                && let SessionQueryOutput::Supported(output) = driver
                    .read_only_query(native)
                    .map_err(|_| AppError::internal())?
            {
                return Ok(json!({"status":"supported", "output":output, "location":location}));
            }
            Ok(
                json!({"status":"unsupported","reason":"No documented read-only session query API.","location":location}),
            )
        }
        Action::ResumeHint => {
            if caps.can_emit_resume_hint
                && let Some(command) = driver.resume_hint(&native.native_session_id)
            {
                return Ok(json!({"status":"supported","command":command,"auto_resume":false}));
            }
            Ok(
                json!({"status":"unsupported","reason":"No documented resume command.","auto_resume":false}),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::{Capabilities, HostId, SessionDriver, SessionLocator};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Mock {
        capable: bool,
        calls: AtomicUsize,
        store: Option<std::sync::Arc<tokio::sync::Mutex<Store>>>,
    }

    impl HostAdapter for Mock {
        fn id(&self) -> HostId {
            HostId::Generic
        }

        fn session(&self) -> Option<&dyn SessionDriver> {
            Some(self)
        }

        fn capabilities(&self) -> Capabilities {
            let mut caps = AdapterRegistry::builtin()
                .find("generic")
                .unwrap()
                .capabilities();
            caps.native_session.can_read_only_query = self.capable;
            caps
        }
    }

    impl SessionDriver for Mock {
        fn explicit(&self, id: &str, turn: Option<&str>) -> Option<NativeSessionContext> {
            self.id().explicit(id, turn)
        }

        fn read_only_query(&self, locator: &SessionLocator) -> Result<SessionQueryOutput> {
            if let Some(store) = &self.store {
                // A concurrent task read must be able to proceed immediately.
                store
                    .try_lock()
                    .expect("host query held the Store lock")
                    .list()?;
            }
            self.calls.fetch_add(1, Ordering::Relaxed);
            assert_eq!(locator.native_session_id, "mock-id");
            Ok(SessionQueryOutput::Supported(json!({"available":true})))
        }
    }

    #[test]
    fn query_requires_both_permissions_and_host_support() -> Result<()> {
        let mut mock = Mock {
            capable: false,
            calls: AtomicUsize::new(0),
            store: None,
        };
        let native = mock.explicit("mock-id", None).unwrap();
        let query = |host: &Mock, enabled, allow_read_query| {
            dispatch(
                Trace {
                    enabled,
                    allow_read_query,
                },
                Action::Query,
                host,
                &native,
                json!(native),
            )
        };
        assert_eq!(query(&mock, true, true)?["status"], "unsupported");
        mock.capable = true;
        assert_eq!(
            query(&mock, false, true).unwrap_err().code,
            "SESSION_TRACE_DISABLED"
        );
        assert_eq!(
            query(&mock, true, false).unwrap_err().code,
            "SESSION_QUERY_DISABLED"
        );
        assert_eq!(mock.calls.load(Ordering::Relaxed), 0);
        assert_eq!(query(&mock, true, true)?["output"]["available"], true);
        assert_eq!(mock.calls.load(Ordering::Relaxed), 1);
        Ok(())
    }

    #[test]
    fn verified_query_releases_store_before_delegating() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("data");
        auth::prepare_dir(&dir)?;
        let mut store = Store::open(&dir.join("sitrepd.sqlite"), true)?;
        store.report(&json!({"v":1,"type":"start","task_id":"t","event_id":"e",
            "actor":"lead","text":"Check","next":"Verify","base_version":0}))?;
        link(
            &dir,
            &store,
            json!({"task_id":"t","event_id":"e","host":"generic",
            "native_session_id":"mock-id"}),
        )?;
        let store = std::sync::Arc::new(tokio::sync::Mutex::new(store));
        let mock = Mock {
            capable: true,
            calls: AtomicUsize::new(0),
            store: Some(store.clone()),
        };
        let trace = Trace {
            enabled: true,
            allow_read_query: true,
        };
        let lookup =
            Lookup::parse(&"/api/session-links?task_id=t&event_id=e&action=query".parse()?)?;
        let output = lookup.execute_with(&dir, store.try_lock_owned()?, trace, |name| {
            assert_eq!(name, "generic");
            Some(&mock)
        })?;
        assert_eq!(output["status"], "supported");
        assert_eq!(mock.calls.load(Ordering::Relaxed), 1);
        Ok(())
    }

    #[test]
    fn selectors_cannot_request_continuation_or_mix_targets() {
        for suffix in [
            "?task_id=t&event_id=e&action=continue",
            "?task_id=t&action=query",
            "?task_id=t&task_id=u",
            "?task_id=t&event_id=e&action=query&action=resume-hint",
            "/sref_0123456789abcdef0123456789abcdef?task_id=t&event_id=e",
        ] {
            let uri = format!("/api/session-links{suffix}").parse().unwrap();
            assert!(Lookup::parse(&uri).is_err());
        }
    }
}
