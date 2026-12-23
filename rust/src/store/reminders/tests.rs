use super::*;
use crate::{
    reminders::rank,
    security::{auth, privacy::Registry},
};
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

fn report(store: &mut Store, id: &str, seq: u64, kind: &str, extra: Value) {
    let mut event = json!({"v":1,"type":kind,"task_id":id,"event_id":format!("event-{seq}"),
        "text":"retry queue","actor":"lead","base_version":seq-1});
    if kind != "finish" {
        event["next"] = "test".into();
    }
    event
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    store.report(&event).unwrap();
}

fn items(store: &Store, n: u64) -> Vec<Value> {
    rank(store.reminder_inputs("target", n, None, None).unwrap())
}

#[test]
fn equal_millisecond_parallel_drops_freeze_at_the_finish_commit() {
    for status in ["done", "failed", "cancelled"] {
        let (_dir, mut store) = fixture();
        for id in ["target", "parallel"] {
            report(&mut store, id, 1, "start", json!({"project":"same"}));
        }
        report(
            &mut store,
            "parallel",
            2,
            "decision",
            json!({"outcome":"dropped"}),
        );
        assert_eq!(items(&store, 1).len(), 1);
        report(&mut store, "target", 2, "ask", json!({}));
        report(
            &mut store,
            "parallel",
            3,
            "method",
            json!({"outcome":"dropped","text":"retry queue alternate"}),
        );
        assert_eq!(items(&store, 2).len(), 2);
        report(&mut store, "target", 3, "answer", json!({"ref":"event-2"}));
        report(
            &mut store,
            "target",
            4,
            "finish",
            json!({"result":status,"evidence":"checked"}),
        );
        report(
            &mut store,
            "parallel",
            4,
            "progress",
            json!({"outcome":"dropped","text":"retry queue later"}),
        );
        report(&mut store, "future", 1, "start", json!({"project":"same"}));
        report(
            &mut store,
            "future",
            2,
            "decision",
            json!({"outcome":"dropped","text":"retry queue future"}),
        );
        store
            .db
            .execute(
                "UPDATE events SET received_at='2026-06-01T00:00:00.000Z'",
                [],
            )
            .unwrap();
        let before = store.db.total_changes();
        let seen = items(&store, 4);
        assert_eq!(
            seen.iter()
                .map(|v| field(&v["dropped"], "event_id"))
                .collect::<Vec<_>>(),
            ["event-3", "event-2"]
        );
        assert_eq!(before, store.db.total_changes());
        store.order = Default::default();
        assert!(items(&store, 4).is_empty());
        store.db.execute("UPDATE events SET received_at='2026-05-31T23:59:59.999Z' WHERE task_id='parallel' AND seq<4",[]).unwrap();
        assert_eq!(items(&store, 4).len(), 2);
    }
}

#[test]
fn explicit_routes_collapse_and_diversify_without_inferred_outcomes() {
    let (_dir, mut store) = fixture();
    for id in ["target", "alpha", "beta"] {
        report(&mut store, id, 1, "start", json!({"project":"本地"}));
    }
    report(&mut store, "alpha", 2, "problem", json!({}));
    report(
        &mut store,
        "alpha",
        3,
        "method",
        json!({"parent_id":"event-2"}),
    );
    report(
        &mut store,
        "alpha",
        4,
        "decision",
        json!({"parent_id":"event-2","outcome":"adopted"}),
    );
    report(
        &mut store,
        "alpha",
        5,
        "resolve",
        json!({"parent_id":"event-4","ref":"event-2","outcome":"dropped","evidence":"passed"}),
    );
    assert!(items(&store, 1).is_empty());
    for seq in 6..=7 {
        report(
            &mut store,
            "alpha",
            seq,
            "progress",
            json!({"outcome":"dropped","parent_id":"event-3","text":format!("failed attempt {seq}")}),
        );
    }
    let found = items(&store, 1);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["approach"]["seq"], 3);
    assert_eq!(found[0]["problem"]["seq"], 2);
    assert_eq!(found[0]["dropped"]["seq"], 7);
    for (id, seq, label) in [
        ("beta", 2, "retry queue"),
        ("beta", 3, "retry queue beta"),
        ("alpha", 8, " RETRY  QUEUE "),
        ("alpha", 9, "retry queue alpha"),
        ("alpha", 10, "retry queue other"),
    ] {
        report(
            &mut store,
            id,
            seq,
            "method",
            json!({"text":label,"outcome":"dropped"}),
        );
    }
    let found = items(&store, 1);
    assert_eq!(found.len(), 3);
    assert_eq!(
        found
            .iter()
            .filter(|e| e["source_task_id"] == "alpha")
            .count(),
        2
    );
    assert_eq!(found[2]["dropped"]["seq"], 3);
}

#[test]
fn ancestry_requires_complete_decreasing_edges_to_the_nearest_problem() {
    let event = |n| {
        Arc::new(
            json!({"seq":n,"event_id":format!("e{n}"),"parent_id":format!("e{}",n-1),"text":"retry queue",
        "type":match n {1=>"problem",2|3=>"method",_=>"progress"}}),
        )
    };
    let route = |n, bad: Option<usize>| {
        trace::<()>(event(1), event(n), |id| {
            let seq = id[1..].parse::<usize>().unwrap();
            Ok(Some(event(bad.unwrap_or(seq))))
        })
        .unwrap()
    };
    assert!(route(10, None).is_none());
    assert!(route(4, Some(4)).is_none());
    assert!(
        trace::<()>(event(1), event(4), |_| Ok(None))
            .unwrap()
            .is_none()
    );
    let result = rank(Inputs {
        contexts: vec![Context::event(&event(1))],
        routes: vec![route(9, None).unwrap()],
    });
    assert_eq!(result[0]["approach"]["seq"], 3);
    assert_eq!(result[0]["problem"]["seq"], 1);
}

#[test]
fn large_history_uses_primary_key_ranges_with_physical_caps() {
    let (_dir, store) = fixture();
    store.db.execute_batch("
        WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<500)
        INSERT INTO tasks SELECT 'source-'||n,'stamp','{}' FROM numbers;
        WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<129)
        INSERT INTO events
        SELECT task_id,n,'report-'||n,'2026-05-01T00:00:00.000Z',
            json_object('task_id',task_id,'event_id','report-'||n,'text','retry queue',
              'type',CASE WHEN n=1 THEN 'start' ELSE 'progress' END,
              'project',CASE WHEN rowid>436 THEN 'same' ELSE 'other' END,
              'outcome',CASE WHEN n=129 THEN 'dropped' ELSE 'adopted' END)
        FROM tasks CROSS JOIN numbers WHERE n<=CASE WHEN rowid>436 THEN 129 WHEN rowid<=324 THEN 96 ELSE 95 END;
    ").unwrap();
    let count: i64 = store
        .db
        .query_row("SELECT count(*) FROM events", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 50000);
    let plan: String = store
        .db
        .query_row(
            &format!("EXPLAIN QUERY PLAN {WINDOW}"),
            ["source-499"],
            |r| r.get(3),
        )
        .unwrap();
    assert!(plan.contains("SEARCH events USING PRIMARY KEY"), "{plan}");
    let policy = HistoricalPolicy::from_registry(&store.privacy, "same", None).unwrap();
    let scan = Scan {
        db: &store.db,
        order: &store.order,
        policy: &policy,
        finish: None,
    };
    let mut budget = Budget::default();
    let start = std::time::Instant::now();
    let found = scan.routes(&mut budget, "target", "same").unwrap();
    eprintln!("Bounded history scan took {:?}", start.elapsed());
    assert_eq!(
        (found.len(), budget.sources, budget.rows, budget.drops),
        (64, 64, 8192, 64)
    );
    assert!(budget.bytes < MAX_PAYLOAD);
    let mut tight = Budget {
        bytes: MAX_PAYLOAD - 20,
        ..Budget::default()
    };
    assert!(
        scan.routes(&mut tight, "target", "same")
            .unwrap()
            .is_empty()
    );
    assert_eq!(tight.bytes, MAX_PAYLOAD);
}
