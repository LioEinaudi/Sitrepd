//! Indexed probes and bounded physical windows only. Do not use snapshot
//! recovery here, since recovery can read an entire task's event history.
use super::{AppError, Connection, HashMap, Row, Store, Value, params, stored_event};
use crate::{
    protocol::{MAX_SAFE, stage_name, valid_id},
    reminders::{Context, Inputs, field, trace},
    security::{
        privacy::{HistoricalPolicy, Privacy, valid_project},
        terminal::control,
    },
};
use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
};

type Result<T> = std::result::Result<T, AppError>;
const WINDOW: &str = "SELECT payload, seq, received_at FROM events
    WHERE task_id=? AND seq>1 ORDER BY seq DESC LIMIT 128";
const MAX_PAYLOAD: usize = 16 * 1024 * 1024;

// v1 events are WITHOUT ROWID. Retain a bounded commit order under the
// single writer lock. Never guess a cross-task tie from task IDs or seq.
#[derive(Default)]
pub(super) struct CommitOrder(VecDeque<(String, i64)>);
impl CommitOrder {
    pub(super) fn record(&mut self, task: &str, seq: i64) {
        if self.0.len() == 16384 {
            self.0.pop_front();
        }
        self.0.push_back((task.to_owned(), seq));
    }

    fn position(&self, event: &Value) -> Option<usize> {
        let seq = event["seq"].as_i64()?;
        self.0
            .iter()
            .rposition(|(id, n)| *n == seq && id == field(event, "task_id"))
    }

    fn eligible(&self, event: &Value, finish: Option<&Value>) -> bool {
        let Some(end) = finish else {
            return true;
        };
        let at = field(event, "received_at");
        let cutoff = field(end, "received_at");
        at < cutoff
            || (at == cutoff
                && self
                    .position(event)
                    .zip(self.position(end))
                    .is_some_and(|(i, j)| i < j))
    }
}

#[derive(Default)]
struct Budget {
    bytes: usize,
    sources: usize,
    drops: usize,
    #[cfg(test)]
    rows: usize,
}

impl Budget {
    fn charge(&mut self, bytes: usize) -> bool {
        if bytes > MAX_PAYLOAD - self.bytes {
            self.bytes = MAX_PAYLOAD;
            return false;
        }
        self.bytes += bytes;
        true
    }

    fn event(&mut self, row: &Row<'_>, task: &str) -> Result<Option<Value>> {
        let raw = row.get_ref(0)?.as_str().map_err(|_| AppError::internal())?;
        let timestamp = row.get_ref(2)?.as_str().map_err(|_| AppError::internal())?;
        if !self.charge(raw.len() + timestamp.len()) {
            return Ok(None);
        }
        let e = stored_event(row)?;
        Ok((e["task_id"] == task && valid_id(field(&e, "event_id"))).then_some(e))
    }

    fn at(&mut self, db: &Connection, task: &str, seq: u64) -> Result<Option<Value>> {
        let mut stmt = db.prepare_cached(
            "SELECT payload, seq, received_at FROM events WHERE task_id=? AND seq=?",
        )?;
        let mut rows = stmt.query(params![task, seq as i64])?;
        match rows.next()? {
            Some(r) => self.event(r, task),
            None => Ok(None),
        }
    }
}

fn invalid() -> AppError {
    AppError::new(400, "INVALID_QUERY", "Invalid reminder query")
}

impl Store {
    pub fn reminder_version(&self, task: &str, version: u64) -> Result<()> {
        let mut stmt = self
            .db
            .prepare_cached("SELECT seq FROM events WHERE task_id=? ORDER BY seq DESC LIMIT 1")?;
        let mut rows = stmt.query([task])?;
        let current = rows
            .next()?
            .ok_or_else(|| AppError::new(404, "TASK_NOT_FOUND", "未找到此任务"))?
            .get::<_, i64>(0)? as u64;
        if current != version {
            return Err(AppError {
                version: Some(current),
                ..AppError::new(409, "VERSION_CONFLICT", "Task version changed")
            });
        }
        Ok(())
    }

    pub fn reminder_inputs(
        &self,
        task: &str,
        version: u64,
        problem: Option<u64>,
        local: Option<&Privacy>,
    ) -> Result<Inputs> {
        if !valid_id(task)
            || !(1..=MAX_SAFE).contains(&version)
            || problem.is_some_and(|n| n == 0 || n > version)
        {
            return Err(invalid());
        }
        let tx = self.db.unchecked_transaction()?;
        self.reminder_version(task, version)?;
        let mut budget = Budget::default();
        let mut inputs = Inputs::default();
        let focused = if let Some(n) = problem {
            Some(
                budget
                    .at(&tx, task, n)?
                    .filter(|e| e["type"] == "problem")
                    .ok_or_else(invalid)?,
            )
        } else {
            None
        };
        let Some(start) = budget.at(&tx, task, 1)? else {
            return Ok(inputs);
        };
        let project = field(&start, "project");
        if start["type"] != "start" || !valid_project(project) || project.chars().any(control) {
            return Ok(inputs);
        }
        let snapshot: Option<String> = tx.query_row(
            "SELECT CASE WHEN length(CAST(snapshot AS BLOB))<=1048576 THEN snapshot END
             FROM tasks WHERE task_id=?",
            [task],
            |r| r.get(0),
        )?;
        let Some(raw) = snapshot else {
            return Ok(inputs);
        };
        budget.charge(raw.len());
        let state: Value = serde_json::from_str(&raw).map_err(|_| AppError::internal())?;
        if state["project"] != project
            || state["version"] != version
            || state["task_id"] != task
            || !self.privacy.current()
        {
            return Ok(inputs);
        }
        let policy = HistoricalPolicy::from_registry(&self.privacy, project, local)
            .map_err(|_| invalid())?;
        let finish = match field(&state, "status") {
            "done" | "failed" | "cancelled" => match budget.at(&tx, task, version)? {
                Some(e) if e["type"] == "finish" => Some(e),
                _ => return Ok(inputs),
            },
            "running" | "waiting" => None,
            _ => return Ok(inputs),
        };
        if let Some(e) = focused {
            if !policy.permits(&e) {
                return Ok(inputs);
            }
            inputs.contexts.push(Context::event(&e));
        } else {
            inputs.contexts = task_contexts(&tx, &mut budget, &policy, &start, &state)?;
        }
        if !inputs.contexts.is_empty() {
            let scan = Scan {
                db: &tx,
                order: &self.order,
                policy: &policy,
                finish: finish.as_ref(),
            };
            inputs.routes = scan.routes(&mut budget, task, project)?;
        }
        tx.commit()?;
        Ok(inputs)
    }
}

fn task_contexts(
    db: &Connection,
    budget: &mut Budget,
    policy: &HistoricalPolicy,
    start: &Value,
    state: &Value,
) -> Result<Vec<Context>> {
    let task = field(start, "task_id");
    let mut stmt = db.prepare_cached(
        "SELECT payload, seq, received_at FROM events WHERE task_id=? ORDER BY seq DESC LIMIT 256",
    )?;
    let mut rows = stmt.query([task])?;
    let mut recent = vec![];
    while let Some(row) = rows.next()? {
        let Some(event) = budget.event(row, task)? else {
            break;
        };
        recent.push(event);
    }
    let main = || recent.iter().filter(|e| e["subagent"].is_null());
    let stage = main()
        .find(|e| stage_name(e).is_some())
        .filter(|e| policy.permits(e))
        .and_then(stage_name);
    let mut goal = Context {
        stage: stage.map(str::to_owned),
        ..Default::default()
    };
    if policy.permits(start) {
        goal.fields.push(field(start, "text").into());
    }
    if let Some(last) = main().next().filter(|e| policy.permits(e)) {
        goal.fields.push(field(last, "next").into());
    }
    let mut contexts = vec![goal];
    for p in state["open_problems"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .take(8)
    {
        if let Some(seq) = p["seq"].as_u64()
            && let Some(e) = budget.at(db, task, seq)?
            && e["type"] == "problem"
            && policy.permits(&e)
        {
            contexts.push(Context::event(&e));
        }
    }
    let mut linked = HashSet::new();
    let mut methods = 0;
    let mut updates = 0;
    for e in &recent {
        let kind = field(e, "type");
        let has_result = linked.contains(field(e, "event_id"));
        if (matches!(kind, "progress" | "resolve")
            || (has_result && !matches!(kind, "method" | "problem")))
            && let Some(parent) = e["parent_id"].as_str()
        {
            linked.insert(parent);
        }
        if methods < 4
            && kind == "method"
            && !has_result
            && e["outcome"].is_null()
            && policy.permits(e)
        {
            methods += 1;
            contexts.push(Context::event(e));
        }
        if updates < 4
            && e["files"].is_array()
            && stage_name(e) == stage
            && matches!(kind, "progress" | "decision" | "method" | "resolve")
            && e["outcome"] != "dropped"
            && (e["subagent"].is_null() || e["outcome"] == "adopted")
            && policy.permits(e)
        {
            updates += 1;
            contexts.push(Context::event(e));
        }
    }
    Ok(contexts)
}

struct Scan<'a> {
    db: &'a Connection,
    order: &'a CommitOrder,
    policy: &'a HistoricalPolicy,
    finish: Option<&'a Value>,
}

impl Scan<'_> {
    fn routes(
        &self,
        budget: &mut Budget,
        target: &str,
        project: &str,
    ) -> Result<Vec<crate::reminders::Route>> {
        let mut tasks = self.db.prepare_cached(
            "SELECT task_id FROM tasks WHERE task_id!=? ORDER BY rowid DESC LIMIT 512",
        )?;
        let mut ids = tasks.query([target])?;
        let mut window = self.db.prepare_cached(WINDOW)?;
        let mut parent = self.db.prepare_cached(
            "SELECT payload, seq, received_at FROM events WHERE task_id=? AND event_id=?",
        )?;
        let mut routes = vec![];
        while budget.sources < 64
            && budget.drops < 128
            && budget.bytes < MAX_PAYLOAD
            && let Some(row) = ids.next()?
        {
            let task = row.get_ref(0)?.as_str().map_err(|_| AppError::internal())?;
            if !valid_id(task) || !budget.charge(task.len()) {
                continue;
            }
            let Some(start) = budget.at(self.db, task, 1)? else {
                continue;
            };
            if start["type"] != "start"
                || start["project"] != project
                || !self.order.eligible(&start, self.finish)
            {
                continue;
            }
            budget.sources += 1;
            if !self.policy.permits(&start) {
                continue;
            }
            let start = Arc::new(start);
            let mut memo = HashMap::new();
            let mut rows = window.query([task])?;
            while budget.drops < 128
                && budget.bytes < MAX_PAYLOAD
                && let Some(row) = rows.next()?
            {
                #[cfg(test)]
                {
                    budget.rows += 1;
                }
                let Some(e) = budget.event(row, task)? else {
                    continue;
                };
                if e["outcome"] != "dropped"
                    || !matches!(field(&e, "type"), "method" | "decision" | "progress")
                    || !self.order.eligible(&e, self.finish)
                {
                    continue;
                }
                budget.drops += 1;
                if !self.policy.permits(&e) {
                    continue;
                }
                let route = trace(start.clone(), Arc::new(e), |id| -> Result<_> {
                    if let Some(cached) = memo.get(id) {
                        return Ok(Clone::clone(cached));
                    }
                    if budget.bytes >= MAX_PAYLOAD {
                        return Ok(None);
                    }
                    let mut result = parent.query([task, id])?;
                    let found = match result.next()? {
                        Some(r) => budget
                            .event(r, task)?
                            .filter(|v| self.policy.permits(v))
                            .map(Arc::new),
                        None => None,
                    };
                    memo.insert(id.to_owned(), found.clone());
                    Ok(found)
                })?;
                if let Some(route) = route {
                    routes.push(route);
                }
            }
        }
        Ok(routes)
    }
}

#[cfg(test)]
mod tests;
