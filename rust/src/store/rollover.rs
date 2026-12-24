//! A rollover is one write transaction, identified by two canonical v1
//! payloads. Neither a current snapshot version nor process memory is a
//! receipt for a retry.
use super::*;
use crate::{
    outbox,
    protocol::{Rollover, canonical_payload, valid_text},
    security::privacy::valid_project,
};

#[cfg(test)]
mod tests;

const EVENT_SQL: &str =
    "SELECT payload, seq, received_at FROM events WHERE task_id = ? AND event_id = ?";

struct Stored {
    payload: String,
    seq: u64,
    received_at: String,
}

fn lookup(db: &Connection, task: &str, id: &str) -> Result<Option<Stored>, AppError> {
    Ok(db
        .prepare_cached(EVENT_SQL)?
        .query_row([task, id], |row| {
            Ok(Stored {
                payload: row.get(0)?,
                seq: row.get::<_, i64>(1)? as u64,
                received_at: row.get(2)?,
            })
        })
        .optional()?)
}

fn validate_source(source: &Snapshot, version: u64) -> Result<(), AppError> {
    if source.status == "waiting" || source.pending_ask.is_some() {
        return Err(AppError::new(
            409,
            "WAITING_FOR_ANSWER",
            "请先答复待处理的问题",
        ));
    }
    if source.status != "running" {
        return Err(AppError::new(409, "TASK_ENDED", "已结束的任务不能切换"));
    }
    if source.version != version {
        return Err(AppError {
            version: Some(source.version),
            ..AppError::new(409, "VERSION_CONFLICT", "请先核对当前任务版本")
        });
    }
    if !source.open_problems.is_empty() {
        return Err(AppError::new(409, "OPEN_PROBLEMS", "尚有未解决的问题"));
    }
    Ok(())
}

fn receipt(finish: &Value, start: &Value, duplicate: bool) -> Value {
    let ack = |event: &Value| {
        let seq = event["base_version"].as_u64().unwrap() + 1;
        json!({"task_id":event["task_id"], "event_id":event["event_id"],
            "seq":seq, "version":seq, "duplicate":duplicate})
    };
    json!({"duplicate":duplicate, "finish":ack(finish), "start":ack(start)})
}

impl Store {
    pub(crate) fn rollover(
        &mut self,
        dir: &Path,
        startup: &str,
        request: &Rollover,
        hint: Option<&str>,
    ) -> Result<Value, AppError> {
        let changed = || AppError::new(409, "DATABASE_CHANGED", "请核实当前数据库");
        let db = outbox::database_id(dir).map_err(|_| changed())?;
        if db != startup
            || request
                .expected_database_id
                .as_ref()
                .is_some_and(|s| s != &db[..32])
        {
            return Err(changed());
        }

        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let task = &request.task_id;
        let source = snapshot(&tx, &mut self.cache, task)?
            .ok_or_else(|| AppError::new(404, "TASK_NOT_FOUND", "未找到此任务"))?;
        let project = source.project.as_deref();
        let (finish, start) =
            request.events(project, source.subtopic.as_ref().and_then(|s| s.as_deref()));
        let new = start["task_id"].as_str().unwrap();
        // No phase recovery or history traversal is needed for the target.
        let target = tx
            .prepare_cached(SNAPSHOT_SQL)?
            .query_row([new], |row| row.get::<_, String>(0))
            .optional()?
            .map(|s| serde_json::from_str::<Snapshot>(&s).map_err(|_| AppError::internal()))
            .transpose()?;

        // Even an exact replay or an occupied target must pass today's
        // policies before exposing a project mismatch or an ID collision.
        for event in [&finish, &start] {
            self.privacy.check(event, project, hint)?;
            if let Some(target) = &target {
                self.privacy.check(event, target.project.as_deref(), hint)?;
            }
        }
        let Some(project) =
            project.filter(|p| !p.contains('\0') && valid_text(p, 64) && valid_project(p))
        else {
            return Err(AppError::new(
                409,
                "PROJECT_REQUIRED",
                "切换任务需要有效项目名",
            ));
        };
        if start["project"] != project {
            return Err(AppError::new(
                409,
                "INVALID_PARENT_TASK",
                "新旧任务项目名须完全一致",
            ));
        }

        let old_finish = lookup(&tx, task, finish["event_id"].as_str().unwrap())?;
        let old_start = lookup(&tx, new, start["event_id"].as_str().unwrap())?;
        let (finish, finish_payload) = canonical_payload(&finish)?;
        let (start, start_payload) = canonical_payload(&start)?;
        match (old_finish, target, old_start) {
            (None, None, None) => {}
            (Some(left), Some(_), Some(right))
                if left.seq == request.base_version + 1
                    && right.seq == 1
                    && left.received_at == right.received_at
                    && left.payload == finish_payload
                    && right.payload == start_payload =>
            {
                tx.commit()?;
                return Ok(receipt(&finish, &start, true));
            }
            _ => {
                return Err(AppError::new(
                    409,
                    "REQUEST_ID_CONFLICT",
                    "切换请求与已存记录不匹配",
                ));
            }
        }

        // A delivery queued *after* a successful commit cannot invalidate
        // its receipt. Take the nonblocking barrier only on a fresh write.
        let guard = outbox::inspect_rollover_barrier(dir, &db[..32], task)?;
        validate_source(&source, request.base_version)?;
        check_parent(&tx, task, &finish)?;
        let result = receipt(&finish, &start, false);
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let previous = persist(&tx, Some(source), finish, &finish_payload, &now)?;
        let next = persist(&tx, None, start, &start_payload, &now)?;
        tx.commit()?;
        drop(guard);
        self.remember(previous);
        self.remember(next);
        Ok(result)
    }

    /// The session route supplies IDs derived from the caller's own
    /// native session. Only a committed pair can be linked together.
    pub(crate) fn committed_rollover(
        &self,
        source: &str,
        new: &str,
        finish: &str,
        start: &str,
    ) -> Result<Option<(CommittedEvent, CommittedEvent)>, AppError> {
        let (Some(left), Some(right)) = (
            lookup(&self.db, source, finish)?,
            lookup(&self.db, new, start)?,
        ) else {
            return Ok(None);
        };
        let decode = |row: &Stored| {
            serde_json::from_str::<Value>(&row.payload).map_err(|_| AppError::internal())
        };
        let (a, b) = (decode(&left)?, decode(&right)?);
        if left.received_at != right.received_at
            || right.seq != 1
            || left.seq < 2
            || a["task_id"] != source
            || b["task_id"] != new
            || a["event_id"] != finish
            || b["event_id"] != start
            || a["type"] != "finish"
            || a["result"] != "done"
            || b["type"] != "start"
            || a["base_version"] != left.seq - 1
            || b["base_version"] != 0
            || b["parent_task"] != source
            || a["actor"] != b["actor"]
            || a.get("subagent").is_some()
            || b.get("subagent").is_some()
        {
            return Ok(None);
        }
        let committed = |row: Stored| CommittedEvent {
            seq: row.seq as i64,
            received_at: row.received_at,
            subagent: None,
        };
        Ok(Some((committed(left), committed(right))))
    }
}
