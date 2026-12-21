//! Optional project hooks. Only fixed strings leave the reminder path.
use crate::{
    adapter::{AdapterRegistry, HookCapability, HookDriver, HookEdit, Host},
    args::Args,
    project,
    security::config_guard::{Batch, State},
    workspace,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
#[cfg(test)]
use std::fs;
use std::{io::Write, path::Path};

fn reminder(registry: &AdapterRegistry, name: &str, opts: &Args) -> Result<Option<Value>> {
    if !opts.pos.is_empty() {
        return Ok(None);
    }
    let Some((cap, driver)) = registry.hook(opts.get("host")) else {
        return Ok(None);
    };
    if !cap.checkpoints.contains(&name) {
        return Ok(None);
    }
    let root = driver.root(opts.get("workspace"))?;
    if !project::read(&root)?.is_some_and(|c| c.enabled) {
        return Ok(None);
    }
    Ok(driver.reminder(name, driver.pointer_present(&root)?))
}

fn output(args: &[String]) -> Option<Value> {
    let registry = AdapterRegistry::builtin();
    let (name, args) = args.split_first()?;
    let result = Args::parse(args, &["workspace", "host"], &["managed-v1", "keep-empty"])
        .and_then(|opts| reminder(&registry, name, &opts));
    // Even malformed arguments must honor a host's empty-output protocol.
    result.ok().flatten().or_else(|| {
        args.iter()
            .enumerate()
            .find_map(|(i, arg)| {
                let host = if arg == "--host" {
                    args.get(i + 1)?.as_str()
                } else {
                    arg.strip_prefix("--host=")?
                };
                registry.hook(Some(host))?.1.fail_open()
            })
            .or_else(|| registry.hook(None)?.1.fail_open())
    })
}

pub fn run(args: &[String]) {
    if let Some(value) = output(args) {
        let _ = writeln!(std::io::stdout().lock(), "{value}");
    }
}

struct Settings {
    doc: Value,
    original: State,
}

fn read(root: &Path, name: &str, driver: &dyn HookDriver) -> Result<Settings> {
    let file = root.join(name);
    ensure!(
        workspace::entry(file.parent().context("Hook directory")?)?.is_none_or(|m| m.is_dir()),
        "Unsafe hook directory"
    );
    ensure!(
        workspace::entry(&file)?.is_none_or(|m| m.len() <= 1024 * 1024),
        "Host settings too large"
    );
    let original = State::read(root, name)?;
    let doc = if let Some(bytes) = &original.bytes {
        driver.parse(std::str::from_utf8(bytes)?)?
    } else {
        json!({})
    };
    Ok(Settings { doc, original })
}

pub fn conflict(root: &Path, name: &str, driver: &dyn HookDriver) -> bool {
    // Diagnostics include all hook fallbacks, including disabled settings.
    // Removal has its own, narrower ownership test in update().
    read(root, name, driver).map_or(true, |s| {
        driver.state(Some(&s.doc)).0 == "fallback" || driver.customized(&s.doc)
    })
}

pub fn statuses(root: &Path, registry: &AdapterRegistry) -> (Value, Value) {
    let mut statuses = json!({});
    let mut checkpoints = json!({});
    for host in registry.hosts() {
        if let Some((cap, driver)) = host.hook_config() {
            let settings = read(root, cap.config_path, driver).ok();
            let (status, checks) = driver.state(settings.as_ref().map(|s| &s.doc));
            statuses[host.name()] = status.into();
            checkpoints[host.name()] = checks;
        }
    }
    (statuses, checkpoints)
}

fn update(
    batch: &mut Batch,
    cap: &HookCapability,
    driver: &dyn HookDriver,
    install: bool,
) -> Result<()> {
    let name = cap.config_path;
    let file = batch.root.join(name);
    let Settings { mut doc, original } = read(&batch.root, name, driver)?;
    let existed = original.bytes.is_some();
    let (status, _) = driver.state(Some(&doc));
    // GroupedHooks allows cleanup with disableAllHooks set, but never
    // installation. Named hooks must refuse ambiguous ownership even on removal.
    if install || !driver.can_remove_on_fallback() {
        ensure!(status != "fallback", "Host hooks disabled or conflicting");
    }
    ensure!(
        batch.force || !driver.customized(&doc),
        "Edited managed hooks. Inspect or rerun with --force."
    );
    if install && let Some(rule) = cap.private_git_exclude {
        workspace::protect_private_file(&batch.root, rule, batch.dry)?;
    }
    if install && status == "installed" {
        batch.record(name, original.bytes.as_deref());
        batch.report(format!("up-to-date {}", file.display()));
        return Ok(());
    }
    let edit = driver.merge(&mut doc, name, install, batch.dry, existed);
    if edit == HookEdit::Unchanged {
        if !install {
            batch.record(name, None);
        }
        return Ok(());
    }
    let mut bytes = serde_json::to_vec_pretty(&doc)?;
    bytes.push(b'\n');
    ensure!(bytes.len() <= 1024 * 1024, "Host settings too large");
    if batch.dry {
        let dir = file.parent().unwrap();
        if !dir.exists() {
            println!("[dry-run] mkdir {}", dir.display());
        }
        if !install {
            let what = driver.removal_label();
            println!("[dry-run] remove managed {what} from {}", file.display());
        }
    } else {
        batch.report(format!(
            "{} {}",
            if install { "installed" } else { "removed" },
            file.display()
        ));
    }
    batch.record(name, install.then_some(bytes.as_slice()));
    batch.change(original, (edit != HookEdit::Delete).then_some(bytes));
    Ok(())
}

pub fn plan(batch: &mut Batch, hosts: &[Host], install: bool, strict: bool) -> Result<()> {
    let mut supported = false;
    for host in hosts {
        let Some((cap, driver)) = host.hook_config() else {
            if install {
                println!(
                    "{} does not support hooks. Use the project instructions instead.",
                    host.name()
                );
            }
            continue;
        };
        supported = true;
        if update(batch, &cap, driver, install).is_err() {
            ensure!(
                !strict,
                "Hook conflict: {}. Inspect settings before uninstalling. Only recognized managed entries can be replaced with --force.",
                cap.config_path
            );
            eprintln!(
                "Hook fallback · {} unchanged. Inspect edited handlers before using --force. Check JSON, file permissions and host support. Use project instructions.",
                cap.config_path
            );
        }
    }
    if install && supported {
        println!(
            "Use a trusted sitrepd on PATH. Review the configured hooks in your host. Follow project instructions if hooks are unavailable."
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_fail_open_is_always_a_json_object() {
        for args in [
            "session-start --host agy --workspace --managed-v1",
            "session-start --host=agy --unknown",
            "stop --host agy",
        ] {
            let args = args
                .split_whitespace()
                .map(String::from)
                .collect::<Vec<_>>();
            assert_eq!(output(&args), Some(json!({})));
        }
        assert_eq!(output(&["session-start".into(), "--unknown".into()]), None);
    }

    #[test]
    fn agy_preserves_named_hooks_and_rejects_duplicate_keys() -> Result<()> {
        let root = tempfile::tempdir()?;
        let root = &root.path().canonicalize()?;
        let registry = AdapterRegistry::builtin();
        let (cap, driver) = registry.hook(Some("agy")).unwrap();
        let file = root.join(cap.config_path);
        let update = |install, dry| -> Result<()> {
            let mut batch = Batch::open(root, false, dry, false)?;
            update(&mut batch, &cap, driver, install)?;
            batch.commit(if install { "enable" } else { "disable" })
        };
        let read = || read(root, cap.config_path, driver);
        update(true, true)?;
        assert!(!file.exists());
        update(true, false)?;
        assert_eq!(driver.state(Some(&read()?.doc)).0, "installed");
        update(false, false)?;
        assert!(!file.exists());
        let original = json!({"hooks":{"SessionStart":[{"command":"echo a:b"}]}});
        fs::write(&file, original.to_string())?;
        update(true, false)?;
        update(false, false)?;
        assert_eq!(read()?.doc, original);
        let duplicate = r#"{"sitrepd":{},"\u0073itrepd":{}}"#;
        fs::write(&file, duplicate)?;
        for install in [true, false] {
            assert!(update(install, false).is_err());
            assert_eq!(fs::read_to_string(&file)?, duplicate);
        }
        Ok(())
    }
}
