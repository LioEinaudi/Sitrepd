//! Authenticated point-in-time exports and append-only history transactions.
//! The daemon and offline CLI use the same SQLite and validation code.
use super::{AppError, Connection, Registry, Snapshot, Store, check_parent, params, snapshot};
use crate::{
    client::Client,
    config::Endpoint,
    daemon, outbox,
    protocol::{self, MAX_SAFE, valid_id},
    security::auth::{self, Keys},
    sync::{format::Record, policy},
    workspace,
};
use anyhow::{Context, ensure};
use rusqlite::TransactionBehavior;
use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
    fs::File,
    path::PathBuf,
    sync::Arc,
};

type Result<T> = std::result::Result<T, AppError>;
pub(crate) const MAX_EVENTS: usize = 65_536;
pub(crate) const MAX_IMPORT: usize = 128 * 1024 * 1024;
pub(crate) const CHUNK: usize = 32 * 1024;

pub(crate) fn changed() -> AppError {
    AppError::new(409, "SYNC_SNAPSHOT_CHANGED", "Sync snapshot changed.")
}

pub(crate) fn invalid() -> AppError {
    AppError::new(400, "INVALID_SYNC", "Invalid sync data.")
}

pub(crate) fn unconfirmed() -> AppError {
    AppError::new(
        503,
        "SYNC_COMMIT_UNCONFIRMED",
        "Verify local history before retrying.",
    )
}

pub(crate) fn oversized() -> AppError {
    AppError::new(
        413,
        "PAYLOAD_TOO_LARGE",
        "Sync component exceeds the import limit.",
    )
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Task {
    pub target_version: u64,
    pub project: Option<String>,
    pub parent_task: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Index {
    pub instance: String,
    pub database_id: String,
    pub policy_revision: u64,
    pub floor: String,
    pub tasks: BTreeMap<String, Task>,
}

#[derive(Clone)]
pub(crate) struct Binding {
    pub dir: PathBuf,
    pub instance: String,
    pub database_id: String,
    pub keys: Arc<Keys>,
}

impl Binding {
    fn verify(&self, registry: &Registry) -> Result<()> {
        if !registry.current()
            || !outbox::database_id(&self.dir).is_ok_and(|id| id == self.database_id)
        {
            return Err(changed());
        }
        Ok(())
    }

    fn matches(&self, index: &Index) -> bool {
        index.instance == self.instance && index.database_id == self.database_id
    }
}

struct Offline {
    store: Store,
    binding: Binding,
    _guard: File,
}

enum Access {
    Preview,
    Offline(Box<Offline>),
    Online(Client),
}

pub(crate) struct Source(Access);

impl Source {
    /// A dry run on a new device has no store to lock or initialize.
    pub(crate) fn empty() -> Self {
        Self(Access::Preview)
    }

    pub(crate) async fn open(ep: &Endpoint) -> anyhow::Result<Self> {
        const ENDPOINT: &str = "SYNC_ENDPOINT_UNVERIFIED";
        const UNSAFE: &str = "UNSAFE_PATH";
        if let Some(info) = daemon::bounded_health(ep, 2 * 1024 * 1024)
            .await
            .context(ENDPOINT)?
        {
            let id = outbox::database_id(&ep.data_dir).context(ENDPOINT)?;
            ensure!(info["database_id"] == id[..32], ENDPOINT);
            let instance = info["instance"].as_str().context(ENDPOINT)?;
            return Ok(Self(Access::Online(
                Client::new(ep.clone(), false).for_instance(instance),
            )));
        }

        let dir = &ep.data_dir;
        let classify = |fallback: &'static str| {
            move |error: anyhow::Error| {
                let code = if error.is::<daemon::DirectoryBusy>() {
                    "SYNC_BUSY"
                } else {
                    fallback
                };
                error.context(code)
            }
        };
        let guard = daemon::startup_guard(dir).await.map_err(classify(UNSAFE))?;
        daemon::check_owner(ep).await.map_err(classify(ENDPOINT))?;
        let db = dir.join("sitrepd.sqlite");
        for suffix in ["", "-journal", "-wal", "-shm"] {
            let path = dir.join(format!("sitrepd.sqlite{suffix}"));
            if let Some(meta) = workspace::entry(&path).context(UNSAFE)? {
                ensure!(
                    workspace::single_file(&path, &meta).context(UNSAFE)?,
                    UNSAFE
                );
            }
        }
        if workspace::entry(&db).context(UNSAFE)?.is_none() {
            workspace::guard_options().create_new(true).open(&db)?;
        }
        let database_id = outbox::database_id(dir).context(UNSAFE)?;
        let mut store = Store::open(&db, true)?;
        ensure!(
            database_id == outbox::database_id(dir).context(UNSAFE)?,
            "SYNC_SNAPSHOT_CHANGED"
        );
        store.privacy = Registry::load(dir, None)?;
        let binding = Binding {
            dir: dir.clone(),
            instance: "offline".into(),
            database_id,
            keys: Arc::new(Keys::init(dir, false)?),
        };
        binding.verify(&store.privacy)?;
        Ok(Self(Access::Offline(Box::new(Offline {
            store,
            binding,
            _guard: guard,
        }))))
    }

    pub(crate) async fn index(&mut self) -> Result<Index> {
        match &mut self.0 {
            Access::Preview => Ok(Index {
                instance: "preview".into(),
                database_id: String::new(),
                policy_revision: 0,
                floor: String::new(),
                tasks: BTreeMap::new(),
            }),
            Access::Offline(o) => o.store.sync_index(&o.binding),
            Access::Online(client) => client.sync_index().await,
        }
    }

    pub(crate) async fn slice(
        &mut self,
        index: &Index,
        task: &str,
        after: u64,
    ) -> Result<Vec<Record>> {
        let target = index.tasks.get(task).ok_or_else(changed)?.target_version;
        match &mut self.0 {
            Access::Preview => Err(changed()),
            Access::Offline(o) => {
                if !o.binding.matches(index) {
                    return Err(changed());
                }
                o.store
                    .sync_slice(&o.binding, index.policy_revision, task, after, target, 64)
            }
            Access::Online(client) => client.sync_slice(index, task, after, target).await,
        }
    }

    pub(crate) async fn import(
        &mut self,
        index: &Index,
        expected: &BTreeMap<String, u64>,
        records: &[&Record],
    ) -> Result<()> {
        match &mut self.0 {
            Access::Preview => Err(changed()),
            Access::Offline(o) => {
                if !o.binding.matches(index) {
                    return Err(changed());
                }
                o.store.sync_import(
                    &o.binding,
                    index.policy_revision,
                    expected,
                    records.iter().map(|&r| Ok(Cow::Borrowed(r))),
                )
            }
            Access::Online(client) => client.sync_import(index, expected, records).await,
        }
    }
}

fn reset() -> AppError {
    AppError::new(
        409,
        "HISTORY_RESET_DETECTED",
        "Local history is incomplete.",
    )
}

fn version(db: &Connection, task: &str) -> Result<u64> {
    Ok(db
        .prepare_cached("SELECT coalesce(max(seq),0) FROM events WHERE task_id=?")?
        .query_row([task], |r| r.get::<_, i64>(0))? as u64)
}

impl Store {
    pub(crate) fn sync_index(&mut self, binding: &Binding) -> Result<Index> {
        let tx = self.db.transaction()?;
        binding.verify(&self.privacy)?;
        let mut tasks = BTreeMap::new();
        {
            let mut stmt = tx.prepare_cached(
                "SELECT task_id, snapshot,
                   (SELECT max(seq) FROM events e WHERE e.task_id = tasks.task_id)
                 FROM tasks",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let task: String = row.get(0)?;
                let state: Snapshot =
                    serde_json::from_str(&row.get::<_, String>(1)?).map_err(|_| reset())?;
                let target_version = row.get::<_, Option<i64>>(2)?.ok_or_else(reset)? as u64;
                if !valid_id(&task)
                    || task != state.task_id
                    || target_version != state.version
                    || target_version > MAX_SAFE
                {
                    return Err(reset());
                }
                tasks.insert(
                    task,
                    Task {
                        target_version,
                        project: state.project,
                        parent_task: state.parent_task,
                    },
                );
            }
        }
        if tx
            .prepare_cached(
                "SELECT 1 FROM events e WHERE NOT EXISTS
            (SELECT 1 FROM tasks t WHERE t.task_id=e.task_id) LIMIT 1",
            )?
            .exists([])?
        {
            return Err(reset());
        }
        binding.verify(&self.privacy)?;
        tx.commit()?;
        Ok(Index {
            instance: binding.instance.clone(),
            database_id: binding.database_id.clone(),
            policy_revision: self.policy_revision,
            floor: self.privacy.floor().into(),
            tasks,
        })
    }

    pub(crate) fn sync_slice(
        &mut self,
        binding: &Binding,
        revision: u64,
        task: &str,
        after: u64,
        target: u64,
        limit: usize,
    ) -> Result<Vec<Record>> {
        if !valid_id(task)
            || !(1..=64).contains(&limit)
            || !(1..=MAX_SAFE).contains(&target)
            || after > target
        {
            return Err(invalid());
        }
        let tx = self.db.transaction()?;
        binding.verify(&self.privacy)?;
        if revision != self.policy_revision || version(&tx, task)? < target {
            return Err(changed());
        }
        let mut result = Vec::with_capacity(limit);
        {
            let mut stmt = tx.prepare_cached(
                "SELECT seq,event_id,received_at,payload FROM events
                 WHERE task_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?",
            )?;
            let mut rows = stmt.query(params![task, after as i64, target as i64, limit as i64])?;
            let mut bytes = 0;
            while let Some(row) = rows.next()? {
                let payload: String = row.get(3)?;
                let record = Record {
                    v: 1,
                    task_id: task.into(),
                    seq: row.get::<_, i64>(0)? as u64,
                    event_id: row.get(1)?,
                    received_at: row.get(2)?,
                    canonical_payload: serde_json::from_str(&payload).map_err(|_| reset())?,
                };
                let encoded = serde_json::to_vec(&record.canonical_payload).map_err(|_| reset())?;
                if record.seq != after + result.len() as u64 + 1 || encoded != payload.as_bytes() {
                    return Err(reset());
                }
                record.validate().map_err(|_| reset())?;
                // Leave room for response metadata on the loopback path.
                let size = record.line().len();
                if bytes + size > CHUNK - 512 {
                    break;
                }
                result.push(record);
                bytes += size;
            }
        }
        if result.is_empty() && after < target {
            return Err(reset());
        }
        tx.commit()?;
        Ok(result)
    }

    /// The upload is complete before this transaction starts. No response or
    /// spool writes, network waits or Git operations run inside the transaction.
    pub(crate) fn sync_import<'a>(
        &mut self,
        binding: &Binding,
        revision: u64,
        expected: &BTreeMap<String, u64>,
        records: impl IntoIterator<Item = Result<Cow<'a, Record>>>,
    ) -> Result<()> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        binding.verify(&self.privacy)?;
        if self.policy_revision != revision {
            return Err(changed());
        }
        if expected.len() > MAX_EVENTS {
            return Err(oversized());
        }
        for (task, seq) in expected {
            if !valid_id(task) || *seq > MAX_SAFE || version(&tx, task)? != *seq {
                return Err(changed());
            }
        }
        let mut seen = HashSet::new();
        let mut rollovers = Pairs::default();
        let mut state: Option<Snapshot> = None;
        let mut bytes = 0;
        let mut changes = Vec::new();
        let mut cache = HashMap::new();
        for row in records {
            let row = row?;
            bytes += row.line().len();
            if bytes > MAX_IMPORT || changes.len() == MAX_EVENTS {
                return Err(oversized());
            }
            row.validate().map_err(|_| invalid())?;
            let task = &row.task_id;
            if state.as_ref().is_none_or(|s| &s.task_id != task) {
                if let Some(done) = state.take() {
                    save(&tx, &done)?;
                }
                if !expected.contains_key(task) || !seen.insert(task.clone()) {
                    return Err(invalid());
                }
                state = snapshot(&tx, &mut cache, task)?;
                if state.as_ref().map_or(0, |s| s.version) != expected[task] {
                    return Err(changed());
                }
            }
            if row.seq != state.as_ref().map_or(1, |s| s.version + 1) {
                return Err(changed());
            }
            let event = &row.canonical_payload;
            let project = match &state {
                Some(s) => s.project.as_deref(),
                None => event["project"].as_str(),
            };
            policy::check(&binding.keys, &self.privacy, project, event)?;
            if event["parent_task"]
                .as_str()
                .is_some_and(|id| !expected.contains_key(id))
            {
                return Err(invalid());
            }
            check_parent(&tx, task, event)?;
            rollovers.observe(&row, project)?;
            state = Some(fold(state, &row)?);
            tx.prepare_cached(
                "INSERT INTO events(task_id, seq, event_id, received_at, payload) VALUES(?, ?, ?, ?, ?)",
            )?.execute(params![task,row.seq as i64,row.event_id,row.received_at,event.to_string()])?;
            changes.push((task.clone(), row.seq));
        }
        if !rollovers.0.is_empty() {
            return Err(invalid());
        }
        save(&tx, &state.ok_or_else(invalid)?)?;
        binding.verify(&self.privacy)?;
        tx.commit().map_err(|_| unconfirmed())?;
        // Do not expose rolled back snapshots through the live read caches.
        for (id, seq) in changes {
            self.order.record(&id, seq as i64);
            self.cache.remove(&id);
        }
        Ok(())
    }
}

fn save(tx: &Connection, state: &Snapshot) -> Result<()> {
    tx.prepare_cached(
        "INSERT INTO tasks(task_id, updated_at, snapshot) VALUES(?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
             updated_at = excluded.updated_at, snapshot = excluded.snapshot",
    )?
    .execute(params![
        state.task_id,
        state.updated_at,
        serde_json::to_string(state).map_err(|_| invalid())?
    ])?;
    Ok(())
}

fn fold(previous: Option<Snapshot>, row: &Record) -> Result<Snapshot> {
    let mut event = row.event();
    // Historical v1 main-control events could carry a branch label. Apply
    // their main transition, preserving the original event in both tables.
    if matches!(event["type"].as_str(), Some("ask" | "answer" | "finish"))
        && let Some(agent) = event["subagent"].as_str().map(str::to_owned)
    {
        event
            .as_object_mut()
            .ok_or_else(invalid)?
            .shift_remove("subagent");
        let mut state = protocol::advance(previous, event)?;
        state.last_event = row.event();
        if state.last_event["type"] == "ask" {
            state.pending_ask = Some(state.last_event.clone());
        }
        if state.last_event["next"].is_string() {
            state
                .subagent_states
                .insert(agent, protocol::branch_state(&state.last_event));
        }
        return Ok(state);
    }
    protocol::advance(previous, event)
}

// A child consumes exactly one same-transaction finish. A second child or
// a forged unpaired half cannot attach itself to an existing finished task.
#[derive(Default)]
struct Pairs(HashMap<String, (String, String, String)>);

impl Pairs {
    fn observe(&mut self, row: &Record, project: Option<&str>) -> Result<()> {
        if !protocol::reserved_event_id(&row.event_id) {
            return Ok(());
        }
        let valid =
            |s: &str, prefix: &str| s.strip_prefix(prefix).is_some_and(|id| auth::hex(id, 32));
        let p = &row.canonical_payload;
        // Ordinary tasks may omit the project. Store::rollover explicitly
        // returns PROJECT_REQUIRED for that source before writing either half.
        let project = project
            .filter(|p| crate::security::privacy::valid_project(p))
            .ok_or_else(invalid)?;
        let actor = p["actor"].as_str().ok_or_else(invalid)?;
        if p.get("subagent").is_some() {
            return Err(invalid());
        }
        if valid(&row.event_id, "ro-fin-")
            && p["type"] == "finish"
            && p["result"] == "done"
            && row.seq >= 2
            && self
                .0
                .insert(
                    row.task_id.clone(),
                    (actor.into(), project.into(), row.received_at.clone()),
                )
                .is_none()
        {
            return Ok(());
        }
        if valid(&row.event_id, "ro-st-")
            && valid(&row.task_id, "ro-")
            && p["type"] == "start"
            && row.seq == 1
            && let Some(parent) = p["parent_task"].as_str()
            && let Some((who, source, when)) = self.0.remove(parent)
            && who == actor
            && source == project
            && when == row.received_at
        {
            return Ok(());
        }
        Err(invalid())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn fixture() -> anyhow::Result<(tempfile::TempDir, Store, Binding)> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("store");
        auth::prepare_dir(&dir)?;
        let mut store = Store::open(&dir.join("sitrepd.sqlite"), true)?;
        store.privacy = Registry::load(&dir, None)?;
        let binding = Binding {
            database_id: outbox::database_id(&dir)?,
            keys: Arc::new(Keys::init(&dir, true)?),
            dir,
            instance: "test".to_owned(),
        };
        Ok((tmp, store, binding))
    }

    fn row(payload: Value, millis: u32) -> Record {
        let event = protocol::canonical_payload(&payload).unwrap().0;
        Record {
            v: 1,
            task_id: event["task_id"].as_str().unwrap().into(),
            event_id: event["event_id"].as_str().unwrap().into(),
            seq: event["base_version"].as_u64().unwrap() + 1,
            canonical_payload: event,
            received_at: format!("2026-01-01T00:00:00.{millis:03}Z"),
        }
    }

    fn origin() -> Record {
        row(
            json!({"v":1,"task_id":"source","event_id":"initial","type":"start",
            "actor":"codex","base_version":0,"text":"Ship","next":"Verify","project":"History"}),
            990,
        )
    }

    fn append(store: &mut Store, binding: &Binding, rows: &[Record], before: u64) -> Result<()> {
        let mut expected: BTreeMap<_, _> = rows.iter().map(|r| (r.task_id.clone(), 0)).collect();
        expected.insert("source".into(), before);
        store.sync_import(
            binding,
            0,
            &expected,
            rows.iter().map(|r| Ok(Cow::Borrowed(r))),
        )
    }

    #[test]
    fn ordinary_projectless_history_is_valid_but_cannot_roll_over() -> anyhow::Result<()> {
        let (_temp, mut store, binding) = fixture()?;
        let mut start = origin();
        start
            .canonical_payload
            .as_object_mut()
            .unwrap()
            .shift_remove("project");
        append(&mut store, &binding, &[start], 0)?;
        let request = protocol::Rollover::parse(&json!({
            "v":1,"request_id":"req","task_id":"source","base_version":1,
            "actor":"codex","summary":"Done","evidence":"Tests passed",
            "goal":"Continue","next":"Check"
        }))?;
        let local = store.rollover(&binding.dir, &binding.database_id, &request, None);
        assert_eq!(local.unwrap_err().code, "PROJECT_REQUIRED");
        let before = store.sync_index(&binding)?;
        for name in [None, Some("History")] {
            let (left, right) = request.events(name, None);
            let pair = [row(left, 10), row(right, 10)];
            assert!(append(&mut store, &binding, &pair, 1).is_err());
            assert_eq!(store.sync_index(&binding)?, before);
        }
        Ok(())
    }

    #[test]
    fn rollover_is_atomic_even_across_clock_skew() -> anyhow::Result<()> {
        let (_temp, mut store, binding) = fixture()?;
        let start = origin();
        let request =
            protocol::Rollover::parse(&json!({"v":1,"request_id":"req","task_id":"source",
            "base_version":1,"actor":"codex","summary":"Done","evidence":"Tests passed",
            "goal":"Continue","next":"Check"}))?;
        let (left, right) = request.events(Some("History"), None);
        let finish = row(left, 10);
        let child = row(right, 10);
        let mut late = child.clone();
        late.received_at = "2026-01-01T00:00:00.011Z".to_owned();
        for bad in [
            vec![start.clone(), finish.clone()],
            vec![child.clone(), start.clone(), finish.clone()],
            vec![start.clone(), finish.clone(), late],
        ] {
            assert!(append(&mut store, &binding, &bad, 0).is_err());
            assert_eq!(store.list()?, json!([]));
            assert_eq!(version(&store.db, "source")?, 0);
        }
        append(
            &mut store,
            &binding,
            &[start.clone(), finish.clone(), child.clone()],
            0,
        )?;
        let index = store.sync_index(&binding)?;
        assert_eq!(index.tasks["source"].target_version, 2);
        assert_eq!(
            store.sync_slice(&binding, 0, "source", 0, 2, 64)?,
            [start, finish.clone()]
        );
        let next = store.get(&child.task_id, 0)?;
        assert_eq!(next["started_at"], finish.received_at);
        assert_eq!(next["parent_task"], "source");
        assert_eq!(store.get("source", 0)?["status"], "done");
        assert!(append(&mut store, &binding, &[finish, child], 1).is_err());
        assert_eq!(store.sync_index(&binding)?, index);
        Ok(())
    }

    #[test]
    fn anchored_read_and_rollback_preserve_trusted_prefix() -> anyhow::Result<()> {
        let (_temp, mut store, binding) = fixture()?;
        let start = origin();
        append(&mut store, &binding, std::slice::from_ref(&start), 0)?;
        let mut next = json!({"v":1,"task_id":"source","event_id":"next","type":"progress",
            "actor":"claude","base_version":1,"text":"Checked","next":"Publish"});
        let good = row(next.clone(), 11);
        next["base_version"] = 2.into();
        next["event_id"] = "unsafe".into();
        next["detail"] = binding.keys.key(auth::Scope::Session).unwrap().into();
        let secret = row(next.clone(), 12);
        assert!(append(&mut store, &binding, &[good.clone(), secret], 1).is_err());
        assert_eq!(store.get("source", 0)?["version"], 1);
        append(&mut store, &binding, std::slice::from_ref(&good), 1)?;
        assert_eq!(store.sync_slice(&binding, 0, "source", 0, 1, 64)?, [start]);
        assert!(store.sync_slice(&binding, 0, "source", 0, 2, 65).is_err());
        assert!(store.sync_slice(&binding, 0, "source", 0, 3, 1).is_err());
        assert!(store.sync_slice(&binding, 1, "source", 0, 2, 1).is_err());
        next["detail"] = "notes".into();
        store.privacy.apply(json!({"project":"History",
            "privacy":{"policy":"standard","allow_detail":false}}))?;
        assert!(append(&mut store, &binding, &[row(next, 13)], 2).is_err());
        assert_eq!(store.sync_slice(&binding, 0, "source", 1, 2, 1)?, [good]);
        store.db.execute("DELETE FROM events", [])?;
        assert_eq!(
            store.sync_index(&binding).unwrap_err().code,
            "HISTORY_RESET_DETECTED"
        );
        Ok(())
    }
}
