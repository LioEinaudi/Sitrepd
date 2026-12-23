//! Load physical windows first. Only permitted rows enter the decision graph.
use super::{AppError, Store, Value, history::Budget, params};
use crate::{
    decision_reviews::{Targets, later},
    protocol::{valid_id, validate_stored_event},
    reminders::field,
    security::{
        privacy::{HistoricalPolicy, Privacy},
        terminal::control,
    },
};
use std::collections::{BTreeMap, HashMap};

type Result<T> = std::result::Result<T, AppError>;
const HEAD: &str = "SELECT payload, seq, received_at FROM events
    WHERE task_id=? AND seq>1 AND seq<=? ORDER BY seq ASC LIMIT 64";
const TAIL: &str = "SELECT payload, seq, received_at FROM events
    WHERE task_id=? AND seq>1 AND seq<=? ORDER BY seq DESC LIMIT 256";
const SOURCE: &str = "SELECT payload, seq, received_at FROM events
    WHERE task_id=? AND seq>1 ORDER BY seq DESC LIMIT 32";

fn unavailable() -> AppError {
    AppError::new(503, "REVIEW_UNAVAILABLE", "Decision review unavailable")
}

// A single writer owns this connection. Together these counters also catch
// roster and sibling changes between reading the target and returning results.
#[derive(Clone, Copy)]
pub(crate) struct Snapshot {
    pub revision: u64,
    changes: u64,
    data_version: i64,
}

impl Snapshot {
    pub fn check(&self, store: &Store, task: &str, version: u64) -> Result<()> {
        store.history_version(task, version)?;
        if self.revision != store.policy_revision
            || !store.privacy.current()
            || self.changes != store.db.total_changes()
            || self.data_version != data_version(store)?
        {
            return Err(unavailable());
        }
        Ok(())
    }
}

fn data_version(store: &Store) -> Result<i64> {
    Ok(store
        .db
        .query_row("PRAGMA data_version", [], |r| r.get(0))?)
}

pub(crate) struct Scan {
    pub snapshot: Snapshot,
    policy: HistoricalPolicy,
    project: Option<String>,
    budget: Budget,
}

fn permitted(policy: &HistoricalPolicy, e: &Value) -> bool {
    let at = field(e, "received_at");
    e["base_version"].as_u64().and_then(|n| n.checked_add(1)) == e["seq"].as_u64()
        && chrono::DateTime::parse_from_rfc3339(at)
            .is_ok_and(|stamp| stamp.to_rfc3339_opts(chrono::SecondsFormat::Millis, true) == at)
        && validate_stored_event(e).is_ok()
        && policy.permits(e)
}

pub(crate) struct Receipt(Value, Option<usize>);

impl Receipt {
    fn new(e: Value, positions: &HashMap<(&str, i64), usize>) -> Self {
        let order = positions
            .get(&(field(&e, "task_id"), e["seq"].as_i64().unwrap_or_default()))
            .copied();
        Self(e, order)
    }

    fn screen(mut self, policy: &HistoricalPolicy) -> Option<Value> {
        if !permitted(policy, &self.0) {
            return None;
        }
        if let Some(order) = self.1 {
            self.0["_order"] = order.into();
        }
        Some(self.0)
    }
}

pub(crate) struct Source {
    start: Value,
    events: Vec<Receipt>,
}

impl Store {
    pub fn review_target(
        &self,
        task: &str,
        version: u64,
        local: Option<&Privacy>,
    ) -> Result<(Scan, Vec<Receipt>)> {
        let tx = self.db.unchecked_transaction()?;
        self.history_version(task, version)?;
        if !self.privacy.current() {
            return Err(unavailable());
        }
        let snapshot = Snapshot {
            revision: self.policy_revision,
            changes: tx.total_changes(),
            data_version: data_version(self)?,
        };
        let mut budget = Budget::default();
        let start = budget
            .at(&tx, task, 1)?
            .filter(|e| e["type"] == "start")
            .ok_or_else(unavailable)?;
        let project = start["project"].as_str();
        let policy =
            HistoricalPolicy::for_task(&self.privacy, project, local).map_err(|_| unavailable())?;
        let project = project
            .filter(|p| !p.chars().any(control))
            .map(str::to_owned);
        let mut events = BTreeMap::from([(1, start)]);
        for query in [HEAD, TAIL] {
            let mut stmt = tx.prepare_cached(query)?;
            let mut rows = stmt.query(params![task, version as i64])?;
            while let Some(row) = rows.next()? {
                let e = budget.event(row, task)?.ok_or_else(unavailable)?;
                events.insert(row.get::<_, i64>(1)?, e);
            }
        }
        tx.commit()?;
        let positions = self.order.positions();
        let events = events
            .into_values()
            .map(|e| Receipt::new(e, &positions))
            .collect();
        Ok((
            Scan {
                snapshot,
                policy,
                project,
                budget,
            },
            events,
        ))
    }
}

impl Scan {
    pub fn targets(&mut self, events: Vec<Receipt>, version: u64) -> Targets {
        let events: Vec<_> = events
            .into_iter()
            .filter_map(|e| e.screen(&self.policy))
            .collect();
        if events.first().is_none_or(|e| e["seq"] != 1) {
            self.project = None;
        }
        Targets::new(events, version > 1 + 64 + 256)
    }

    pub fn sources(&mut self, store: &Store, targets: &Targets) -> Result<Vec<Source>> {
        let mut sources = vec![];
        let Some(project) = &self.project else {
            return Ok(sources);
        };
        let accepted = targets.acceptances();
        let Some(first) = accepted.first() else {
            return Ok(sources);
        };
        let target = field(first, "task_id");
        let tx = store.db.unchecked_transaction()?;
        let positions = store.order.positions();
        let mut ids = tx.prepare_cached(
            "SELECT task_id FROM tasks WHERE task_id!=? ORDER BY rowid DESC LIMIT 128",
        )?;
        let mut rows = ids.query([target])?;
        let mut window = tx.prepare_cached(SOURCE)?;
        while self.budget.sources < 16
            && let Some(row) = rows.next()?
        {
            let task = row.get_ref(0)?.as_str().map_err(|_| unavailable())?;
            if !self.budget.charge(task.len()) {
                return Err(unavailable());
            }
            if !valid_id(task) {
                continue;
            }
            let start = self.budget.at(&tx, task, 1)?.ok_or_else(unavailable)?;
            let Some(start) = Receipt::new(start, &positions).screen(&self.policy) else {
                continue;
            };
            if start["type"] != "start" || start["project"] != *project {
                continue;
            }
            if !accepted.iter().any(|receipt| later(&start, receipt)) {
                continue;
            }
            self.budget.sources += 1;
            let mut events = vec![];
            let mut recent = window.query([task])?;
            while let Some(row) = recent.next()? {
                #[cfg(test)]
                {
                    self.budget.rows += 1;
                }
                let event = self.budget.event(row, task)?.ok_or_else(unavailable)?;
                events.push(Receipt::new(event, &positions));
            }
            sources.push(Source { start, events });
        }
        Ok(sources)
    }

    pub fn evaluate(self, targets: Targets, sources: Vec<Source>) -> Vec<Value> {
        let sources = sources
            .into_iter()
            .map(|source| {
                std::iter::once(source.start)
                    .chain(
                        source
                            .events
                            .into_iter()
                            .rev()
                            .filter_map(|e| e.screen(&self.policy)),
                    )
                    .collect()
            })
            .collect();
        targets.evaluate(sources)
    }
}

#[cfg(test)]
mod tests;
