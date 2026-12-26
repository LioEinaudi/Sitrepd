//! The service owns a single connection. Keep the version check, event and
//! snapshot in one transaction, even when a caller retries a lost receipt.
use crate::protocol::{AppError, Snapshot, advance, branch_state, parse_payload, stage_name};
use crate::security::privacy::Registry;
use chrono::{SecondsFormat, Utc};
use rusqlite::{Connection, ErrorCode, OptionalExtension, Row, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use std::{collections::HashMap, path::Path, time::Duration};

mod decision_reviews;
mod history;
pub(crate) mod recall;
mod reminders;
mod rollover;
pub(crate) mod sync;

const SCHEMA: &str = "
          CREATE TABLE tasks (
            task_id TEXT PRIMARY KEY,
            updated_at TEXT NOT NULL,
            snapshot TEXT NOT NULL
          ) STRICT;
          CREATE TABLE events (
            task_id TEXT NOT NULL REFERENCES tasks(task_id) DEFERRABLE INITIALLY DEFERRED,
            seq INTEGER NOT NULL CHECK(seq > 0),
            event_id TEXT NOT NULL,
            received_at TEXT NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY (task_id, seq),
            UNIQUE (task_id, event_id)
          ) STRICT, WITHOUT ROWID;
          PRAGMA user_version = 1;";

impl From<rusqlite::Error> for AppError {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => {
                Self::new(503, "STORE_BUSY", "数据库繁忙，请稍后重试")
            }
            // Never place database paths, SQL errors or stored text on the wire.
            _ => Self::internal(),
        }
    }
}

pub struct Store {
    db: Connection,
    cache: HashMap<String, Recovery>,
    pub privacy: Registry,
    pub policy_revision: u64,
    order: history::CommitOrder,
}

pub(crate) struct CommittedEvent {
    pub seq: i64,
    pub received_at: String,
    pub subagent: Option<String>,
}

// Complete v1 snapshots can have a stale handoff phase. Cache only that
// field for normal tasks, so a run of unnamed reports never rescans history.
enum Recovery {
    Phase(u64, Option<String>),
    Rebuilt(Box<Snapshot>),
}

impl Store {
    pub fn open(path: &Path, exclusive: bool) -> Result<Self, AppError> {
        let mut db = Connection::open(path)?;
        if exclusive {
            db.busy_timeout(Duration::ZERO)?;
            db.execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;")?;
        }
        db.busy_timeout(Duration::from_secs(1))?;
        db.execute_batch("PRAGMA foreign_keys = ON")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        match tx.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? {
            0 => tx.execute_batch(SCHEMA)?,
            1 => {}
            _ => {
                return Err(AppError::new(
                    500,
                    "UNSUPPORTED_DATABASE",
                    "不支持此数据库版本，请检查应用版本和备份",
                ));
            }
        }
        tx.commit()?;
        db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;")?;
        Ok(Self {
            db,
            cache: HashMap::new(),
            privacy: Registry::default(),
            policy_revision: 0,
            order: Default::default(),
        })
    }

    pub fn report(&mut self, raw: &Value) -> Result<Value, AppError> {
        self.report_with_policy(raw, None)
    }

    pub fn report_with_policy(
        &mut self,
        raw: &Value,
        hint: Option<&str>,
    ) -> Result<Value, AppError> {
        let (event, payload) = parse_payload(raw)?;
        let task = event["task_id"].as_str().ok_or_else(AppError::internal)?;
        let id = event["event_id"].as_str().ok_or_else(AppError::internal)?;
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous = snapshot(&tx, &mut self.cache, task)?;
        let version = previous.as_ref().map_or(0, |s| s.version);
        let conflict = |code, message| AppError {
            version: Some(version),
            ..AppError::new(409, code, message)
        };
        let existing = tx
            .prepare_cached("SELECT seq, payload FROM events WHERE task_id = ? AND event_id = ?")?
            .query_row([task, id], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })
            .optional()?;
        if let Some((seq, old)) = existing {
            if old != payload {
                return Err(conflict("EVENT_ID_CONFLICT", "相同事件 ID 已用于不同内容"));
            }
            tx.commit()?;
            return Ok(json!({"task_id": task, "event_id": id, "seq": seq,
                "version": version, "duplicate": true}));
        }
        let project = match &previous {
            Some(state) => state.project.as_deref(),
            None => event["project"].as_str(),
        };
        self.privacy.check(&event, project, hint)?;
        if event["base_version"] != version {
            return Err(conflict(
                "VERSION_CONFLICT",
                "请用 get_task 同步版本后再提交",
            ));
        }
        check_parent(&tx, task, &event)?;

        // The accepted base_version has already passed the JS safe integer check.
        let seq = version as i64 + 1;
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let receipt = json!({"task_id": task, "event_id": id, "seq": seq, "version": seq, "duplicate": false});
        let state = persist(&tx, previous, event, &payload, &now)?;
        tx.commit()?;
        self.remember(state);
        Ok(receipt)
    }

    fn remember(&mut self, state: Snapshot) {
        self.order.record(&state.task_id, state.version as i64);
        self.cache.insert(
            state.task_id,
            Recovery::Phase(state.version, state.subtopic.flatten()),
        );
    }

    pub(crate) fn committed_event(
        &self,
        task: &str,
        event: &str,
    ) -> Result<Option<CommittedEvent>, AppError> {
        Ok(self
            .db
            .prepare_cached(
                "SELECT seq, received_at, json_extract(payload, '$.subagent')
                 FROM events WHERE task_id = ? AND event_id = ?",
            )?
            .query_row([task, event], |row| {
                Ok(CommittedEvent {
                    seq: row.get(0)?,
                    received_at: row.get(1)?,
                    subagent: row.get(2)?,
                })
            })
            .optional()?)
    }

    #[cfg(test)]
    fn get(&mut self, task: &str, after: u64) -> Result<Value, AppError> {
        Ok(serde_json::from_slice(&self.detail_json(task, after)?).unwrap())
    }

    /// Encode one event at a time. Keep the read transaction until the
    /// response is complete, so a failed row never sends a partial history.
    pub fn detail_json(&mut self, task: &str, after: u64) -> Result<Vec<u8>, AppError> {
        use serde::ser::{SerializeSeq, Serializer};
        let tx = self.db.transaction()?;
        let state = snapshot(&tx, &mut self.cache, task)?
            .ok_or_else(|| AppError::new(404, "TASK_NOT_FOUND", "未找到此任务"))?;
        let mut result = serde_json::to_value(state).map_err(|_| AppError::internal())?;
        let fields = result.as_object_mut().ok_or_else(AppError::internal)?;
        fields.shift_remove("last_stage");
        if fields["subtopic"].is_null() {
            fields.shift_remove("subtopic");
        }
        let mut output = serde_json::to_vec(fields).map_err(|_| AppError::internal())?;
        // A nonempty serialized snapshot object always ends in '}'.
        if output.pop() != Some(b'}') {
            return Err(AppError::internal());
        }
        output.extend_from_slice(br#","events":"#);
        {
            let mut serializer = serde_json::Serializer::new(&mut output);
            let mut events = serializer
                .serialize_seq(None)
                .map_err(|_| AppError::internal())?;
            let mut stmt = tx.prepare_cached(
                "SELECT payload, seq, received_at FROM events WHERE task_id = ? AND seq > ? ORDER BY seq",
            )?;
            let after = i64::try_from(after).map_err(|_| AppError::internal())?;
            let mut rows = stmt.query(params![task, after])?;
            while let Some(row) = rows.next()? {
                events
                    .serialize_element(&stored_event(row)?)
                    .map_err(|_| AppError::internal())?;
            }
            events.end().map_err(|_| AppError::internal())?;
        }
        tx.commit()?;
        output.push(b'}');
        Ok(output)
    }

    pub fn list(&mut self) -> Result<Value, AppError> {
        let mut stmt = self.db.prepare_cached(
            "SELECT snapshot FROM tasks ORDER BY updated_at DESC,
                 (json_extract(snapshot, '$.status') IN ('running','waiting')) DESC, task_id ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut tasks = Vec::new();
        while let Some(row) = rows.next()? {
            tasks.push(
                decode(&self.db, &mut self.cache, &row.get::<_, String>(0)?, false)?.summary(),
            );
        }
        Ok(Value::Array(tasks))
    }
}

fn persist(
    tx: &rusqlite::Transaction<'_>,
    previous: Option<Snapshot>,
    mut event: Value,
    payload: &str,
    now: &str,
) -> Result<Snapshot, AppError> {
    let seq = previous.as_ref().map_or(1, |s| s.version as i64 + 1);
    event["seq"] = seq.into();
    event["received_at"] = Value::from(now);
    let state = advance(previous, event)?;
    let serialized = serde_json::to_string(&state).map_err(|_| AppError::internal())?;
    tx.prepare_cached(
        "INSERT INTO events(task_id, seq, event_id, received_at, payload) VALUES(?, ?, ?, ?, ?)",
    )?
    .execute(params![
        state.task_id,
        seq,
        state.last_event["event_id"].as_str(),
        now,
        payload
    ])?;
    tx.prepare_cached(
        "INSERT INTO tasks(task_id, updated_at, snapshot) VALUES(?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
             updated_at = excluded.updated_at, snapshot = excluded.snapshot",
    )?
    .execute(params![state.task_id, now, serialized])?;
    Ok(state)
}

fn check_parent(db: &Connection, task: &str, event: &Value) -> Result<(), AppError> {
    if let Some(id) = event["parent_task"].as_str() {
        let parent = db
            .prepare_cached(
                "SELECT json_extract(snapshot, '$.project') FROM tasks WHERE task_id = ?",
            )?
            .query_row([id], |row| row.get::<_, Option<String>>(0))
            .optional()?;
        if parent.is_none()
            || parent
                .flatten()
                .as_deref()
                // Node 22's SQLite text reader stops at NUL for this
                // projection. Empty parent labels skip the project check.
                // Keep the original JSON in every snapshot and payload.
                .and_then(|s| s.split('\0').next())
                .filter(|s| !s.is_empty())
                .zip(event["project"].as_str())
                .is_some_and(|(left, right)| left != right)
        {
            return Err(AppError::new(
                409,
                "INVALID_PARENT_TASK",
                "parent_task 必须指向已有任务，双方指定项目时须属于同一项目",
            ));
        }
    }
    if let Some(id) = event["parent_id"].as_str()
        && !db
            .prepare_cached("SELECT 1 FROM events WHERE task_id = ? AND event_id = ?")?
            .exists([task, id])?
    {
        return Err(AppError::new(
            409,
            "INVALID_PARENT_ID",
            "parent_id 必须指向本任务已存在的事件",
        ));
    }
    Ok(())
}

// Historical reports are facts. Do not pass them through today's stricter
// write guard or add optional outcome/phase fields while reading.
fn stored_event(row: &Row<'_>) -> Result<Value, AppError> {
    let text = row.get_ref(0)?.as_str().map_err(|_| AppError::internal())?;
    let mut event: Map<String, Value> =
        serde_json::from_str(text).map_err(|_| AppError::internal())?;
    event.insert("seq".into(), row.get::<_, i64>(1)?.into());
    event.insert("received_at".into(), row.get::<_, String>(2)?.into());
    Ok(Value::Object(event))
}

const SNAPSHOT_SQL: &str = "SELECT snapshot FROM tasks WHERE task_id = ?";

fn snapshot(
    db: &Connection,
    cache: &mut HashMap<String, Recovery>,
    task: &str,
) -> Result<Option<Snapshot>, AppError> {
    let text: Option<String> = db
        .prepare_cached(SNAPSHOT_SQL)?
        .query_row([task], |row| row.get(0))
        .optional()?;
    text.as_deref()
        .map(|s| decode(db, cache, s, true))
        .transpose()
}

fn decode(
    db: &Connection,
    cache: &mut HashMap<String, Recovery>,
    text: &str,
    need_phase: bool,
) -> Result<Snapshot, AppError> {
    let mut state: Snapshot = serde_json::from_str(text).map_err(|_| AppError::internal())?;
    let legacy = state.subtopic.is_none();
    let version = i64::try_from(state.version).map_err(|_| AppError::internal())?;
    if !legacy
        && state.stage_count.is_some()
        && state.problem_counts.is_some()
        && state.last_stage.is_some()
    {
        // Task summaries don't expose the handoff phase.
        if !need_phase {
            return Ok(state);
        }
        // Older writers updated last_stage but ignored session for subtopic.
        // A branch or an unnamed report can hide the last named main event.
        // Preserve authoritative counts and never write repairs on a GET.
        if state.last_event["subagent"].is_null()
            && let Some(phase) = stage_name(&state.last_event)
        {
            state.subtopic = Some(Some(phase.to_owned()));
            return Ok(state);
        }
        if let Some(Recovery::Phase(version, phase)) = cache.get(&state.task_id)
            && *version == state.version
        {
            state.subtopic = Some(phase.clone());
            return Ok(state);
        }
        let mut stmt = db.prepare_cached(
            "SELECT payload FROM events WHERE task_id = ? AND seq <= ?
             AND json_type(payload, '$.subagent') IS NULL
             AND (json_type(payload, '$.subtopic') = 'text' OR json_type(payload, '$.session') = 'text')
             ORDER BY seq DESC LIMIT 1",
        )?;
        let payload: Option<String> = stmt
            .query_row(params![state.task_id, version], |r| r.get(0))
            .optional()?;
        if let Some(payload) = payload {
            let event: Value = serde_json::from_str(&payload).map_err(|_| AppError::internal())?;
            state.subtopic = Some(stage_name(&event).map(str::to_owned));
        }
        cache.insert(
            state.task_id.clone(),
            Recovery::Phase(state.version, state.subtopic.clone().flatten()),
        );
        return Ok(state);
    }
    if let Some(Recovery::Rebuilt(saved)) = cache.get(&state.task_id)
        && saved.version == state.version
    {
        return Ok((**saved).clone());
    }
    state.stage_count = None;
    state.problem_counts = None;
    state.last_stage = None;
    let mut branches = Map::new();
    let mut stmt = db.prepare_cached(
        "SELECT payload, seq, received_at FROM events WHERE task_id = ? AND seq <= ? ORDER BY seq",
    )?;
    let mut rows = stmt.query(params![state.task_id, version])?;
    while let Some(row) = rows.next()? {
        let event = stored_event(row)?;
        state.tally(&event);
        if let Some(agent) = event["subagent"].as_str() {
            // Old finish events could carry a branch label but never had a next action.
            if legacy && event["next"].is_string() {
                branches.insert(agent.into(), branch_state(&event));
            }
        } else {
            if let Some(phase) = stage_name(&event) {
                state.subtopic = Some(Some(phase.into()));
            }
            if legacy && state.status == "running" && event["type"] != "finish" {
                state.actor = event["actor"]
                    .as_str()
                    .ok_or_else(AppError::internal)?
                    .into();
                state.next = event["next"].as_str().map(str::to_owned);
            }
        }
    }
    if !branches.is_empty() {
        state.subagent_states = branches;
    }
    if state.stage_count.is_none() {
        state.tally(&state.last_event.clone());
    }
    state.subtopic.get_or_insert(None);
    cache.insert(
        state.task_id.clone(),
        Recovery::Rebuilt(Box::new(state.clone())),
    );
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Vec<Value> {
        include_str!("../../tests/fixtures/legacy.ndjson")
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn memory() -> Store {
        Store::open(Path::new(":memory:"), false).unwrap()
    }

    fn reject(store: &mut Store, event: &Value, code: &str) {
        let before = store.list().unwrap();
        assert_eq!(store.report(event).unwrap_err().code, code);
        assert_eq!(store.list().unwrap(), before);
    }

    #[test]
    fn canvas_totals_follow_the_spine_at_every_prefix() {
        let mut store = memory();
        let id = "docs-legacy";
        let events = fixture();
        for (index, (name, count)) in [
            (None, 1),
            (Some("默认阶段"), 1),
            (None, 1),
            (Some("阶段二"), 2),
            (None, 3),
            (Some("默认阶段"), 3),
        ]
        .into_iter()
        .enumerate()
        {
            let mut event = events[usize::from(index != 0)].clone();
            event["event_id"] = format!("stage-{index}").into();
            event["base_version"] = index.into();
            if let Some(name) = name {
                event["subtopic"] = name.into();
            }
            store.report(&event).unwrap();
            assert_eq!(store.get(id, 0).unwrap()["stage_count"], count, "{index}");
        }

        let mut store = memory();
        let mut events = events;
        events[0]["session"] = "s1".into();
        events[1]["subagent"] = "qa".into();
        events[1]["session"] = "branch".into();
        events[2]["session"] = "s1".into();
        events[3]["session"] = "s2".into();
        events[4]["parent_id"] = "e01".into();
        events[5]["subtopic"] = "review".into();
        events[6]["session"] = "answer".into();
        events[7]["parent_id"] = "e06".into();
        for (event, count) in events.iter().zip([1, 1, 1, 2, 2, 3, 3, 3]) {
            store.report(event).unwrap();
            assert_eq!(store.list().unwrap()[0]["stage_count"], count, "{event}");
        }
    }

    #[test]
    fn replay_demo_and_retry_after_completion() {
        let mut store = memory();
        let sample: Vec<Value> = include_str!("../../demo/fusion.ndjson")
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        for (i, event) in sample.iter().enumerate() {
            assert_eq!(store.report(event).unwrap()["seq"], i + 1);
        }
        let full = store.get("docs-move", 0).unwrap();
        assert_eq!(full["stage_count"], 3);
        assert_eq!(full["problem_counts"], json!({"open":0,"closed":1}));
        assert_eq!(full["status"], "done");
        assert_eq!(full["last_event"], full["events"][14]);
        assert_eq!(full["started_at"], full["events"][0]["received_at"]);
        assert_eq!(full["updated_at"], full["last_event"]["received_at"]);
        assert_eq!(full["updated_at"].as_str().unwrap().len(), 24);
        assert!(full.get("last_stage").is_none());
        let tail = store.get("docs-move", 12).unwrap();
        assert_eq!(
            tail["events"].as_array().unwrap(),
            &full["events"].as_array().unwrap()[12..]
        );
        let repeated = &sample[3];
        let mut reversed = Value::Object(
            repeated
                .as_object()
                .unwrap()
                .clone()
                .into_iter()
                .rev()
                .collect(),
        );
        let ack = store.report(&reversed).unwrap();
        assert_eq!(
            ack,
            json!({"task_id":"docs-move","event_id":"e04","seq":4,"version":15,"duplicate":true})
        );
        reversed["text"] = "changed".into();
        let err = store.report(&reversed).unwrap_err();
        assert_eq!(
            (err.code.as_str(), err.version),
            ("EVENT_ID_CONFLICT", Some(15))
        );
        reversed["event_id"] = "new".into();
        let err = store.report(&reversed).unwrap_err();
        assert_eq!(
            (err.code.as_str(), err.version),
            ("VERSION_CONFLICT", Some(15))
        );
        reversed["base_version"] = 15.into();
        reject(&mut store, &reversed, "TASK_ENDED");
        assert_eq!(store.get("docs-move", 0).unwrap(), full);
    }

    #[test]
    fn wait_answer_and_abandon() {
        let mut events = fixture();
        let mut store = memory();
        reject(&mut store, &events[1], "VERSION_CONFLICT");
        for event in &events[..6] {
            store.report(event).unwrap();
        }
        let pending = store.get("docs-legacy", 6).unwrap();
        assert_eq!(pending["status"], "waiting");
        assert_eq!(pending["pending_ask"], pending["last_event"]);
        assert!(pending.get("subtopic").is_none());
        events[7]["base_version"] = 6.into();
        reject(&mut store, &events[7], "WAITING_FOR_ANSWER");
        let mut wrong = events[6].clone();
        wrong["ref"] = "e03".into();
        reject(&mut store, &wrong, "INVALID_REF");
        store.report(&events[6]).unwrap();
        events[5]["event_id"] = "again".into();
        events[5]["base_version"] = 7.into();
        store.report(&events[5]).unwrap();
        events[7]["base_version"] = 8.into();
        events[7]["result"] = "cancelled".into();
        store.report(&events[7]).unwrap();
        let ended = store.get("docs-legacy", 9).unwrap();
        assert!(ended["next"].is_null() && ended["pending_ask"].is_null());
        assert!(store.list().unwrap()[0].get("evidence").is_none());
    }

    #[test]
    fn branch_reports_while_waiting_preserve_the_main_question() {
        let mut store = memory();
        let mut events = fixture();
        let task = "docs-legacy";
        store.report(&events[0]).unwrap();
        events[5]["base_version"] = 1.into();
        events[5]["subtopic"] = "ordering".into();
        store.report(&events[5]).unwrap();
        let waiting = store.get(task, 2).unwrap();

        for (i, event) in events[1..5].iter_mut().enumerate() {
            let base = i + 2;
            event["base_version"] = base.into();
            event["actor"] = "reviewer".into();
            event["subtopic"] = "links".into();
            event["parent_id"] = "e01".into();
            reject(&mut store, event, "WAITING_FOR_ANSWER");
            event["subagent"] = "qa".into();
            assert_eq!(store.report(event).unwrap()["seq"], base + 1);
            let state = store.get(task, base as u64).unwrap();
            for key in [
                "status",
                "pending_ask",
                "actor",
                "next",
                "subtopic",
                "stage_count",
            ] {
                assert_eq!(state[key], waiting[key], "{key} after {}", event["type"]);
            }
            assert_eq!(state["version"], base + 1);
            assert_eq!(state["last_event"], state["events"][0]);
            assert_eq!(state["updated_at"], state["last_event"]["received_at"]);
            assert_eq!(
                state["subagent_states"]["qa"],
                branch_state(&state["last_event"])
            );
            assert_eq!(
                state["problem_counts"]["open"],
                usize::from(i == 1 || i == 2)
            );
            assert_eq!(state["problem_counts"]["closed"], usize::from(i == 3));
        }
        assert_eq!(store.report(&events[4]).unwrap()["duplicate"], true);
        let pending = store.get(task, 6).unwrap();
        assert_eq!(pending["subagent_states"]["qa"]["outcome"], "adopted");
        assert_eq!(pending["open_problems"], json!([]));
        let mut wrong = events[6].clone();
        wrong["ref"] = "e05".into();
        reject(&mut store, &wrong, "INVALID_REF");
        store.report(&events[6]).unwrap();
        let answered = store.get(task, 7).unwrap();
        assert_eq!(answered["status"], "running");
        assert!(answered["pending_ask"].is_null());
        store.report(&events[7]).unwrap();
    }

    #[test]
    fn branch_outcome_and_main_state_are_independent() {
        let mut store = memory();
        let mut events = fixture();
        events[0]["subtopic"] = "A".into();
        events[1]["subtopic"] = "B".into();
        for i in [1, 2, 4] {
            events[i]["actor"] = "qa".into();
            events[i]["subagent"] = "__proto__".into();
        }
        events[3]["subtopic"] = "A".into();
        for event in &events[..4] {
            store.report(event).unwrap();
        }
        let active = store.get("docs-legacy", 4).unwrap();
        assert_eq!(active["stage_count"], 1);
        assert_eq!(active["actor"], "codex");
        assert_eq!(active["subagent_states"]["__proto__"]["actor"], "qa");
        events[7]["base_version"] = 4.into();
        reject(&mut store, &events[7], "OPEN_PROBLEMS");
        store.report(&events[4]).unwrap();
        let state = store.get("docs-legacy", 5).unwrap();
        assert_eq!(state["next"], events[3]["next"]);
        assert_eq!(state["subagent_states"]["__proto__"]["outcome"], "adopted");
        assert!(state["last_event"].get("outcome").is_none());
        events[7]["base_version"] = 5.into();
        events[7]["evidence"] = "🧭".repeat(121).into();
        store.report(&events[7]).unwrap();
        assert_eq!(store.list().unwrap()[0]["evidence"], "🧭".repeat(119) + "…");
    }

    #[test]
    fn parents_are_scoped_and_validated_before_state_changes() {
        let mut store = memory();
        let mut events = fixture();
        events[0]["project"] = "A".into();
        events[0]["parent_task"] = "root".into();
        reject(&mut store, &events[0], "INVALID_PARENT_TASK");
        let mut parent = fixture()[0].clone();
        parent["project"] = "B".into();
        parent["task_id"] = "root".into();
        parent["event_id"] = "foreign".into();
        store.report(&parent).unwrap();
        reject(&mut store, &events[0], "INVALID_PARENT_TASK");
        events[0]["project"] = "B".into();
        store.report(&events[0]).unwrap();
        events[1]["parent_id"] = "foreign".into();
        reject(&mut store, &events[1], "INVALID_PARENT_ID");
        events[1]["parent_id"] = "e01".into();
        events[1]["subtopic"] = "branch".into();
        store.report(&events[1]).unwrap();
        let state = store.get("docs-legacy", 2).unwrap();
        assert_eq!(state["stage_count"], 1);
        assert_eq!(state["subtopic"], "branch");
        assert_eq!(state["parent_task"], "root");
    }

    #[test]
    fn parent_projection_matches_node_sqlite_without_changing_project_data() {
        let mut store = memory();
        let mut parent = fixture()[0].clone();
        parent["project"] = "A\0B".into();
        store.report(&parent).unwrap();
        let mut child = parent.clone();
        child["task_id"] = "child".into();
        child["parent_task"] = parent["task_id"].clone();
        reject(&mut store, &child, "INVALID_PARENT_TASK");
        child["project"] = "A".into();
        store.report(&child).unwrap();
        assert_eq!(store.get("docs-legacy", 0).unwrap()["project"], "A\0B");
    }

    #[test]
    fn restore_legacy_without_rewriting_until_append() {
        let mut store = memory();
        let mut events = fixture();
        events[1]["actor"] = "main".into();
        events[1]["session"] = "phase".into();
        events[2]["actor"] = "worker".into();
        events[2]["subagent"] = "qa".into();
        for event in &events[..3] {
            store.report(event).unwrap();
        }
        let id = "docs-legacy";
        assert_eq!(store.get(id, 3).unwrap()["subtopic"], "phase");
        store.db.execute_batch("UPDATE tasks SET snapshot = json_set(
            json_remove(snapshot, '$.subtopic', '$.subagent_states', '$.last_stage', '$.problem_counts'),
            '$.actor', 'worker', '$.next', 'wrong')").unwrap();
        let raw = |store: &Store| {
            store
                .db
                .query_row("SELECT snapshot FROM tasks", [], |r| r.get::<_, String>(0))
                .unwrap()
        };
        let old = raw(&store);
        let mut recovered = store.get(id, 3).unwrap();
        assert_eq!(recovered["actor"], "main");
        assert_eq!(recovered["next"], events[1]["next"]);
        assert_eq!(recovered["subagent_states"]["qa"]["seq"], 3);
        assert_eq!(recovered["problem_counts"], json!({"open":1,"closed":0}));
        assert_eq!(recovered["subtopic"], "phase");
        recovered["actor"] = "tampered".into();
        assert_eq!(store.list().unwrap()[0]["actor"], "main");
        assert_eq!(store.report(&events[2]).unwrap()["duplicate"], true);
        assert_eq!(raw(&store), old);
        store.report(&events[3]).unwrap();
        assert_eq!(store.get(id, 4).unwrap()["subtopic"], "phase");
        assert_ne!(raw(&store), old);
    }

    #[test]
    fn repair_session_phase_on_cold_read_without_recounting_or_rewriting() {
        let dir = tempfile::tempdir().unwrap();
        let id = "docs-legacy";
        let raw = |s: &Store| {
            s.db.query_row("SELECT snapshot FROM tasks", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap()
        };
        for (name, stale) in [("null", None), ("stale", Some("Phase 1"))] {
            let path = dir.path().join(name);
            let mut store = Store::open(&path, false).unwrap();
            let mut events = fixture();
            // In the stale case an unnamed main problem starts a default
            // frame but keeps s2 active. In the null case only branches follow.
            if let Some(old) = stale {
                events[0]["subtopic"] = old.into();
            } else {
                events[2]["subagent"] = "qa".into();
            }
            events[1]["session"] = "s2".into();
            events[3]["subagent"] = "qa".into();
            events[3]["session"] = "branch".into();
            for event in &events[..4] {
                store.report(event).unwrap();
            }
            store.db.execute(
                "UPDATE tasks SET snapshot=json_set(snapshot, '$.subtopic', ?1, '$.stage_count', 9)",
                [stale],
            ).unwrap();
            let old = raw(&store);
            drop(store);

            let mut store = Store::open(&path, false).unwrap();
            for cursor in [crate::protocol::MAX_SAFE, 0] {
                let task = store.get(id, cursor).unwrap();
                assert_eq!(task["subtopic"], "s2");
                assert_eq!(task["stage_count"], 9);
            }
            assert_eq!(store.report(&events[3]).unwrap()["duplicate"], true);
            assert_eq!(raw(&store), old);
            store.report(&events[4]).unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&raw(&store)).unwrap()["subtopic"],
                "s2"
            );
        }
    }

    #[test]
    fn wal_exclusivity_rollback_and_schema_guard() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("test.sqlite");
        let mut store = Store::open(&file, false).unwrap();
        assert_eq!(
            store
                .db
                .query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "wal"
        );
        for (pragma, value) in [
            ("user_version", 1),
            ("busy_timeout", 1000),
            ("foreign_keys", 1),
            ("synchronous", 2),
        ] {
            assert_eq!(
                store
                    .db
                    .pragma_query_value(None, pragma, |row| row.get::<_, i64>(0))
                    .unwrap(),
                value
            );
        }
        let events = fixture();
        store.report(&events[0]).unwrap();
        store.db.execute_batch("CREATE TRIGGER fail BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT,'fault'); END;").unwrap();
        reject(&mut store, &events[1], "INTERNAL_ERROR");
        assert_eq!(
            store.get("docs-legacy", 0).unwrap()["events"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        store.db.execute_batch("DROP TRIGGER fail;").unwrap();
        store.db.busy_timeout(Duration::ZERO).unwrap();
        let blocker = Connection::open(&file).unwrap();
        blocker.execute_batch("BEGIN IMMEDIATE").unwrap();
        reject(&mut store, &events[1], "STORE_BUSY");
        drop(blocker);
        assert_eq!(store.report(&events[1]).unwrap()["seq"], 2);
        drop(store);
        let owner = Store::open(&file, true).unwrap();
        assert!(matches!(
            Store::open(&file, true),
            Err(AppError { status: 503, .. })
        ));
        owner.db.execute_batch("PRAGMA user_version = 2").unwrap();
        drop(owner);
        assert!(matches!(Store::open(&file,true), Err(err) if err.code == "UNSUPPORTED_DATABASE"));
    }
}
