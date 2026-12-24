use super::*;
use crate::{
    protocol::{MAX_SAFE, rollover_ids},
    security::{auth, config_guard},
    workspace,
};
use std::{path::PathBuf, time::Instant};

struct Fixture {
    store: Store,
    dir: PathBuf,
    db: String,
    _home: tempfile::TempDir,
}

fn start(task: &str) -> Value {
    json!({"v":1,"type":"start","task_id":task,"event_id":"first","actor":"lead",
        "project":"App","base_version":0,"text":"build","next":"check","subtopic":"verify"})
}

fn request() -> Rollover {
    Rollover::parse(&json!({
        "v":1, "request_id":"req-1", "task_id":"task-a", "base_version":1,
        "actor":"lead", "summary":"built", "evidence":"passed", "goal":"deploy",
        "next":"stage", "subtopic":"deploy", "detail":"verified", "files":["app.rs"]
    }))
    .unwrap()
}

impl Fixture {
    fn new() -> anyhow::Result<Self> {
        let home = tempfile::tempdir()?;
        let dir = home.path().canonicalize()?.join("data");
        auth::prepare_dir(&dir)?;
        outbox::prepare_rollover(&dir)?;
        let mut store = Store::open(&dir.join("sitrepd.sqlite"), false)?;
        store.privacy = Registry::load(&dir, None)?;
        let db = outbox::database_id(&dir)?;
        store.report(&start("task-a"))?;
        Ok(Self {
            store,
            dir,
            db,
            _home: home,
        })
    }

    fn send(&mut self, r: &Rollover) -> Result<Value, AppError> {
        self.store.rollover(&self.dir, &self.db, r, None)
    }

    fn deny_detail(&mut self, project: &str) -> Result<(), AppError> {
        self.store.privacy.apply(json!({
            "project":project,"privacy":{"policy":"standard","allow_detail":false}
        }))?;
        Ok(())
    }
}

#[test]
fn reserved_ids_and_wire_validation() {
    let (task, finish, start_id) = rollover_ids("task-a", "req-1", None);
    assert_eq!(task, "ro-9130312e0cf91ffcc313ee952dc37ef9");
    assert_eq!(finish, "ro-fin-0c79974404b4ecfa3e529d7b01b98ef1");
    assert_eq!(start_id, "ro-st-c7897223115164a8921cf5d91a10c4f7");
    let (other, same_finish, other_start) = rollover_ids("task-a", "req-1", Some(&"b".repeat(32)));
    assert_eq!(task, other);
    assert_eq!(finish, same_finish);
    assert_ne!(start_id, other_start);
    let mut store = Store::open(Path::new(":memory:"), false).unwrap();
    for id in [finish, start_id, "ro-st-".into(), "ro-fin-any".into()] {
        let mut event = start("t");
        event["event_id"] = id.into();
        assert_eq!(store.report(&event).unwrap_err().code, "INVALID_EVENT");
        // Pre-existing v1 rows and committed pairs remain readable by
        // history, export and recall. Only single-event writes are reserved.
        event["seq"] = 1.into();
        event["received_at"] = "2025-01-01T00:00:00.000Z".into();
        crate::protocol::validate_stored_event(&event).unwrap();
    }
    let mut body = json!(request());
    body["task_id"] = format!("begin-{}", "c".repeat(64)).into();
    assert!(Rollover::parse(&body).is_ok());
    for (key, value) in [
        ("request_id", json!("a".repeat(64))),
        ("request_id", json!(format!("req-{}-1", "a".repeat(64)))),
        ("request_id", json!(format!("begin-{}", "a".repeat(64)))),
        ("request_id", json!(format!("ghp_{}", "x".repeat(36)))),
        ("base_version", json!(MAX_SAFE)),
        ("base_version", json!(0)),
        ("session_claim", json!("F".repeat(32))),
        ("expected_database_id", json!("b".repeat(31))),
        ("expected_database_id", Value::Null),
        ("evidence", json!(" ")),
    ] {
        let mut bad = body.clone();
        bad[key] = value;
        assert_eq!(Rollover::parse(&bad).unwrap_err().status, 400);
    }
    for key in ["finish", "start"] {
        let mut bad = body.clone();
        bad[key] = json!({"subagent":null});
        assert_eq!(
            Rollover::parse(&bad).unwrap_err().code,
            "SUBAGENT_FORBIDDEN"
        );
    }
    body["finish_detail"] = json!("字".repeat(4000));
    body["finish_files"] = json!(vec!["名".repeat(256); 7]);
    assert_eq!(Rollover::parse(&body).unwrap_err().status, 413);
}

#[test]
fn cold_replay_preserves_both_receipts_and_rechecks_privacy() -> anyhow::Result<()> {
    let mut f = Fixture::new()?;
    let r = request();
    let fresh = f.send(&r)?;
    let new = fresh["start"]["task_id"].as_str().unwrap();
    assert_eq!(fresh["duplicate"], false);
    assert_eq!(f.store.order.positions()[&("task-a", 2)], 1);
    assert_eq!(f.store.order.positions()[&(new, 1)], 2);
    f.store = Store::open(&f.dir.join("sitrepd.sqlite"), false)?;
    f.store.privacy = Registry::load(&f.dir, None)?;
    let list = f.store.list()?;
    assert_eq!(list[0]["task_id"], new);
    assert_eq!(list[1]["task_id"], "task-a");
    assert_eq!(list[0]["updated_at"], list[1]["updated_at"]);
    assert_eq!(f.store.get("task-a", 1)?["events"][0]["subtopic"], "verify");
    let successor = f.store.get(new, 0)?;
    assert_eq!(successor["project"], "App");
    assert_eq!(successor["parent_task"], "task-a");
    f.store.report(
        &json!({"v":1,"type":"progress","task_id":new,"event_id":"progress",
        "actor":"lead","text":"staged","next":"check","base_version":1}),
    )?;
    f.store = Store::open(&f.dir.join("sitrepd.sqlite"), false)?;
    f.store.privacy = Registry::load(&f.dir, None)?;
    // Even an unreadable queue cannot suppress an already-issued receipt.
    config_guard::private_dir(&f.dir.join("outbox"))?;
    let mut expected = fresh.clone();
    expected["duplicate"] = true.into();
    for field in ["finish", "start"] {
        expected[field]["duplicate"] = true.into();
    }
    assert_eq!(f.send(&r)?, expected);
    assert_eq!(f.store.get(new, 0)?["version"], 2);
    for (key, value) in [
        ("base_version", json!(2)),
        ("session_claim", json!("a".repeat(32))),
        ("actor", json!("other")),
        ("summary", json!("different")),
        ("evidence", json!("proof")),
        ("goal", json!("archive")),
        ("next", json!("wait")),
        ("subtopic", json!("publish")),
        ("detail", json!("other")),
        ("files", json!([])),
        ("finish_files", json!(["a.rs"])),
        ("finish_detail", json!("ok")),
        ("finish_parent_id", json!("first")),
    ] {
        let mut bad = json!(r);
        bad[key] = value;
        assert_eq!(
            f.send(&Rollover::parse(&bad)?).unwrap_err().code,
            "REQUEST_ID_CONFLICT",
            "{key}"
        );
    }
    let mut wrong = r.clone();
    wrong.project = Some("app".into());
    assert_eq!(f.send(&wrong).unwrap_err().code, "INVALID_PARENT_TASK");
    f.deny_detail("App")?;
    for rejected in [r, wrong] {
        assert_eq!(f.send(&rejected).unwrap_err().code, "PRIVACY_BLOCKED");
    }
    Ok(())
}

#[test]
fn project_and_occupied_target_policy_precede_conflicts() -> anyhow::Result<()> {
    let mut f = Fixture::new()?;
    let mut r = request();
    let (new, _, _) = rollover_ids("task-a", "req-1", None);
    let mut taken = start(&new);
    taken["project"] = "Private".into();
    f.store.report(&taken)?;
    assert_eq!(f.send(&r).unwrap_err().code, "REQUEST_ID_CONFLICT");
    f.deny_detail("Private")?;
    assert_eq!(f.send(&r).unwrap_err().code, "PRIVACY_BLOCKED");
    r.project = Some("app".into());
    assert_eq!(f.send(&r).unwrap_err().code, "PRIVACY_BLOCKED");
    for (name, project) in [("legacy", None), ("nul", Some("App\0x"))] {
        let mut event = start(name);
        if let Some(p) = project {
            event["project"] = p.into();
        } else {
            event.as_object_mut().unwrap().shift_remove("project");
        }
        f.store.report(&event)?;
        r.task_id = name.into();
        assert_eq!(f.send(&r).unwrap_err().code, "PROJECT_REQUIRED");
    }
    Ok(())
}

#[test]
fn only_running_tasks_without_open_work_can_roll_over() -> anyhow::Result<()> {
    let mut f = Fixture::new()?;
    let mut r = request();
    r.task_id = "missing".into();
    assert_eq!(f.send(&r).unwrap_err().code, "TASK_NOT_FOUND");
    for (kind, error) in [("ask", "WAITING_FOR_ANSWER"), ("problem", "OPEN_PROBLEMS")] {
        f.store.report(&start(kind))?;
        let mut event = json!({"v":1,"task_id":kind,"event_id":"block","type":kind,
            "actor":"lead","text":"pending","next":"answer","base_version":1});
        if kind == "problem" {
            event["subagent"] = "qa".into();
            event["parent_id"] = "first".into();
        }
        f.store.report(&event)?;
        r.task_id = kind.into();
        r.base_version = 2;
        assert_eq!(f.send(&r).unwrap_err().code, error);
        assert_eq!(f.store.get(kind, 0)?["version"], 2);
    }
    assert_eq!(f.store.list()?.as_array().unwrap().len(), 3);
    Ok(())
}

#[test]
fn second_insert_failure_rolls_back_sql_and_memory() -> anyhow::Result<()> {
    let mut f = Fixture::new()?;
    let before = f.store.get("task-a", 0)?;
    f.store.db.execute_batch(
        "CREATE TEMP TRIGGER stop_second BEFORE INSERT ON events
         WHEN NEW.event_id LIKE 'ro-st-%' BEGIN SELECT RAISE(ABORT,'fault'); END;",
    )?;
    assert_eq!(f.send(&request()).unwrap_err().code, "INTERNAL_ERROR");
    assert_eq!(f.store.get("task-a", 0)?, before);
    assert_eq!(f.store.list()?.as_array().unwrap().len(), 1);
    assert_eq!(f.store.order.positions().len(), 1);
    assert!(matches!(f.store.cache["task-a"], Recovery::Phase(1, _)));
    f.store.db.execute_batch("DROP TRIGGER stop_second")?;
    assert_eq!(f.send(&request())?["duplicate"], false);
    Ok(())
}

#[test]
fn partial_pair_or_changed_timestamp_is_never_a_receipt() -> anyhow::Result<()> {
    for sql in [
        "DELETE FROM events WHERE event_id LIKE 'ro-fin-%'",
        "DELETE FROM events WHERE event_id LIKE 'ro-st-%'",
        "UPDATE events SET received_at='different' WHERE event_id LIKE 'ro-st-%'",
    ] {
        let mut f = Fixture::new()?;
        f.send(&request())?;
        f.store.db.execute_batch(sql)?;
        assert_eq!(f.send(&request()).unwrap_err().code, "REQUEST_ID_CONFLICT");
    }
    Ok(())
}

#[tokio::test]
async fn outbox_only_blocks_fresh_writes_and_fails_closed() -> anyhow::Result<()> {
    let mut f = Fixture::new()?;
    let mut r = request();
    r.base_version = 2;
    let outbox = f.dir.join("outbox");
    let path = outbox.join("guard");
    config_guard::private_dir(&outbox)?;
    let preflight = || outbox::check_rollover(&f.dir, &f.db[..32], "task-a");
    assert_eq!(preflight().await.unwrap_err().code, "PENDING_DELIVERY");
    assert!(!path.exists());
    let writer = workspace::try_guard(&path)?.unwrap();
    assert_eq!(f.send(&r).unwrap_err().code, "PENDING_DELIVERY");
    drop(writer);
    let pending = outbox.join(".pending-0123456789abcdef");
    auth::write_private(&pending, b"{")?;
    assert_eq!(
        outbox::check_rollover(&f.dir, &f.db[..32], "task-a")
            .await
            .unwrap_err()
            .code,
        "PENDING_DELIVERY"
    );
    assert!(pending.exists());
    assert_eq!(f.send(&r).unwrap_err().code, "PENDING_DELIVERY");
    std::fs::remove_file(pending)?;
    outbox::check_rollover(&f.dir, &f.db[..32], "task-a").await?;
    let tx = f
        .store
        .db
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let guard = outbox::inspect_rollover_barrier(&f.dir, &f.db[..32], "task-a")?;
    assert!(workspace::try_guard(&path)?.is_none());
    tx.commit()?;
    assert!(workspace::try_guard(&path)?.is_none());
    drop(guard);
    assert!(workspace::try_guard(&path)?.is_some());
    assert_eq!(f.send(&r).unwrap_err().code, "VERSION_CONFLICT");
    r.base_version = 1;
    r.finish_parent_id = Some("missing".into());
    assert_eq!(f.send(&r).unwrap_err().code, "INVALID_PARENT_ID");
    r.finish_parent_id = Some("first".into());
    f.send(&r)?;
    let _writer = workspace::try_guard(&path)?.unwrap();
    assert_eq!(f.send(&r)?["duplicate"], true);
    Ok(())
}

#[test]
fn competing_connections_commit_only_one_pair() -> anyhow::Result<()> {
    for same in [true, false] {
        let mut f = Fixture::new()?;
        let mut second = Store::open(&f.dir.join("sitrepd.sqlite"), false)?;
        let barrier = std::sync::Barrier::new(2);
        let send = |store: &mut Store, id: &str| {
            let mut r = request();
            r.request_id = id.to_owned();
            barrier.wait();
            store
                .rollover(&f.dir, &f.db, &r, None)
                .map(|v| v["duplicate"].clone())
        };
        let outcomes = std::thread::scope(|s| {
            let other = s.spawn(|| send(&mut second, if same { "req-1" } else { "req-2" }));
            [send(&mut f.store, "req-1"), other.join().unwrap()]
        });
        assert_eq!(
            outcomes
                .iter()
                .filter(|v| matches!(v, Ok(Value::Bool(false))))
                .count(),
            1
        );
        if same {
            assert!(outcomes.iter().any(|v| matches!(v, Ok(Value::Bool(true)))));
        } else {
            assert!(
                outcomes
                    .iter()
                    .any(|v| matches!(v,Err(e) if e.code=="TASK_ENDED"))
            );
        }
        assert_eq!(f.store.list()?.as_array().unwrap().len(), 2);
    }
    Ok(())
}

#[test]
fn indexed_large_history() -> anyhow::Result<()> {
    use rusqlite::StatementStatus::{FullscanStep, VmStep};
    let mut f = Fixture::new()?;
    let tx = f.store.db.transaction()?;
    let now = "2025-01-01T00:00:00.000Z";
    for n in 0..500 {
        let task = format!("history-{n}");
        let mut state = None;
        for i in 0..20 {
            let raw = if i == 0 {
                start(&task)
            } else {
                json!({"v":1,"type":"progress","task_id":task,"event_id":format!("event-{i}"),
                    "actor":"lead","base_version":i,"text":"built","next":"check","subtopic":"verify"})
            };
            let (event, payload) = canonical_payload(&raw)?;
            state = Some(persist(&tx, state, event, &payload, now)?);
        }
    }
    tx.commit()?;
    for sql in [SNAPSHOT_SQL, EVENT_SQL] {
        let mut stmt = f.store.db.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
        let plan: String = stmt.query_row(
            rusqlite::params_from_iter(vec![""; stmt.parameter_count()]),
            |row| row.get(3),
        )?;
        assert!(plan.contains("SEARCH") && !plan.contains("SCAN"), "{plan}");
        let stmt = f.store.db.prepare_cached(sql)?;
        stmt.reset_status(VmStep);
        stmt.reset_status(FullscanStep);
    }
    let mut r = request();
    r.task_id = "history-499".into();
    r.base_version = 20;
    let time = Instant::now();
    assert_eq!(f.send(&r)?["duplicate"], false);
    let write = time.elapsed();
    for _ in 0..20 {
        assert_eq!(f.send(&r)?["duplicate"], true);
    }
    eprintln!(
        "500 tasks, 10000 events, commit {write:?}, 20 replays {:?}",
        time.elapsed() - write
    );
    // Bound work in SQLite VM instructions, independent of CI disk speed.
    for sql in [SNAPSHOT_SQL, EVENT_SQL] {
        let stmt = f.store.db.prepare_cached(sql)?;
        assert_eq!(stmt.get_status(FullscanStep), 0);
        assert!((1..2000).contains(&stmt.get_status(VmStep)));
    }
    Ok(())
}
