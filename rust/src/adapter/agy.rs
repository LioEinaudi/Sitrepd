//! Antigravity uses named hooks and requires a JSON object even on failure.
use super::{HookDriver, HookEdit, reminder_message};
use crate::workspace;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub(super) struct AgyHooks;

const AGY_COMMAND: &str = "sitrepd hook session-start --host agy --workspace .. --managed-v1";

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

impl HookDriver for AgyHooks {
    fn validate(&self, doc: &Value) -> Result<()> {
        // Every top-level key, including a possible "hooks", is a name.
        ensure!(
            doc.as_object()
                .is_some_and(|hooks| hooks.values().all(Value::is_object)),
            "Invalid named hooks"
        );
        Ok(())
    }

    fn state(&self, doc: Option<&Value>) -> (&'static str, Value) {
        let status = agy_state(doc);
        (status, json!({"session-start":status}))
    }

    fn merge(
        &self,
        doc: &mut Value,
        path: &str,
        install: bool,
        dry: bool,
        existed: bool,
    ) -> HookEdit {
        let missing = doc.get("sitrepd").is_none();
        let keep_empty = doc["sitrepd"]["enabled"] == true || (existed && missing);
        if install {
            doc["sitrepd"] = agy_hook(keep_empty);
            if dry {
                println!("[dry-run] set {path} sitrepd {}", doc["sitrepd"]);
            }
            return HookEdit::Write;
        }
        if missing {
            return HookEdit::Unchanged;
        }
        doc.as_object_mut().unwrap().remove("sitrepd");
        if !keep_empty && *doc == json!({}) {
            HookEdit::Delete
        } else {
            HookEdit::Write
        }
    }

    fn removal_label(&self) -> &'static str {
        "sitrepd SessionStart"
    }

    fn root(&self, workspace: Option<&str>) -> Result<PathBuf> {
        // The host runs in the hooks directory, even outside a Git checkout.
        workspace::checked_dir(workspace)
    }

    fn pointer_present(&self, root: &Path) -> Result<bool> {
        workspace::hook_pointer_present(root)
    }

    fn reminder(&self, name: &str, pointer: bool) -> Option<Value> {
        if name != "session-start" {
            return None;
        }
        let message = reminder_message(
            pointer,
            "Start substantive work with sitrepd begin (or MCP begin_task).",
        );
        Some(json!({"injectSteps":[{"systemMessage":{"systemMessage":message}}]}))
    }

    fn fail_open(&self) -> Option<Value> {
        Some(json!({}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_owns_only_its_single_managed_handler() {
        let mut doc = json!({"hooks":{"Stop":[]}});
        assert_eq!(agy_state(Some(&doc)), "missing");
        doc["sitrepd"] = agy_hook(false);
        assert_eq!(
            AgyHooks.state(Some(&doc)),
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
}
