//! Read-only inspection. An offline service cannot prove that a binding is
//! stale. Host configuration also cannot prove a hook has been trusted.
use crate::{
    args::Args, client::Client, commands, config::BUILD, daemon, hooks, project, resume, tracking,
    workspace,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

pub async fn run(command: &str, args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    commands::decode_options(&mut args)?;
    let opts = Args::parse(&args, &["workspace", "port", "data-dir"], &["json"])?;
    ensure!(opts.pos.is_empty(), "Unexpected positional argument");
    let root = workspace::tracking_root(opts.get("workspace"))?;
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
    if state == "enabled" && workspace::check_private(&root).is_err() {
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
                repairs.push(format!("sitrepd resume --compact{flags} -- {}", p.task_id));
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
    let agents = tracking::instruction_status(&root.join("AGENTS.md"));
    let claude = tracking::instruction_status(&root.join("CLAUDE.md"));
    let (hooks, hook_checkpoints) = hooks::statuses(&root);
    if [agents, claude].contains(&"outdated") {
        tips.push("Preview the outdated instructions, then run sitrepd init without --dry-run to update only the fence. Use sitrepd enable to also enable project tracking.");
    }
    for (fence, flag) in [(agents, "agents"), (claude, "claude")] {
        if fence != "current" {
            repairs.push(format!("sitrepd init --{flag} --dry-run{ws}"));
        }
        if fence == "outdated" {
            repairs.push(format!("sitrepd init --{flag}{ws}"));
        }
    }
    for (host, flag) in [("codex", "agents"), ("claude", "claude"), ("agy", "agy")] {
        if hooks[host] == "outdated" && state == "enabled" {
            repairs.push(format!("sitrepd enable --hooks --{flag} --dry-run{ws}"));
        }
    }
    if hooks["agy"] != "missing" {
        tips.push(
            "Antigravity uses SessionStart only. A Stop reminder would force another model turn.",
        );
    }
    if hooks["codex"] == "fallback" || hooks["claude"] == "fallback" || hooks["agy"] == "fallback" {
        tips.push("Check host settings and permissions. Use project instructions when hooks are unavailable.");
    }
    if state == "disabled" || state == "not_enabled" {
        repairs.push(format!("sitrepd enable --dry-run{ws}"));
    }
    let config_path = root.join(project::FILE);
    let pointer_path = root.join(".sitrepd/current.json");
    let id = pointer.as_ref().map(|p| p.task_id.as_str());
    let project = config.as_ref().and_then(|c| c.project.as_deref());
    if opts.has("json") {
        let report = json!({"v":1,"workspace":root,
            "config":{"state":state,"path":config_path,"project":project,"settings":config},
            "binding":{"state":validity,"path":pointer_path,"task_id":id,"status":status,
                "port":pointer.as_ref().map(|p|p.port),"data_dir":pointer.as_ref().map(|p|&p.data_dir)},
            "service":{"state":service,"port":ep.port,"data_dir":ep.data_dir,
                "version":health.map(|h|&h["version"]),"build":health.map(|h|&h["build"]),
                "version_matches":version,"build_matches":build},
            "instructions":{"agents":agents,"claude":claude},"hooks":hooks,"hook_checkpoints":hook_checkpoints,
            "diagnostics":tips,"commands":repairs});
        println!("{report}");
        return Ok(());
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
    println!("AGENTS.md {agents} · CLAUDE.md {claude}\nHook {hooks}\n{hook_checkpoints}");
    for tip in tips {
        println!("{tip}");
    }
    for suggestion in repairs {
        println!("  {suggestion}");
    }
    if command == "status" && listed {
        println!("最近任务");
        commands::task_list(&tasks[..tasks.len().min(10)]);
    }
    if command == "status" {
        info?;
    }
    Ok(())
}
