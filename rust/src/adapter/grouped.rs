//! Grouped command hooks for Codex CLI and Claude Code.
use super::{HookDriver, HookEdit, reminder_message};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

pub(super) struct GroupedHooks {
    pub async_stop: bool,
}

const EVENTS: [&str; 2] = ["SessionStart", "Stop"];

// Codex and Claude can add model context at SessionStart(compact). A separate
// PostCompact would duplicate the checkpoint and cannot deliver that context.
// Routing by matcher lets the hook ignore the host's entire stdin payload.
type Checkpoint = (&'static str, &'static str, Option<&'static str>);
const RULES: [Checkpoint; 4] = [
    (
        "session-start",
        "SessionStart",
        Some("^(startup|clear|fork)$"),
    ),
    ("resume", "SessionStart", Some("^resume$")),
    ("compact", "SessionStart", Some("^compact$")),
    ("stop", "Stop", None),
];
pub(super) const CHECKPOINTS: &[&str] = &[RULES[0].0, RULES[1].0, RULES[2].0, RULES[3].0];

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
    RULES.iter().find(|c| c.0 == name).map(|&c| (c, keep_empty))
}

fn custom_group(group: &Value) -> bool {
    group
        .as_object()
        .is_none_or(|fields| fields.keys().any(|k| k != "hooks" && k != "matcher"))
}

impl GroupedHooks {
    fn handler(&self, name: &str, keep_empty: bool) -> Value {
        // Preserve a pre-existing empty event array on removal, without storing
        // a copy of private host settings. No user text enters the command.
        let suffix = if keep_empty { " --keep-empty" } else { "" };
        let command = format!("sitrepd hook {name} --managed-v1{suffix}");
        let mut entry = json!({"type":"command","command":command,"timeout":3});
        // Claude drops the timeout on async commands. Codex retains it and
        // surfaces systemMessage at the next safe point without waking the model.
        if self.async_stop && name == "stop" {
            entry["async"] = true.into();
        }
        entry
    }
}

impl HookDriver for GroupedHooks {
    fn validate(&self, doc: &Value) -> Result<()> {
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

    fn state(&self, doc: Option<&Value>) -> (&'static str, Value) {
        let mut checks = json!({});
        let available = doc.filter(|d| d["disableAllHooks"] != true);
        for &name in CHECKPOINTS {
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
                        && !custom_group(group)
                        && event == kind
                        && group.get("matcher").and_then(Value::as_str) == matcher
                        && *entry == self.handler(name, keep_empty)
                    {
                        "installed"
                    } else {
                        "outdated"
                    }
                    .into();
                }
            }
        }
        let status = if CHECKPOINTS.iter().all(|&name| checks[name] == "installed") {
            "installed"
        } else if CHECKPOINTS.iter().all(|&name| checks[name] == "missing") {
            "missing"
        } else {
            "outdated"
        };
        (status, checks)
    }

    fn can_remove_on_fallback(&self) -> bool {
        // disableAllHooks prevents installation, but exact owned commands can
        // still be removed without touching the host setting.
        true
    }

    fn customized(&self, doc: &Value) -> bool {
        // A single unfiltered SessionStart was shipped before checkpoint
        // routing. Duplicate exact handlers also remain recognizable.
        let mut found = std::collections::BTreeSet::new();
        let mut legacy = false;
        for event in EVENTS {
            for group in doc["hooks"][event].as_array().into_iter().flatten() {
                for item in group["hooks"].as_array().into_iter().flatten() {
                    let Some(((name, kind, matcher), keep)) = managed(item) else {
                        continue;
                    };
                    let actual = group.get("matcher").and_then(Value::as_str);
                    if event != kind
                        || *item != self.handler(name, keep)
                        || (actual != matcher && !(name == "session-start" && actual.is_none()))
                        || custom_group(group)
                    {
                        return true;
                    }
                    legacy |= name == "session-start" && actual.is_none();
                    found.insert(name);
                }
            }
        }
        if legacy {
            found.len() != 1
        } else {
            !found.is_empty() && found.len() != CHECKPOINTS.len()
        }
    }

    fn merge(
        &self,
        doc: &mut Value,
        path: &str,
        install: bool,
        dry: bool,
        _existed: bool,
    ) -> HookEdit {
        let hooks = doc
            .as_object_mut()
            .unwrap()
            .entry("hooks")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .unwrap();
        let mut edit = HookEdit::Unchanged;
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
                    edit = HookEdit::Write;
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
            for (name, kind, matcher) in RULES {
                if kind != event {
                    continue;
                }
                let mut group = json!({"hooks":[self.handler(name, keep_empty)]});
                if let Some(value) = matcher {
                    group["matcher"] = value.into();
                }
                if dry {
                    println!("[dry-run] set {path} hooks.{event} {group}");
                }
                groups.push(group);
                edit = HookEdit::Write;
            }
        }
        if hooks.is_empty() {
            doc.as_object_mut().unwrap().remove("hooks");
        }
        edit
    }

    fn removal_label(&self) -> &'static str {
        "SessionStart and Stop hooks"
    }

    fn reminder(&self, name: &str, pointer: bool) -> Option<Value> {
        let checkpoint = match name {
            "session-start" => {
                "Start substantive work with sitrepd begin --intent auto. Verify the goal. A shared pointer does not prove ownership."
            }
            "resume" => {
                "On resume, first recover the pinned task on its original service with sitrepd resume --compact <task_id> or get_handoff. Without a trusted pin, use sitrepd begin --intent auto."
            }
            "compact" => {
                "After compaction, check the pinned task, main next step, pending ask, open problems, method results and outstanding delivery. Without a trusted pin, use sitrepd begin --intent auto."
            }
            // Stop feedback that reaches the model synchronously can force another
            // turn. Only surface an informational warning for a bound workspace.
            "stop" if pointer => {
                return Some(json!({
                    "systemMessage": "For substantive work, check Sitrepd milestones, methods, measurements, decisions, fixes, next steps and receipts. Ending a turn does not authorize closing the task."
                }));
            }
            _ => return None,
        };
        let message = reminder_message(pointer, checkpoint);
        Some(json!({"hookSpecificOutput":{
            "hookEventName":"SessionStart","additionalContext":message
        }}))
    }
}
