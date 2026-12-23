use super::*;
use serde_json::json;
use std::collections::BTreeMap;

fn row(n: usize, kind: &str, fields: Value) -> Value {
    let mut event = json!({"task_id":"orders","seq":n,"event_id":format!("e{n}"),"type":kind,
        "text":format!("entry{n}"), "received_at":"2026-01-01T00:00:00.000Z", "_order":n});
    event
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    event
}

fn reviews(rows: &[Value]) -> Vec<Value> {
    Targets::new(rows.to_vec(), false).evaluate(vec![])
}

fn accepted(rows: &[Value]) -> Vec<u64> {
    Targets::new(rows.to_vec(), false)
        .acceptances()
        .iter()
        .map(|e| e["seq"].as_u64().unwrap())
        .collect()
}

#[test]
fn implicit_trunk_acceptance_obeys_abandonment_and_confirmation_boundaries() {
    let mut rows = vec![
        row(
            2,
            "decision",
            json!({"outcome":"adopted","parent_id":"outside"}),
        ),
        row(3, "decision", json!({"outcome":"dropped"})),
        row(4, "decision", json!({})),
        row(5, "decision", json!({"subagent":"team"})),
        row(6, "decision", json!({})),
        row(7, "method", json!({"parent_id":"e6"})),
        row(8, "progress", json!({"parent_id":"e7","outcome":"dropped"})),
        row(9, "progress", json!({"parent_id":"e2","outcome":"dropped"})),
    ];
    assert_eq!(accepted(&rows), [2, 4]);
    rows.push(row(10, "progress", json!({"parent_id":"e6"})));
    assert_eq!(accepted(&rows), [2, 4, 6]);
    rows.push(row(
        11,
        "progress",
        json!({"parent_id":"e5","outcome":"adopted"}),
    ));
    assert_eq!(accepted(&rows), [2, 4, 11, 6]);
}

#[test]
fn only_the_first_result_on_a_valid_path_of_up_to_eight_edges_confirms_a_branch() {
    let mut rows = vec![row(2, "decision", json!({"subagent":"worker"}))];
    for i in 3..=9 {
        rows.push(row(i, "method", json!({"parent_id":format!("e{}",i-1)})));
    }
    rows.push(row(
        10,
        "progress",
        json!({"outcome":"adopted","parent_id":"e9","files":["src/retry.rs"]}),
    ));
    rows.push(row(
        11,
        "resolve",
        json!({"parent_id":"e10","files":["src/other.rs"]}),
    ));
    assert_eq!(accepted(&rows), [10]);
    for broken in [
        row(5, "method", json!({"parent_id":"e4","outcome":"dropped"})),
        row(5, "problem", json!({"parent_id":"e4"})),
        row(5, "method", json!({"parent_id":"e6"})),
        row(5, "method", json!({"parent_id":"e4","task_id":"another"})),
    ] {
        let mut copy = rows.clone();
        copy[3] = broken;
        assert!(accepted(&copy).is_empty());
    }
    let mut nested = rows.clone();
    nested[3]["type"] = json!("decision");
    let targets = Targets::new(nested, false);
    assert_eq!(targets.decisions.len(), 1);
    assert_eq!(targets.decisions[0].decision, 3);
    let mut masked = rows.clone();
    masked.remove(3);
    assert!(accepted(&masked).is_empty());
    rows[8]["outcome"] = Value::Null;
    assert!(accepted(&rows).is_empty());
}

#[test]
fn a_confirmation_borrows_its_files_only_for_the_winning_route() {
    let mut rows = vec![
        row(2, "problem", json!({})),
        row(3, "decision", json!({"parent_id":"e2"})),
        row(
            4,
            "decision",
            json!({"parent_id":"e2","files":["README.md"]}),
        ),
        row(5, "problem", json!({"files":["src/retry.rs"]})),
        row(
            6,
            "resolve",
            json!({"parent_id":"e4","ref":"e2","files":["src/retry.rs"]}),
        ),
        row(
            7,
            "progress",
            json!({"parent_id":"e4","outcome":"adopted","files":["src/other.rs"]}),
        ),
        row(8, "problem", json!({"files":["src/other.rs"]})),
    ];
    assert_eq!(accepted(&rows), [6]);
    assert!(reviews(&rows).is_empty());
    rows.push(row(9, "problem", json!({"files":["src/retry.rs"]})));
    assert_eq!(
        reviews(&rows),
        [
            json!({"seq":4,"reason":"later_problem","scope":"task","evidence_seq":9,"matched_by":["file"]})
        ]
    );
    rows[4]["outcome"] = json!("dropped");
    assert_eq!(accepted(&rows), [7]);
    assert_eq!(reviews(&rows)[0]["evidence_seq"], 8);
}

#[test]
fn later_links_include_recurrence_and_a_permitted_closure_clears_the_warning() {
    let mut rows = vec![
        row(2, "problem", json!({})),
        row(3, "decision", json!({"parent_id":"e2","outcome":"adopted"})),
        row(4, "problem", json!({"parent_id":"e2"})),
        row(5, "resolve", json!({"parent_id":"e3","ref":"e2"})),
    ];
    assert!(reviews(&rows).is_empty());
    for p in [2, 3, 5] {
        let mut copy = rows.clone();
        copy.push(row(6, "problem", json!({"parent_id":format!("e{p}")})));
        assert_eq!(reviews(&copy)[0]["matched_by"], json!(["link"]));
        copy.push(row(7, "resolve", json!({"ref":"e6","outcome":"dropped"})));
        assert!(reviews(&copy).is_empty());
    }
    rows.push(row(
        6,
        "problem",
        json!({"parent_id":"e3","outcome":"dropped"}),
    ));
    assert!(reviews(&rows).is_empty());
}

fn choice() -> Value {
    row(
        2,
        "decision",
        json!({"text":"Use Redis retry queue","subtopic":"Routing","files":["src/retry.rs"]}),
    )
}

#[test]
fn implementation_then_independent_stage_is_required_and_evidence_is_ranked() {
    let mut rows = vec![
        choice(),
        row(
            3,
            "progress",
            json!({"files":["src/retry.rs"],"subtopic":"Routing"}),
        ),
        row(
            4,
            "progress",
            json!({"files":["src/retry.rs"],"subtopic":"Routing","text":"Updated adapter"}),
        ),
        row(
            5,
            "progress",
            json!({"files":["src/retry.rs"],"subtopic":"Deployment","subagent":"qa","outcome":"adopted"}),
        ),
        row(6, "progress", json!({"subtopic":"Deployment"})),
        row(7, "method", json!({"parent_id":"e2"})),
        row(
            8,
            "progress",
            json!({"files":["src/retry.rs"],"parent_id":"e7","outcome":"adopted"}),
        ),
        row(
            9,
            "progress",
            json!({"files":["src/retry.rs"],"parent_id":"e2","outcome":"adopted"}),
        ),
        row(
            10,
            "progress",
            json!({"files":["src/retry.rs"],"outcome":"dropped"}),
        ),
    ];
    assert!(reviews(&rows).is_empty());
    rows.push(row(
        11,
        "progress",
        json!({"files":[r".\src\retry.rs"],"text":"Queue now uses durable storage"}),
    ));
    assert_eq!(reviews(&rows)[0]["reason"], "file_change");
    rows.push(row(12, "problem", json!({"parent_id":"e2"})));
    rows.push(row(13, "problem", json!({"files":["src/retry.rs"]})));
    assert_eq!(reviews(&rows)[0]["evidence_seq"], 12);
    rows.push(row(
        14,
        "decision",
        json!({"text":"SQLite retry queue","files":["src/retry.rs"]}),
    ));
    assert_eq!(reviews(&rows)[0]["reason"], "replacement_report");
    assert_eq!(reviews(&rows)[0]["matched_by"], json!(["file", "topic"]));
}

#[test]
fn enclosing_problem_closure_is_not_an_independent_file_change() {
    let mut rows = vec![row(1, "problem", json!({"subtopic":"Routing"})), choice()];
    rows[1]["parent_id"] = json!("e1");
    rows.push(row(
        3,
        "progress",
        json!({"outcome":"adopted","parent_id":"e2"}),
    ));
    rows.push(row(4, "progress", json!({"subtopic":"Release"})));
    rows.push(row(
        5,
        "resolve",
        json!({"ref":"e1","files":["src/retry.rs"]}),
    ));
    assert!(reviews(&rows).is_empty());
    rows.push(row(
        6,
        "progress",
        json!({"subtopic":"Routing","files":["src/retry.rs"]}),
    ));
    assert_eq!(reviews(&rows)[0]["reason"], "file_change");
}

#[test]
fn affirmative_replacements_require_a_distinct_title_and_independent_scope_or_direct_link() {
    for text in [
        "Do not replace Redis",
        "Switch to SQLite?",
        "If we revert Redis",
        "不替换",
        "是否改用",
        "Redis retry queue now",
        " USE  Redis retry queue ",
    ] {
        let e = row(3, "decision", json!({"text":text,"files":["src/retry.rs"]}));
        assert!(reviews(&[choice(), e]).is_empty(), "{text}");
    }
    for text in [
        "We switched to SQLite",
        "已切换为持久化存储",
        "使用新方案取代旧实现",
        "Use SQLite instead of Redis",
    ] {
        let e = row(
            3,
            "decision",
            json!({"text":"Queue redesign","detail":text,"files":["src/retry.rs"]}),
        );
        assert_eq!(reviews(&[choice(), e])[0]["reason"], "replacement_report");
    }
    let mut e = row(
        4,
        "decision",
        json!({"text":"Replace Redis retry queue","outcome":"adopted","parent_id":"e2"}),
    );
    assert_eq!(
        reviews(&[choice(), e.clone()])[0]["matched_by"],
        json!(["link", "topic"])
    );
    e["parent_id"] = json!("e3");
    e["files"] = json!(["src/retry.rs"]);
    assert!(reviews(&[choice(), row(3, "method", json!({"parent_id":"e2"})), e]).is_empty());
}

#[test]
fn stage_and_title_overlap_require_distinct_terms_and_no_conflicting_paths() {
    for (left, right, matched) in [
        ("Redis retry queue", "Replace retry queue adapter", true),
        (
            "Redis retry queue",
            "Replace retry queue with fallback local durable storage",
            false,
        ),
        ("修改缓存穿透", "替换缓存穿透", true),
        ("缓存键", "缓存键", false),
        ("Redis 缓存键", "Redis 缓存键", true),
        ("Modify queue", "Modify queue", false),
    ] {
        let a = row(
            2,
            "decision",
            json!({"session":" Network  Scope ","text":left}),
        );
        let b = row(
            3,
            "problem",
            json!({"subtopic":"network scope","text":right}),
        );
        assert_eq!(!reviews(&[a, b]).is_empty(), matched, "{left} vs {right}");
    }
    for stage in ["", "Default stage", "默认阶段", "test"] {
        let a = row(
            2,
            "decision",
            json!({"subtopic":stage,"text":"retry queue"}),
        );
        let b = row(3, "problem", json!({"subtopic":stage,"text":"retry queue"}));
        assert!(reviews(&[a, b]).is_empty());
    }
    let conflict = row(
        3,
        "problem",
        json!({"subtopic":"routing","text":"Redis retry queue","files":["src/Retry.rs"]}),
    );
    assert!(reviews(&[choice(), conflict]).is_empty());
}

fn project_evidence(title: &str, kind: &str) -> Vec<Value> {
    let start = row(1, "start", json!({"task_id":"next","_order":3}));
    let e = row(
        2,
        kind,
        json!({"task_id":"next","text":title,"files":["src/retry.rs"],"_order":4}),
    );
    Targets::new(vec![choice()], false).evaluate(vec![vec![start, e]])
}

#[test]
fn project_evidence_excludes_polling_and_verification_only_reports() {
    for text in [
        "All 48 tests passed",
        "cargo test / npm test passed",
        "CI green",
        "审核通过",
        "测试通过",
        "轮询 CI",
        "CI running",
        "No file changes",
        "进行了检查，未修改",
        r#"{"state":"pending","check":"ci"}"#,
    ] {
        assert!(project_evidence(text, "progress").is_empty(), "{text}");
    }
    for text in [
        "Adjusted routing and 20 tests passed",
        "Updated routing without downtime",
        "调整队列不再丢包",
        "Test adapter now routes messages",
        "重构路由并测试通过",
        "Durable delivery enabled",
    ] {
        assert_eq!(
            project_evidence(text, "progress"),
            [json!({"seq":2,"reason":"file_change","scope":"project","matched_by":["file"]})]
        );
    }
    assert_eq!(
        project_evidence("SQLite retry queue", "decision")[0]["reason"],
        "replacement_report"
    );
    for text in ["Do not replace Redis retry queue", "Switch retry queue?"] {
        assert!(project_evidence(text, "decision").is_empty());
    }
    assert_eq!(
        project_evidence("Delivery enabled", "resolve")[0]["reason"],
        "file_change"
    );
}

#[test]
fn chronology_requires_both_source_start_and_evidence_after_acceptance() {
    let start = row(1, "start", json!({"task_id":"next","_order":3}));
    let mut e = row(
        2,
        "problem",
        json!({"task_id":"next","files":["src/retry.rs"]}),
    );
    for order in [Value::Null, json!(1), json!(2)] {
        e["_order"] = order.clone();
        assert!(
            Targets::new(vec![choice()], false)
                .evaluate(vec![vec![start.clone(), e.clone()]])
                .is_empty()
        );
        e["_order"] = json!(4);
        let mut early = start.clone();
        early["_order"] = order;
        assert!(
            Targets::new(vec![choice()], false)
                .evaluate(vec![vec![early, e.clone()]])
                .is_empty()
        );
    }
}

#[test]
fn head_and_tail_are_separate_for_adoption_closure_and_implementation() {
    let rows = vec![
        choice(),
        row(3, "decision", json!({"subagent":"worker"})),
        row(
            4,
            "decision",
            json!({"outcome":"adopted","files":["src/retry.rs"]}),
        ),
        row(5, "problem", json!({"parent_id":"e4"})),
        row(
            99,
            "progress",
            json!({"parent_id":"e3","outcome":"adopted"}),
        ),
        row(100, "problem", json!({"files":["src/retry.rs"]})),
    ];
    let targets = Targets::new(rows, true);
    assert_eq!(targets.acceptances().len(), 1);
    assert!(targets.evaluate(vec![]).is_empty());
}

#[test]
fn generic_directory_and_unsafe_paths_are_not_file_evidence() {
    for path in [
        "README.md",
        "src/main.rs",
        "lib.rs",
        "src/mod.rs",
        "index.ts",
        "Cargo.toml",
        "package.json",
        "src/",
        "src/..",
        "../src/retry.rs",
        "/etc/hosts",
        r"C:\src\retry.rs",
        "src/admin.token",
    ] {
        let a = row(2, "decision", json!({"files":[path]}));
        let b = row(3, "problem", json!({"files":[path]}));
        assert!(reviews(&[a, b]).is_empty(), "{path}");
    }
}

#[test]
fn bundled_histories_have_no_indicators_at_any_prefix() {
    for fixture in [
        include_str!("../../../demo/project-en.ndjson"),
        include_str!("../../../demo/project-zh.ndjson"),
        include_str!("../../../demo/method.ndjson"),
    ] {
        let mut tasks = BTreeMap::<String, Vec<Value>>::new();
        for (order, line) in fixture.lines().enumerate() {
            let mut e: Value = serde_json::from_str(line).unwrap();
            e["seq"] = (e["base_version"].as_u64().unwrap() + 1).into();
            e["_order"] = order.into();
            e["received_at"] = json!("2026-01-01T00:00:00.000Z");
            tasks
                .entry(field(&e, "task_id").to_owned())
                .or_default()
                .push(e);
            for (id, events) in &tasks {
                let targets = Targets::new(events.clone(), false);
                let sources = tasks
                    .iter()
                    .filter(|(other, _)| *other != id)
                    .map(|(_, v)| v.clone())
                    .collect();
                assert!(targets.evaluate(sources).is_empty(), "{id} at {order}");
            }
        }
        if let Some(events) = tasks.get("docs-move") {
            let targets = Targets::new(events.clone(), false);
            assert_eq!(
                targets
                    .acceptances()
                    .iter()
                    .map(|e| &e["seq"])
                    .collect::<Vec<_>>(),
                [7, 8, 10, 12]
            );
            assert_eq!(targets.task[5].files(&targets.task).len(), 3);
        }
    }
}

#[test]
fn focused_file_limit_is_inclusive_and_broad_lists_do_not_erase_explicit_links() {
    let files: Vec<_> = (1..=6).map(|n| format!("src/adapter{n}.rs")).collect();
    let mut d = choice();
    let mut issue = row(3, "problem", json!({"files":files}));
    d["files"] = json!(files);
    assert!(reviews(&[d.clone(), issue.clone()]).is_empty());
    issue["parent_id"] = json!("e2");
    assert_eq!(
        reviews(&[d.clone(), issue.clone()])[0]["reason"],
        "later_problem"
    );
    issue.as_object_mut().unwrap().shift_remove("parent_id");
    issue["files"] = json!(&files[..5]);
    assert!(reviews(&[d.clone(), issue.clone()]).is_empty());
    d["files"] = json!(&files[..5]);
    assert_eq!(reviews(&[d, issue])[0]["reason"], "later_problem");
}

#[test]
fn repeated_bulk_file_lists_do_not_turn_micro_decisions_into_warnings() {
    let files: Vec<_> = (0..20).map(|i| format!("reports/{i}/artifact")).collect();
    let mut rows = vec![];
    let mut push = |kind: &str, fields: Value| {
        let mut event = row(rows.len() + 1, kind, fields);
        event["files"] = json!(files);
        rows.push(event);
    };
    push("start", json!({}));
    push("decision", json!({"outcome":"adopted"}));
    push("decision", json!({}));
    push("progress", json!({"parent_id":"e3","subagent":"review"}));
    push("decision", json!({}));
    for n in [6, 8] {
        push("problem", json!({"parent_id":"e5"}));
        push(
            "resolve",
            json!({"ref":format!("e{n}"),"parent_id":format!("e{n}")}),
        );
    }
    push("problem", json!({}));
    for _ in 1..=6 {
        push("method", json!({"parent_id":"e10"}));
    }
    for _ in 1..=120 {
        push("progress", json!({}));
        push("decision", json!({}));
    }
    push("ask", json!({}));
    push("progress", json!({"parent_id":"e3","outcome":"adopted"}));
    assert_eq!(rows.len(), 258);
    for n in 1..=rows.len() {
        assert!(reviews(&rows[..n]).is_empty(), "prefix {n}");
    }
}
