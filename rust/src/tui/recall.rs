//! No history is requested until the user submits a query. Keep the results
//! inside this modal so closing it also drops its workspace snapshot.
use super::{actions::Work, input::Input};
use crate::{
    client::Client,
    daemon::ServiceState,
    doctor::InspectionTarget,
    recall::commands::{Caller, WARNING, display_item},
    security::terminal::{TerminalText, control},
};
use crossterm::event::KeyCode::*;
use serde_json::json;
use std::sync::Arc;

const UNAVAILABLE: &str = "Recall unavailable. Check the service and workspace, then retry.";

pub struct Request {
    pub id: u64,
    query: String,
    instance: String,
    policy_revision: u64,
}

pub struct Results {
    pub caller: Arc<Caller>,
    pub items: Vec<String>,
}

impl Request {
    pub async fn run(self, target: &InspectionTarget) -> Result<Results, &'static str> {
        let caller = Caller::read(&target.root, &target.endpoint).map_err(|_| UNAVAILABLE)?;
        let client = Client::new(target.endpoint.clone(), false)
            .with_response_limit(16 * 1024 * 1024)
            .for_instance(&self.instance);
        let data = caller
            .search(&client, &target.root, json!({"query":self.query}))
            .await
            .map_err(|error| match error.code.as_str() {
                "RECALL_DISABLED" => "Recall is disabled on this service.",
                "SECRET_DETECTED" | "INVALID_QUERY" => "Enter a valid query without credentials.",
                _ => UNAVAILABLE,
            })?;
        if data["policy_revision"] != self.policy_revision {
            return Err(UNAVAILABLE);
        }
        Ok(Results {
            caller: Arc::new(caller),
            items: data["items"]
                .as_array()
                .ok_or(UNAVAILABLE)?
                .iter()
                .map(display_item)
                .collect(),
        })
    }
}

#[derive(Default)]
enum Mode {
    #[default]
    Editing,
    Searching,
    Failed(&'static str),
    Loaded(Results),
}

#[derive(Default)]
pub struct State {
    query: String,
    mode: Mode,
    selected: usize,
    pub scroll: u16,
}

impl State {
    pub fn caller(&self) -> Option<Arc<Caller>> {
        match &self.mode {
            Mode::Loaded(results) => Some(results.caller.clone()),
            _ => None,
        }
    }

    pub fn receive(&mut self, result: Result<Results, &'static str>) {
        if matches!(self.mode, Mode::Searching) {
            self.mode = match result {
                Ok(results) => Mode::Loaded(results),
                Err(message) => Mode::Failed(message),
            };
        }
    }

    pub fn input(
        &mut self,
        input: Input,
        id: &mut u64,
        service: Option<&ServiceState>,
        revision: Option<u64>,
    ) -> Option<Work> {
        match (&self.mode, input) {
            (Mode::Editing, Input::Key(Enter)) => {
                let (Some(ServiceState::Online { instance, .. }), Some(policy_revision)) =
                    (service, revision)
                else {
                    self.mode = Mode::Failed(UNAVAILABLE);
                    return None;
                };
                *id += 1;
                self.mode = Mode::Searching;
                return Some(Work::Recall(Request {
                    id: *id,
                    query: self.query.clone(),
                    instance: instance.clone(),
                    policy_revision,
                }));
            }
            (Mode::Editing, Input::Key(Backspace)) => {
                self.query.pop();
            }
            (Mode::Editing, Input::Key(Delete)) => self.query.clear(),
            (Mode::Editing, Input::Key(Char(c)))
                if !control(c) && self.query.encode_utf16().count() + c.len_utf16() <= 256 =>
            {
                self.query.push(c)
            }
            (Mode::Editing, Input::Paste(text))
                if text.len() <= 1024
                    && !text.chars().any(control)
                    && self.query.encode_utf16().count() + text.encode_utf16().count() <= 256 =>
            {
                self.query.push_str(&text)
            }
            (Mode::Loaded(_) | Mode::Failed(_), Input::Key(Char('/'))) => {
                *id += 1;
                self.mode = Mode::Editing;
                self.selected = 0;
                self.scroll = 0;
            }
            (Mode::Loaded(results), Input::Key(key @ (Up | Down | Char('j' | 'k')))) => {
                let delta = if matches!(key, Down | Char('j')) {
                    1
                } else {
                    -1
                };
                self.selected = self
                    .selected
                    .saturating_add_signed(delta)
                    .min(results.items.len().saturating_sub(1));
                self.scroll = 0;
            }
            (Mode::Loaded(_), Input::Key(PageDown)) => self.scroll = self.scroll.saturating_add(4),
            (Mode::Loaded(_), Input::Key(PageUp)) => self.scroll = self.scroll.saturating_sub(4),
            _ => {}
        }
        None
    }

    pub fn footer(&self) -> &'static str {
        match self.mode {
            Mode::Editing => " Enter Search   Delete Clear   Esc Close",
            Mode::Searching => " Esc Close",
            Mode::Failed(_) => " / Edit   Esc Close",
            Mode::Loaded(_) => " ↑↓ / j k Results   / Edit   PgUp PgDn Scroll   Esc Close",
        }
    }

    pub fn text(&self) -> String {
        let query = TerminalText::new(&self.query);
        let detail = match &self.mode {
            Mode::Editing => return format!("{WARNING}\n\nQuery  {query}▏"),
            Mode::Searching => "Searching…",
            Mode::Failed(message) => message,
            Mode::Loaded(results) => match results.items.get(self.selected) {
                Some(item) => {
                    return format!(
                        "{WARNING}\n\nQuery  {query}\n\nResult {} of {}\n{item}",
                        self.selected + 1,
                        results.items.len()
                    );
                }
                None => "No matches in the search window.",
            },
        };
        format!("{WARNING}\n\nQuery  {query}\n\n{detail}")
    }
}
