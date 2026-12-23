use super::{
    Query,
    extraction::{Candidates, Task},
    rank::Signals,
};
use serde_json::{Value, json};

fn task(id: &str, project: &str, rows: Vec<Value>) -> Task {
    let mut events = vec![json!({"type":"start","project":project,"text":"Plan rollout"})];
    events.extend(rows);
    for (i, event) in events.iter_mut().enumerate() {
        event["task_id"] = id.into();
        event["event_id"] = format!("e{}", i + 1).into();
        event["seq"] = (i + 1).into();
        event["received_at"] = "2026-01-01T00:00:00.000Z".into();
        event["_order"] = i.into();
    }
    Task {
        events,
        gap: false,
        last_withheld: 0,
        file_signals: false,
    }
}

fn query(kind: &str) -> Query {
    Query::parse(&json!({"query":"retry queue","kind":kind,"limit":5})).unwrap()
}

fn search(tasks: Vec<Task>, kind: &str) -> Vec<Value> {
    let query = query(kind);
    Candidates::new(tasks, &query).evaluate(vec![], &query)
}

#[test]
fn projection_skips_project_names_and_terminal_controls_without_losing_safe_items() {
    let mut rows = vec![json!({"type":"decision","text":"Retry queue in Apollonian mode"})];
    for suffix in [
        "Apollo",
        "APOLLO",
        "检查Apollo延迟",
        "a\nb",
        "\x1b[31m",
        "\u{202e}",
        "Src/auth",
    ] {
        rows.push(json!({"type":"decision","text":format!("Retry queue {suffix}")}));
    }
    let items = search(vec![task("one", "apollo", rows)], "all");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["conclusion"], "Retry queue in Apollonian mode");
    let response = super::response(&json!(uuid::Uuid::new_v4().to_string()), 2, items);
    assert!(super::valid_recall_response(
        &response,
        &json!({"query":"retry queue"})
    ));
}

#[test]
fn two_standalone_graphs_do_not_share_review_evidence() {
    use crate::decision_reviews::Targets;
    let mut a = task(
        "first",
        "",
        vec![json!({"type":"decision","text":"Bound retry queue","files":["src/read.rs"]})],
    );
    let mut b = task(
        "other",
        "",
        vec![json!({"type":"problem","text":"Slower reads","files":["src/read.rs"]})],
    );
    for t in [&mut a, &mut b] {
        t.events[0].as_object_mut().unwrap().shift_remove("project");
    }
    b.events[1]["_order"] = 10.into();
    let target = Targets::new(a.events, false);
    let other = Targets::new(b.events, false);
    assert!(target.unflagged(1, std::iter::once(&other)));
}

#[test]
fn query_validates_utf16_bounds_and_rejects_ambiguous_or_sensitive_input() {
    let defaults = Query::parse(&json!({"query":"🙂".repeat(128)})).unwrap();
    assert_eq!(defaults.limit, 3);
    assert_eq!(defaults.kind, "all");
    assert!(!defaults.signals.viable());
    assert!(super::decode(br#"{"query":"one","qu\u0065ry":"two"}"#).is_none());
    for body in [
        json!({"query":"🙂".repeat(129)}),
        json!({"query":"   "}),
        json!({"query":"retry\u{202e} queue"}),
        json!({"query":"retry queue","kind":null}),
        json!({"query":"retry queue","limit":2.5}),
        json!({"query":"retry queue","limit":6}),
        json!({"query":"retry queue","files":["../private"]}),
        json!({"query":"retry queue","files":["a","b","c","d","e"]}),
        json!({"query":"retry queue","caller_project":" "}),
        json!({"query":"retry queue","project":"other"}),
    ] {
        assert_eq!(Query::parse(&body).err().unwrap().code, "INVALID_QUERY");
    }
    for body in [
        json!({"query":"token=private"}),
        json!({"query":"retry queue","files":["admin.token"]}),
    ] {
        let error = Query::parse(&body).err().unwrap();
        assert_eq!(error.code, "SECRET_DETECTED");
        assert!(!error.message.contains("private"));
    }
}

fn resolved(kind: &str) -> Task {
    task(
        "original",
        "Internal",
        vec![
            json!({"type":"problem", "text":"Retry queue stalled"}),
            json!({"type":kind, "text":"Bound retry queue depth","parent_id":"e2","files":["lib/retry.rs"]}),
            json!({"type":"resolve", "text":"Reduced latency","evidence":"p95 < 300 ms","ref":"e2","parent_id":"e3"}),
        ],
    )
}

#[test]
fn prefer_complete_evidenced_resolution_with_only_the_winning_approach() {
    for kind in ["method", "decision"] {
        assert_eq!(
            search(vec![resolved(kind)], "all"),
            [json!({
                "kind":"resolution","problem":"Retry queue stalled",
                "approach":{"kind":kind,"text":"Bound retry queue depth"},
                "resolution":"Reduced latency","evidence":"p95 < 300 ms"
            })]
        );
    }
    assert_eq!(
        search(vec![resolved("decision")], "decision"),
        [json!({
            "kind":"decision","conclusion":"Bound retry queue depth",
            "acceptance":"confirmed","review":"no_flag_in_window"
        })]
    );
    let mut direct = resolved("method");
    direct.events[3]
        .as_object_mut()
        .unwrap()
        .shift_remove("parent_id");
    let items = search(vec![direct], "resolution");
    assert_eq!(items.len(), 1);
    assert!(items[0].get("approach").is_none());
}

#[test]
fn a_method_depends_on_the_decision_it_implements() {
    let source = || {
        task(
            "original",
            "Internal",
            vec![
                json!({"type":"problem","text":"Retry queue stalled"}),
                json!({"type":"decision","text":"Bound retry queue depth","parent_id":"e2","files":["lib/retry.rs"]}),
                json!({"type":"method","text":"Batch reads","parent_id":"e3"}),
                json!({"type":"resolve","text":"Reduced latency","evidence":"Latency stable","ref":"e2","parent_id":"e4"}),
            ],
        )
    };
    let both = search(vec![source()], "all");
    assert_eq!(both.len(), 2);
    assert!(both.iter().any(|unit| unit["approach"]["kind"] == "method"));
    assert!(both.iter().any(|unit| unit["kind"] == "decision"));
    let request = query("resolution");
    let candidates = || Candidates::new(vec![source()], &request);
    let mut sibling = task(
        "other",
        "Internal",
        vec![json!({"type":"problem","text":"Recurred","files":["lib/retry.rs"]})],
    );
    sibling.events[1]["_order"] = 8.into();
    assert!(candidates().evaluate(vec![sibling], &request).is_empty());
    let mut truncated = candidates();
    truncated.truncated("Internal");
    assert!(truncated.evaluate(vec![], &request).is_empty());
    let mut unverified = source();
    unverified.gap = true;
    assert!(search(vec![unverified], "resolution").is_empty());
}

#[test]
fn resolutions_require_every_decision_between_problem_and_closure() {
    let source = || {
        task(
            "original",
            "Internal",
            vec![
                json!({"type":"problem","text":"Retry queue stalled"}),
                json!({"type":"decision","text":"Isolate queue workers","outcome":"adopted",
                    "parent_id":"e2","files":["lib/workers.rs"]}),
                json!({"type":"decision","text":"Bound retry queue depth","parent_id":"e3","files":["lib/retry.rs"]}),
                json!({"type":"resolve","text":"Reduced latency","evidence":"Latency stable","ref":"e2","parent_id":"e4"}),
            ],
        )
    };
    let mut unconfirmed = source();
    unconfirmed.events[2]
        .as_object_mut()
        .unwrap()
        .shift_remove("outcome");
    assert!(search(vec![unconfirmed], "resolution").is_empty());

    for (project, count) in [("Internal", 0), ("Elsewhere", 1)] {
        let mut sibling = task(
            "other",
            project,
            vec![json!({"type":"problem","text":"Worker pool failed","files":["lib/workers.rs"]})],
        );
        sibling.events[1]["_order"] = 9.into();
        let units = search(vec![source(), sibling], "resolution");
        assert_eq!(units.len(), count);
        if let Some(item) = units.first() {
            assert_eq!(item["approach"]["text"], "Bound retry queue depth");
        }
    }
    // The older choice is reviewed but is not part of the projection.
    let mut both = source();
    both.events[2]["text"] = "Isolate retry queue workers".into();
    let items = search(vec![both], "all");
    assert_eq!(items.len(), 2);
    assert!(
        items
            .iter()
            .any(|u| u["conclusion"] == "Isolate retry queue workers")
    );
    assert!(items.iter().any(|u| u["kind"] == "resolution"));
}

#[test]
fn dropped_hidden_incomplete_and_unsafe_routes_are_never_projected() {
    for (i, key, value) in [
        (1, "outcome", "dropped"),
        (2, "outcome", "dropped"),
        (3, "outcome", "dropped"),
        (2, "parent_id", "unknown"),
        (3, "parent_id", "unknown"),
        (3, "ref", "e1"),
        (3, "evidence", " "),
        (3, "evidence", "Results in logs/trace.txt"),
        (2, "text", "Use the Internal module"),
        (3, "text", "Updated .env"),
    ] {
        let mut source = resolved("method");
        source.events[i][key] = value.into();
        assert!(search(vec![source], "all").is_empty(), "{key} {value}");
    }
    let mut missing = resolved("decision");
    missing.events.remove(1);
    assert!(search(vec![missing], "all").is_empty());
}

#[test]
fn placement_does_not_select_an_unrelated_or_filtered_method() {
    let mut unrelated = resolved("method");
    unrelated.events[2]
        .as_object_mut()
        .unwrap()
        .shift_remove("parent_id");
    assert!(search(vec![unrelated], "resolution").is_empty());
    let mut filtered = resolved("method");
    filtered.events.remove(2);
    assert!(search(vec![filtered], "resolution").is_empty());
    let wrong = task(
        "mixed",
        "Internal",
        vec![
            json!({"type":"problem","text":"Retry queue stalled"}),
            json!({"type":"problem","text":"Page loading slowly"}),
            json!({"type":"method","text":"Batch reads","parent_id":"e3"}),
            json!({"type":"resolve","text":"Recovered","ref":"e2","parent_id":"e4","evidence":"Stable latency"}),
        ],
    );
    assert!(search(vec![wrong], "resolution").is_empty());
}

#[test]
fn resolution_links_are_bounded_to_eight_hops() {
    for n in [8, 9] {
        let mut rows = vec![json!({"type":"problem","text":"Retry queue delays"})];
        for i in 2..=n {
            rows.push(json!({"type":"method","text":"Split batch","parent_id":format!("e{i}")}));
        }
        rows.push(
            json!({"type":"resolve","text":"Low latency","evidence":"Checks passed",
            "parent_id":format!("e{}",n+1),"ref":"e2"}),
        );
        let results = search(vec![task("limit", "Internal", rows)], "all");
        assert_eq!(results.len(), usize::from(n == 8));
    }
}

#[test]
fn acceptance_requires_complete_provenance_within_the_review_window() {
    let decision = json!({"type":"decision","text":"Constrain the retry queue"});
    for (change, basis) in [
        (json!({}), Some("implicit_trunk")),
        (json!({"outcome":"adopted"}), Some("adopted")),
        (json!({"subagent":"branch"}), None),
        (json!({"outcome":"adopted","parent_id":"outside"}), None),
        (json!({"outcome":"dropped"}), None),
    ] {
        let mut event = decision.clone();
        event
            .as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        let items = search(vec![task("one", "Internal", vec![event])], "all");
        assert_eq!(items.first().and_then(|i| i["acceptance"].as_str()), basis);
    }
    let mut source = resolved("decision");
    source.gap = true;
    assert!(search(vec![source], "all").is_empty());
    let query = query("all");
    let mut candidates = Candidates::new(vec![resolved("decision")], &query);
    candidates.truncated("Internal");
    assert!(candidates.evaluate(vec![], &query).is_empty());
}

#[test]
fn ending_a_task_cannot_rescue_an_abandoned_or_unverifiable_decision() {
    let original = json!({"type":"decision","text":"Throttle retry queue"});
    let finish = json!({"type":"finish","text":"Delivery verified","result":"done"});
    let accepted = task("done", "Internal", vec![original.clone(), finish.clone()]);
    assert_eq!(search(vec![accepted], "decision").len(), 1);
    let abandoned = task(
        "done",
        "Internal",
        vec![
            original,
            json!({"type":"progress","parent_id":"e2","outcome":"dropped"}),
            finish,
        ],
    );
    assert!(search(vec![abandoned], "decision").is_empty());
    let missing = task(
        "masked",
        "Internal",
        vec![
            json!({"type":"decision","text":"Throttle retry queue","subagent":"worker"}),
            json!({"type":"resolve","ref":"outside","parent_id":"e2","evidence":"Latency stable"}),
        ],
    );
    assert!(search(vec![missing], "decision").is_empty());
}

#[test]
fn incomplete_siblings_require_proof_they_predate_acceptance() {
    use crate::decision_reviews::Targets;
    let mut source = resolved("decision");
    let mut sibling = task(
        "other",
        "Internal",
        vec![json!({"type":"problem","text":"Unrelated","parent_id":"missing"})],
    );
    // A proven earlier receipt is harmless. With the same timestamp and
    // no commit order after restart, its timing cannot be established.
    let earlier = Targets::new(sibling.events.clone(), false);
    assert!(Targets::new(source.events.clone(), false).unflagged(2, std::iter::once(&earlier)));
    source.events[3]
        .as_object_mut()
        .unwrap()
        .shift_remove("_order");
    sibling.events[1]
        .as_object_mut()
        .unwrap()
        .shift_remove("_order");
    let baseline = Targets::new(source.events, false);
    let without_start = sibling.events[1..].to_vec();
    for (events, withheld) in [(sibling.events, 0), (without_start, 1), (vec![], 1)] {
        let other = Targets::screened(events, false, withheld);
        assert!(!baseline.unflagged(2, std::iter::once(&other)));
    }
}

#[test]
fn withheld_sibling_receipts_only_block_decisions_from_their_own_project() {
    let request = query("all");
    for (project, expected) in [("Internal", 0), ("Elsewhere", 1)] {
        let mut sibling = task("sibling", project, vec![]);
        sibling.last_withheld = 2;
        let candidates = Candidates::new(vec![resolved("decision")], &request);
        assert_eq!(candidates.evaluate(vec![sibling], &request).len(), expected);
    }
}

#[test]
fn later_evidence_only_suppresses_decisions_from_the_same_project() {
    let problem = json!({"type":"problem","text":"Delayed processing","files":["lib/retry.rs"]});
    let mut source = resolved("decision");
    let mut later = task("other", "Internal", vec![problem.clone()]);
    later.events[1]["_order"] = 8.into();
    let request = query("all");
    let candidates = Candidates::new(vec![resolved("decision")], &request);
    assert!(candidates.needs(&later.events[0]));
    assert!(candidates.evaluate(vec![later], &request).is_empty());

    for (project, order, expected) in [("Internal", 8, 0), ("Elsewhere", 8, 1), ("Internal", 1, 1)]
    {
        let mut sibling = task("other", project, vec![problem.clone()]);
        sibling.events[1]["_order"] = order.into();
        assert_eq!(
            search(vec![resolved("decision"), sibling], "all").len(),
            expected
        );
    }
    // Equal timestamps without both commit positions cannot establish a
    // later sibling receipt. A distinct later timestamp needs no positions.
    for (at, expected) in [
        ("2026-01-01T00:00:00.000Z", 1),
        ("2026-01-01T00:00:00.001Z", 0),
    ] {
        let mut sibling = task("other", "Internal", vec![problem.clone()]);
        sibling.events[1]
            .as_object_mut()
            .unwrap()
            .shift_remove("_order");
        sibling.events[1]["received_at"] = at.into();
        assert_eq!(
            search(vec![resolved("decision"), sibling], "all").len(),
            expected
        );
    }
    source.events.push(
        json!({"type":"problem","task_id":"original","seq":5,"event_id":"later",
        "text":"Recurred","parent_id":"e3"}),
    );
    assert!(search(vec![source], "all").is_empty());
}

#[test]
fn bilingual_signals_require_text_before_authorized_file_bonuses() {
    for (text, viable) in [
        ("测试修复 and the", false),
        ("retry retry", false),
        ("缓存穿", false),
        ("retryQueue", true),
        ("缓存穿透", true),
    ] {
        assert_eq!(Signals::new(text, &[]).viable(), viable);
    }
    let event = json!({"files":[r"src\retry.rs","lib/read.rs"]});
    for (files, bonus) in [
        (vec![], 0),
        (vec!["src/other.rs"], 0),
        (vec!["else/retry.ts"], 3),
        (vec!["lib/read.rs"], 6),
        (vec!["src/./retry.rs", "src/retry.rs"], 6),
        (vec!["src/retry.rs", "lib/read.rs"], 8),
    ] {
        let signals = Signals::new(
            "retry queue",
            &files.into_iter().map(String::from).collect::<Vec<_>>(),
        );
        assert_eq!(signals.score(&["retry"], &[&event], true), None);
        assert_eq!(signals.score(&["retry queue"], &[&event], false), Some(8));
        assert_eq!(
            signals.score(&["retry queue"], &[&event], true),
            Some(8 + bonus)
        );
        assert_eq!(
            signals.score(&["issue", "retry queue"], &[&event], true),
            Some(7 + bonus)
        );
    }
}

#[test]
fn projected_text_alone_matches_with_normalized_dedup_and_diversity_caps() {
    let choices = |id: &str, project: &str| {
        task(
            id,
            project,
            (0..5)
                .map(|n| json!({"type":"decision","text":format!("Retry queue {id} {n}")}))
                .collect(),
        )
    };
    let mut single = choices("alpha", "Internal");
    single.events[1]["text"] = "RETRY   queue alpha 4".into();
    single.events[2]["text"] = "Database".into();
    single.events[2]["detail"] = "Retry queue".into();
    single.events.drain(3..5);
    assert_eq!(search(vec![single], "all").len(), 1);
    assert_eq!(search(vec![choices("alpha", "Internal")], "all").len(), 2);
    assert_eq!(
        search(
            vec![choices("alpha", "Internal"), choices("beta", "Internal")],
            "all"
        )
        .len(),
        3
    );
    let items = search(
        vec![
            choices("alpha", "Internal"),
            choices("beta", "Internal"),
            choices("gamma", "Outside"),
            choices("delta", "Outside"),
        ],
        "all",
    );
    assert_eq!(items.len(), 5);
}
