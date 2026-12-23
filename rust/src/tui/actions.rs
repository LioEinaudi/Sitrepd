//! Synchronous validation, file access and snapshot work run off the UI task.
use super::{
    app::{Browser, Task},
    decision_reviews, publish, recall, reminders,
};
use crate::{
    args::Args,
    client::Client,
    daemon::{self, ServiceAction, ServiceState},
    doctor::{self, InspectionMode, InspectionTarget},
    export::{self, TaskSnapshot},
    security::terminal::TerminalText,
};
use std::collections::BTreeSet;
use std::sync::Arc;
use tokio::sync::{mpsc, watch};
use tokio::{runtime::Handle, task::JoinSet};

pub enum Work {
    Web(u64, ServiceState, super::pair::Request),
    Refresh(u64, Option<Arc<TaskSnapshot>>),
    Load(u64, String, String),
    Reminders(reminders::Request, Arc<TaskSnapshot>),
    DecisionReviews(decision_reviews::Request, Arc<TaskSnapshot>),
    Recall(recall::Request),
    CheckCaller(u64, Arc<crate::recall::commands::Caller>),
    Inspect,
    Preview(u64, Box<publish::Form>, Arc<TaskSnapshot>, BTreeSet<u64>),
    Publish(u64),
    Cancel,
    Manage(ServiceState, ServiceAction),
}

pub enum Reply {
    Web(u64, Option<super::pair::Response>),
    Index(
        u64,
        ServiceState,
        Vec<Task>,
        Option<u64>,
        Option<Arc<TaskSnapshot>>,
    ),
    Loaded(u64, String, String, Result<Browser, export::ExportError>),
    Reminders(reminders::Request, Vec<String>),
    DecisionReviews(decision_reviews::Request, decision_reviews::Reviews),
    Recall(u64, Result<recall::Results, &'static str>),
    CallerChecked(u64, bool),
    Report(Vec<TerminalText>),
    Managed(bool),
    Preview(
        u64,
        Result<(Box<publish::Prepared>, Box<export::Preview>), export::ExportError>,
    ),
    Finished(Result<export::Artifact, export::ExportError>),
}

pub struct Actions {
    target: Arc<InspectionTarget>,
    options: Arc<Args>,
    prepared: Option<(u64, Box<publish::Prepared>)>,
    cancel: Option<watch::Sender<bool>>,
    pub progress: mpsc::Receiver<&'static str>,
    pub requests: JoinSet<Reply>,
}

impl Actions {
    pub fn new(target: InspectionTarget, options: Args) -> Self {
        Self {
            target: Arc::new(target),
            options: Arc::new(options),
            requests: JoinSet::new(),
            prepared: None,
            cancel: None,
            progress: mpsc::channel(8).1,
        }
    }

    pub fn complete(&mut self, app: &mut super::App, reply: Reply) {
        match reply {
            Reply::Preview(id, result) => {
                app.previewing = false;
                if let super::app::Modal::Form(form) = &mut app.modal
                    && app.revision == id
                {
                    app.presented = false;
                    form.show(result.map(|(prepared, preview)| {
                        self.prepared = Some((id, prepared));
                        *preview
                    }));
                }
            }
            Reply::Finished(result) => {
                self.cancel = None;
                app.finished(result);
            }
            other => app.receive(other),
        }
    }

    fn cancel(&self) {
        if let Some(cancel) = &self.cancel {
            let _ = cancel.send(true);
        }
    }

    pub async fn shutdown(&mut self) {
        self.cancel();
        // Await process group / Job Object cleanup even after a draw or input error.
        while self.cancel.is_some() {
            match self.requests.join_next().await {
                None | Some(Ok(Reply::Finished(_))) => break,
                _ => {}
            }
        }
    }

    pub fn start(&mut self, work: Work) {
        match work {
            Work::Cancel => {
                self.cancel();
                return;
            }
            Work::Publish(id) => {
                let Some((_, prepared)) = self.prepared.take().filter(|(n, _)| *n == id) else {
                    self.requests
                        .spawn(async { Reply::Finished(Err(export::ExportError::StalePlan)) });
                    return;
                };
                let (tx, rx) = watch::channel(false);
                let (progress, updates) = mpsc::channel(8);
                self.cancel = Some(tx);
                self.progress = updates;
                self.requests.spawn_blocking(move || {
                    Reply::Finished(Handle::current().block_on(prepared.run(rx, progress)))
                });
                return;
            }
            Work::Preview(..) => self.prepared = None,
            _ => {}
        }
        let target = self.target.clone();
        let opts = self.options.clone();
        self.requests
            .spawn_blocking(move || Handle::current().block_on(execute(&target, &opts, work)));
    }
}

async fn execute(target: &InspectionTarget, opts: &Args, work: Work) -> Reply {
    let endpoint = &target.endpoint;
    match work {
        Work::Publish(_) | Work::Cancel => unreachable!(),
        Work::Preview(id, form, snapshot, selected) => Reply::Preview(
            id,
            publish::prepare(*form, snapshot, selected)
                .map(|(job, preview)| (job, Box::new(preview))),
        ),
        Work::Web(id, state, request) => Reply::Web(
            id,
            super::pair::execute(endpoint, state, target.can_manage, request)
                .await
                .ok(),
        ),
        Work::Refresh(gen_id, snapshot) => {
            let mut state = daemon::probe_service(endpoint).await;
            let mut tasks = Vec::new();
            let mut policy_revision = None;
            if let ServiceState::Online { instance, .. } = &state {
                let client = Client::new(endpoint.clone(), false)
                    .with_response_limit(16 * 1024 * 1024)
                    .for_instance(instance);
                match client.index().await {
                    Ok(index) if index.instance.as_ref() == Some(instance) => {
                        policy_revision = index.policy_revision;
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
            Reply::Index(gen_id, state, tasks, policy_revision, invalid)
        }
        Work::Reminders(request, snapshot) => {
            let result = snapshot.reminders(request.problem_seq).await;
            let lines = result.map(|data| request.lines(&data)).unwrap_or_default();
            Reply::Reminders(request, lines)
        }
        Work::DecisionReviews(request, snapshot) => {
            let reviews = snapshot
                .decision_reviews()
                .await
                .and_then(|data| request.annotations(&data))
                .unwrap_or_default();
            Reply::DecisionReviews(request, reviews)
        }
        Work::Recall(request) => Reply::Recall(request.id, request.run(target).await),
        Work::CheckCaller(id, expected) => Reply::CallerChecked(
            id,
            crate::recall::commands::Caller::read(&target.root, endpoint)
                .is_ok_and(|caller| caller == *expected),
        ),
        Work::Load(ticket, id, instance) => {
            let snapshot = export::TaskTarget {
                task: Some(id.clone()),
                workspace: target.root.to_str().map(String::from),
                port: Some(endpoint.port.to_string()),
                data_dir: endpoint.data_dir.to_str().map(String::from),
            }
            .load_for_instance(&instance)
            .await;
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
            target.can_manage && daemon::manage(endpoint, expected, action).await.is_ok(),
        ),
    }
}
