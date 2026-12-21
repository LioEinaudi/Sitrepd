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
    sync::Arc,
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
    Ok(project::read(root)
        .map_err(|_| PrivacyBlocked)?
        .and_then(|c| c.privacy))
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
    })
}
