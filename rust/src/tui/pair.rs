//! Short-lived public selectors only. Never carry browser session state here.
use crate::{
    client::Client,
    config::Endpoint,
    daemon::{self, DashboardLaunch, ServiceState},
    security::terminal::TerminalText,
};
use anyhow::{Result, ensure};
use std::sync::{Arc, Weak};
use tokio::time::{Duration, Instant};

pub enum Request {
    Open(Option<String>, Weak<()>),
    Poll,
    Approve(String, Instant),
}

pub enum Response {
    Opened(Vec<String>),
    Codes(Vec<String>),
    Hint(String),
    Approved,
}

pub async fn execute(
    endpoint: &Endpoint,
    state: ServiceState,
    can_manage: bool,
    request: Request,
) -> Result<Response> {
    let ServiceState::Online {
        ref instance,
        read_auth,
    } = state
    else {
        anyhow::bail!("Offline")
    };
    let client = Client::new(endpoint.clone(), false)
        .with_response_limit(16 * 1024 * 1024)
        .for_instance(instance);
    ensure!(can_manage || (!read_auth && matches!(request, Request::Open(..))));
    match request {
        Request::Open(task, active) => {
            ensure!(daemon::probe_service(endpoint).await == state);
            let target = daemon::dashboard_target(&client, task.as_deref()).await?;
            let previous = if read_auth {
                daemon::pending_codes(&client).await?
            } else {
                Vec::new()
            };
            ensure!(active.upgrade().is_some());
            let manual = match daemon::launch_dashboard(&target) {
                DashboardLaunch::Opened if read_auth => return Ok(Response::Opened(previous)),
                DashboardLaunch::Opened => {
                    return Ok(Response::Hint("Demo opened in browser".into()));
                }
                DashboardLaunch::Remote(hint) => TerminalText::resource(&hint).to_string(),
                DashboardLaunch::Unavailable => "No desktop opener available".into(),
            };
            // The target is constructed exclusively from verified loopback components.
            let pair = if read_auth {
                format!(
                    "\nOn the service host run sitrepd pair CODE --port {} --data-dir \"{}\"",
                    endpoint.port,
                    TerminalText::resource(&endpoint.data_dir.to_string_lossy())
                )
            } else {
                String::new()
            };
            Ok(Response::Hint(format!(
                "{manual}\n{}{}",
                target.address(),
                pair
            )))
        }
        Request::Poll => Ok(Response::Codes(daemon::pending_codes(&client).await?)),
        Request::Approve(code, deadline) => {
            ensure!(
                daemon::pending_codes(&client).await?.contains(&code) && Instant::now() < deadline
            );
            tokio::time::timeout_at(deadline, daemon::approve_code(&client, &code)).await??;
            Ok(Response::Approved)
        }
    }
}

pub struct Pairing {
    pub active: Arc<()>,
    pub deadline: Instant,
    pub previous: Vec<String>,
    pub options: Vec<String>,
    pub chosen: Option<usize>,
    pub waiting: bool,
    pub approving: bool,
    pub hint: Option<String>,
}

impl Pairing {
    pub fn new() -> Self {
        Self {
            active: Arc::new(()),
            deadline: Instant::now() + Duration::from_secs(120),
            previous: vec![],
            options: vec![],
            chosen: None,
            waiting: false,
            approving: false,
            hint: None,
        }
    }

    pub fn codes(&mut self, mut codes: Vec<String>) -> bool {
        codes.retain(|c| !self.previous.contains(c));
        codes.sort();
        if codes == self.options {
            return false;
        }
        self.chosen = (codes.len() == 1).then_some(0);
        self.options = codes;
        true
    }

    pub fn select(&mut self, down: bool) {
        let n = self.options.len();
        if n > 0 {
            self.chosen = Some(match self.chosen {
                Some(i) if down => (i + 1) % n,
                Some(i) => (i + n - 1) % n,
                None if down => 0,
                None => n - 1,
            });
        }
    }

    pub fn text(&self) -> String {
        if let Some(hint) = &self.hint {
            return hint.clone();
        }
        if self.approving {
            return "Confirming read-only access…".into();
        }
        if !self.waiting {
            return "Opening Web canvas…".into();
        }
        if self.options.is_empty() {
            return "Waiting for a new browser code (120s)\nEsc Cancel".into();
        }
        let mut text = match self.chosen {
            Some(i) => format!(
                "{}    Compare with browser\nEnter Match · Esc Cancel\nRead-only access",
                self.options[i]
            ),
            None => "Multiple new codes. Select with ↑↓.".to_owned(),
        };
        if self.options.len() > 1 {
            text.push_str("\n↑↓ Choose   ");
            text.push_str(&self.options.join("   "));
        }
        text
    }
}
