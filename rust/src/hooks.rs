//! Optional project hooks. No stdin, transcript, credential, network, Git or
//! daemon access on the session-start path. Only fixed strings leave it.
use crate::{args::Args, project, workspace};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, io::Write, path::Path};

const CODEX: &str = ".codex/hooks.json";
const CLAUDE: &str = ".claude/settings.local.json";
// Use a fixed PATH command with no interpolated values or shell-specific quoting.
// The private marker keeps a user's own session-start command out of our edits.
const COMMAND: &str = "sitrepd hook session-start --managed-v1";

fn reminder(args: &[String]) -> Result<Option<&'static str>> {
    ensure!(
        args.first().is_some_and(|s| s == "session-start"),
        "Unknown hook"
    );
    let opts = Args::parse(&args[1..], &["workspace"], &["managed-v1"])?;
    if !opts.pos.is_empty() {
        return Ok(None);
    }
    let root = workspace::tracking_root(opts.get("workspace"))?;
    if !project::read(&root)?.is_some_and(|c| c.enabled) {
        return Ok(None);
    }
    Ok(Some(
        match workspace::entry(&root.join(".sitrepd/current.json"))? {
            Some(m) if m.is_file() => {
                "Sitrepd enabled (pointer present). For substantive work only, run sitrepd begin to check the binding. Skip questions and chat."
            }
            None => {
                "Sitrepd enabled (no pointer). For substantive work only, run sitrepd begin. Skip questions and chat."
            }
            _ => return Ok(None),
        },
    ))
}

pub fn session_start(args: &[String]) {
    if let Ok(Some(message)) = reminder(args) {
        let value = json!({"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":message}});
        let _ = writeln!(std::io::stdout().lock(), "{value}");
    }
}

fn handler() -> Value {
    json!({"type":"command","command":COMMAND,"timeout":3})
}

fn managed(item: &Value) -> bool {
    item["type"] == "command" && item["command"] == COMMAND
}

struct Settings {
    doc: Value,
    mode: u32,
    original: Option<String>,
}

// serde_json maps keep just the last occurrence of a key. For a validated
// document, each colon outside strings denotes exactly one object entry.
// Reject ambiguous input rather than rewriting away another hook or setting.
fn member_count(raw: &str) -> usize {
    let mut quoted = false;
    let mut bytes = raw.bytes();
    let mut count = 0;
    while let Some(byte) = bytes.next() {
        match byte {
            b'"' => quoted = !quoted,
            b'\\' if quoted => {
                bytes.next();
            }
            b':' if !quoted => count += 1,
            _ => {}
        }
    }
    count
}

fn read(root: &Path, name: &str) -> Result<Settings> {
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
    let doc: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .ok()
        .context("Invalid host JSON")?;
    ensure!(
        doc.is_object()
            && doc.get("hooks").is_none_or(Value::is_object)
            && member_count(&raw) == member_count(&doc.to_string()),
        "Invalid hooks object"
    );
    if let Some(groups) = doc["hooks"].get("SessionStart") {
        ensure!(
            groups
                .as_array()
                .is_some_and(|arr| arr.iter().all(|g| g["hooks"].is_array())),
            "Invalid SessionStart groups"
        );
    }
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

fn state(doc: &Value) -> &'static str {
    if doc["disableAllHooks"] == true {
        return "fallback";
    }
    let mut status = "missing";
    for group in doc["hooks"]["SessionStart"]
        .as_array()
        .into_iter()
        .flatten()
    {
        for entry in group["hooks"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|i| managed(i))
        {
            if status != "missing" || *entry != handler() || group.get("matcher").is_some() {
                return "outdated";
            }
            status = "installed";
        }
    }
    status
}

pub fn statuses(root: &Path) -> Value {
    let check = |name| read(root, name).map_or("fallback", |s| state(&s.doc));
    json!({"codex":check(CODEX),"claude":check(CLAUDE)})
}

fn merge(doc: &mut Value, install: bool) {
    if let Some(groups) = doc
        .get_mut("hooks")
        .and_then(|h| h.get_mut("SessionStart"))
        .and_then(Value::as_array_mut)
    {
        groups.retain_mut(|group| {
            let items = group["hooks"].as_array_mut().expect("validated handlers");
            let before = items.len();
            items.retain(|item| !managed(item));
            before == 0 || !items.is_empty()
        });
        if groups.is_empty() {
            let hooks = doc["hooks"].as_object_mut().unwrap();
            hooks.remove("SessionStart");
            if hooks.is_empty() {
                doc.as_object_mut().unwrap().remove("hooks");
            }
        }
    }
    if install {
        let hooks = doc
            .as_object_mut()
            .unwrap()
            .entry("hooks")
            .or_insert_with(|| json!({}));
        let groups = hooks
            .as_object_mut()
            .unwrap()
            .entry("SessionStart")
            .or_insert_with(|| json!([]));
        groups
            .as_array_mut()
            .unwrap()
            .push(json!({"hooks":[handler()]}));
    }
}

fn update(root: &Path, name: &str, install: bool, dry: bool) -> Result<()> {
    let file = root.join(name);
    let Settings {
        mut doc,
        mode,
        original,
    } = read(root, name)?;
    let status = state(&doc);
    ensure!(!install || status != "fallback", "Host hooks disabled");
    let has_ours = doc["hooks"]["SessionStart"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|g| {
            g["hooks"]
                .as_array()
                .is_some_and(|items| items.iter().any(managed))
        });
    if !install && !has_ours {
        return Ok(());
    }
    if name == CLAUDE && install {
        workspace::protect_local_settings(root, dry)?;
    }
    if install && status == "installed" {
        println!("up-to-date {}", file.display());
        return Ok(());
    }
    let dir = file.parent().unwrap();
    if dry {
        if !dir.exists() {
            println!("[dry-run] mkdir {}", dir.display());
        }
        // Never print other settings (they can contain credentials).
        println!(
            "[dry-run] {} {} hooks.SessionStart {}",
            if install { "set" } else { "remove" },
            file.display(),
            handler()
        );
        return Ok(());
    }
    merge(&mut doc, install);
    let mut bytes = serde_json::to_vec_pretty(&doc)?;
    bytes.push(b'\n');
    ensure!(bytes.len() <= 1024 * 1024, "Host settings too large");
    if workspace::entry(dir)?.is_none() {
        fs::create_dir(dir)?;
    }
    // The host may have rewritten its own settings while we checked Git.
    let current = read(root, name)?;
    ensure!(
        current.original == original && current.mode == mode,
        "Host settings changed"
    );
    workspace::replace(&file, &bytes, mode)?;
    println!(
        "{} {}",
        if install { "installed" } else { "removed" },
        file.display()
    );
    Ok(())
}

pub fn configure(root: &Path, opts: &Args, install: bool, dry: bool) {
    for (flag, file) in [("agents", CODEX), ("claude", CLAUDE)] {
        if project::selected(opts, flag) && update(root, file, install, dry).is_err() {
            eprintln!(
                "Hook fallback · {file} unchanged. Check JSON, file permissions and host support. Use project instructions."
            );
        }
    }
    if install {
        println!(
            "Use a trusted sitrepd on PATH. Review hooks in your host (/hooks). Without SessionStart support, follow the project instructions."
        );
    }
}
