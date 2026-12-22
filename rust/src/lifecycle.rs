//! Resolve all host paths through the registry. Backup data can select a
//! subset of these paths, but cannot add new destinations.
use crate::{
    adapter::AdapterRegistry,
    args::Args,
    commands, daemon, hooks, project,
    security::config_guard::{self, Batch, MANAGED, State},
    skill, tracking, workspace,
};
use anyhow::{Result, ensure};
use std::{collections::BTreeSet, fs, path::Path};

const CURRENT: &str = ".sitrepd/current.json";

fn skill_dirs(registry: &AdapterRegistry, global: bool) -> Vec<&'static str> {
    registry
        .hosts()
        .iter()
        .map(|host| {
            let caps = host.capabilities();
            if global {
                caps.skill_global_dir
            } else {
                caps.skill_project_dir
            }
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

pub fn conflicts(root: &Path) -> Vec<String> {
    let registry = AdapterRegistry::builtin();
    let mut paths = BTreeSet::new();
    let batch = Batch::open(root, false, true, false).ok();
    if batch.is_none() {
        paths.insert(MANAGED.into());
    }
    for dir in skill_dirs(&registry, false) {
        let name = skill::file(dir);
        if State::read(root, &name).map_or(true, |s| {
            batch.as_ref().is_some_and(|b| skill::conflict(b, &s))
        }) {
            paths.insert(name);
        }
    }
    for target in registry.instructions(registry.hosts()) {
        if State::read(root, target.file)
            .and_then(|s| match &batch {
                Some(b) => tracking::conflict(b, &s),
                None => Ok(tracking::instruction_status(&root.join(target.file)) == "invalid"),
            })
            .unwrap_or(true)
        {
            paths.insert(target.file.into());
        }
    }
    for host in registry.hosts() {
        if let Some((cap, driver)) = host.hook_config()
            && hooks::conflict(root, cap.config_path, driver)
        {
            paths.insert(cap.config_path.into());
        }
    }
    paths.into_iter().collect()
}

pub fn rollback(args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    commands::decode_options(&mut args)?;
    let opts = Args::parse(&args, &["workspace", "id"], &["list", "dry-run"])?;
    ensure!(
        opts.pos.is_empty() && !(opts.has("list") && opts.has("id")),
        "Expected --list or --id <backup_id>"
    );
    let root = workspace::tracking_root(opts.get("workspace"))?;
    let registry = AdapterRegistry::builtin();
    let mut allowed = BTreeSet::from([MANAGED.into(), project::FILE.into(), CURRENT.into()]);
    for host in registry.hosts() {
        let caps = host.capabilities();
        allowed.insert(caps.instruction_file.into());
        allowed.insert(skill::file(caps.skill_project_dir));
        if let Some(cap) = caps.hooks {
            allowed.insert(cap.config_path.into());
        }
    }
    config_guard::rollback(
        &root,
        &allowed,
        opts.get("id"),
        opts.has("list"),
        opts.has("dry-run"),
    )
}

pub async fn uninstall(args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    commands::decode_options(&mut args)?;
    let opts = Args::parse(
        &args,
        &["workspace", "port", "data-dir"],
        &["dry-run", "force", "global-skills"],
    )?;
    ensure!(opts.pos.is_empty(), "Unexpected positional argument");
    let dry = opts.has("dry-run");
    let force = opts.has("force");
    let root = workspace::tracking_root(opts.get("workspace"))?;
    let mut project_batch = Batch::open(&root, false, dry, force)?;
    let registry = AdapterRegistry::builtin();
    let hosts = registry.hosts();
    tracking::plan(&mut project_batch, &registry.instructions(hosts), true)?;
    hooks::plan(&mut project_batch, hosts, false, true)?;
    // Running from the home directory must not implicitly opt into removal
    // of global skills which share these relative paths.
    let home = skill::home()?;
    let mut dirs = if crate::config::same_dir(&root, &home) {
        Vec::new()
    } else {
        skill::plan(&mut project_batch, &skill_dirs(&registry, false), true)?
    };
    for path in [project::FILE, CURRENT] {
        let state = State::read(&root, path)?;
        if state.bytes.is_some() {
            project_batch.report(format!("remove {path}"));
            project_batch.change(state, None);
        }
    }
    // Metadata parsing is only for the read-only health hint. Bad JSON
    // must not defeat the regular-file, backup and conflict checks above.
    let settings = project::read(&root);
    let pointer = workspace::pointer(&root);
    let damaged = settings.is_err() || pointer.is_err();
    let endpoint = project::endpoint(
        &opts,
        settings.ok().flatten().as_ref(),
        pointer.ok().flatten().as_ref(),
    )?;
    let mut batches = vec![project_batch];
    if opts.has("global-skills") {
        let mut batch = Batch::open(&home, true, dry, force)?;
        dirs.extend(skill::plan(&mut batch, &skill_dirs(&registry, true), true)?);
        batches.push(batch);
    }
    Batch::commit_all(batches, "uninstall")?;
    if !dry {
        for dir in dirs {
            if config_guard::directories(&dir).is_ok() {
                // remove_dir is non-recursive. Keep user files in place.
                let _ = fs::remove_dir(dir);
            }
        }
    }
    if damaged && !(opts.has("port") && opts.has("data-dir")) {
        println!(
            "Damaged workspace metadata. Daemon and history preserved. Verify --port and --data-dir before using sitrepd down or sitrepd purge-history --confirm."
        );
        return Ok(());
    }
    match daemon::get_health(&endpoint).await {
        Ok(Some(_)) => println!("Daemon still online. Run sitrepd down to stop it."),
        Err(_) => println!("Daemon status unverified. No stop requested."),
        Ok(None) => (),
    }
    println!(
        "History preserved in {}. Only sitrepd purge-history --confirm deletes history.",
        crate::security::terminal::TerminalText::path(&endpoint.data_dir)
    );
    Ok(())
}
