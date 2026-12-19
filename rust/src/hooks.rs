//! Optional project hooks. Only fixed strings leave the reminder path.
use crate::{
    adapter::{AdapterRegistry, HookCapability, HookDriver, HookEdit, Host},
    args::Args,
    project, workspace,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, io::Write, path::Path};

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
    mode: u32,
    original: Option<String>,
}

fn read(root: &Path, name: &str, driver: &dyn HookDriver) -> Result<Settings> {
    let file = root.join(name);
    let dir = file.parent().context("Hook directory")?;
    ensure!(
        workspace::entry(dir)?.is_none_or(|m| m.is_dir()),
        "Unsafe hook directory"
    );
    let Some(meta) = workspace::entry(&file)? else {
        return Ok(Settings {
            doc: json!({}),
            mode: 0o600,
            original: None,
        });
    };
    ensure!(
        workspace::single_file(&file, &meta)? && meta.len() <= 1024 * 1024,
        "Unsafe hook settings file"
    );
    let raw = fs::read_to_string(file)?;
    let doc = driver.parse(&raw)?;
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o777
    };
    #[cfg(windows)]
    let mode = 0o600;
    Ok(Settings {
        doc,
        mode,
        original: Some(raw),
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
    root: &Path,
    cap: &HookCapability,
    driver: &dyn HookDriver,
    install: bool,
    dry: bool,
) -> Result<()> {
    let name = cap.config_path;
    let file = root.join(name);
    let Settings {
        mut doc,
        mode,
        original,
    } = read(root, name, driver)?;
    let (status, _) = driver.state(Some(&doc));
    if install || !driver.can_remove_on_fallback() {
        ensure!(status != "fallback", "Host hooks disabled or conflicting");
    }
    if install && let Some(rule) = cap.private_git_exclude {
        workspace::protect_private_file(root, rule, dry)?;
    }
    if install && status == "installed" {
        println!("up-to-date {}", file.display());
        return Ok(());
    }
    let edit = driver.merge(&mut doc, name, install, dry, original.is_some());
    if edit == HookEdit::Unchanged {
        return Ok(());
    }
    let dir = file.parent().unwrap();
    let mut bytes = serde_json::to_vec_pretty(&doc)?;
    bytes.push(b'\n');
    ensure!(bytes.len() <= 1024 * 1024, "Host settings too large");
    if dry {
        if !dir.exists() {
            println!("[dry-run] mkdir {}", dir.display());
        }
        // Never print other settings (they can contain credentials).
        if !install {
            let what = driver.removal_label();
            println!("[dry-run] remove managed {what} from {}", file.display());
        }
        return Ok(());
    }
    if workspace::entry(dir)?.is_none() {
        fs::create_dir(dir)?;
    }
    // The host may have rewritten its own settings while we checked Git.
    let current = read(root, name, driver)?;
    ensure!(
        current.original == original && current.mode == mode,
        "Host settings changed"
    );
    if edit == HookEdit::Delete {
        fs::remove_file(&file)?;
    } else {
        workspace::replace(&file, &bytes, mode)?;
    }
    println!(
        "{} {}",
        if install { "installed" } else { "removed" },
        file.display()
    );
    Ok(())
}

pub fn configure(root: &Path, hosts: &[Host], install: bool, dry: bool) {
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
        if update(root, &cap, driver, install, dry).is_err() {
            eprintln!(
                "Hook fallback · {} unchanged. Check JSON, file permissions and host support. Use project instructions.",
                cap.config_path
            );
        }
    }
    if install && supported {
        println!(
            "Use a trusted sitrepd on PATH. Review the configured hooks in your host. Follow project instructions if hooks are unavailable."
        );
    }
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
        let root = root.path();
        let registry = AdapterRegistry::builtin();
        let (cap, driver) = registry.hook(Some("agy")).unwrap();
        let file = root.join(cap.config_path);
        let update = |install, dry| update(root, &cap, driver, install, dry);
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
