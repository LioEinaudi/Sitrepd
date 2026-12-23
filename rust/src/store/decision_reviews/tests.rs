use super::*;
use crate::security::{auth, privacy::Registry};
use serde_json::json;
use std::path::Path;

fn fixture() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    auth::prepare_dir(&data).unwrap();
    let mut store = Store::open(Path::new(":memory:"), false).unwrap();
    store.privacy = Registry::load(&data, None).unwrap();
    (dir, store)
}

fn add(store: &mut Store, id: &str, n: u64, kind: &str, extra: Value) {
    let mut event = json!({"v":1,"task_id":id,"type":kind,"event_id":format!("e{n}"),
        "actor":"lead","text":"Retry queue","base_version":n-1});
    if kind != "finish" {
        event["next"] = "Check".into();
    }
    event
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    store.report(&event).unwrap();
}

fn items(s: &Store, version: u64, local: Option<&Privacy>) -> Vec<Value> {
    let (mut scan, events) = s.review_target("target", version, local).unwrap();
    let targets = scan.targets(events, version);
    let sources = scan.sources(s, &targets).unwrap();
    let snapshot = scan.snapshot;
    let result = scan.evaluate(targets, sources);
    snapshot.check(s, "target", version).unwrap();
    result
}

#[test]
fn completed_tasks_use_only_later_project_receipts_with_provable_order() {
    let (_dir, mut s) = fixture();
    let project = json!({"project":"Orders"});
    let change = json!({"files":["src/queue.rs"],"text":"Queue implementation"});
    add(&mut s, "parallel", 1, "start", project.clone());
    add(&mut s, "target", 1, "start", project.clone());
    add(&mut s, "target", 2, "decision", change.clone());
    add(
        &mut s,
        "target",
        3,
        "finish",
        json!({"result":"done","evidence":"passed"}),
    );
    add(&mut s, "parallel", 2, "progress", change.clone());
    for (task, p) in [("other", "orders"), ("space", "Orders ")] {
        add(&mut s, task, 1, "start", json!({"project":p}));
        add(&mut s, task, 2, "progress", change.clone());
    }
    assert!(items(&s, 3, None).is_empty());
    add(&mut s, "successor", 1, "start", project);
    add(&mut s, "successor", 2, "progress", change);
    s.db.execute(
        "UPDATE events SET received_at='2026-05-01T00:00:00.000Z'",
        [],
    )
    .unwrap();
    let before = s.detail_json("target", 0).unwrap();
    let changes = s.db.total_changes();
    assert_eq!(
        items(&s, 3, None),
        [json!({"seq":2,"scope":"project","reason":"file_change","matched_by":["file","topic"]})]
    );
    assert_eq!(changes, s.db.total_changes());
    assert_eq!(before, s.detail_json("target", 0).unwrap());
    assert_eq!(
        s.db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    for i in 0..16384 {
        s.order.record("other", i);
    }
    assert!(items(&s, 3, None).is_empty());
    s.order = Default::default();
    s.db.execute("UPDATE events SET received_at='2026-05-02T00:00:00.000Z' WHERE task_id='successor' AND seq=1",[]).unwrap();
    assert!(items(&s, 3, None).is_empty());
    s.db.execute(
        "UPDATE events SET received_at='2026-05-02T00:00:00.000Z' WHERE task_id='successor'",
        [],
    )
    .unwrap();
    assert_eq!(items(&s, 3, None).len(), 1);
    let policy = Privacy::hint(r#"{"policy":"minimal","allow_files":false}"#).unwrap();
    assert!(items(&s, 3, Some(&policy)).is_empty());
}

#[test]
fn privacy_precedes_confirmation_linkage_and_closure_even_without_a_project() {
    let (_dir, mut s) = fixture();
    add(&mut s, "target", 1, "start", json!({}));
    add(
        &mut s,
        "target",
        2,
        "decision",
        json!({"subagent":"worker"}),
    );
    add(
        &mut s,
        "target",
        3,
        "method",
        json!({"parent_id":"e2","detail":"trial"}),
    );
    add(
        &mut s,
        "target",
        4,
        "progress",
        json!({"parent_id":"e3","outcome":"adopted"}),
    );
    add(
        &mut s,
        "target",
        5,
        "problem",
        json!({"parent_id":"e2","text":"Regression"}),
    );
    add(
        &mut s,
        "target",
        6,
        "resolve",
        json!({"ref":"e5","evidence":"verified"}),
    );
    s.db.execute(
        "UPDATE events SET received_at='2026-05-01T00:00:00.000Z'",
        [],
    )
    .unwrap();
    assert!(items(&s, 6, None).is_empty());
    let restrict = |extra: &str| {
        Privacy::hint(&format!(
            r#"{{"policy":"minimal","evidence_max":1{extra}}}"#
        ))
        .unwrap()
    };
    assert_eq!(items(&s, 6, Some(&restrict("")))[0]["evidence_seq"], 5);
    for extra in [r#","allow_detail":false"#, r#","detail_max":1"#] {
        assert!(items(&s, 6, Some(&restrict(extra))).is_empty());
    }
    add(
        &mut s,
        "target",
        7,
        "problem",
        json!({"parent_id":"e2","text":"secret=CANARY"}),
    );
    assert!(items(&s, 7, None).is_empty());
    let (mut scan, events) = s.review_target("target", 7, None).unwrap();
    let targets = scan.targets(events, 7);
    assert!(scan.sources(&s, &targets).unwrap().is_empty());
    assert_eq!(scan.budget.sources, 0);
}

#[test]
fn stale_reads_and_missing_registries_fail_closed() {
    let (dir, mut s) = fixture();
    add(&mut s, "target", 1, "start", json!({"project":"Orders"}));
    let pending = s.review_target("target", 1, None).unwrap().0.snapshot;
    add(&mut s, "source", 1, "start", json!({"project":"Orders"}));
    assert_eq!(
        pending.check(&s, "target", 1).unwrap_err().code,
        "REVIEW_UNAVAILABLE"
    );
    let next = s.review_target("target", 1, None).unwrap().0.snapshot;
    s.policy_revision += 1;
    assert!(next.check(&s, "target", 1).is_err());
    add(&mut s, "target", 2, "decision", json!({}));
    assert_eq!(
        next.check(&s, "target", 1).unwrap_err().code,
        "VERSION_CONFLICT"
    );
    let path = dir.path().join("data/privacy.json");
    let pending = s.review_target("target", 2, None).unwrap().0.snapshot;
    for data in ["{", r#"{"floor":"minimal","projects":{}}"#] {
        std::fs::write(&path, data).unwrap();
        assert!(pending.check(&s, "target", 2).is_err());
        assert!(s.review_target("target", 2, None).is_err());
    }
    std::fs::remove_file(&path).unwrap();
    assert!(s.review_target("target", 2, None).is_err());
    assert!(!path.exists());
}

#[test]
fn fifty_thousand_receipts_use_indexed_physical_windows() {
    let (_dir, mut s) = fixture();
    add(&mut s, "target", 1, "start", json!({"project":"Orders"}));
    add(
        &mut s,
        "target",
        2,
        "decision",
        json!({"outcome":"adopted","files":["retry.rs"]}),
    );
    s.db.execute_batch("
        UPDATE events SET received_at='2026-04-01T00:00:00.000Z';
        WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<499)
        INSERT INTO tasks SELECT 'source-'||i,'stamp','{}' FROM ids;
        WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<599)
        INSERT INTO events SELECT task_id,n,'e'||n,'2026-05-01T00:00:00.000Z',
            json_patch(json_object('v',1,'task_id',task_id,'event_id','e'||n,'base_version',n-1,
                'actor','worker','next','verify','text','Queue rewrite',
                'type',CASE WHEN n=1 THEN 'start' ELSE 'progress' END),
                CASE WHEN n=1 THEN json_object('project',CASE WHEN rowid%7=0 THEN 'Orders' ELSE 'Other' END)
                ELSE json_object('files',json_array('retry.rs')) END)
        FROM tasks CROSS JOIN numbers WHERE (task_id='target' AND n>2) OR (task_id!='target' AND n<=99);
    ").unwrap();
    assert_eq!(
        s.db.query_row("SELECT count(*) FROM events", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        50000
    );
    for sql in [HEAD, TAIL, SOURCE] {
        let plan: String =
            s.db.query_row(
                &format!("EXPLAIN QUERY PLAN {sql}"),
                rusqlite::params_from_iter(std::iter::repeat_n("target", sql.matches('?').count())),
                |r| r.get(3),
            )
            .unwrap();
        assert!(plan.contains("SEARCH events USING PRIMARY KEY"), "{plan}");
    }
    let (mut scan, events) = s.review_target("target", 599, None).unwrap();
    assert_eq!(events.len(), 321);
    let targets = scan.targets(events, 599);
    assert_eq!(targets.acceptances().len(), 1);
    let sources = scan.sources(&s, &targets).unwrap();
    assert_eq!((sources.len(), scan.budget.rows), (16, 512));
    assert!(scan.budget.bytes < 16 * 1024 * 1024);
    assert_eq!(scan.evaluate(targets, sources)[0]["scope"], "project");
    let (mut scan, events) = s.review_target("target", 599, None).unwrap();
    let targets = scan.targets(events, 599);
    scan.budget.bytes = 16 * 1024 * 1024 - 5;
    assert!(scan.sources(&s, &targets).is_err());
}
