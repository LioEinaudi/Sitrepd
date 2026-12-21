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
    instance: Value,
    registry: Value,
    local: Option<Privacy>,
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

pub async fn load_task(target: TaskTarget) -> Result<TaskSnapshot, ExportError> {
    let (id, workspace, client) = target.resolve()?;
    let health = client
        .require_online()
        .await
        .map_err(|_| ServiceUnavailable)?;
    let mut task = client.get(&id, None).await.map_err(|_| InvalidSnapshot)?;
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
        instance: health["instance"].clone(),
        registry: health["privacy"].clone(),
        local,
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
mod tests {
    use super::*;
    use crate::export::{
        ExportFormat, options,
        selection::{ContextMode, SelectionRequest, Selector},
    };
    use serde_json::json;

    fn fixture() -> TaskSnapshot {
        let mut events: Vec<Value> = include_str!("../../../demo/project-en.ndjson")
            .lines()
            .take(15)
            .enumerate()
            .map(|(i, line)| {
                let mut event: Value = serde_json::from_str(line).unwrap();
                event["seq"] = (i + 1).into();
                event
            })
            .collect();
        events[1]["text"] = "read.token".into();
        events[6]["text"] = "safe\u{202e}text".into();
        let health =
            json!({"privacy_policy":"minimal","privacy":{"floor":"minimal","projects":{}}});
        TaskSnapshot {
            index: Index::new("docs-move", events).unwrap(),
            policy: HistoricalPolicy::new(&health, None, None).unwrap(),
            guard: Arc::new(Guard {
                client: Client::new(
                    Endpoint {
                        port: 0,
                        data_dir: PathBuf::new(),
                    },
                    false,
                ),
                workspace: PathBuf::new(),
                instance: Value::Null,
                registry: health["privacy"].clone(),
                local: None,
            }),
            summaries: OnceLock::new(),
            segments: OnceLock::new(),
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
