//! Read-only inspection. An offline service cannot prove that a binding is
//! stale. Host configuration also cannot prove a hook has been trusted.
use crate::{
    adapter::AdapterRegistry,
    args::Args,
    client::Client,
    commands,
    config::BUILD,
    daemon, hooks, lifecycle, project, resume,
    security::{self, auth},
    session::Trace,
    tracking, workspace,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{path::Path, sync::LazyLock};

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

pub async fn run(command: &str, args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    commands::decode_options(&mut args).context("Invalid encoded option")?;
    let opts = Args::parse(&args, &["workspace", "port", "data-dir"], &["json"])
        .context("Invalid diagnostic options")?;
    ensure!(opts.pos.is_empty(), "Unexpected positional argument");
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
    let mut validity = match &binding {
        Ok(Some(_)) => "unverified",
        Ok(None) => "missing",
        Err(_) => "invalid",
    };
    // Traditional status must still signal an unreadable binding to scripts.
    // Doctor can continue with the rest of the checks.
    let pointer = if command == "status" && !opts.has("json") {
        binding?
    } else {
        binding.ok().flatten()
    };
    let ep = project::endpoint(&opts, config.as_ref(), pointer.as_ref())?;
    let ws = resume::workspace_option(&root);
    let flags = resume::location(&ep, Some(&root), true);
    let mut tips = vec![];
    let mut repairs = vec![];
    if state == "invalid" {
        tips.push("Check config.json permissions, format and version before enabling.");
    }
    let git = git_excluded(&root);
    if git == "warning" {
        tips.push("Check Git tracking and /.sitrepd/ exclusions.");
    }
    let info = daemon::get_health(&ep).await;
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
    let local = Trace::workspace(config.as_ref(), &ep);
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
    let mut tasks = Vec::new();
    let mut listed = false;
    if health.is_some() {
        match Client::new(ep.clone(), false).list().await {
            Ok(Value::Array(rows)) => {
                tasks = rows;
                listed = true;
            }
            _ => tips.push("Could not read tasks. Check the service version and retry."),
        }
    }
    let mut status = None;
    if let Some(p) = &pointer {
        if !p.matches(&ep) {
            validity = "endpoint_mismatch";
            repairs.push(format!(
                "sitrepd doctor{}",
                resume::location(&p.endpoint(), Some(&root), true)
            ));
        } else if listed {
            if let Some(row) = tasks.iter().find(|row| row["task_id"] == p.task_id) {
                validity = "valid";
                status = row["status"].as_str();
            } else {
                validity = "task_not_found";
                tips.push("Verify the service before removing an obsolete binding.");
                repairs.push(format!("sitrepd untrack{flags}"));
            }
        }
    }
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
        &root,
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
        "git_excluded":git, "managed_conflicts":lifecycle::conflicts(&root),
        "backups_count":security::config_guard::backups_count(&root),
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
    if opts.has("json") {
        let report = json!({"v":1,"workspace":root,
            "config":{"state":state,"path":config_path,"project":project,"settings":config},
            "binding":{"state":validity,"path":pointer_path,"task_id":id,"status":status,
                "port":pointer.as_ref().map(|p|p.port),"data_dir":pointer.as_ref().map(|p|&p.data_dir)},
            "security":security,
            "session_trace":session,
            "service":{"read_auth":health.map(|h|&h["read_auth"]),"privacy_policy":health.map(|h|&h["privacy_policy"]),"state":service,"port":ep.port,"data_dir":ep.data_dir,
                "version":health.map(|h|&h["version"]),"build":health.map(|h|&h["build"]),
                "version_matches":version,"build_matches":build},
            "instructions":instructions,"adapters":adapters,"hooks":hooks,"hook_checkpoints":hook_checkpoints,
            "diagnostics":tips,"commands":repairs});
        println!("{report}");
        return Ok(());
    }
    if command == "doctor" {
        println!("actor / subagent are self-declared. report.token authorizes writes.");
        println!("tokens {tokens} · permissions {permissions} · legacy_write_token {legacy}");
        println!(
            "git_excluded {git} · backups_count {} · managed_conflicts {}",
            security["backups_count"], security["managed_conflicts"]
        );
        println!("read_auth {}", security["read_auth"]);
        println!(
            "Session trace {} · session.token {} · session-links.sqlite {} · server {}",
            trace.state(),
            tokens["session"],
            permissions[auth::SESSION_FILES[0]],
            server.map_or("unknown", Trace::state)
        );
        if let Some(h) = health {
            println!("Privacy {}", h["privacy"]);
        }
    }
    if let Some(info) = health {
        daemon::print_health(info);
    } else if service == "offline" {
        println!("Sitrepd 离线");
    } else {
        println!("Sitrepd 无法确认服务身份");
    }
    println!(
        "端口 {} · http://127.0.0.1:{}/\n数据目录 {}",
        ep.port,
        ep.port,
        ep.data_dir.display()
    );
    println!(
        "项目追踪 {state} · {} · {:?}",
        config_path.display(),
        project.unwrap_or_default()
    );
    println!(
        "工作区任务 {} · {} · {validity} · {}",
        id.unwrap_or("无"),
        status.unwrap_or("-"),
        pointer_path.display()
    );
    println!("{instruction_line}\nHook {hooks}\n{hook_checkpoints}");
    for tip in tips {
        println!("{tip}");
    }
    for suggestion in repairs {
        println!("  {suggestion}");
    }
    if command == "status" && listed {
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
mod tests {
    use super::*;
    use crate::adapter::{
        Capabilities, HookCapability, HookDriver, HostAdapter, HostId, McpSupport, Selection,
    };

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
