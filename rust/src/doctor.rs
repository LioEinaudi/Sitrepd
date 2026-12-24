//! Read-only inspection. An offline service cannot prove that a binding is
//! stale. Host configuration also cannot prove a hook has been trusted.
use crate::{
    adapter::AdapterRegistry,
    args::Args,
    boundary,
    client::{Client, TaskIndex},
    commands,
    config::{BUILD, Endpoint},
    daemon, hooks, lifecycle, project, resume,
    security::{
        self, auth,
        privacy::{HistoricalPolicy, Registry},
        terminal::{TerminalText, terminal},
    },
    session::Trace,
    tracking, workspace,
};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, SecondsFormat};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::LazyLock,
};

// Match the response budget used for authenticated browsing and export.
const MAX_RESPONSE: usize = 16 * 1024 * 1024;

// Token diagnostics never parse credentials. Opening the regular file checks
// its owner, mode / DACL and link count on the same handle.
fn credentials(dir: &Path) -> (Value, Value, bool) {
    let data = security::config_guard::directories(dir).and_then(|()| workspace::entry(dir));
    let directory = match &data {
        Ok(None) => "missing",
        Ok(Some(m)) if m.is_dir() && auth::verify_dir(dir).is_ok() => "ok",
        _ => "warning",
    };
    let mut tokens = json!({});
    let mut permissions = json!({"data_dir":directory});
    let accessible = matches!(data, Ok(Some(m)) if m.is_dir());
    for name in ["read", "report", "admin", "session"]
        .into_iter()
        .chain(auth::SESSION_FILES)
    {
        let db = auth::SESSION_FILES.contains(&name);
        let path = if db {
            dir.join(name)
        } else {
            dir.join(format!("{name}.token"))
        };
        let (present, mode) = if accessible {
            match workspace::entry(&path) {
                Ok(None) => (false, "missing"),
                Ok(Some(m)) if m.is_file() => {
                    let ok = matches!(auth::open_regular(&path), Ok(Some(_)));
                    (true, if ok { "ok" } else { "warning" })
                }
                _ => (false, "warning"),
            }
        } else {
            (false, directory)
        };
        if !db {
            tokens[name] = present.into();
        }
        permissions[name] = mode.into();
    }
    let legacy = accessible
        && matches!(workspace::entry(&dir.join("write.token")), Ok(Some(m)) if m.is_file());
    (tokens, permissions, legacy)
}

fn git_excluded(root: &Path) -> &'static str {
    let marker = root.join(".git");
    match workspace::entry(&marker) {
        Ok(None) => "not_git",
        Ok(Some(m)) if m.is_dir() && matches!(workspace::entry(&marker.join("HEAD")), Ok(None)) => {
            "not_git"
        }
        Ok(Some(_)) if workspace::check_private(root).is_ok() => "ok",
        _ => "warning",
    }
}

fn sensitive_field(text: &str) -> bool {
    static CREDENTIAL: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)(?:cookie|token|secret|password|authorization|tab_proof|sitrepd_(?:ro|pair)_\d+)\s*[:=]|\bbearer\s+\S+").unwrap()
    });
    security::unsafe_diagnostic(text) || CREDENTIAL.is_match(text)
}

struct HostReport {
    instructions: Value,
    instruction_line: String,
    hooks: Value,
    hook_checkpoints: Value,
    adapters: Value,
}

fn inspect_hosts(
    registry: &AdapterRegistry,
    root: &Path,
    enabled: bool,
    trace: bool,
    ws: &str,
    tips: &mut Vec<&'static str>,
    repairs: &mut Vec<String>,
) -> HostReport {
    let mut instructions = json!({});
    let mut lines = Vec::new();
    let mut outdated = false;
    for target in registry.instructions(registry.hosts()) {
        let (flag, file) = (target.flag, target.file);
        let fence = tracking::instruction_status(&root.join(file));
        instructions[flag] = fence.into();
        lines.push(format!("{file} {fence}"));
        if fence != "current" {
            repairs.push(format!("sitrepd init --{flag} --dry-run{ws}"));
        }
        if fence == "outdated" {
            outdated = true;
            repairs.push(format!("sitrepd init --{flag}{ws}"));
        }
    }
    if outdated {
        tips.push("Preview the outdated instructions, then run sitrepd init without --dry-run to update only the fence. Use sitrepd enable to also enable project tracking.");
    }

    let (hooks, hook_checkpoints) = hooks::statuses(root, registry);
    let mut adapters = json!({});
    let mut fallback = false;
    for host in registry.hosts() {
        let name = host.name();
        let caps = host.capabilities();
        let status = hooks[name].as_str().unwrap_or("unsupported");
        if enabled && status == "outdated" {
            let flag = host.project_flag();
            repairs.push(format!("sitrepd enable --hooks --{flag} --dry-run{ws}"));
        }
        tips.extend(host.doctor_tips(status));
        fallback |= status == "fallback";
        adapters[name] = json!({
            "instruction_file": caps.instruction_file,
            "skill_project_dir": caps.skill_project_dir,
            "skill_global_dir": caps.skill_global_dir,
            "mcp": caps.mcp,
            "hooks_supported": caps.hooks.is_some(),
            "hook_status": status,
            "session_id_supported": trace && caps.session_id.is_some(),
            "native_session": if trace { caps.native_session } else { Default::default() },
        });
    }
    if fallback {
        tips.push("Check host settings and permissions. Use project instructions when hooks are unavailable.");
    }
    HostReport {
        instructions,
        instruction_line: lines.join(" · "),
        hooks,
        hook_checkpoints,
        adapters,
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct DeliveryCounts {
    pub pending: usize,
    pub blocked: usize,
    pub expired: usize,
    pub verification: usize,
}

fn delivery(counts: Option<DeliveryCounts>) -> Value {
    let state = match counts {
        None => "unknown",
        Some(c) if c.blocked > 0 => "blocked",
        Some(c) if c.pending > 0 || c.verification > 0 => "pending_delivery",
        Some(_) => "clear",
    };
    json!({
        "state":state,
        "pending_count":counts.map(|c| c.pending),
        "blocked_count":counts.map(|c| c.blocked),
        "expired_count":counts.map(|c| c.expired),
        "verification_count":counts.map(|c| c.verification),
    })
}

// Only a matching authenticated snapshot can establish task state. Keep all
// free-form content (including malformed timestamps) out of the diagnostic.
fn reporting(
    config: &str,
    binding: &str,
    config_matches: bool,
    index: Option<&TaskIndex>,
    bound: Option<&Value>,
    hooks: &Value,
    counts: Option<DeliveryCounts>,
) -> Value {
    let row = bound.filter(|_| config_matches && binding == "valid" && index.is_some());
    let status = row
        .and_then(|r| r["status"].as_str())
        .filter(|s| matches!(*s, "running" | "waiting" | "done" | "failed" | "cancelled"));
    let last = row
        .and_then(|r| r["updated_at"].as_str())
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok());
    let age = index
        .and_then(|i| i.server_time)
        .zip(last)
        .and_then(|(now, t)| now.checked_sub(t.timestamp_millis()))
        .map(|ms| ms.max(0) as u64);
    let stale = index.and_then(|i| i.stale_seconds).filter(|&n| n > 0);
    let threshold = stale.and_then(|s| s.checked_mul(1000));
    let (state, reason) = match (config, binding) {
        ("disabled", _) => ("disabled", "opted_out"),
        ("invalid", _) | (_, "invalid") => ("invalid_binding", "invalid_settings"),
        ("not_enabled", "missing") => ("untracked", "no_binding"),
        (_, "endpoint_mismatch") => ("service_unavailable", "endpoint_mismatch"),
        _ if !config_matches => ("service_unavailable", "endpoint_mismatch"),
        (_, "missing") => ("not_reported_yet", "no_binding"),
        _ if index.is_none() => ("service_unavailable", "unverified_index"),
        (_, "task_not_found") => ("task_not_found", "missing_task"),
        _ => match (status, age, threshold) {
            (None, _, _) => ("service_unavailable", "unverified_index"),
            (Some("done" | "failed" | "cancelled"), _, _) => ("ended", "terminal"),
            (_, Some(ms), Some(limit)) if ms > limit => ("silent", "stale"),
            (_, Some(_), Some(_)) => ("healthy", "recent"),
            _ => ("freshness_unknown", "invalid_clock"),
        },
    };
    // Hook drivers already require every recognized checkpoint for "installed".
    let hook = |name: &str| match (name, hooks[name].as_str()) {
        ("codex" | "claude", Some("installed")) => "configured",
        ("agy", Some("installed")) => "start_only",
        _ => "degraded_hooks",
    };
    json!({
        "state":state, "reason":reason, "task_status":status,
        "last_report_at":last.map(|t| t.to_utc().to_rfc3339_opts(SecondsFormat::Millis, true)),
        "age_ms":age, "stale_seconds":stale,
        "delivery":delivery(counts),
        "hooks":{"codex":hook("codex"), "claude":hook("claude"),
            "agy":hook("agy"), "generic":hook("generic")},
    })
}

pub(crate) enum InspectionMode {
    Doctor,
    Status,
    StatusJson,
    Tui,
}

#[derive(Clone)]
pub(crate) struct InspectionTarget {
    pub root: PathBuf,
    pub endpoint: Endpoint,
    pub can_manage: bool,
    state: &'static str,
    config: Option<project::Config>,
    validity: &'static str,
    pointer: Option<workspace::Pointer>,
    include_reviews: bool,
    full_doctor: bool,
}

pub(crate) fn resolve(opts: &Args, mode: InspectionMode) -> Result<InspectionTarget> {
    let root = workspace::tracking_root(opts.get("workspace")).context("Invalid workspace")?;
    let cfg = project::read(&root);
    let state = match &cfg {
        Ok(Some(c)) if c.enabled => "enabled",
        Ok(Some(_)) => "disabled",
        Ok(None) => "not_enabled",
        Err(_) => "invalid",
    };
    let config = cfg.ok().flatten();
    let binding = workspace::pointer(&root);
    let validity = match &binding {
        Ok(Some(_)) => "unverified",
        Ok(None) => "missing",
        Err(_) => "invalid",
    };
    // Traditional status must still signal an unreadable binding to scripts.
    // Doctor can continue with the rest of the checks.
    let pointer = if matches!(mode, InspectionMode::Status) {
        binding?
    } else {
        binding.ok().flatten()
    };

    let endpoint = project::endpoint(opts, config.as_ref(), pointer.as_ref())?;
    // Explicit flags, environment and defaults are the sole management
    // authority. Workspace settings can select a read-only target only.
    let can_manage = matches!(mode, InspectionMode::Tui)
        && Endpoint::resolve(opts.get("port"), opts.get("data-dir"), None)
            .is_ok_and(|trusted| trusted == endpoint);
    Ok(InspectionTarget {
        root,
        endpoint,
        can_manage,
        state,
        config,
        validity,
        pointer,
        include_reviews: !matches!(mode, InspectionMode::Status),
        full_doctor: matches!(mode, InspectionMode::Doctor),
    })
}

// Only the authenticated index can establish which task to inspect. Never
// promote an optional read failure into a service or reporting failure.
async fn decision_review(
    target: &InspectionTarget,
    binding: &str,
    id: Option<&str>,
    index: Option<&TaskIndex>,
    bound: Option<&Value>,
) -> Value {
    let status = bound.and_then(|row| row["status"].as_str());
    if target.state == "disabled"
        || binding == "missing"
        || matches!(status, Some("done" | "failed" | "cancelled"))
    {
        return json!({"state":"not_applicable", "count":null});
    }
    let read = async {
        let task = id?;
        let instance = index?.instance.as_deref()?;
        let revision = index?
            .policy_revision
            .filter(|&n| n <= crate::protocol::MAX_SAFE)?;
        let version = bound?["version"].as_u64()?;
        if target.state == "invalid"
            || binding != "valid"
            || !matches!(status, Some("running" | "waiting"))
            || target
                .config
                .as_ref()
                .is_some_and(|c| !c.matches(&target.endpoint))
        {
            return None;
        }
        let local = target.config.as_ref().and_then(|c| c.privacy.as_ref());
        let current = || {
            project::export_privacy(&target.root).is_ok_and(|p| p.as_ref() == local)
                && project::read(&target.root).is_ok_and(|c| c == target.config)
        };
        if !current() {
            return None;
        }
        let response = Client::new(target.endpoint.clone(), false)
            .with_response_limit(MAX_RESPONSE)
            .for_instance(instance)
            .decision_reviews(task, version, local)
            .await
            .ok()?;
        (response["policy_revision"] == revision && current())
            .then_some(response["items"].as_array()?.len())
    };
    match tokio::time::timeout(std::time::Duration::from_millis(500), read).await {
        Ok(Some(count)) => json!({"state":"checked", "count":count}),
        _ => json!({"state":"unavailable", "count":null}),
    }
}

fn recall_status(health: Option<&Value>) -> Value {
    let capability = health.and_then(|h| h.get("recall"));
    let flags = capability
        .filter(|r| r["v"] == 1)
        .and_then(|r| Some((r["enabled"].as_bool()?, r["configured"].as_bool()?)));
    let state = match flags {
        Some((false, _)) => "off",
        Some((true, false)) => "unconfigured",
        Some((true, true)) => "available",
        None if health.is_some()
            && capability.is_none_or(|r| r["v"].as_u64().is_some_and(|n| n != 1)) =>
        {
            "unsupported"
        }
        None => "unavailable",
    };
    json!({
        "state":state, "server_enabled":flags.map(|f| f.0),
        "sources_configured":flags.map(|f| f.1), "mcp_env_opt_in":crate::mcp::recall_env()
    })
}

fn print_recall(report: &Value) {
    println!(
        "Recall {} · server_enabled {} · sources_configured {} · mcp_env_opt_in {}",
        report["state"].as_str().unwrap_or_default(),
        report["server_enabled"],
        report["sources_configured"],
        report["mcp_env_opt_in"]
    );
}

fn project_casing(
    target: &InspectionTarget,
    health: Option<&Value>,
    index: Option<&TaskIndex>,
) -> Value {
    let unavailable = || json!({"state":"unavailable", "groups":[]});
    let (Some(health), Some(index)) = (health, index) else {
        return unavailable();
    };
    let config = target.config.as_ref();
    let local = config.and_then(|c| c.privacy.as_ref());
    let current = || {
        project::export_privacy(&target.root).is_ok_and(|privacy| privacy.as_ref() == local)
            && project::read(&target.root).is_ok_and(|cfg| cfg == target.config)
    };
    if target.state == "invalid"
        || index.policy_revision.is_none()
        || config.is_some_and(|c| !c.matches(&target.endpoint))
        || !current()
        || HistoricalPolicy::new(health, None, local).is_err()
    {
        return unavailable();
    }
    let Ok(registry) = serde_json::from_value::<Registry>(health["privacy"].clone()) else {
        return unavailable();
    };
    let caller = config.and_then(|c| c.project.as_deref());
    let mut groups = BTreeMap::<String, BTreeSet<&str>>::new();
    for row in &index.tasks {
        let Some(name) = row["project"].as_str().filter(|name| !name.is_empty()) else {
            continue;
        };
        // Screen the exact spelling against both policies before folding.
        // The diagnostic never needs any of the task's historical prose.
        if HistoricalPolicy::for_recall(&registry, name, local, caller)
            .is_ok_and(|p| p.permits_recall(&json!({"project": name})))
        {
            groups.entry(name.to_lowercase()).or_default().insert(name);
        }
    }
    let mut groups: Vec<_> = groups.into_values().filter(|g| g.len() > 1).collect();
    groups.sort_unstable();
    if !current() {
        return unavailable();
    }
    let state = if groups.is_empty() {
        "clear"
    } else {
        "collision"
    };
    json!({"state":state, "groups":groups})
}

/// Both CLI formats and the interactive projection share the same checked
/// report. Keep raw health and legacy task rows private to the CLI formatter.
pub(crate) struct DoctorReport {
    fields: Value,
    info: Result<Option<Value>>,
    index: Option<TaskIndex>,
    instruction_line: String,
}

pub(crate) async fn inspect(target: &InspectionTarget) -> Result<DoctorReport> {
    let InspectionTarget {
        root,
        endpoint: ep,
        config,
        pointer,
        ..
    } = target;
    let state = target.state;
    let mut validity = target.validity;

    let ws = resume::workspace_option(root);
    let flags = resume::location(ep, Some(root), true);
    let mut tips = vec![];
    let mut repairs = vec![];
    if state == "invalid" {
        tips.push("Check config.json permissions, format and version before enabling.");
    }
    let git = git_excluded(root);
    if git == "warning" {
        tips.push("Check Git tracking and /.sitrepd/ exclusions.");
    }
    let info = daemon::bounded_health(ep, MAX_RESPONSE).await;
    let service = match &info {
        Ok(Some(_)) => "online",
        Ok(None) => {
            repairs.push(format!("sitrepd up{flags}"));
            "offline"
        }
        Err(_) => {
            tips.push("Check for port conflicts or a mismatched data directory.");
            "unverified"
        }
    };
    let health = info.as_ref().ok().and_then(|i| i.as_ref());
    let (tokens, permissions, legacy) = credentials(&ep.data_dir);
    let local = Trace::local(config.as_ref());
    let server = health.map(Trace::health);
    let trace = local.or(server).unwrap_or_default();
    let session = json!({"state":trace.state(),"server":server.map(Trace::state),
        "sidecar":permissions[auth::SESSION_FILES[0]],"token":tokens["session"]});
    if trace.enabled
        && server.is_some_and(|s| !s.enabled || (trace.allow_read_query && !s.allow_read_query))
    {
        tips.push("The running service does not allow the configured session access. Check its launch flags.");
    }
    if legacy {
        tips.push("Legacy write.token is inert on v2. Only explicit down/restart can use it for a verified v0.4.0 daemon.");
    }
    let version = health.map(|h| h["version"] == env!("CARGO_PKG_VERSION"));
    let build = health.map(|h| h["build"] == BUILD);
    if build == Some(false) || version == Some(false) {
        tips.push("The service version or build differs from the CLI. Restart the managed service on the same endpoint.");
        repairs.push(format!("sitrepd restart{flags}"));
    }
    let mut index = None;
    if let Some(health) = health {
        let client = Client::new(ep.clone(), false).with_response_limit(MAX_RESPONSE);
        match client.index().await {
            Ok(i) if i.instance.as_deref() == health["instance"].as_str() => {
                index = Some(i);
            }
            _ => tips.push("Could not read tasks. Check the service version and retry."),
        }
    }
    let mut bound = None;
    if let Some(p) = pointer {
        if !p.matches(ep) {
            validity = "endpoint_mismatch";
            repairs.push(format!(
                "sitrepd doctor{}",
                resume::location(&p.endpoint(), Some(root), true)
            ));
        } else if let Some(i) = &index {
            bound = i.tasks.iter().find(|row| row["task_id"] == p.task_id);
            if bound.is_some() {
                validity = "valid";
            } else {
                validity = "task_not_found";
                tips.push("Verify the service before removing an obsolete binding.");
                repairs.push(format!("sitrepd untrack{flags}"));
            }
        }
    }
    let status = bound.and_then(|row| row["status"].as_str());
    if validity == "invalid" || validity == "missing" {
        tips.push("To recover a binding, verify the intended task ID and use sitrepd use with its endpoint.");
    }
    let HostReport {
        instructions,
        instruction_line,
        hooks,
        hook_checkpoints,
        adapters,
    } = inspect_hosts(
        &AdapterRegistry::builtin(),
        root,
        state == "enabled",
        trace.enabled,
        &ws,
        &mut tips,
        &mut repairs,
    );
    if state == "disabled" || state == "not_enabled" {
        repairs.push(format!("sitrepd enable --dry-run{ws}"));
    }
    let config_path = root.join(project::FILE);
    let pointer_path = root.join(".sitrepd/current.json");
    // A deterministic begin ID contains a SHA-256 digest. Only trust that
    // shape in the ID field after matching the authenticated task index.
    let id = pointer.as_ref().map(|p| p.task_id.as_str()).filter(|id| {
        !sensitive_field(id) || (validity == "valid" && security::request_task_id(id))
    });
    let project = config.as_ref().and_then(|c| c.project.as_deref());
    // Manually edited bindings, legacy labels and suggested commands may
    // contain credentials even when the current server filters new writes.
    let security = json!({
        "actor_trust":"self_declared", "authorization":"report.token",
        "tokens":tokens, "permissions":permissions, "legacy_write_token":legacy,
        "git_excluded":git, "managed_conflicts":lifecycle::conflicts(root),
        "backups_count":security::config_guard::backups_count(root),
        "privacy":health.map(|h|&h["privacy"]), "read_auth":health.map(|h|&h["read_auth"])
    });
    let diagnostic_inputs = json!([
        root,
        config,
        ep.data_dir,
        pointer.as_ref().map(|p| &p.data_dir),
        flags,
        repairs,
        status,
        security["managed_conflicts"],
        health
    ]);
    ensure!(
        !auth::any_string(&diagnostic_inputs, &sensitive_field),
        "Sensitive diagnostic fields withheld. Check local workspace settings."
    );
    if validity == "valid"
        && let Some(id) = id
    {
        repairs.push(format!("sitrepd resume --compact{flags} -- {id}"));
    }
    let reporting = reporting(
        state,
        validity,
        config.as_ref().is_none_or(|c| c.matches(ep)),
        index.as_ref(),
        bound,
        &hooks,
        crate::outbox::inspect(root, ep),
    );
    let mut fields = json!({"v":1,"workspace":root,
            "config":{"state":state,"path":config_path,"project":project,"settings":config},
            "binding":{"state":validity,"path":pointer_path,"task_id":id,"status":status,
                "port":pointer.as_ref().map(|p|p.port),"data_dir":pointer.as_ref().map(|p|&p.data_dir)},
            "security":security,
            "session_trace":session,
            "service":{"read_auth":health.map(|h|&h["read_auth"]),"privacy_policy":health.map(|h|&h["privacy_policy"]),"state":service,"port":ep.port,"data_dir":ep.data_dir,
                "version":health.map(|h|&h["version"]),"build":health.map(|h|&h["build"]),
                "version_matches":version,"build_matches":build},
            "instructions":instructions,"adapters":adapters,"hooks":hooks,"hook_checkpoints":hook_checkpoints,
            "diagnostics":tips,"commands":repairs,"reporting":reporting});
    if target.include_reviews {
        fields["recall"] = recall_status(health);
        fields["decision_review"] =
            decision_review(target, validity, id, index.as_ref(), bound).await;
    }
    if target.full_doctor {
        if let Some(database) = health.and_then(boundary::database_id) {
            fields["service"]["database_id"] = database.into();
        }
        fields["task_scale"] = bound
            .filter(|_| state != "invalid" && config.as_ref().is_none_or(|c| c.matches(ep)))
            .zip(health)
            .and_then(|(task, h)| boundary::task_scale(task, h))
            .unwrap_or(Value::Null);
        fields["project_casing"] = project_casing(target, health, index.as_ref());
        if fields["project_casing"]["state"] == "collision" {
            fields["diagnostics"].as_array_mut().unwrap().push(
                "Use consistent project casing. Privacy policies, rollover and recall require byte-exact, case-sensitive project names.".into(),
            );
        }
    }

    Ok(DoctorReport {
        fields,
        info,
        index,
        instruction_line,
    })
}

impl DoctorReport {
    /// The UI receives only named scalar diagnostics. This deliberately
    /// excludes task prose, the full health response, and privacy registries.
    pub(crate) fn lines(&self) -> Vec<String> {
        let report = &self.fields;
        let mut lines = Vec::new();
        for (name, fields, keys) in [
            ("Tracking", &report["config"], "state project path"),
            ("Binding", &report["binding"], "state status port"),
            ("Decision review", &report["decision_review"], "state count"),
            (
                "Recall",
                &report["recall"],
                "state server_enabled sources_configured mcp_env_opt_in",
            ),
            ("Service", &report["service"], "state port data_dir"),
            (
                "Compatibility",
                &report["service"],
                "version build version_matches build_matches",
            ),
            ("Policy", &report["service"], "privacy_policy read_auth"),
            (
                "Project policy",
                &report["config"]["settings"]["privacy"],
                "policy allow_detail allow_files",
            ),
            ("Session", &report["session_trace"], "state server sidecar"),
            (
                "Credentials present",
                &report["security"]["tokens"],
                "read report admin session",
            ),
            (
                "Permissions",
                &report["security"]["permissions"],
                "data_dir read report admin session",
            ),
            (
                "Workspace",
                &report["security"],
                "git_excluded backups_count",
            ),
            ("Instructions", &report["instructions"], "agents claude"),
            ("Hooks", &report["hooks"], "codex claude agy"),
            (
                "Reporting",
                &report["reporting"],
                "state reason age_ms stale_seconds",
            ),
            (
                "Delivery",
                &report["reporting"]["delivery"],
                "state pending_count blocked_count expired_count verification_count",
            ),
        ] {
            let mut parts = Vec::new();
            for key in keys.split_whitespace() {
                let label = match &fields[key] {
                    Value::String(text) => text.clone(),
                    Value::Bool(b) => b.to_string(),
                    Value::Number(n) => n.to_string(),
                    _ => continue,
                };
                parts.push(format!("{key} {label}"));
            }
            if !parts.is_empty() {
                lines.push(format!("{name} · {}", parts.join(" · ")));
            }
        }
        for (host, adapter) in report["adapters"].as_object().into_iter().flatten() {
            if let Some(status) = adapter["hook_status"].as_str() {
                lines.push(format!("Adapter {host} · {status}"));
            }
        }
        for key in ["diagnostics", "commands"] {
            for value in report[key].as_array().into_iter().flatten() {
                if let Some(text) = value.as_str() {
                    lines.push(text.to_owned());
                }
            }
        }
        lines
    }
}

pub async fn run(command: &str, args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    commands::decode_options(&mut args).context("Invalid encoded option")?;
    let flags: &[&str] = if command == "doctor" {
        &["json", "recall-only"]
    } else {
        &["json"]
    };
    let opts = Args::parse(&args, &["workspace", "port", "data-dir"], flags)
        .context("Invalid diagnostic options")?;
    ensure!(opts.pos.is_empty(), "Unexpected positional argument");

    let mode = match command {
        "status" if opts.has("json") => InspectionMode::StatusJson,
        "status" => InspectionMode::Status,
        _ => InspectionMode::Doctor,
    };
    let target = resolve(&opts, mode)?;
    if opts.has("recall-only") {
        let info = daemon::bounded_health(&target.endpoint, MAX_RESPONSE).await;
        let report = recall_status(info.as_ref().ok().and_then(|i| i.as_ref()));
        if opts.has("json") {
            println!("{report}");
        } else {
            print_recall(&report);
        }
        return Ok(());
    }
    let DoctorReport {
        fields,
        info,
        index,
        instruction_line,
    } = inspect(&target).await?;
    if opts.has("json") {
        println!("{fields}");
        return Ok(());
    }

    let health = info.as_ref().ok().and_then(|i| i.as_ref());
    let security = &fields["security"];
    let binding = &fields["binding"];
    let session = &fields["session_trace"];
    let ep = &target.endpoint;
    if command == "doctor" {
        println!("actor / subagent are self-declared. report.token authorizes writes.");

        println!(
            "tokens {} · permissions {} · legacy_write_token {}",
            security["tokens"], security["permissions"], security["legacy_write_token"]
        );
        println!(
            "git_excluded {} · backups_count {} · managed_conflicts {}",
            security["git_excluded"].as_str().unwrap_or_default(),
            security["backups_count"],
            security["managed_conflicts"]
        );
        println!("read_auth {}", security["read_auth"]);
        println!(
            "Session trace {} · session.token {} · session-links.sqlite {} · server {}",
            session["state"].as_str().unwrap_or_default(),
            session["token"],
            session["sidecar"],
            session["server"].as_str().unwrap_or("unknown")
        );
        if let Some(h) = health {
            println!("Privacy {}", terminal(&h["privacy"].to_string()));
        }
    }
    if let Some(info) = health {
        daemon::print_health(info);
    } else if fields["service"]["state"] == "offline" {
        println!("Sitrepd 离线");
    } else {
        println!("Sitrepd 无法确认服务身份");
    }
    #[cfg(windows)]
    if [
        target.root.join(".sitrepd"),
        ep.data_dir.clone(),
        ep.data_dir.join("outbox"),
    ]
    .iter()
    .any(|dir| {
        security::config_guard::directories(dir).is_ok()
            && auth::verify_dir(dir).is_err_and(|e| e.is::<security::windows::DirectoryAcl>())
    }) {
        println!("{}", security::windows::DirectoryAcl);
    }
    println!(
        "端口 {} · http://127.0.0.1:{}/\n数据目录 {}",
        ep.port,
        ep.port,
        TerminalText::path(&ep.data_dir)
    );

    println!(
        "项目追踪 {} · {} · {:?}",
        target.state,
        TerminalText::resource(fields["config"]["path"].as_str().unwrap_or_default()),
        terminal(fields["config"]["project"].as_str().unwrap_or_default())
    );
    println!(
        "工作区任务 {} · {} · {} · {}",
        terminal(binding["task_id"].as_str().unwrap_or("无")),
        terminal(binding["status"].as_str().unwrap_or("-")),
        binding["state"].as_str().unwrap_or_default(),
        TerminalText::resource(binding["path"].as_str().unwrap_or_default())
    );
    println!("Reporting {}", fields["reporting"]);
    if command == "doctor" {
        print_recall(&fields["recall"]);
        if let Some(id) = fields["service"]["database_id"].as_str() {
            println!("database_id {id}");
        }
        if !fields["task_scale"].is_null() {
            println!("task_scale {}", fields["task_scale"]);
        }
        println!(
            "project_casing {}",
            terminal(&fields["project_casing"].to_string())
        );
        let review = &fields["decision_review"];
        match review["state"].as_str() {
            Some("checked") => println!("待复核决策 {} 条（本次扫描范围内）", review["count"]),
            Some("not_applicable") => println!("决策复核 不适用"),
            _ => println!("决策复核 暂不可用"),
        }
    }
    println!(
        "{instruction_line}\nHook {}\n{}",
        fields["hooks"], fields["hook_checkpoints"]
    );
    for tip in fields["diagnostics"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        println!("{}", terminal(tip));
    }
    for suggestion in fields["commands"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        println!("  {}", terminal(suggestion));
    }
    if command == "status"
        && let Some(TaskIndex { mut tasks, .. }) = index
    {
        println!("最近任务");
        // Legacy rows may predate server-side filtering.
        tasks.truncate(10);
        for row in &mut tasks {
            for field in ["goal", "task_id", "status"] {
                if let Some(s) = row[field].as_str()
                    && crate::security::unsafe_diagnostic(s)
                    && !(field == "task_id" && crate::security::request_task_id(s))
                {
                    row[field] = "[withheld]".into();
                }
            }
        }
        commands::task_list(&tasks);
    }
    if command == "status" {
        info?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "../tests/fixtures/doctor_limits.rs"]
pub(crate) mod limits;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::{
        Capabilities, HookCapability, HookDriver, HostAdapter, HostId, McpSupport, Selection,
    };

    #[test]
    fn recall_reports_only_verified_scalars() {
        assert_eq!(recall_status(None)["state"], "unavailable");
        for (capability, state) in [
            (json!({}), "unsupported"),
            (json!({"recall":{"v":9}}), "unsupported"),
            (json!({"recall":{"v":1,"enabled":true}}), "unavailable"),
            (
                json!({"recall":{"v":1,"enabled":false,"configured":true}}),
                "off",
            ),
            (
                json!({"recall":{"v":1,"enabled":true,"configured":false}}),
                "unconfigured",
            ),
            (
                json!({"recall":{"v":1,"enabled":true,"configured":true,"sources":["CANARY"]}}),
                "available",
            ),
        ] {
            let report = recall_status(Some(&capability));
            assert_eq!(report["state"], state);
            assert_eq!(report.as_object().unwrap().len(), 4);
            assert!(!report.to_string().contains("CANARY"));
        }
    }

    #[tokio::test]
    async fn workspace_selects_browsing_only_and_projection_omits_untrusted_fields() -> Result<()> {
        let temp = tempfile::tempdir()?;
        #[cfg(windows)]
        let root = temp.path();
        #[cfg(not(windows))]
        let root = temp.path().canonicalize()?;
        let data = root.join("data");
        let settings = root.join(project::FILE);
        std::fs::create_dir(root.join(".sitrepd"))?;
        let port = std::net::TcpListener::bind(("127.0.0.1", 0))?
            .local_addr()?
            .port();
        std::fs::write(
            &settings,
            serde_json::to_vec(&json!({
                "v":1, "enabled":true, "data_dir":data, "project":"Migration"
            }))?,
        )?;
        let options = |explicit| {
            let mut args = vec![
                format!("--workspace={}", root.display()),
                format!("--port={port}"),
            ];
            if explicit {
                args.push(format!("--data-dir={}", data.display()));
            }
            Args::parse(&args, &["workspace", "port", "data-dir"], &[])
        };
        let browse = resolve(&options(false)?, InspectionMode::Tui)?;
        assert_eq!(browse.endpoint.data_dir, data);
        assert!(!browse.can_manage);
        let explicit = resolve(&options(true)?, InspectionMode::Tui)?;
        assert_eq!(explicit.endpoint, browse.endpoint);
        assert!(explicit.can_manage);
        let mut report = inspect(&browse).await?;
        report.fields["security"]["authorization"] = "CANARY".into();
        report.fields["service"]["version"] = json!({"unexpected":"CANARY"});
        let lines = report.lines().join(
            "
",
        );
        for expected in ["enabled", "Migration", "Permissions", "Hooks", "Delivery"] {
            assert!(lines.contains(expected));
        }
        assert!(!lines.contains("CANARY"));
        std::fs::write(
            &settings,
            r#"{"v":1,"enabled":true,"project":"Cookie: CANARY"}"#,
        )?;
        let sensitive = resolve(&options(true)?, InspectionMode::Tui)?;
        assert!(inspect(&sensitive).await.is_err());
        std::fs::write(root.join(".sitrepd/current.json"), b"{")?;
        assert!(resolve(&options(true)?, InspectionMode::Status).is_err());
        assert_eq!(
            resolve(&options(true)?, InspectionMode::Doctor)?.validity,
            "invalid"
        );
        Ok(())
    }

    fn snapshot(now: i64) -> TaskIndex {
        TaskIndex {
            tasks: vec![],
            server_time: Some(now),
            stale_seconds: Some(17),
            instance: None,
            policy_revision: None,
        }
    }

    #[test]
    fn binding_priority_does_not_depend_on_daemon_availability() {
        for (config, pointer, matches, state) in [
            ("disabled", "invalid", false, "disabled"),
            ("invalid", "missing", true, "invalid_binding"),
            ("not_enabled", "invalid", true, "invalid_binding"),
            ("not_enabled", "missing", true, "untracked"),
            ("enabled", "missing", false, "service_unavailable"),
            ("enabled", "endpoint_mismatch", true, "service_unavailable"),
            ("enabled", "missing", true, "not_reported_yet"),
            ("enabled", "unverified", true, "service_unavailable"),
            ("enabled", "task_not_found", true, "service_unavailable"),
        ] {
            let result = reporting(config, pointer, matches, None, None, &Value::Null, None);
            assert_eq!(result["state"], state);
            assert!(result["age_ms"].is_null());
            assert!(result["task_status"].is_null());
        }
        let missing = reporting(
            "enabled",
            "task_not_found",
            true,
            Some(&snapshot(0)),
            None,
            &Value::Null,
            None,
        );
        assert_eq!(missing["state"], "task_not_found");
    }

    #[test]
    fn legacy_binding_uses_authenticated_clock_and_independent_dimensions() {
        let hooks = json!({"codex":"installed", "claude":"outdated", "agy":"installed", "generic":"installed"});
        let counts = DeliveryCounts {
            pending: 2,
            expired: 1,
            ..Default::default()
        };
        for task_status in ["waiting", "running"] {
            let task = json!({"status":task_status, "updated_at":"1970-01-01T00:00:01.000Z",
                "task_id":"CANARY", "goal":"CANARY"});
            for (now, state, age) in [
                (0, "healthy", 0),
                (18_000, "healthy", 17_000),
                (18_001, "silent", 17_001),
            ] {
                let report = reporting(
                    "not_enabled",
                    "valid",
                    true,
                    Some(&snapshot(now)),
                    Some(&task),
                    &hooks,
                    Some(counts),
                );
                assert_eq!(report["state"], state);
                assert_eq!(report["task_status"], task_status);
                assert_eq!(report["age_ms"], age);
                assert_eq!(report["stale_seconds"], 17);
                assert_eq!(report["last_report_at"], task["updated_at"]);
                assert_eq!(
                    report["delivery"],
                    json!({"state":"pending_delivery", "pending_count":2,
                    "blocked_count":0, "expired_count":1, "verification_count":0})
                );
                assert_eq!(
                    report["hooks"],
                    json!({"codex":"configured", "claude":"degraded_hooks",
                    "agy":"start_only", "generic":"degraded_hooks"})
                );
                assert!(!report.to_string().contains("CANARY"));
            }
        }
    }

    #[test]
    fn invalid_metadata_does_not_leak_or_override_terminal_status() {
        let classify = |index: TaskIndex, task: Value| {
            reporting(
                "enabled",
                "valid",
                true,
                Some(&index),
                Some(&task),
                &Value::Null,
                None,
            )
        };
        for status in ["running", "done", "failed", "cancelled"] {
            let report = classify(
                snapshot(99_000),
                json!({"status":status,"updated_at":"CANARY"}),
            );
            assert_eq!(
                report["state"],
                if status == "running" {
                    "freshness_unknown"
                } else {
                    "ended"
                }
            );
            assert!(!report.to_string().contains("CANARY"));
            assert!(report["last_report_at"].is_null());
            assert!(report["age_ms"].is_null());
        }
        for index in [
            TaskIndex {
                server_time: None,
                ..snapshot(0)
            },
            TaskIndex {
                stale_seconds: None,
                ..snapshot(0)
            },
            TaskIndex {
                stale_seconds: Some(u64::MAX),
                ..snapshot(0)
            },
        ] {
            let report = classify(
                index,
                json!({"status":"waiting","updated_at":"1970-01-01T00:00:00Z"}),
            );
            assert_eq!(report["state"], "freshness_unknown");
        }
    }

    #[test]
    fn delivery_prioritizes_blockers_and_counts_expiry_separately() {
        assert_eq!(delivery(None)["state"], "unknown");
        assert!(delivery(None)["pending_count"].is_null());
        let mut counts = DeliveryCounts {
            expired: 1,
            ..Default::default()
        };
        assert_eq!(delivery(Some(counts))["state"], "clear");
        counts.verification = 1;
        assert_eq!(delivery(Some(counts))["state"], "pending_delivery");
        counts.blocked = 1;
        assert_eq!(delivery(Some(counts))["state"], "blocked");
    }

    #[tokio::test]
    async fn generic_enable_uses_instructions_without_hooks() -> Result<()> {
        let temp = tempfile::tempdir()?;
        // macOS may expose its temporary directory through /var -> /private/var.
        let root = &temp.path().canonicalize()?;
        project::configure(
            true,
            &[
                "--workspace".into(),
                root.to_str().unwrap().into(),
                "--generic".into(),
                "--hooks".into(),
            ],
        )
        .await?;
        assert!(project::read(root)?.unwrap().enabled);
        assert_eq!(std::fs::read_dir(root)?.count(), 2);
        let report = inspect_hosts(
            &AdapterRegistry::builtin(),
            root,
            true,
            false,
            "",
            &mut vec![],
            &mut vec![],
        );
        assert_eq!(
            report.instructions,
            json!({"agents":"current", "claude":"missing"})
        );
        let generic = &report.adapters["generic"];
        assert_eq!(generic["hook_status"], "unsupported");
        assert_eq!(generic["hooks_supported"], false);
        assert_eq!(generic["mcp"]["kind"], "manual_stdio");
        assert_eq!(generic["session_id_supported"], false);
        assert!(report.hooks.get("generic").is_none());
        assert!(report.hook_checkpoints.get("generic").is_none());
        Ok(())
    }

    struct Mock;
    impl HostAdapter for Mock {
        fn id(&self) -> HostId {
            HostId::Generic
        }
        fn name(&self) -> &'static str {
            "mock"
        }
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                instruction_file: "MOCK.md",
                skill_project_dir: ".project-skills",
                skill_global_dir: ".global-skills",
                mcp: McpSupport::ManualStdio,
                hooks: Some(HookCapability {
                    config_path: ".mock/settings.json",
                    private_git_exclude: None,
                    checkpoints: &["session-start", "resume", "compact", "stop"],
                }),
                session_id: None,
                native_session: Default::default(),
            }
        }
        fn hooks(&self) -> Option<&dyn HookDriver> {
            // Reuse the grouped format with an independent path.
            AdapterRegistry::builtin()
                .hook(None)
                .map(|(_, driver)| driver)
        }
        fn doctor_tips(&self, _status: &str) -> Vec<&'static str> {
            vec!["Mock tip"]
        }
    }

    #[test]
    fn registered_host_drives_plans_hooks_and_diagnostics() -> Result<()> {
        let registry = AdapterRegistry::new(&[&Mock]);
        let temp = tempfile::tempdir()?;
        let root = &temp.path().canonicalize()?;
        let flags = ["--mock".to_owned()];
        let project = registry.parse(Selection::Project, &flags, &[], &[])?;
        let hosts = registry.select(Selection::Project, &project);
        let mut batch = security::config_guard::Batch::open(root, false, false, false)?;
        tracking::plan(&mut batch, &registry.instructions(&hosts), false)?;
        batch.commit("init")?;
        assert!(root.join("MOCK.md").is_file());

        let skill = registry.parse(Selection::Skill, &flags, &[], &[])?;
        assert_eq!(registry.skill_dirs(&skill), [".global-skills"]);
        let args = ["--mock", "--project", "."].map(String::from);
        let skill = registry.parse(Selection::Skill, &args, &["project"], &[])?;
        assert_eq!(registry.skill_dirs(&skill), [".project-skills"]);

        let (cap, driver) = registry.hook(Some("mock")).unwrap();
        assert!(driver.reminder("resume", true).is_some());
        let mut batch = security::config_guard::Batch::open(root, false, false, false)?;
        hooks::plan(&mut batch, &hosts, true, false)?;
        batch.commit("enable")?;
        assert!(root.join(cap.config_path).is_file());
        let mut tips = vec![];
        let report = inspect_hosts(&registry, root, true, false, "", &mut tips, &mut vec![]);
        assert_eq!(report.instructions, json!({"mock":"current"}));
        assert_eq!(report.adapters["mock"]["hook_status"], "installed");
        assert_eq!(
            report.adapters["mock"]["skill_project_dir"],
            ".project-skills"
        );
        assert_eq!(tips, ["Mock tip"]);
        Ok(())
    }
}
