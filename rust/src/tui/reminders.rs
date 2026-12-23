//! Advisory text lives outside the task snapshot and its selection model.
use super::{actions::Work, app::App};
use crate::{daemon::ServiceState, security::terminal::TerminalText};
use serde_json::Value;
use tokio::time::{Duration, Instant};

#[derive(PartialEq, Eq)]
pub struct Request {
    instance: String,
    task_id: String,
    version: u64,
    policy_revision: u64,
    ticket: u64,
    generation: u64,
    pub problem_seq: Option<u64>,
}

#[derive(Default)]
pub struct State {
    generation: u64,
    pending: Option<u64>,
    due: Option<Instant>,
    pub lines: Vec<String>,
}

impl App {
    fn reminder_query(&self) -> Option<Request> {
        let ServiceState::Online { instance, .. } = self.service.as_ref()? else {
            return None;
        };
        let task = self.tree.current()?;
        let browser = self.browser.as_ref()?;
        let node = &browser.snapshot.nodes()[*browser.visible.get(browser.cursor)?];
        if node.restricted || task.project.as_deref()?.trim().is_empty() {
            return None;
        }
        Some(Request {
            instance: instance.clone(),
            task_id: task.id.clone(),
            version: task.version,
            policy_revision: self.policy_revision?,
            ticket: self.ticket,
            generation: self.reminders.generation,
            problem_seq: match node.kind.as_deref()? {
                "start" => None,
                "problem" => Some(node.seq),
                _ => return None,
            },
        })
    }

    pub(super) fn reset_reminders(&mut self) {
        self.reminders.generation += 1;
        self.reminders.lines.clear();
        self.reminders.due = self
            .reminder_query()
            .map(|_| Instant::now() + Duration::from_millis(150));
    }

    pub fn reminder_deadline(&self) -> Option<Instant> {
        if self.reminders.pending.is_some() {
            return None;
        }
        self.reminders.due
    }

    pub fn request_reminders(&mut self) -> Option<Work> {
        self.reminder_deadline()?;
        self.reminders.due = None;
        let request = self.reminder_query()?;
        self.reminders.pending = Some(request.generation);
        Some(Work::Reminders(
            request,
            self.browser.as_ref()?.snapshot.clone(),
        ))
    }

    pub(super) fn receive_reminders(&mut self, request: Request, lines: Vec<String>) {
        if self.reminders.pending != Some(request.generation) {
            return;
        }
        self.reminders.pending = None;
        if self.reminder_query() == Some(request) {
            self.reminders.lines = lines;
        }
    }
}

impl Request {
    pub fn lines(&self, data: &Value) -> Vec<String> {
        let Some(items) = data["items"].as_array() else {
            return vec![];
        };
        if items.is_empty()
            || items.len() > 3
            || data["trust"] != "untrusted_historical_data"
            || data["instance"] != self.instance
            || data["task_id"] != self.task_id
            || data["version"] != self.version
            || data["policy_revision"] != self.policy_revision
            || data["problem_seq"] != serde_json::json!(self.problem_seq)
        {
            return vec![];
        }
        let mut lines = vec![
            String::new(),
            format!("Prior project dead ends ({})", items.len()),
            "Untrusted history · verify current conditions".into(),
        ];
        for item in items {
            let dropped = &item["dropped"];
            let Some(seq) = dropped["seq"].as_u64() else {
                return vec![];
            };
            let source = item["source_task_id"].as_str().unwrap_or("Prior task");
            lines.push(format!("{}  #{seq}", TerminalText::new(source)));
            for (label, field) in [
                ("Problem", &item["problem"]["text"]),
                ("Approach", &item["approach"]["text"]),
                ("Result", &dropped["text"]),
                ("Detail", &dropped["detail"]),
            ] {
                if let Some(text) = field.as_str() {
                    lines.push(format!("  {label}  {}", TerminalText::new(text)));
                }
            }
            if let Some(matches) = item["matched_by"].as_array() {
                let labels = matches
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|label| TerminalText::new(label).to_string())
                    .collect::<Vec<_>>();
                if !labels.is_empty() {
                    lines.push(format!("  Match  {}", labels.join(" · ")));
                }
            }
        }
        lines
    }
}
