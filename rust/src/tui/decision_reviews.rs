//! Task-wide annotations stay separate from the snapshot and search index.
use super::{actions::Work, app::App};
use crate::{daemon::ServiceState, export::NodeSummary};
use serde_json::Value;
use std::collections::BTreeMap;
use tokio::time::{Duration, Instant};

pub type Reviews = BTreeMap<u64, &'static str>;

#[derive(PartialEq, Eq)]
pub struct Request {
    instance: String,
    task_id: String,
    version: u64,
    policy_revision: u64,
    ticket: u64,
    generation: u64,
}

#[derive(Default)]
pub struct State {
    generation: u64,
    watching: bool,
    pending: Option<u64>,
    due: Option<Instant>,
    loaded: Option<Reviews>,
}

impl State {
    pub fn reason(&self, node: &NodeSummary) -> Option<&'static str> {
        if node.restricted || node.kind.as_deref() != Some("decision") {
            return None;
        }
        self.loaded.as_ref()?.get(&node.seq).copied()
    }
}

impl App {
    fn review_query(&self) -> Option<Request> {
        let ServiceState::Online { instance, .. } = self.service.as_ref()? else {
            return None;
        };
        let task = self.tree.current()?;
        Some(Request {
            instance: instance.clone(),
            task_id: task.id.clone(),
            version: task.version,
            policy_revision: self.policy_revision?,
            ticket: self.ticket,
            generation: self.reviews.generation,
        })
    }

    pub(super) fn reset_reviews(&mut self) {
        self.reviews.generation += 1;
        if self.browser.is_none() {
            self.reviews.watching = false;
        }
        self.reviews.loaded = None;
        self.reviews.due = None;
        self.schedule_reviews();
    }

    pub(super) fn schedule_reviews(&mut self) {
        let inspecting = self.browser.as_ref().is_some_and(|b| {
            b.visible.get(b.cursor).is_some_and(|&i| {
                let node = &b.snapshot.nodes()[i];
                !node.restricted && node.kind.as_deref() == Some("decision")
            })
        });
        if !(inspecting || self.reviews.watching)
            || self.policy_revision.is_none()
            || self.reviews.loaded.is_some()
        {
            self.reviews.due = None;
        } else if self.reviews.pending != Some(self.reviews.generation) {
            self.reviews
                .due
                .get_or_insert_with(|| Instant::now() + Duration::from_millis(150));
        }
    }

    pub fn review_deadline(&self) -> Option<Instant> {
        if self.reviews.pending.is_some() {
            return None;
        }
        self.reviews.due
    }

    pub fn request_reviews(&mut self) -> Option<Work> {
        self.review_deadline()?;
        self.reviews.due = None;
        let request = self.review_query()?;
        let snapshot = self.browser.as_ref()?.snapshot.clone();
        // Keep markers fresh in All after leaving the filtered list.
        self.reviews.watching = true;
        self.reviews.pending = Some(request.generation);
        Some(Work::DecisionReviews(request, snapshot))
    }

    pub(super) fn receive_reviews(&mut self, request: Request, reviews: Reviews) {
        if self.reviews.pending != Some(request.generation) {
            return;
        }
        self.reviews.pending = None;
        if self.review_query() == Some(request) {
            self.reviews.loaded = Some(reviews);
        }
    }
}

impl Request {
    pub fn annotations(&self, response: &Value) -> Option<Reviews> {
        if response["instance"] != self.instance
            || response["task_id"] != self.task_id
            || response["version"] != self.version
            || response["policy_revision"] != self.policy_revision
        {
            return None;
        }
        let mut reviews = Reviews::new();
        for item in response["items"].as_array()? {
            let reason = match (item["scope"].as_str()?, item["reason"].as_str()?) {
                ("task", "replacement_report") => "A later decision may replace this one.",
                ("task", "later_problem") => "A related problem was reported later.",
                ("task", "file_change") => {
                    "A later report describes a change to an associated file."
                }
                ("project", "replacement_report") => {
                    "A later project task reported a possible replacement."
                }
                ("project", "later_problem") => "A later project task reported a related problem.",
                ("project", "file_change") => {
                    "A later project task reported a change to an associated file."
                }
                _ => return None,
            };
            reviews.insert(item["seq"].as_u64()?, reason);
        }
        Some(reviews)
    }
}
