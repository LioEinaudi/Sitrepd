//! Cross-project reads are gated by the physical start receipt. Never read a
//! task snapshot, reconstruct a task, or resolve a reported path on disk.
use super::{
    AppError, Connection, HashMap, Registry, Row, Store, Value,
    history::{Budget, HistorySnapshot},
};
use crate::{
    outbox::database_id,
    protocol::{MAX_BYTES, valid_id, validate_stored_event},
    recall::{
        Query,
        extraction::{Candidates, Task},
    },
    reminders::field,
    security::privacy::{HistoricalPolicy, Privacy, recall_unavailable as unavailable},
};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
};
use tokio::sync::Mutex;

type Result<T> = std::result::Result<T, AppError>;
type Positions<'a> = HashMap<(&'a str, i64), usize>;
const ROSTER: &str = "SELECT task_id FROM tasks ORDER BY rowid DESC LIMIT 129";
const START: &str = "SELECT payload, seq, received_at, event_id FROM events
    WHERE task_id=?1 AND seq=1";
const HEAD: &str = "SELECT payload, seq, received_at, event_id FROM events
    WHERE task_id=?1 AND seq>1 ORDER BY seq ASC LIMIT 64";
const TAIL: &str = "SELECT payload, seq, received_at, event_id FROM events
    WHERE task_id=?1 AND seq>1 ORDER BY seq DESC LIMIT 256";
const SIBLING: &str = "SELECT payload, seq, received_at, event_id FROM events
    WHERE task_id=?1 AND seq>1 ORDER BY seq DESC LIMIT 32";
const MAX_TASKS: usize = 16;
const MAX_SIBLINGS: usize = 16;

struct Snapshot {
    history: HistorySnapshot,
    registry: Registry,
    database: String,
}

impl Snapshot {
    fn check(&self, store: &Store, dir: &Path) -> Result<()> {
        if self.registry != store.privacy
            || self.database != database_id(dir).map_err(|_| unavailable())?
            || !self.history.current(store).map_err(|_| unavailable())?
        {
            return Err(unavailable());
        }
        Ok(())
    }
}

// Copy bounded columns under the lock. Decode and screen the head/tail
// receipts after releasing it. Physical reads count even on overlap.
struct Receipt {
    payload: String,
    seq: i64,
    at: String,
    id: String,
    order: Option<usize>,
}

impl Receipt {
    fn read(
        row: &Row<'_>,
        task: &str,
        positions: &Positions<'_>,
        budget: &mut Budget,
    ) -> Result<Self> {
        let text = |i: usize| row.get_ref(i)?.as_str().map_err(|_| unavailable());
        let payload = text(0)?;
        let seq = row.get(1)?;
        let at = text(2)?;
        let id = text(3)?;
        if !budget.charge(payload.len() + size_of::<i64>() + at.len() + id.len()) {
            return Err(unavailable());
        }
        #[cfg(test)]
        {
            budget.rows += 1;
        }
        Ok(Self {
            payload: payload.to_owned(),
            seq,
            at: at.to_owned(),
            id: id.to_owned(),
            order: positions.get(&(task, seq)).copied(),
        })
    }

    fn decode(&self, task: &str) -> Option<Value> {
        if self.payload.len() > MAX_BYTES
            || self.at.len() != 24
            || !self.at.ends_with('Z')
            || chrono::DateTime::parse_from_rfc3339(&self.at)
                .ok()?
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                != self.at
        {
            return None;
        }
        let mut event = crate::recall::decode(self.payload.as_bytes())?;
        if event["task_id"] != task
            || event["event_id"] != self.id
            || event["base_version"].as_i64()?.checked_add(1)? != self.seq
            || event.get("seq").is_some()
            || event.get("received_at").is_some()
            || (self.seq == 1) != (event["type"] == "start")
        {
            return None;
        }
        event["seq"] = self.seq.into();
        event["received_at"] = self.at.as_str().into();
        validate_stored_event(&event).ok()?;
        Some(event)
    }

    fn screen(&self, mut event: Value, policy: &HistoricalPolicy) -> Option<Value> {
        if !policy.permits_recall(&event) {
            return None;
        }
        if let Some(order) = self.order {
            event["_order"] = order.into();
        }
        Some(event)
    }
}

struct Start {
    event: Value,
    policy: HistoricalPolicy,
    file_signals: bool,
    round: usize,
}

struct Window {
    start: Start,
    receipts: BTreeMap<i64, Receipt>,
}

impl Window {
    fn read(
        db: &Connection,
        start: Start,
        positions: &Positions<'_>,
        queries: &[&str],
        budget: &mut Budget,
    ) -> Result<Self> {
        let task = field(&start.event, "task_id");
        let mut receipts = BTreeMap::new();
        for sql in queries {
            let mut stmt = db.prepare_cached(sql)?;
            let mut rows = stmt.query([task])?;
            while let Some(row) = rows.next()? {
                let receipt = Receipt::read(row, task, positions, budget)?;
                receipts.insert(receipt.seq, receipt);
            }
        }
        Ok(Self { start, receipts })
    }

    fn screen(self) -> Task {
        let gap = self
            .receipts
            .last_key_value()
            .is_some_and(|(&last, _)| last != 1 + self.receipts.len() as i64);
        let mut events = Vec::with_capacity(1 + self.receipts.len());
        let task = field(&self.start.event, "task_id").to_owned();
        events.push(self.start.event);
        // A missing final receipt leaves no visible sequence gap. Retain
        // only its position, never the withheld event or its signals.
        let mut last_withheld = 0;
        for raw in self.receipts.into_values() {
            match raw
                .decode(&task)
                .and_then(|e| raw.screen(e, &self.start.policy))
            {
                Some(event) => events.push(event),
                None => last_withheld = raw.seq as u64,
            }
        }
        Task {
            events,
            gap,
            last_withheld,
            file_signals: self.start.file_signals,
        }
    }
}

struct Scan {
    snapshot: Snapshot,
    siblings: Vec<Start>,
    truncated: HashSet<String>,
    budget: Budget,
}

// The empty-result path must verify the same binding without querying SQLite.
pub(crate) fn verify_binding(store: &Store, dir: &Path, startup: &str) -> Result<()> {
    if !store.privacy.current() || database_id(dir).ok().as_deref() != Some(startup) {
        return Err(unavailable());
    }
    Ok(())
}

impl Scan {
    fn load(
        store: &Store,
        dir: &Path,
        startup: &str,
        query: &Query,
        local: Option<&Privacy>,
    ) -> Result<Option<(Self, Vec<Window>)>> {
        verify_binding(store, dir, startup)?;
        if !query.signals.viable() {
            return Ok(None);
        }
        let caller = query.caller_project.as_deref();
        let Some(grants) = store
            .privacy
            .recall_sources(startup)
            .filter(|g| g.keys().any(|p| Some(p.as_str()) != caller))
        else {
            return Ok(None);
        };
        let tx = store.db.unchecked_transaction()?;
        let snapshot = Snapshot {
            history: HistorySnapshot::capture(store)?,
            registry: store.privacy.clone(),
            database: startup.to_owned(),
        };
        let positions = store.order.positions();
        let mut budget = Budget::default();
        let mut roster = Vec::new();
        let mut truncated = HashSet::new();
        let mut rounds = HashMap::<&str, usize>::new();
        {
            let mut ids = tx.prepare_cached(ROSTER)?;
            let mut rows = ids.query([])?;
            let mut probe = tx.prepare_cached(START)?;
            while let Some(row) = rows.next()? {
                let task = row.get_ref(0)?.as_str().map_err(|_| unavailable())?;
                if !budget.charge(task.len()) {
                    return Err(unavailable());
                }
                if !valid_id(task) {
                    continue;
                }
                let mut start = probe.query([task])?;
                let Some(row) = start.next()? else { continue };
                let raw = Receipt::read(row, task, &positions, &mut budget)?;
                let Some(event) = raw.decode(task) else {
                    continue;
                };
                let Some((project, grant)) = grants
                    .get_key_value(field(&event, "project"))
                    .filter(|(project, _)| Some(project.as_str()) != caller)
                else {
                    continue;
                };
                let policy = HistoricalPolicy::for_recall(&store.privacy, project, local, caller)
                    .map_err(|_| unavailable())?;
                let Some(event) = raw.screen(event, &policy) else {
                    // Do not read any other receipts from this task. We
                    // cannot rule out later evidence in its source project.
                    truncated.insert(project.clone());
                    continue;
                };
                let round = rounds.entry(project).or_default();
                roster.push(Start {
                    event,
                    policy,
                    file_signals: grant.file_signals,
                    round: *round,
                });
                *round += 1;
            }
        }

        // Stable round order keeps the newest physical row first within
        // each project and visits each project before taking a second task.
        roster.sort_by_key(|s| s.round);
        let tasks = roster
            .drain(..MAX_TASKS.min(roster.len()))
            .map(|start| Window::read(&tx, start, &positions, &[HEAD, TAIL], &mut budget))
            .collect::<Result<Vec<_>>>()?;
        tx.commit()?;
        // Only keep review identifiers for candidate projects. An omitted
        // potential sibling makes a negative review unsafe for that source.
        let mut retained = HashMap::new();
        for task in &tasks {
            retained.insert(field(&task.start.event, "project"), 0);
        }
        truncated.retain(|project| retained.contains_key(project.as_str()));
        roster.retain(|start| {
            let project = field(&start.event, "project");
            let Some(n) = retained.get_mut(project) else {
                return false;
            };
            if *n == MAX_SIBLINGS {
                truncated.insert(project.to_owned());
                return false;
            }
            *n += 1;
            true
        });
        Ok(Some((
            Self {
                snapshot,
                siblings: roster,
                truncated,
                budget,
            },
            tasks,
        )))
    }

    fn review(
        &mut self,
        store: &Mutex<Store>,
        dir: &Path,
        candidates: &mut Candidates,
    ) -> Result<Vec<Window>> {
        let mut siblings = Vec::new();
        for project in &self.truncated {
            candidates.truncated(project);
        }
        for start in self.siblings.drain(..) {
            if candidates.needs(&start.event) {
                if siblings.len() < MAX_SIBLINGS {
                    siblings.push(start);
                } else {
                    candidates.truncated(field(&start.event, "project"));
                }
            }
        }
        if siblings.is_empty() {
            return Ok(vec![]);
        }
        let store = store.blocking_lock();
        let tx = store.db.unchecked_transaction()?;
        self.snapshot.check(&store, dir)?;
        let positions = store.order.positions();
        let windows = siblings
            .into_iter()
            .map(|start| Window::read(&tx, start, &positions, &[SIBLING], &mut self.budget))
            .collect::<Result<Vec<_>>>()?;
        tx.commit()?;
        Ok(windows)
    }

    fn finish(
        mut self,
        windows: Vec<Window>,
        store: &Mutex<Store>,
        dir: &Path,
        query: &Query,
        instance: &Value,
    ) -> Result<Value> {
        let tasks = windows.into_iter().map(Window::screen).collect();
        let mut candidates = Candidates::new(tasks, query);
        let windows = self.review(store, dir, &mut candidates)?;
        let siblings = windows.into_iter().map(Window::screen).collect();
        let items = candidates.evaluate(siblings, query);
        let body = crate::recall::response(instance, self.snapshot.history.revision, items);
        self.snapshot.check(&store.blocking_lock(), dir)?;
        Ok(body)
    }
}

// Called on a blocking worker holding an advisory permit. The store guard
// must never cover graph construction, staleness checks or ranking.
pub(crate) fn search(
    store: &Mutex<Store>,
    dir: &Path,
    startup: &str,
    query: &Query,
    local: Option<&Privacy>,
    instance: &Value,
) -> Result<Value> {
    let (scan, windows) = {
        let store = store.blocking_lock();
        let Some(scan) = Scan::load(&store, dir, startup, query, local)? else {
            return Ok(crate::recall::response(
                instance,
                store.policy_revision,
                vec![],
            ));
        };
        scan
    };
    scan.finish(windows, store, dir, query, instance)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{security::auth, store::history::MAX_PAYLOAD};
    use serde_json::json;
    use std::{path::PathBuf, time::Instant};

    fn fixture() -> (tempfile::TempDir, PathBuf, Store) {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("data");
        auth::prepare_dir(&dir).unwrap();
        let mut store = Store::open(&dir.join("sitrepd.sqlite"), false).unwrap();
        store.privacy = Registry::load(&dir, None).unwrap();
        (temp, dir, store)
    }

    fn grant(store: &mut Store, dir: &Path, project: &str) {
        assert!(
            store
                .privacy
                .apply_recall(
                    json!({"op":"grant","project":project}),
                    &database_id(dir).unwrap(),
                    true
                )
                .unwrap()
        );
    }

    fn task(store: &mut Store, id: &str, extra: Value) {
        let mut event = json!({"v":1,"task_id":id,"event_id":"begin","type":"start",
            "actor":"lead","text":"Reduce queue latency","base_version":0,"next":"Check"});
        event
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        store.report(&event).unwrap();
        store
            .report(
                &json!({"v":1,"task_id":id,"event_id":"choice","type":"decision",
            "actor":"lead","text":"Bound retry queue delays","base_version":1,"next":"Check"}),
            )
            .unwrap();
    }

    fn query() -> Query {
        Query::parse(&json!({"query":"retry queue"})).unwrap()
    }

    #[test]
    fn no_history_probes_without_an_eligible_source_or_viable_text() {
        let (_temp, dir, store) = fixture();
        // Any attempt to query either history table will fail immediately.
        store
            .db
            .execute_batch("DROP TABLE events; DROP TABLE tasks;")
            .unwrap();
        let store = Mutex::new(store);
        let instance = json!(uuid::Uuid::new_v4().to_string());
        let startup = database_id(&dir).unwrap();
        let run = |q: &Query| search(&store, &dir, &startup, q, None, &instance);
        assert_eq!(run(&query()).unwrap()["items"], json!([]));
        grant(&mut store.blocking_lock(), &dir, "Orders");
        let caller =
            Query::parse(&json!({"query":"retry queue", "caller_project":"Orders"})).unwrap();
        let noise = Query::parse(&json!({"query":"fix the tests", "files":["queue.rs"]})).unwrap();
        assert_eq!(run(&caller).unwrap()["items"], json!([]));
        assert_eq!(run(&noise).unwrap()["items"], json!([]));
        assert_eq!(
            search(&store, &dir, "different", &noise, None, &instance)
                .unwrap_err()
                .code,
            "RECALL_UNAVAILABLE"
        );
        assert!(run(&query()).is_err());
        std::fs::write(dir.join("privacy.json"), "{}").unwrap();
        assert_eq!(run(&noise).unwrap_err().code, "RECALL_UNAVAILABLE");
    }

    #[test]
    fn invalid_receipts_cannot_leave_earlier_decisions_in_good_standing() {
        let (_temp, dir, mut store) = fixture();
        grant(&mut store, &dir, "Orders");
        task(&mut store, "orders", json!({"project":"Orders"}));
        let startup = database_id(&dir).unwrap();
        let store = Mutex::new(store);
        let instance = json!(uuid::Uuid::new_v4().to_string());
        let run = || search(&store, &dir, &startup, &query(), None, &instance).unwrap();
        assert_eq!(run()["items"].as_array().unwrap().len(), 1);
        store
            .blocking_lock()
            .db
            .execute(
                "INSERT INTO events VALUES ('orders',3,'invalid','2026-05-01T00:00:00.000Z','{}')",
                [],
            )
            .unwrap();
        assert_eq!(run()["items"], json!([]));
        store.blocking_lock().db.execute(
            "INSERT INTO events VALUES ('orders',4,'new','2026-05-01T00:00:01.000Z',?1)",
            [json!({"v":1,"task_id":"orders","event_id":"new","base_version":3,"type":"decision",
            "actor":"lead","next":"Check","text":"Throttle the retry queue"}).to_string()],
        ).unwrap();
        let result = run();
        assert_eq!(result["items"].as_array().unwrap().len(), 1);
        assert_eq!(result["items"][0]["conclusion"], "Throttle the retry queue");
    }

    #[test]
    fn a_blocked_start_prevents_review_without_loading_the_sibling_window() {
        let (_temp, dir, mut store) = fixture();
        task(&mut store, "original", json!({"project":"Orders"}));
        task(
            &mut store,
            "sibling",
            json!({"project":"Orders","detail":"Restricted"}),
        );
        grant(&mut store, &dir, "Orders");
        let local = Privacy::hint(r#"{"policy":"standard","allow_detail":false}"#).unwrap();
        let startup = database_id(&dir).unwrap();
        let (scan, windows) = Scan::load(&store, &dir, &startup, &query(), Some(&local))
            .unwrap()
            .unwrap();
        assert_eq!(scan.budget.rows, 2 + 2);
        assert_eq!(windows.len(), 1);
        assert!(scan.siblings.is_empty());
        assert!(scan.truncated.contains("Orders"));
        let instance = json!(uuid::Uuid::new_v4().to_string());
        let reply = search(
            &Mutex::new(store),
            &dir,
            &startup,
            &query(),
            Some(&local),
            &instance,
        )
        .unwrap();
        assert_eq!(reply["items"], json!([]));
    }

    #[test]
    fn start_gate_precedes_all_window_reads_and_rounds_are_stable() {
        let (_temp, dir, mut store) = fixture();
        task(&mut store, "rare", json!({"project":"Rare"}));
        for i in 0..18 {
            task(&mut store, &format!("busy-{i}"), json!({"project":"Busy"}));
        }
        for (id, extra) in [
            ("standalone", json!({})),
            ("private", json!({"project":"Other"})),
            ("caller", json!({"project":"Caller"})),
            (
                "path",
                json!({"project":"Busy","next":"Inspect src/private.rs"}),
            ),
            (
                "caller-policy",
                json!({"project":"Busy","detail":"Limited"}),
            ),
            ("workspace", json!({"project":"Busy","files":["lib.rs"]})),
            ("stamp", json!({"project":"Busy"})),
            ("id", json!({"project":"Busy"})),
        ] {
            task(&mut store, id, extra);
        }
        store
            .db
            .execute_batch(
                "
            UPDATE events SET received_at='2026-05-01T00:00:00Z' WHERE task_id='stamp' AND seq=1;
            UPDATE events SET event_id='mismatch' WHERE task_id='id' AND seq=1;
        ",
            )
            .unwrap();
        store
            .privacy
            .apply(json!({"project":"Caller","privacy":{"policy":"minimal","allow_detail":false}}))
            .unwrap();
        for project in ["Caller", "Busy", "Rare"] {
            grant(&mut store, &dir, project);
        }
        let local = Privacy::hint(r#"{"policy":"minimal","allow_files":false}"#).unwrap();
        let q = Query::parse(&json!({"query":"retry queue","caller_project":"Caller"})).unwrap();
        let startup = database_id(&dir).unwrap();
        let (scan, windows) = Scan::load(&store, &dir, &startup, &q, Some(&local))
            .unwrap()
            .unwrap();
        assert_eq!(scan.budget.rows, 27 + 16 * 2);
        let ids: Vec<_> = windows
            .iter()
            .map(|w| field(&w.start.event, "task_id"))
            .collect();
        assert_eq!(&ids[..3], ["busy-17", "rare", "busy-16"]);
        assert_eq!(ids.last(), Some(&"busy-3"));
        assert_eq!(scan.siblings.len(), 3);
        assert!(scan.siblings.iter().all(|s| s.event["project"] == "Busy"));
        assert!(windows.iter().all(|w| w.receipts.len() == 1));
    }

    #[test]
    fn revocation_after_window_load_aborts_in_flight_searches() {
        // Exercise both paths: final revalidation alone and sibling review.
        for count in [1, MAX_TASKS + 1] {
            let (_temp, dir, mut store) = fixture();
            grant(&mut store, &dir, "Orders");
            for i in 0..count {
                task(&mut store, &format!("run-{i}"), json!({"project":"Orders"}));
            }
            let store = Mutex::new(store);
            let startup = database_id(&dir).unwrap();
            let instance = json!(uuid::Uuid::new_v4().to_string());
            let q = query();
            let baseline = search(&store, &dir, &startup, &q, None, &instance).unwrap();
            assert!(!baseline["items"].as_array().unwrap().is_empty());
            let (scan, windows) = Scan::load(&store.blocking_lock(), &dir, &startup, &q, None)
                .unwrap()
                .unwrap();
            assert_eq!(scan.siblings.len(), usize::from(count > MAX_TASKS));

            // Hold the writer lock as the reader resumes. The reader cannot
            // revalidate until the revoke has been persisted and published.
            let mut writer = store.blocking_lock();
            let barrier = std::sync::Barrier::new(2);
            std::thread::scope(|scope| {
                let reader = scope.spawn(|| {
                    barrier.wait();
                    scan.finish(windows, &store, &dir, &q, &instance)
                });
                barrier.wait();
                assert!(
                    writer
                        .privacy
                        .apply_recall(json!({"op":"revoke","project":"Orders"}), &startup, true)
                        .unwrap()
                );
                writer.policy_revision += 1;
                drop(writer);
                let error = reader.join().unwrap().unwrap_err();
                assert_eq!(error.status, 503);
                assert_eq!(error.code, "RECALL_UNAVAILABLE");
            });
        }
    }

    #[test]
    fn both_revalidation_points_detect_revocation_and_changes_to_either_connection() {
        let (_temp, dir, mut store) = fixture();
        grant(&mut store, &dir, "Orders");
        for n in 0..17 {
            task(&mut store, &format!("run-{n}"), json!({"project":"Orders"}));
        }
        let q = query();
        let startup = database_id(&dir).unwrap();
        let load = |s: &Store| Scan::load(s, &dir, &startup, &q, None).unwrap().unwrap();
        let (mut scan, tasks) = load(&store);
        let mut candidates = Candidates::new(tasks.into_iter().map(Window::screen).collect(), &q);
        let store = Mutex::new(store);
        // Revoke while the reader is off-lock. Deliberately leave the
        // revision unchanged to test comparison of the full private state.
        store
            .blocking_lock()
            .privacy
            .apply_recall(
                json!({"op":"revoke_all"}),
                &database_id(&dir).unwrap(),
                false,
            )
            .unwrap();
        assert!(
            matches!(scan.review(&store, &dir, &mut candidates), Err(e) if e.code == "RECALL_UNAVAILABLE")
        );
        let mut store = store.blocking_lock();
        let stale = |snap: &Snapshot, s: &Store| {
            assert_eq!(snap.check(s, &dir).unwrap_err().code, "RECALL_UNAVAILABLE")
        };
        stale(&scan.snapshot, &store);
        grant(&mut store, &dir, "Orders");
        let snapshot = load(&store).0.snapshot;
        store.policy_revision += 1;
        stale(&snapshot, &store);
        let snapshot = load(&store).0.snapshot;
        task(&mut store, "changed", json!({}));
        stale(&snapshot, &store);
        let snapshot = load(&store).0.snapshot;
        let other = Connection::open(dir.join("sitrepd.sqlite")).unwrap();
        other
            .execute(
                "UPDATE tasks SET updated_at='other' WHERE task_id='changed'",
                [],
            )
            .unwrap();
        stale(&snapshot, &store);
        let snapshot = load(&store).0.snapshot;
        let (_other, other_dir, _db) = fixture();
        assert_eq!(
            snapshot.check(&store, &other_dir).unwrap_err().code,
            "RECALL_UNAVAILABLE"
        );
        std::fs::write(dir.join("privacy.json"), "{}").unwrap();
        stale(&snapshot, &store);
    }

    #[test]
    fn fifty_thousand_receipts_use_bounded_primary_key_windows() {
        let (_temp, dir, mut store) = fixture();
        grant(&mut store, &dir, "Orders");
        // 32 shared tasks of 350 events, 97 unshared tasks of 400.
        store.db.execute_batch("
            WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<129)
            INSERT INTO tasks SELECT 'source-'||i,'stamp','{}' FROM ids;
            WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<400)
            INSERT INTO events SELECT task_id,n,'e'||n,printf('2026-05-01T00:%02d:00.%03dZ',rowid%60,n),
                json_patch(json_object('v',1,'task_id',task_id,'event_id','e'||n,'base_version',n-1,
                    'actor','worker','next','verify','text','Bound retry queue delays',
                    'type',CASE WHEN n=1 THEN 'start' WHEN n=350 THEN 'decision' ELSE 'progress' END),
                    CASE WHEN n=1 THEN json_object('project',CASE WHEN rowid<=32 THEN 'Orders' ELSE 'Other' END)
                    ELSE '{}' END)
                FROM tasks CROSS JOIN numbers WHERE rowid>32 OR n<=350;
        ").unwrap();
        assert_eq!(
            store
                .db
                .query_row("SELECT count(*) FROM events", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            50000
        );
        for sql in [START, HEAD, TAIL, SIBLING] {
            let plan: String = store
                .db
                .query_row(&format!("EXPLAIN QUERY PLAN {sql}"), ["source-1"], |r| {
                    r.get(3)
                })
                .unwrap();
            assert!(plan.contains("SEARCH events USING PRIMARY KEY"), "{plan}");
        }
        let q = query();
        let store = Mutex::new(store);
        let startup = database_id(&dir).unwrap();
        let clock = Instant::now();
        let (mut scan, tasks) = Scan::load(&store.blocking_lock(), &dir, &startup, &q, None)
            .unwrap()
            .unwrap();
        let first = clock.elapsed();
        assert_eq!(tasks.len(), 16);
        assert_eq!(scan.budget.rows, 129 + 16 * (64 + 256));
        let mut candidates = Candidates::new(tasks.into_iter().map(Window::screen).collect(), &q);
        let second = Instant::now();
        let siblings = scan.review(&store, &dir, &mut candidates).unwrap();
        let review = second.elapsed();
        assert_eq!(siblings.len(), 16);
        assert_eq!(scan.budget.rows, 129 + 16 * (64 + 256) + 16 * 32);
        assert!(scan.budget.bytes < MAX_PAYLOAD);
        let items = candidates.evaluate(siblings.into_iter().map(Window::screen).collect(), &q);
        scan.snapshot.check(&store.blocking_lock(), &dir).unwrap();
        assert_eq!(items.len(), 1);
        eprintln!(
            "recall 50000 receipts: {} physical event rows, {} bytes, load {first:?}, sibling read {review:?}, total {:?}",
            scan.budget.rows,
            scan.budget.bytes,
            clock.elapsed()
        );
        let store = store.blocking_lock();
        let mut budget = Budget {
            bytes: MAX_PAYLOAD - 1,
            ..Budget::default()
        };
        let mut stmt = store.db.prepare(START).unwrap();
        let mut rows = stmt.query(["source-1"]).unwrap();
        let row = rows.next().unwrap().unwrap();
        assert!(
            matches!(Receipt::read(row, "source-1", &HashMap::new(), &mut budget), Err(e) if e.code == "RECALL_UNAVAILABLE")
        );
        assert_eq!(budget.bytes, MAX_PAYLOAD);
    }
}
