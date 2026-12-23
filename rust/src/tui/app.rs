use super::pair::{Pairing, Request, Response};
use super::publish::{Form, Intent};
use super::{
    actions::{Reply, Work},
    decision_reviews,
    input::Input,
    recall, reminders,
};
use crate::{
    daemon::{ServiceAction, ServiceState},
    export::{ExportError, NodeDetail, TaskSnapshot},
    security::terminal::TerminalText,
};
use crossterm::event::KeyCode::*;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::Arc,
};
use tokio::time::{Duration, Instant};

#[derive(Default, Clone, PartialEq, Eq)]
pub struct Task {
    pub id: String,
    pub project: Option<String>,
    pub parent: Option<String>,
    pub status: String,
    pub version: u64,
    pub problems: Option<u64>,
    pub stages: Option<u64>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub enum Item {
    Group(Option<String>),
    Id(String),
}

pub struct Row {
    pub item: Item,
    pub depth: usize,
    pub branch: bool,
    pub task: Option<usize>,
}

#[derive(Default)]
pub struct Tree {
    pub tasks: Vec<Task>,
    pub rows: Vec<Row>,
    pub closed: HashSet<Item>,
    pub cursor: usize,
    // The entire tree is reset on a service instance change.
    failed: HashMap<String, u64>,
}

impl Tree {
    pub fn current(&self) -> Option<&Task> {
        self.tasks.get(self.rows.get(self.cursor)?.task?)
    }

    // Walk each group iteratively, visiting orphan and cyclic components once.
    fn rebuild(&mut self) {
        let previous = self.rows.get(self.cursor).map(|r| r.item.clone());
        self.rows.clear();
        let mut failed = std::mem::take(&mut self.failed);
        let mut groups = BTreeMap::<_, Vec<usize>>::new();
        for (i, t) in self.tasks.iter().enumerate() {
            if let Some((id, version)) = failed.remove_entry(&t.id)
                && t.version == version
            {
                self.failed.insert(id, version);
            }
            groups.entry(t.project.clone()).or_default().push(i);
        }
        for (name, indices) in groups {
            let item = Item::Group(name);
            let open = !self.closed.contains(&item);
            self.rows.push(Row {
                item,
                depth: 0,
                branch: true,
                task: None,
            });
            if !open {
                continue;
            }
            let ids: HashMap<_, _> = indices
                .iter()
                .map(|&i| (self.tasks[i].id.as_str(), i))
                .collect();
            let mut children = HashMap::<usize, Vec<usize>>::new();
            let mut roots = Vec::new();
            for &i in &indices {
                match self.tasks[i].parent.as_deref().and_then(|p| ids.get(p)) {
                    Some(&p) => children.entry(p).or_default().push(i),
                    None => roots.push(i),
                }
            }
            let mut seen = HashSet::new();
            for root in roots.into_iter().chain(indices) {
                let mut stack = vec![(root, 1, true)];
                while let Some((i, depth, visible)) = stack.pop() {
                    if !seen.insert(i) {
                        continue;
                    }
                    let item = Item::Id(self.tasks[i].id.clone());
                    let next = visible && !self.closed.contains(&item);
                    if visible {
                        self.rows.push(Row {
                            item,
                            depth,
                            branch: children.contains_key(&i),
                            task: Some(i),
                        });
                    }
                    if let Some(kids) = children.get(&i) {
                        stack.extend(kids.iter().rev().map(|&child| (child, depth + 1, next)));
                    }
                }
            }
        }
        self.cursor = self
            .rows
            .iter()
            .position(|r| Some(&r.item) == previous.as_ref())
            .or_else(|| self.rows.iter().position(|r| r.task.is_some()))
            .unwrap_or(0);
    }

    fn expand(&mut self, right: bool) -> bool {
        let Some(row) = self.rows.get(self.cursor) else {
            return false;
        };
        if row.branch && self.closed.contains(&row.item) == right {
            if right {
                self.closed.remove(&row.item);
            } else {
                self.closed.insert(row.item.clone());
            }
            self.rebuild();
        } else if !right && row.depth > 0 {
            self.cursor = self.rows[..self.cursor]
                .iter()
                .rposition(|r| r.depth < row.depth)
                .unwrap_or(0);
        } else if right && row.task.is_none() {
            self.cursor += 1;
        } else {
            return false;
        }
        true
    }
}

pub struct Browser {
    pub snapshot: Arc<TaskSnapshot>,
    pub visible: Vec<usize>,
    search: Vec<String>,
    pub cursor: usize,
    pub selected: BTreeSet<u64>,
    pub filter: usize,
    pub query: String,
}

pub const FILTERS: [&str; 5] = ["All", "problem", "method", "decision", "dropped"];

impl Browser {
    pub fn new(snapshot: TaskSnapshot) -> Self {
        let search = snapshot
            .nodes()
            .iter()
            .map(|n| {
                if n.restricted {
                    return String::new();
                }
                let Ok(d) = snapshot.detail(n.seq) else {
                    return String::new();
                };
                [
                    n.text.as_ref(),
                    n.kind.as_ref(),
                    n.outcome.as_ref(),
                    n.subagent.as_ref(),
                    d.stage.as_ref(),
                    d.actor.as_ref(),
                    d.detail.as_ref(),
                    d.evidence.as_ref(),
                    d.next.as_ref(),
                    n.result.as_ref(),
                ]
                .into_iter()
                .flatten()
                .chain(&d.files)
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase()
            })
            .collect();
        Self {
            visible: (0..snapshot.nodes().len()).collect(),
            snapshot: Arc::new(snapshot),
            search,
            cursor: 0,
            selected: BTreeSet::new(),
            filter: 0,
            query: String::new(),
        }
    }
    pub fn detail(&self) -> Option<NodeDetail> {
        self.snapshot
            .detail(*self.visible.get(self.cursor)? as u64 + 1)
            .ok()
    }
    pub fn apply(&mut self) {
        let query = self.query.to_lowercase();
        self.visible.clear();
        for (i, n) in self.snapshot.nodes().iter().enumerate() {
            let matches = match self.filter {
                0 => true,
                4 => n.outcome.as_deref() == Some("dropped"),
                f => n.kind.as_deref() == Some(FILTERS[f]),
            };
            if matches && (query.is_empty() || (!n.restricted && self.search[i].contains(&query))) {
                self.visible.push(i);
            }
        }
        self.cursor = 0;
    }
}
#[derive(Default)]
pub enum Modal {
    #[default]
    None,
    Help,
    Doctor,
    Confirm(ServiceAction),
    Search,
    Recall(Box<recall::State>),
    Web(Box<Pairing>),
    Form(Box<Form>),
    Running(&'static str),
}

#[derive(Default)]
pub struct App {
    pub focus: usize,
    pub scroll: u16,
    pub quit: bool,
    pub revision: u64,
    pub web_id: u64,
    pub(super) recall_id: u64,
    pub web_busy: bool,
    pub previewing: bool,
    pub due: Option<Instant>,
    pub modal: Modal,
    pub presented: bool,
    pub message: String,
    pub endpoint: String,
    pub can_manage: bool,
    pub service: Option<ServiceState>,
    pub tree: Tree,
    pub browser: Option<Browser>,
    pub reminders: reminders::State,
    pub reviews: decision_reviews::State,
    pub(super) policy_revision: Option<u64>,
    pub report: Vec<TerminalText>,
    pub managing: bool,
    pub refreshing: bool,
    pub inspecting: bool,
    pub(super) loading: bool,
    pub(super) want_refresh: bool,
    pub(super) want_doctor: bool,
    pub(super) want_load: bool,
    pub(super) epoch: u64,
    pub(super) ticket: u64,
}

impl App {
    pub fn online(&self) -> bool {
        matches!(self.service, Some(ServiceState::Online { .. }))
    }

    fn changed_task(&mut self) {
        self.ticket += 1;
        self.browser = None;
        self.reset_reminders();
        self.reset_reviews();
        self.want_load = true;
        self.scroll = 0;
        if matches!(self.modal, Modal::Form(_)) {
            self.message = "Snapshot changed. Select nodes again.".into();
            self.dismiss();
        }
        if matches!(self.modal, Modal::Search) {
            self.dismiss();
        }
    }

    pub fn refresh(&mut self) {
        self.want_refresh = true;
    }

    pub fn schedule(&mut self, mut start: impl FnMut(Work)) {
        if self.managing {
            return;
        }
        if self.want_refresh && !self.refreshing {
            self.want_refresh = false;
            self.refreshing = true;
            start(Work::Refresh(
                self.epoch,
                self.browser.as_ref().map(|b| b.snapshot.clone()),
            ));
            if let Modal::Recall(state) = &self.modal
                && let Some(caller) = state.caller()
            {
                start(Work::CheckCaller(self.recall_id, caller));
            }
        }
        if self.want_load
            && !self.loading
            && let Some(t) = self.tree.current()
            && !self.tree.failed.contains_key(&t.id)
            && let Some(ServiceState::Online { instance, .. }) = &self.service
        {
            self.want_load = false;
            self.loading = true;
            start(Work::Load(self.ticket, t.id.clone(), instance.clone()));
        }
        if self.want_doctor && !self.inspecting {
            self.inspecting = true;
            self.want_doctor = false;
            start(Work::Inspect);
        }
    }

    pub fn receive(&mut self, reply: Reply) {
        match reply {
            Reply::Preview(..) | Reply::Finished(..) => unreachable!(),
            Reply::Web(id, result) => {
                if self.web_id != id {
                    return;
                }
                self.web_busy = false;
                let Modal::Web(pair) = &mut self.modal else {
                    return;
                };
                match result {
                    Some(Response::Opened(prior)) => {
                        pair.previous = prior;
                        pair.waiting = true;
                    }
                    Some(Response::Codes(codes)) => {
                        if pair.codes(codes) {
                            self.presented = false;
                            self.scroll = 0;
                        }
                    }
                    Some(Response::Hint(hint)) => pair.hint = Some(hint),
                    Some(Response::Approved) => {
                        self.dismiss();
                        self.message = "Read-only browser access approved".into();
                    }
                    None => {
                        self.dismiss();
                        self.message =
                            "Web request failed. Check the service and pairing code.".into();
                    }
                }
            }
            Reply::Reminders(request, lines) => self.receive_reminders(request, lines),
            Reply::DecisionReviews(request, reviews) => self.receive_reviews(request, reviews),
            Reply::Recall(id, result) => {
                if id == self.recall_id
                    && let Modal::Recall(state) = &mut self.modal
                {
                    state.receive(result);
                }
            }
            Reply::CallerChecked(id, current) => {
                if !current && self.recall_id == id && matches!(self.modal, Modal::Recall(_)) {
                    self.dismiss();
                }
            }
            Reply::Index(epoch, state, tasks, policy_revision, invalid) => {
                self.refreshing = false;
                if self.epoch != epoch {
                    return;
                }
                let reset = self.service.as_ref() != Some(&state);
                if reset {
                    self.service = Some(state);
                    if matches!(self.modal, Modal::Confirm(_) | Modal::Web(_)) {
                        self.dismiss();
                    }
                    self.tree = Tree::default();
                }
                let before = self.tree.current().cloned();
                let policy_changed = policy_revision != self.policy_revision;
                if (reset || policy_changed) && matches!(self.modal, Modal::Recall(_)) {
                    self.dismiss();
                }
                let mut siblings_changed = false;
                self.policy_revision = policy_revision;
                if self.tree.tasks != tasks {
                    if let Some(t) = &before
                        && t.project.is_some()
                    {
                        let peer = |other: &&Task| other.project == t.project && other.id != t.id;
                        siblings_changed = self
                            .tree
                            .tasks
                            .iter()
                            .filter(peer)
                            .ne(tasks.iter().filter(peer));
                    }
                    self.tree.tasks = tasks;
                    self.tree.rebuild();
                }
                if reset
                    || self.tree.current() != before.as_ref()
                    || invalid.is_some_and(|s| {
                        self.browser
                            .as_ref()
                            .is_some_and(|b| Arc::ptr_eq(&s, &b.snapshot))
                    })
                {
                    self.changed_task();
                } else if self.browser.is_none() && !self.loading {
                    self.want_load = true;
                } else if policy_changed || siblings_changed {
                    self.reset_reviews();
                    if policy_changed
                        || before
                            .is_some_and(|t| matches!(t.status.as_str(), "running" | "waiting"))
                    {
                        self.reset_reminders();
                    }
                }
            }
            Reply::Loaded(ticket, id, instance, browser) => {
                self.loading = false;
                if ticket != self.ticket
                    || !matches!(&self.service,Some(ServiceState::Online{instance:i,..}) if i==&instance)
                    || !self.tree.current().is_some_and(|t| t.id == id)
                {
                    return;
                }
                let version = self.tree.current().unwrap().version;
                if let Ok(b) = &browser
                    && version != b.snapshot.nodes().len() as u64
                {
                    self.refresh();
                    return;
                }
                if matches!(browser, Err(ExportError::InvalidSnapshot)) {
                    self.tree.failed.insert(id, version);
                }
                self.browser = browser.ok();
                self.reset_reminders();
                self.reset_reviews();
                if self.browser.is_none() {
                    self.message =
                        "Task unavailable or blocked by privacy policy. [r] Retry".into();
                }
            }
            Reply::Managed(ok) => {
                self.managing = false;
                self.message = if ok {
                    "Service action verified"
                } else {
                    "Action failed. Check ownership with d"
                }
                .into();
                self.want_doctor = true;
                self.refresh();
            }
            Reply::Report(lines) => {
                self.inspecting = false;
                self.report = lines;
            }
        }
    }

    fn manage(&mut self, action: ServiceAction) -> Option<Work> {
        if !self.can_manage || self.managing {
            return None;
        }
        let state = self.service.take()?;
        self.epoch += 1;
        self.managing = true;
        self.tree = Tree::default();
        self.changed_task();
        self.dismiss();
        Some(Work::Manage(state, action))
    }

    pub fn poll_pair(&mut self) -> Option<Work> {
        let Modal::Web(pair) = &self.modal else {
            return None;
        };
        if !pair.waiting || pair.approving {
            return None;
        }
        if Instant::now() >= pair.deadline {
            self.dismiss();
            self.message = "Pairing expired".into();
            return None;
        }
        if self.web_busy {
            return None;
        }
        self.web_busy = true;
        Some(Work::Web(self.web_id, self.service.clone()?, Request::Poll))
    }

    fn preview_changed(&mut self) {
        self.presented = false;
        self.revision += 1;
        self.due = Some(Instant::now() + Duration::from_millis(200));
    }

    pub fn preview(&mut self) -> Option<Work> {
        self.due = None;
        let Modal::Form(form) = &self.modal else {
            return None;
        };
        let b = self.browser.as_ref()?;
        self.previewing = true;
        Some(Work::Preview(
            self.revision,
            form.clone(),
            b.snapshot.clone(),
            b.selected.clone(),
        ))
    }

    pub fn progress(&mut self, stage: &str) {
        if let Modal::Running(current) = &mut self.modal
            && *current != "Cancelling…"
        {
            *current = match stage {
                "running" => "Running",
                "validating" => "Validating",
                "published" => "Published",
                _ => "Preparing",
            };
        }
    }

    pub fn finished(
        &mut self,
        result: Result<crate::export::Artifact, crate::export::ExportError>,
    ) {
        self.dismiss();
        self.message = match result {
            Ok(a) => format!("Published {} · {} bytes", a.format, a.bytes),
            Err(e) => TerminalText::new(&e.to_string()).to_string(),
        };
    }

    fn dismiss(&mut self) {
        self.due = None;
        self.modal = Modal::None;
        self.scroll = 0;
        self.presented = false;
    }

    fn step(&mut self, down: bool) {
        let by = if down { 1 } else { -1 };
        let next = |i: usize, n: usize| i.saturating_add_signed(by).min(n.saturating_sub(1));
        if !matches!(self.modal, Modal::None) || self.focus == 2 {
            self.scroll = self.scroll.saturating_add_signed(by as i16);
        } else if self.focus == 0 {
            let dest = next(self.tree.cursor, self.tree.rows.len());
            if dest != self.tree.cursor {
                self.tree.cursor = dest;
                self.changed_task();
            }
        } else if let Some(b) = &mut self.browser {
            b.cursor = next(b.cursor, b.visible.len());
            self.scroll = 0;
        }
    }

    pub fn update(&mut self, input: Input) -> Option<Work> {
        let before = self.inspected_node();
        let work = self.handle_input(input);
        if self.browser.is_some() && before != self.inspected_node() {
            self.reset_reminders();
            self.schedule_reviews();
        }
        work
    }

    fn inspected_node(&self) -> Option<usize> {
        let browser = self.browser.as_ref()?;
        browser.visible.get(browser.cursor).copied()
    }

    fn handle_input(&mut self, input: Input) -> Option<Work> {
        if matches!(input, Input::Resize) {
            self.presented = false;
            return None;
        }
        if matches!(input, Input::Quit) {
            self.quit = true;
            return None;
        }
        if let Modal::Recall(state) = &mut self.modal {
            if matches!(input, Input::Key(Esc)) {
                self.dismiss();
                return None;
            }
            return state.input(
                input,
                &mut self.recall_id,
                self.service.as_ref(),
                self.policy_revision,
            );
        }
        if matches!(self.modal, Modal::Search) {
            let b = self.browser.as_mut()?;
            match input {
                Input::Key(Enter | Esc) => {
                    self.dismiss();
                    return None;
                }
                Input::Key(Backspace) => {
                    b.query.pop();
                }
                Input::Key(Char(c)) if b.query.len() < 512 => b.query.push(c),
                Input::Paste(s) if s.len() + b.query.len() <= 512 => b.query.push_str(&s),
                _ => return None,
            }
            b.apply();
            return None;
        }
        if let Modal::Form(form) = &mut self.modal {
            if !form.editing() && matches!(input, Input::Key(Char('q'))) {
                self.quit = true;
                return None;
            }
            if form.editing() {
                self.presented = false;
            }
            match form.input(input) {
                Intent::Close => self.dismiss(),
                Intent::Edit => self.preview_changed(),
                Intent::Confirm if self.presented => {
                    self.modal = Modal::Running("Preparing");
                    return Some(Work::Publish(self.revision));
                }
                _ => {}
            }
            return None;
        }
        let Input::Key(key) = input else { return None };
        if key == Char('q') {
            self.quit = true;
            return None;
        }
        if let Modal::Web(pair) = &mut self.modal
            && pair.waiting
        {
            if pair.approving {
                return None;
            }
            match key {
                Esc => self.dismiss(),
                Up | Down | Char('j' | 'k') => {
                    pair.select(matches!(key, Down | Char('j')));
                    self.presented = false;
                }
                Enter if self.presented && Instant::now() < pair.deadline => {
                    let code = pair.options.get(pair.chosen?)?.clone();
                    // A pending poll can no longer change the confirmed choice.
                    self.web_id += 1;
                    self.web_busy = true;
                    pair.approving = true;
                    return Some(Work::Web(
                        self.web_id,
                        self.service.clone()?,
                        Request::Approve(code, pair.deadline),
                    ));
                }
                _ => {}
            }
            return None;
        }
        if let Modal::Running(stage) = &mut self.modal {
            if key == Esc {
                *stage = "Cancelling…";
                return Some(Work::Cancel);
            }
            return None;
        }
        if !matches!(self.modal, Modal::None) {
            match key {
                Esc | Char('?') => self.dismiss(),
                Enter if self.presented => {
                    if let Modal::Confirm(action) = self.modal {
                        return self.manage(action);
                    }
                }
                Down | Char('j') if !matches!(self.modal, Modal::Confirm(_)) => self.step(true),
                Up | Char('k') if !matches!(self.modal, Modal::Confirm(_)) => self.step(false),
                _ => {}
            }
            return None;
        }
        self.message.clear();
        self.presented = false;
        match key {
            Char('?') => {
                self.scroll = 0;
                self.modal = Modal::Help;
            }
            Char('d') => {
                self.scroll = 0;
                self.modal = Modal::Doctor;
                self.want_doctor = true;
            }
            Char('c') => {
                self.recall_id += 1;
                self.modal = Modal::Recall(Box::default());
            }
            Char('r') => {
                self.tree.failed.clear();
                self.reset_reminders();
                self.reset_reviews();
                self.refresh();
            }
            Char('o') if self.online() && !self.web_busy => {
                let state = self.service.clone()?;
                if !self.can_manage
                    && matches!(
                        state,
                        ServiceState::Online {
                            read_auth: true,
                            ..
                        }
                    )
                {
                    self.message = "Read-only. Select --port and --data-dir to pair.".into();
                    return None;
                }
                self.web_id += 1;
                self.web_busy = true;
                self.scroll = 0;
                let pair = Pairing::new();
                let task = self.tree.current().map(|t| t.id.clone());
                let request = Request::Open(task, Arc::downgrade(&pair.active));
                self.modal = Modal::Web(Box::new(pair));
                return Some(Work::Web(self.web_id, state, request));
            }
            Char('e' | 'v') => {
                if self
                    .browser
                    .as_ref()
                    .is_some_and(|b| !b.selected.is_empty())
                {
                    self.modal = Modal::Form(Box::new(Form::new(key == Char('v'))));
                    self.preview_changed();
                } else {
                    self.message = "Select nodes with Space first".into();
                }
            }
            Char('s') if self.can_manage && self.service == Some(ServiceState::Offline) => {
                return self.manage(ServiceAction::Up);
            }
            Char('x' | 'R') if self.can_manage && self.online() => {
                self.scroll = 0;
                self.modal = Modal::Confirm(if key == Char('x') {
                    ServiceAction::Down
                } else {
                    ServiceAction::Restart
                });
            }
            Tab | BackTab => {
                self.focus = (self.focus + if key == Tab { 1 } else { 2 }) % 3;
                self.scroll = 0;
            }
            Down | Char('j') => self.step(true),
            Up | Char('k') => self.step(false),
            Left | Right | Char('h' | 'l') | Enter | Esc => {
                let right = matches!(key, Right | Char('l') | Enter);
                let before = self.tree.current().cloned();
                if self.focus == 0 && (key != Enter || before.is_none()) && self.tree.expand(right)
                {
                    if self.tree.current() != before.as_ref() {
                        self.changed_task();
                    }
                } else if right {
                    self.focus = (self.focus + 1).min(2);
                } else {
                    self.focus = self.focus.saturating_sub(1);
                }
                self.scroll = 0;
            }
            Char('0'..='4' | '/') => {
                let b = self.browser.as_mut()?;
                self.focus = 1;
                self.scroll = 0;
                if let Char(c) = key {
                    if c == '/' {
                        self.modal = Modal::Search;
                        b.query.clear();
                    } else {
                        b.filter = c as usize - '0' as usize;
                        if c == '0' {
                            b.query.clear();
                        }
                    }
                }
                b.apply();
            }
            Char(' ') => {
                let b = self.browser.as_mut()?;
                let n = b.detail()?.summary;
                if !n.restricted && !b.selected.remove(&n.seq) {
                    b.selected.insert(n.seq);
                }
            }
            _ => {}
        }
        None
    }
}
