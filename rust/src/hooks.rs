//! Optional project hooks. No stdin, transcript, credential, network, Git or
//! daemon access on the reminder path. Only fixed strings leave it.
use crate::{args::Args, project, workspace};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, io::Write, path::Path};

const CODEX: &str = ".codex/hooks.json";
const CLAUDE: &str = ".claude/settings.local.json";
const EVENTS: [&str; 2] = ["SessionStart", "Stop"];

// Both hosts can add model context at SessionStart(compact). A separate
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

fn reminder(args: &[String]) -> Result<Option<Value>> {
    let (name, args) = args.split_first().context("Missing hook")?;
    let opts = Args::parse(args, &["workspace"], &["managed-v1", "keep-empty"])?;
    if !opts.pos.is_empty() {
        return Ok(None);
    }
    let root = workspace::tracking_root(opts.get("workspace"))?;
    if !project::read(&root)?.is_some_and(|c| c.enabled) {
        return Ok(None);
    }
    let pointer = match workspace::entry(&root.join(".sitrepd/current.json"))? {
        Some(m) if m.is_file() => true,
        None => false,
        _ => return Ok(None),
    };
    let checkpoint = match name.as_str() {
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
    Ok(Some(json!({"hookSpecificOutput":{
        "hookEventName":"SessionStart","additionalContext":message
    }})))
}

pub fn run(args: &[String]) {
    if let Ok(Some(value)) = reminder(args) {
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
        doc.is_object()
            && doc.get("hooks").is_none_or(Value::is_object)
            && member_count(&raw) == member_count(&doc.to_string()),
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

fn state(host: &str, doc: Option<&Value>) -> (&'static str, Value) {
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
    (
        json!({"codex":codex,"claude":claude}),
        json!({"codex":codex_checks,"claude":claude_checks}),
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
    ensure!(!install || status != "fallback", "Host hooks disabled");
    if name == CLAUDE && install {
        workspace::protect_local_settings(root, dry)?;
    }
    if install && status == "installed" {
        println!("up-to-date {}", file.display());
        return Ok(());
    }
    if !merge(&mut doc, name, install, dry) {
        return Ok(());
    }
    let dir = file.parent().unwrap();
    if dry {
        if !dir.exists() {
            println!("[dry-run] mkdir {}", dir.display());
        }
        // Never print other settings (they can contain credentials).
        if !install {
            println!(
                "[dry-run] remove managed SessionStart and Stop hooks from {}",
                file.display()
            );
        }
        return Ok(());
    }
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
            "Use a trusted sitrepd on PATH. Review SessionStart and Stop hooks in your host (/hooks). Follow project instructions if hooks are unavailable."
        );
    }
}
