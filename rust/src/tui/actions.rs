//! Synchronous validation, file access and snapshot work run off the UI task.
use super::app::{Browser, Task};
use crate::{
    args::Args,
    client::Client,
    daemon::{self, ServiceAction, ServiceState},
    doctor::{self, InspectionMode, InspectionTarget},
    export::{self, TaskSnapshot},
    security::terminal::TerminalText,
};
use std::sync::Arc;
use tokio::{runtime::Handle, task::JoinSet};

pub enum Work {
    Refresh(u64, Option<Arc<TaskSnapshot>>),
    Load(u64, String, String),
    Inspect,
    Manage(ServiceState, ServiceAction),
}

pub enum Reply {
    Index(u64, ServiceState, Vec<Task>, Option<Arc<TaskSnapshot>>),
    Loaded(u64, String, String, Option<Browser>),
    Report(Vec<TerminalText>),
    Managed(bool),
}

pub struct Actions {
    target: Arc<InspectionTarget>,
    options: Arc<Args>,
    pub requests: JoinSet<Reply>,
}

impl Actions {
    pub fn new(target: InspectionTarget, options: Args) -> Self {
        Self {
            target: Arc::new(target),
            options: Arc::new(options),
            requests: JoinSet::new(),
        }
    }

    pub fn start(&mut self, work: Work) {
        let target = self.target.clone();
        let opts = self.options.clone();
        self.requests
            .spawn_blocking(move || Handle::current().block_on(execute(&target, &opts, work)));
    }
}

async fn execute(target: &InspectionTarget, opts: &Args, work: Work) -> Reply {
    let endpoint = &target.endpoint;
    match work {
        Work::Refresh(gen_id, snapshot) => {
            let mut state = daemon::probe_service(endpoint).await;
            let mut tasks = Vec::new();
            if let ServiceState::Online { instance, .. } = &state {
                let client = Client::new(endpoint.clone(), false)
                    .with_response_limit(16 * 1024 * 1024)
                    .for_instance(instance);
                match client.index().await {
                    Ok(index) if index.instance.as_ref() == Some(instance) => {
                        tasks = index
                            .tasks
                            .into_iter()
                            .filter_map(|row| {
                                let id = row["task_id"].as_str()?;
                                crate::protocol::valid_id(id).then(|| Task {
                                    id: id.into(),
                                    project: row["project"].as_str().map(str::to_owned),
                                    parent: row["parent_task"].as_str().map(str::to_owned),
                                    status: row["status"].as_str().unwrap_or_default().into(),
                                    version: row["version"].as_u64().unwrap_or_default(),
                                    problems: row["open_problems"].as_u64(),
                                    stages: row["stage_count"].as_u64(),
                                })
                            })
                            .collect();
                    }
                    _ => state = ServiceState::Unverified,
                }
            }
            let invalid = match snapshot {
                Some(s) if s.verify().await.is_err() => Some(s),
                _ => None,
            };
            Reply::Index(gen_id, state, tasks, invalid)
        }
        Work::Load(ticket, id, instance) => {
            let snapshot = export::load_task(export::TaskTarget {
                task: Some(id.clone()),
                workspace: target.root.to_str().map(String::from),
                port: Some(endpoint.port.to_string()),
                data_dir: endpoint.data_dir.to_str().map(String::from),
            })
            .await
            .ok()
            .filter(|s| s.instance() == instance);
            Reply::Loaded(ticket, id, instance, snapshot.map(Browser::new))
        }
        Work::Inspect => {
            let report = async {
                let fresh = doctor::resolve(opts, InspectionMode::Tui)?;
                anyhow::ensure!(fresh.endpoint == *endpoint, "Endpoint changed");
                doctor::inspect(&fresh).await
            }
            .await;
            Reply::Report(match report {
                Ok(report) => report
                    .lines()
                    .iter()
                    .map(|line| TerminalText::resource(line))
                    .collect(),
                Err(_) => vec![TerminalText::new(
                    "Inspection failed or endpoint changed. Check configuration and reopen.",
                )],
            })
        }
        Work::Manage(expected, action) => Reply::Managed(
            target.can_manage
                && daemon::probe_service(endpoint).await == expected
                && daemon::manage(endpoint, action).await.is_ok(),
        ),
    }
}
