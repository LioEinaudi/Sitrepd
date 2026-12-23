//! Bounded, indexed history reads shared by optional advisories.
use super::{AppError, Connection, HashMap, Row, Store, Value, params, stored_event};
use crate::{protocol::valid_id, reminders::field};
use std::collections::VecDeque;

type Result<T> = std::result::Result<T, AppError>;
pub(super) const MAX_PAYLOAD: usize = 16 * 1024 * 1024;

// total_changes covers our writer, data_version covers other connections.
// Keep the counters from the read transaction across unlocked CPU work.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct HistorySnapshot {
    pub revision: u64,
    changes: u64,
    data_version: i64,
}

impl HistorySnapshot {
    pub(super) fn capture(store: &Store) -> Result<Self> {
        Ok(Self {
            revision: store.policy_revision,
            changes: store.db.total_changes(),
            data_version: store
                .db
                .query_row("PRAGMA data_version", [], |r| r.get(0))?,
        })
    }

    pub(super) fn current(&self, store: &Store) -> Result<bool> {
        Ok(store.privacy.current() && *self == Self::capture(store)?)
    }
}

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

    pub(super) fn positions(&self) -> HashMap<(&str, i64), usize> {
        self.0
            .iter()
            .enumerate()
            .map(|(i, (task, seq))| ((task.as_str(), *seq), i))
            .collect()
    }

    fn position(&self, event: &Value) -> Option<usize> {
        let seq = event["seq"].as_i64()?;
        self.0
            .iter()
            .rposition(|(id, n)| *n == seq && id == field(event, "task_id"))
    }

    pub(super) fn eligible(&self, event: &Value, finish: Option<&Value>) -> bool {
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
pub(super) struct Budget {
    pub(super) bytes: usize,
    pub(super) sources: usize,
    pub(super) drops: usize,
    #[cfg(test)]
    pub(super) rows: usize,
}

impl Budget {
    pub(super) fn charge(&mut self, bytes: usize) -> bool {
        if bytes > MAX_PAYLOAD - self.bytes {
            self.bytes = MAX_PAYLOAD;
            return false;
        }
        self.bytes += bytes;
        true
    }

    pub(super) fn event(&mut self, row: &Row<'_>, task: &str) -> Result<Option<Value>> {
        let raw = row.get_ref(0)?.as_str().map_err(|_| AppError::internal())?;
        let timestamp = row.get_ref(2)?.as_str().map_err(|_| AppError::internal())?;
        if !self.charge(raw.len() + timestamp.len()) {
            return Ok(None);
        }
        let e = stored_event(row)?;
        Ok((e["task_id"] == task && valid_id(field(&e, "event_id"))).then_some(e))
    }

    pub(super) fn at(&mut self, db: &Connection, task: &str, seq: u64) -> Result<Option<Value>> {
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

impl Store {
    pub fn history_version(&self, task: &str, version: u64) -> Result<()> {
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
}
