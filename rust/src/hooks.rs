//! Optional project hooks. No stdin, transcript, credential, network, Git or
//! daemon access on the reminder path. Only fixed strings leave it.
use crate::{args::Args, project, workspace};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, io::Write, path::Path};

const CODEX: &str = ".codex/hooks.json";
const CLAUDE: &str = ".claude/settings.local.json";
const AGY: &str = ".agents/hooks.json";
const AGY_COMMAND: &str = "sitrepd hook session-start --host agy --workspace .. --managed-v1";
const EVENTS: [&str; 2] = ["SessionStart", "Stop"];

// Codex and Claude can add model context at SessionStart(compact). A separate
// PostCompact would duplicate the checkpoint and cannot deliver that context.
// Routing by matcher lets the hook ignore the host's entire stdin payload.
type Checkpoint = (&'static str, &'static str, Option<&'static str>);
const CHECKPOINTS: [Checkpoint; 4] = [
    (
        "session-start",
        "SessionStart",
        Some("^(startup|clear|fork)$"),
    ),
    ("resume", "SessionStart", Some("^resume$")),
    ("compact", "SessionStart", Some("^compact$")),
    ("stop", "Stop", None),
];

fn reminder(name: &str, opts: &Args) -> Result<Option<Value>> {
    if !opts.pos.is_empty() {
        return Ok(None);
    }
    let agy = opts.get("host") == Some("agy");
    let root = if agy {
        // Antigravity runs in the directory containing hooks.json. Its
        // managed --workspace .. identifies the root even outside Git.
        if name != "session-start" {
            return Ok(None);
        }
        workspace::checked_dir(opts.get("workspace"))?
    } else {
        ensure!(!opts.has("host"), "Unknown hook host");
        workspace::tracking_root(opts.get("workspace"))?
    };
    if !project::read(&root)?.is_some_and(|c| c.enabled) {
        return Ok(None);
    }
    let pointer = if agy {
        workspace::hook_pointer_present(&root)?
    } else {
        match workspace::entry(&root.join(".sitrepd/current.json"))? {
            Some(m) if m.is_file() => true,
            None => false,
            _ => return Ok(None),
        }
    };
    let checkpoint = match name {
        "session-start" if agy => "Start substantive work with sitrepd begin (or MCP begin_task).",
        "session-start" => "Start substantive work with sitrepd begin.",
        "resume" => {
            "On resume, check the goal with sitrepd begin before continuing substantive work."
        }
        "compact" => {
            "After compaction, recheck the task and next step with sitrepd begin before continuing substantive work."
        }
        // Stop feedback that reaches the model synchronously can force another
        // turn. Only surface an informational warning for a bound workspace.
        "stop" if pointer => {
            return Ok(Some(json!({
                "systemMessage": "For substantive work, check Sitrepd milestones, failures, test results and the next step. Ending a turn does not close the task."
            })));
        }
        _ => return Ok(None),
    };
    let binding = if pointer {
        "pointer present"
    } else {
        "no pointer"
    };
    let message = format!(
        "Sitrepd enabled ({binding}). Main agent only. {checkpoint} Check the returned action. Pin --task and specify --actor on updates. Use --intent parallel for independent concurrent work. Skip questions and chat."
    );
    if agy {
        return Ok(Some(
            json!({"injectSteps":[{"systemMessage":{"systemMessage":message}}]}),
        ));
    }
    Ok(Some(json!({"hookSpecificOutput":{
        "hookEventName":"SessionStart","additionalContext":message
    }})))
}

fn output(args: &[String]) -> Option<Value> {
    let (name, args) = args.split_first()?;
    let result = Args::parse(args, &["workspace", "host"], &["managed-v1", "keep-empty"])
        .and_then(|opts| reminder(name, &opts));
    // Empty stdout is invalid protojson even if a later option failed to parse.
    result.ok().flatten().or_else(|| {
        let agy = args.windows(2).any(|pair| pair == ["--host", "agy"])
            || args.iter().any(|a| a == "--host=agy");
        agy.then(|| json!({}))
    })
}

pub fn run(args: &[String]) {
    if let Some(value) = output(args) {
        let _ = writeln!(std::io::stdout().lock(), "{value}");
    }
}

fn handler(host: &str, name: &str, keep_empty: bool) -> Value {
    // Preserve a pre-existing empty event array on removal, without storing
    // a copy of private host settings. No user text enters the command.
    let suffix = if keep_empty { " --keep-empty" } else { "" };
    let command = format!("sitrepd hook {name} --managed-v1{suffix}");
    let mut entry = json!({"type":"command","command":command,"timeout":3});
    // Claude drops the timeout on async commands. Codex retains it and
    // surfaces systemMessage at the next safe point without waking the model.
    if host == CODEX && name == "stop" {
        entry["async"] = true.into();
    }
    entry
}

fn managed(item: &Value) -> Option<(Checkpoint, bool)> {
    if item["type"] != "command" {
        return None;
    }
    let command = item["command"].as_str()?.strip_prefix("sitrepd hook ")?;
    let (name, marker) = command.split_once(' ')?;
    let keep_empty = match marker {
        "--managed-v1" => false,
        "--managed-v1 --keep-empty" => true,
        _ => return None,
    };
    CHECKPOINTS
        .iter()
        .find(|c| c.0 == name)
        .map(|&c| (c, keep_empty))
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
        doc.is_object() && member_count(&raw) == member_count(&doc.to_string()),
        "Invalid hooks object"
    );
    if name == AGY {
        // Every top-level key, including a possible "hooks", is a name.
        ensure!(
            doc.as_object().unwrap().values().all(Value::is_object),
            "Invalid named hooks"
        );
    } else {
        validate_groups(&doc)?;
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

fn validate_groups(doc: &Value) -> Result<()> {
    ensure!(
        doc.get("hooks").is_none_or(Value::is_object),
        "Invalid hooks object"
    );
    for event in EVENTS {
        if let Some(groups) = doc["hooks"].get(event) {
            ensure!(
                groups.as_array().is_some_and(|arr| arr.iter().all(|g| {
                    g.get("matcher").is_none_or(Value::is_string)
                        && g["hooks"]
                            .as_array()
                            .is_some_and(|items| items.iter().all(Value::is_object))
                })),
                "Invalid hook groups"
            );
        }
    }
    Ok(())
}

fn agy_hook(keep_empty: bool) -> Value {
    let mut hook = json!({"SessionStart":[{"type":"command","command":AGY_COMMAND,"timeout":3}]});
    // Spell out the documented default when adding to an existing file.
    // Preserve that file even if the user later removes all other hooks.
    if keep_empty {
        hook["enabled"] = true.into();
    }
    hook
}

fn agy_state(doc: Option<&Value>) -> &'static str {
    let Some(doc) = doc else { return "fallback" };
    let Some(hook) = doc.get("sitrepd") else {
        return "missing";
    };
    // A matching name alone is not ownership. Never replace a disabled hook,
    // a user command or additional handlers under that name.
    let expected = agy_hook(hook.get("enabled").is_some());
    if hook == &expected {
        return "installed";
    }
    if hook["SessionStart"][0]["command"] == AGY_COMMAND {
        let mut repaired = hook.clone();
        repaired["SessionStart"][0]["timeout"] = 3.into();
        if repaired == expected {
            return "outdated";
        }
    }
    "fallback"
}

fn state(host: &str, doc: Option<&Value>) -> (&'static str, Value) {
    if host == AGY {
        let status = agy_state(doc);
        return (status, json!({"session-start":status}));
    }
    let mut checks = json!({});
    let available = doc.filter(|d| d["disableAllHooks"] != true);
    for (name, _, _) in CHECKPOINTS {
        checks[name] = if available.is_some() {
            "missing"
        } else {
            "fallback"
        }
        .into();
    }
    let Some(doc) = available else {
        return ("fallback", checks);
    };
    for event in EVENTS {
        for group in doc["hooks"][event].as_array().into_iter().flatten() {
            for entry in group["hooks"].as_array().into_iter().flatten() {
                let Some(((name, kind, matcher), keep_empty)) = managed(entry) else {
                    continue;
                };
                checks[name] = if checks[name] == "missing"
                    && event == kind
                    && group.get("matcher").and_then(Value::as_str) == matcher
                    && *entry == handler(host, name, keep_empty)
                {
                    "installed"
                } else {
                    "outdated"
                }
                .into();
            }
        }
    }
    let status = if CHECKPOINTS.iter().all(|c| checks[c.0] == "installed") {
        "installed"
    } else if CHECKPOINTS.iter().all(|c| checks[c.0] == "missing") {
        "missing"
    } else {
        "outdated"
    };
    (status, checks)
}

pub fn statuses(root: &Path) -> (Value, Value) {
    let check = |name| state(name, read(root, name).ok().as_ref().map(|s| &s.doc));
    let (codex, codex_checks) = check(CODEX);
    let (claude, claude_checks) = check(CLAUDE);
    let (agy, agy_checks) = check(AGY);
    (
        json!({"codex":codex,"claude":claude,"agy":agy}),
        json!({"codex":codex_checks,"claude":claude_checks,"agy":agy_checks}),
    )
}

fn merge(doc: &mut Value, host: &str, install: bool, dry: bool) -> bool {
    let hooks = doc
        .as_object_mut()
        .unwrap()
        .entry("hooks")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .unwrap();
    let mut changed = false;
    for event in EVENTS {
        let existed = hooks.contains_key(event);
        if !install && !existed {
            continue;
        }
        let groups = hooks
            .entry(event)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .expect("validated groups");
        let mut keep_empty = existed && groups.is_empty();
        groups.retain_mut(|group| {
            let items = group["hooks"].as_array_mut().expect("validated handlers");
            let before = items.len();
            items.retain(|item| {
                let Some((_, keep)) = managed(item) else {
                    return true;
                };
                keep_empty |= keep;
                changed = true;
                false
            });
            before == 0 || !items.is_empty()
        });
        if !install {
            if groups.is_empty() && !keep_empty {
                hooks.remove(event);
            }
            continue;
        }
        for (name, kind, matcher) in CHECKPOINTS {
            if kind != event {
                continue;
            }
            let mut group = json!({"hooks":[handler(host, name, keep_empty)]});
            if let Some(value) = matcher {
                group["matcher"] = value.into();
            }
            if dry {
                println!("[dry-run] set {host} hooks.{event} {group}");
            }
            groups.push(group);
            changed = true;
        }
    }
    if hooks.is_empty() {
        doc.as_object_mut().unwrap().remove("hooks");
    }
    changed
}

fn update(root: &Path, name: &str, install: bool, dry: bool) -> Result<()> {
    let file = root.join(name);
    let Settings {
        mut doc,
        mode,
        original,
    } = read(root, name)?;
    let (status, _) = state(name, Some(&doc));
    if install || name == AGY {
        ensure!(status != "fallback", "Host hooks disabled or conflicting");
    }
    if name == CLAUDE && install {
        workspace::protect_local_settings(root, dry)?;
    }
    if install && status == "installed" {
        println!("up-to-date {}", file.display());
        return Ok(());
    }
    let mut delete = false;
    if name == AGY {
        let keep_empty =
            doc["sitrepd"]["enabled"] == true || (original.is_some() && status == "missing");
        if install {
            doc["sitrepd"] = agy_hook(keep_empty);
            if dry {
                println!("[dry-run] set {AGY} sitrepd {}", doc["sitrepd"]);
            }
        } else if status == "missing" {
            return Ok(());
        } else {
            doc.as_object_mut().unwrap().remove("sitrepd");
            delete = !keep_empty && doc == json!({});
        }
    } else if !merge(&mut doc, name, install, dry) {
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
            let what = if name == AGY {
                "sitrepd SessionStart"
            } else {
                "SessionStart and Stop hooks"
            };
            println!("[dry-run] remove managed {what} from {}", file.display());
        }
        return Ok(());
    }
    if workspace::entry(dir)?.is_none() {
        fs::create_dir(dir)?;
    }
    // The host may have rewritten its own settings while we checked Git.
    let current = read(root, name)?;
    ensure!(
        current.original == original && current.mode == mode,
        "Host settings changed"
    );
    if delete {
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

pub fn configure(root: &Path, opts: &Args, install: bool, dry: bool) {
    for (flag, file) in [("agents", CODEX), ("claude", CLAUDE), ("agy", AGY)] {
        if project::selected(opts, flag) && update(root, file, install, dry).is_err() {
            eprintln!(
                "Hook fallback · {file} unchanged. Check JSON, file permissions and host support. Use project instructions."
            );
        }
    }
    if install {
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
    fn agy_owns_only_its_single_managed_handler() {
        let mut doc = json!({"hooks":{"Stop":[]}});
        assert_eq!(agy_state(Some(&doc)), "missing");
        doc["sitrepd"] = agy_hook(false);
        assert_eq!(
            state(AGY, Some(&doc)),
            ("installed", json!({"session-start":"installed"}))
        );
        doc["sitrepd"]["SessionStart"][0]
            .as_object_mut()
            .unwrap()
            .remove("timeout");
        assert_eq!(agy_state(Some(&doc)), "outdated");
        doc["sitrepd"]["Stop"] = json!([{"command":"user"}]);
        assert_eq!(agy_state(Some(&doc)), "fallback");
        doc["sitrepd"] = agy_hook(false);
        doc["sitrepd"]["SessionStart"][0]["command"] = format!("{AGY_COMMAND} --extra").into();
        assert_eq!(agy_state(Some(&doc)), "fallback");
    }

    #[test]
    fn agy_preserves_named_hooks_and_rejects_duplicate_keys() -> Result<()> {
        let root = tempfile::tempdir()?;
        let root = root.path();
        let file = root.join(AGY);
        update(root, AGY, true, true)?;
        assert!(!file.exists());
        update(root, AGY, true, false)?;
        assert_eq!(read(root, AGY)?.doc, json!({"sitrepd":agy_hook(false)}));
        update(root, AGY, false, false)?;
        assert!(!file.exists());
        let original = json!({"hooks":{"SessionStart":[{"command":"echo a:b"}]}});
        fs::write(&file, original.to_string())?;
        update(root, AGY, true, false)?;
        update(root, AGY, false, false)?;
        assert_eq!(read(root, AGY)?.doc, original);
        let duplicate = r#"{"sitrepd":{},"\u0073itrepd":{}}"#;
        fs::write(&file, duplicate)?;
        for install in [true, false] {
            assert!(update(root, AGY, install, false).is_err());
            assert_eq!(fs::read_to_string(&file)?, duplicate);
        }
        Ok(())
    }
}
