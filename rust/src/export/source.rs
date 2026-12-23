use super::{ExportError, selection::Index};
use crate::{
    client::Client,
    commands,
    config::Endpoint,
    project,
    security::privacy::{HistoricalPolicy, Privacy},
    workspace,
};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use ExportError::{InvalidSnapshot, PrivacyBlocked, ServiceUnavailable, TaskRequired};

const MAX_RESPONSE: usize = 16 * 1024 * 1024;

#[derive(Default)]
pub struct TaskTarget {
    pub task: Option<String>,
    pub workspace: Option<String>,
    pub port: Option<String>,
    pub data_dir: Option<String>,
}

impl TaskTarget {
    fn resolve(&self) -> Result<(String, PathBuf, Client), ExportError> {
        let root =
            workspace::tracking_root(self.workspace.as_deref()).map_err(|_| PrivacyBlocked)?;
        let pin = commands::pinned(self.task.as_deref(), false).map_err(|_| TaskRequired)?;
        let binding = if pin.is_none() {
            workspace::pointer(&root).map_err(|_| TaskRequired)?
        } else {
            None
        };
        let endpoint = Endpoint::resolve(
            self.port.as_deref(),
            self.data_dir.as_deref(),
            binding.as_ref().map(workspace::Pointer::endpoint).as_ref(),
        )
        .map_err(|_| ServiceUnavailable)?;
        let task = pin
            .or_else(|| binding.filter(|p| p.matches(&endpoint)).map(|p| p.task_id))
            .ok_or(TaskRequired)?;
        Ok((
            task,
            root,
            Client::new(endpoint, false).with_response_limit(MAX_RESPONSE),
        ))
    }
}

// A plan holds this exact snapshot's guard, never a mutable endpoint lookup.
// An append to the same task cannot change the frozen selection.
pub(super) struct Guard {
    client: Client,
    pub workspace: PathBuf,
    instance: String,
    registry: Value,
    local: Option<Privacy>,
    #[cfg(test)]
    _sandbox: Option<tempfile::TempDir>,
}

fn restrictions(root: &Path) -> Result<Option<Privacy>, ExportError> {
    project::export_privacy(root).map_err(|_| PrivacyBlocked)
}

impl Guard {
    pub fn data_dir(&self) -> &Path {
        &self.client.endpoint.data_dir
    }

    pub async fn verify(&self) -> Result<(), ExportError> {
        let health = self
            .client
            .require_online()
            .await
            .map_err(|_| ServiceUnavailable)?;
        if health["instance"] != self.instance
            || self.registry != health["privacy"]
            || health["privacy_policy"] != self.registry["floor"]
            || restrictions(&self.workspace)? != self.local
        {
            return Err(ExportError::StalePlan);
        }
        Ok(())
    }
}

pub struct TaskSnapshot {
    pub(super) guard: Arc<Guard>,
    pub(super) index: Index,
    pub(super) policy: HistoricalPolicy,
    pub(super) summaries: OnceLock<Vec<super::NodeSummary>>,
    pub(super) segments: OnceLock<Vec<super::selection::StageSegment>>,
}

impl TaskSnapshot {
    pub async fn verify(&self) -> Result<(), ExportError> {
        self.guard.verify().await
    }

    /// Keep optional inspector reads bound to the snapshot's service and workspace.
    pub(crate) async fn reminders(&self, problem_seq: Option<u64>) -> Option<Value> {
        self.verify().await.ok()?;
        let Guard { client, local, .. } = self.guard.as_ref();
        let response = client
            .reminders(
                self.index.events.first()?["task_id"].as_str()?,
                self.index.events.len() as u64,
                problem_seq,
                local.as_ref(),
            )
            .await
            .ok()?;
        self.verify().await.ok()?;
        Some(response)
    }

    pub(crate) async fn decision_reviews(&self) -> Option<Value> {
        self.verify().await.ok()?;
        let Guard { client, local, .. } = self.guard.as_ref();
        let response = client
            .decision_reviews(
                self.index.events.first()?["task_id"].as_str()?,
                self.index.events.len() as u64,
                local.as_ref(),
            )
            .await
            .ok()?;
        self.verify().await.ok()?;
        Some(response)
    }
}

pub async fn load_task(target: TaskTarget) -> Result<TaskSnapshot, ExportError> {
    load(target, None).await
}

impl TaskTarget {
    pub async fn load_for_instance(self, instance: &str) -> Result<TaskSnapshot, ExportError> {
        load(self, Some(instance)).await
    }
}

async fn load(target: TaskTarget, instance: Option<&str>) -> Result<TaskSnapshot, ExportError> {
    let (id, workspace, client) = target.resolve()?;
    let health = client
        .require_online()
        .await
        .map_err(|_| ServiceUnavailable)?;
    let client = if let Some(id) = instance {
        if health["instance"] != id {
            return Err(ExportError::StalePlan);
        }
        client.for_instance(id)
    } else {
        client
    };
    let mut task = client.get(&id, None).await.map_err(|e| {
        if instance.is_some() && e.code == "READ_FAILED" {
            ServiceUnavailable
        } else {
            InvalidSnapshot
        }
    })?;
    let events = std::mem::take(task["events"].as_array_mut().ok_or(InvalidSnapshot)?);
    let index = Index::new(&id, events)?;
    let start = &index.events[0];
    if task["version"] != index.events.len() as u64 || task.get("project") != start.get("project") {
        return Err(InvalidSnapshot);
    }
    let local = restrictions(&workspace)?;
    let policy = HistoricalPolicy::new(&health, start["project"].as_str(), local.as_ref())
        .map_err(|_| PrivacyBlocked)?;
    let guard = Arc::new(Guard {
        client,
        workspace,
        instance: health["instance"]
            .as_str()
            .ok_or(InvalidSnapshot)?
            .to_owned(),
        registry: health["privacy"].clone(),
        local,
        #[cfg(test)]
        _sandbox: None,
    });
    guard.verify().await?;
    Ok(TaskSnapshot {
        guard,
        index,
        policy,
        summaries: OnceLock::new(),
        segments: OnceLock::new(),
    })
}

#[cfg(test)]
pub(crate) fn fixture(data: &str, task: &str) -> TaskSnapshot {
    let events = data
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|event| event["task_id"] == task)
        .enumerate()
        .map(|(i, mut event)| {
            event["seq"] = (i + 1).into();
            event
        })
        .collect();
    let health =
        serde_json::json!({"privacy_policy":"minimal","privacy":{"floor":"minimal","projects":{}}});
    let sandbox = tempfile::tempdir().unwrap();
    TaskSnapshot {
        index: Index::new(task, events).unwrap(),
        policy: HistoricalPolicy::new(&health, None, None).unwrap(),
        guard: Arc::new(Guard {
            client: Client::new(
                Endpoint {
                    port: 0,
                    data_dir: sandbox.path().to_owned(),
                },
                false,
            ),
            workspace: sandbox.path().to_owned(),
            instance: "fixture".into(),
            registry: health["privacy"].clone(),
            local: None,
            _sandbox: Some(sandbox),
        }),
        summaries: OnceLock::new(),
        segments: OnceLock::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::{
        ExportFormat, options,
        selection::{ContextMode, SelectionRequest, Selector},
    };
    use serde_json::json;

    fn fixture() -> TaskSnapshot {
        let mut snapshot =
            super::fixture(include_str!("../../../demo/project-en.ndjson"), "docs-move");
        snapshot.index.events[1]["text"] = "read.token".into();
        snapshot.index.events[6]["text"] = "safe\u{202e}text".into();
        snapshot
    }

    #[test]
    fn restricted_closure_keeps_its_slot_without_exposing_the_reverse_edge() {
        let mut snapshot = fixture();
        snapshot.index.events[6]["text"] = "read.token".into();
        let problem = snapshot.detail(3).unwrap();
        assert!(!problem.summary.restricted);
        assert_eq!(problem.summary.closure_seq, None);
        let closure = snapshot.detail(7).unwrap();
        assert!(closure.summary.restricted);
        assert_eq!(closure.summary.ref_seq, None);
    }

    #[test]
    fn details_are_screened_in_receipt_order_with_numeric_links_only() {
        let mut snapshot = fixture();
        snapshot.index.events[13]["actor"] = "coo\u{2066}kie=canary".into();
        for seq in [0, 16, u64::MAX] {
            assert!(matches!(
                snapshot.detail(seq),
                Err(ExportError::InvalidSelection)
            ));
        }
        let node = snapshot.detail(7).unwrap();
        assert_eq!(node.summary.kind.as_deref(), Some("resolve"));
        assert_eq!(node.summary.parent_seq, Some(6));
        assert_eq!(node.summary.ref_seq, Some(3));
        assert_eq!(snapshot.nodes()[2].closure_seq, Some(7));
        assert_eq!(node.stage.as_deref(), Some("Link repair"));
        assert!(node.detail.unwrap().contains("\\u{a}"));
        assert_eq!(node.files[0], "migration/redirects.ts");
        assert_eq!(snapshot.nodes()[8].subagent.as_deref(), Some("Links"));
        assert_eq!(snapshot.nodes()[4].outcome.as_deref(), Some("dropped"));
        for seq in [2, 14] {
            let node = snapshot.detail(seq).unwrap();
            assert_eq!(node.summary.seq, seq);
            assert!(node.summary.restricted);
            assert!(node.summary.text.is_none() && node.summary.kind.is_none());
            assert!(node.summary.outcome.is_none() && node.summary.subagent.is_none());
            assert!(node.summary.parent_seq.is_none() && node.summary.ref_seq.is_none());
            assert!(node.stage.is_none() && node.actor.is_none() && node.files.is_empty());
            assert!(node.detail.is_none() && node.next.is_none() && node.evidence.is_none());
        }
    }

    #[test]
    fn typed_and_cli_requests_prepare_identical_snapshot_bound_artifacts() {
        let snapshot = fixture();
        assert!(snapshot.nodes()[1].restricted && snapshot.nodes()[1].text.is_none());
        assert!(
            !snapshot.nodes()[6]
                .text
                .as_ref()
                .unwrap()
                .contains('\u{202e}')
        );
        assert_eq!(snapshot.segments()[1].ordinal, 2);
        let args = options(
            "export",
            &["--nodes=@e07", "--nodes=7", "--with-context"].map(String::from),
        )
        .unwrap();
        let cli = snapshot
            .select(&SelectionRequest::parse(&args).unwrap())
            .unwrap();
        let typed = snapshot
            .select(&SelectionRequest {
                selectors: vec![Selector::Seq(7)],
                context: ContextMode::Related,
            })
            .unwrap();
        let a = snapshot.prepare_export(&cli, ExportFormat::Json).unwrap();
        let b = snapshot.prepare_export(&typed, ExportFormat::Json).unwrap();
        assert_eq!(json!(a.preview()), json!(b.preview()));
        assert_eq!(a.encoded, b.encoded);
        let request = || crate::export::VisualizeRequest {
            agent: "codex".into(),
            command: None,
            format: crate::export::VisualFormat::Html,
            prompt: None,
            timeout: 180,
        };
        let a = snapshot.prepare_visualization(&cli, request()).unwrap();
        let b = snapshot.prepare_visualization(&typed, request()).unwrap();
        assert_eq!(json!(a.preview()), json!(b.preview()));
        let input = &a.preview().invocation.unwrap().stdin;
        assert!(!input.contains("safe") && !input.contains("e07"));
        assert!(input.contains("\"ref_seq\":3") && input.contains("\"parent_seq\":6"));
        assert!(matches!(
            fixture().prepare_export(&typed, ExportFormat::Json),
            Err(ExportError::StalePlan)
        ));
    }
}
