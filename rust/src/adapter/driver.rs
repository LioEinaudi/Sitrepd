use crate::workspace;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(PartialEq, Eq)]
pub enum HookEdit {
    Unchanged,
    Write,
    Delete,
}

pub trait HookDriver {
    fn parse(&self, raw: &str) -> Result<Value> {
        let doc: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .ok()
            .context("Invalid host JSON")?;
        ensure!(
            doc.is_object() && member_count(raw) == member_count(&doc.to_string()),
            "Invalid hooks object"
        );
        self.validate(&doc)?;
        Ok(doc)
    }
    fn validate(&self, doc: &Value) -> Result<()>;
    fn state(&self, doc: Option<&Value>) -> (&'static str, Value);
    fn customized(&self, doc: &Value) -> bool {
        self.state(Some(doc)).0 == "outdated"
    }
    fn merge(
        &self,
        doc: &mut Value,
        path: &str,
        install: bool,
        dry: bool,
        existed: bool,
    ) -> HookEdit;
    fn removal_label(&self) -> &'static str;
    fn can_remove_on_fallback(&self) -> bool {
        false
    }

    fn root(&self, workspace: Option<&str>) -> Result<PathBuf> {
        workspace::tracking_root(workspace)
    }
    fn pointer_present(&self, root: &Path) -> Result<bool> {
        let meta = workspace::entry(&root.join(".sitrepd/current.json"))?;
        ensure!(meta.as_ref().is_none_or(|m| m.is_file()), "Invalid pointer");
        Ok(meta.is_some())
    }
    fn reminder(&self, name: &str, pointer: bool) -> Option<Value>;
    fn fail_open(&self) -> Option<Value> {
        None
    }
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
