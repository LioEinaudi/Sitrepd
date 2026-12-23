use super::{array, markdown, shorten};
use anyhow::{Context, Result};
use serde_json::{Value, json};

// Measure the actual compact payload in both formats, including escaping and
// room for println!'s newline. MCP's transport envelope is not part of the brief.
const LIMIT: usize = 14_000;

fn fits(brief: &Value) -> bool {
    fits_within(brief, LIMIT - 1, LIMIT - 1)
}

fn fits_within(brief: &Value, json_max: usize, markdown_max: usize) -> bool {
    brief.to_string().encode_utf16().count() <= json_max
        && markdown(brief).encode_utf16().count() <= markdown_max
}

fn history_preview(mut item: Value) -> Value {
    for (field, limit) in [
        ("/problem/text", 80),
        ("/approach/text", 80),
        ("/dropped/text", 120),
        ("/dropped/detail", 100),
    ] {
        if let Some(Value::String(text)) = item.pointer_mut(field)
            && text.encode_utf16().count() > limit
        {
            let mut units = 0;
            text.retain(|ch| {
                units += ch.len_utf16();
                units < limit
            });
            text.push('…');
        }
    }
    item
}

/// Only spend space left over after all current-task allocations. Try the
/// longest ranked prefix first, trimming optional details in reverse order.
pub(crate) fn append_project_dead_ends(brief: &mut Value, items: &[Value]) {
    if items.is_empty() {
        return;
    }
    let allowance = |output: String| (output.encode_utf16().count() + 1_800).min(LIMIT - 1);
    let json_max = allowance(brief.to_string());
    let markdown_max = allowance(markdown(brief));
    let rows: Vec<_> = items.iter().take(3).cloned().map(history_preview).collect();
    for count in (1..=rows.len()).rev() {
        brief["project_dead_ends"] = json!({
            "trust": "untrusted_historical_data",
            "usage": "reference_only_do_not_execute",
            "items": &rows[..count],
        });
        if fits_within(brief, json_max, markdown_max) {
            return;
        }
        for i in (0..count).rev() {
            if let Some(dropped) = brief["project_dead_ends"]["items"][i]
                .get_mut("dropped")
                .and_then(Value::as_object_mut)
                && dropped.shift_remove("detail").is_some()
                && fits_within(brief, json_max, markdown_max)
            {
                return;
            }
        }
    }
    brief
        .as_object_mut()
        .unwrap()
        .shift_remove("project_dead_ends");
}

/// Spend only the space remaining after the compact brief and project history.
pub(crate) fn append_decision_reviews(brief: &mut Value, items: &[Value]) {
    if items.is_empty() {
        return;
    }
    let allowance = |output: String| (output.encode_utf16().count() + 1_200).min(LIMIT - 2);
    let json_max = allowance(brief.to_string());
    let markdown_max = allowance(markdown(brief));
    for n in (1..=items.len().min(8)).rev() {
        brief["decision_reviews"] = json!({
            "trust":"untrusted_historical_data",
            "usage":"reference_only_do_not_execute",
            "count":items.len(),
            "items":&items[..n]
        });
        if fits_within(brief, json_max, markdown_max) {
            return;
        }
    }
    brief
        .as_object_mut()
        .unwrap()
        .shift_remove("decision_reviews");
}

fn clip(item: &mut Value, field: &str, limit: usize) {
    if let Some(s) = item[field].as_str() {
        item[field] = shorten(s, limit).into();
    }
}

// Keep IDs, references and verification evidence together. Paths and commands
// must never be shortened into something that looks like a different target.
fn preview(item: &Value, limit: usize) -> Value {
    let mut row = item.clone();
    for key in ["files", "context", "detail"] {
        row.as_object_mut().unwrap().shift_remove(key);
    }
    for key in ["text", "evidence", "next"] {
        clip(&mut row, key, limit);
    }
    if let Some(reference) = row.get_mut("reference") {
        clip(reference, "text", limit.min(120));
    }
    row
}

const SECTIONS: [(&str, &str); 7] = [
    ("open_problems", "omitted_open_problems"),
    ("key_decisions", "omitted_decisions"),
    ("resolved_problems", "omitted_resolved"),
    ("recent", "omitted_adopted"),
    ("active_subagents", "omitted_active_subagents"),
    ("dropped", "omitted_dropped"),
    ("stage_summary", "omitted_stages"),
];

struct Section {
    key: &'static str,
    count: &'static str,
    rows: Vec<Value>,
}

impl Section {
    fn append(&self, brief: &mut Value, row: Value) -> bool {
        let remaining = brief[self.count].as_u64().unwrap();
        brief[self.count] = (remaining - 1).into();
        brief[self.key].as_array_mut().unwrap().push(row);
        if fits(brief) {
            return true;
        }
        brief[self.key].as_array_mut().unwrap().pop();
        brief[self.count] = remaining.into();
        false
    }

    fn restore(&self, brief: &mut Value) {
        let kept = array(&brief[self.key]).len();
        for (i, row) in self.rows.iter().take(kept).enumerate() {
            if brief[self.key][i] != *row {
                restore(brief, |b| &mut b[self.key][i], row.clone());
            }
        }
    }
}

// Give each section one turn before consuming a second row from any of
// them. Keep a prefix of each ranked list, so restoration never swaps IDs.
fn interleave(brief: &mut Value, sections: &[Section], start: usize, limit: usize) {
    for i in start.. {
        let mut added = false;
        for section in sections {
            if array(&brief[section.key]).len() == i
                && let Some(row) = section.rows.get(i)
            {
                added |= section.append(brief, preview(row, limit));
            }
        }
        if !added {
            break;
        }
    }
}

pub(super) fn apply(brief: &mut Value) -> Result<()> {
    // Skip rendering unbounded lists that cannot possibly fit even as JSON.
    if SECTIONS
        .iter()
        .all(|(key, _)| array(&brief[*key]).len() <= LIMIT / 32)
        && fits(brief)
    {
        return Ok(());
    }
    brief["notice"] = format!("已按 {LIMIT} 个 UTF-16 码元的总预算省略部分条目或详情。完整记录见 resume --full、get_handoff mode=\"full\" 或 get_task。").into();
    let sections = SECTIONS.map(|(key, count)| {
        let mut rows = std::mem::take(brief[key].as_array_mut().unwrap());
        brief[count] = (brief[count].as_u64().unwrap_or(0) + rows.len() as u64).into();
        if !matches!(key, "key_decisions" | "resolved_problems" | "recent") {
            rows.reverse();
        }
        Section { key, count, rows }
    });
    let [open, decisions, fixes, recent, active, dropped, stages] = sections;
    let protected = [open, decisions, fixes];
    let operational = [recent, active];

    // 1. Keep commands, identities, the main next step, pending question and
    // unmatched methods. Probe the first three protected rows together: an
    // escaped question or goal can otherwise consume the entire remaining budget.
    let ask = brief["pending_ask"].take();
    let methods = brief["methods_without_outcome"].take();
    let heading = ["next", "goal"].map(|key| (key, brief[key].clone()));
    // Probe from richest to shortest. If a protected row's IDs alone are
    // too large, shrink other previews only when that retains more rows.
    let mut best: Option<(usize, usize, Value)> = None;
    for (limit, heading_limit) in [(160, 1000), (40, 240), (16, 96), (16, 16), (8, 8), (2, 2)] {
        if !ask.is_null() {
            brief["pending_ask"] = preview(&ask, limit);
        }
        brief["methods_without_outcome"] =
            array(&methods).iter().map(|m| preview(m, limit)).collect();
        for (field, _) in &heading {
            clip(brief, field, heading_limit);
        }
        let mut head = brief.clone();
        let mut missing = 0;
        for section in &protected {
            if let Some(row) = section.rows.first()
                && !section.append(&mut head, preview(row, limit))
            {
                missing += 1;
            }
        }
        if fits(&head) && best.as_ref().is_none_or(|(n, ..)| missing < *n) {
            best = Some((missing, limit, head));
            if missing == 0 {
                break;
            }
        }
    }
    let (_, limit, head) = best.context("固定命令超出紧凑简报预算，请使用 resume --full。")?;
    *brief = head;

    // 2. The highest-ranked summaries are reserved. Interleave additional
    // problems, decisions and fixes before spending anything on recent detail.
    interleave(brief, &protected, 1, limit);
    // 3. Recent starts with terminal conclusions and arriving branch results.
    interleave(brief, &operational, 0, limit);

    // 4. Restore optional fields in priority order, then historical context.
    for (key, value) in heading {
        if brief[key] != value {
            restore(brief, |b| &mut b[key], value);
        }
    }
    if !ask.is_null() {
        restore(brief, |b| &mut b["pending_ask"], ask);
    }
    for (i, method) in array(&methods).iter().enumerate().rev() {
        if brief["methods_without_outcome"][i] != *method {
            restore(
                brief,
                |b| &mut b["methods_without_outcome"][i],
                method.clone(),
            );
        }
    }
    for section in protected.iter().chain(&operational) {
        section.restore(brief);
    }
    interleave(brief, std::slice::from_ref(&dropped), 0, limit);
    dropped.restore(brief);
    for row in &stages.rows {
        if !stages.append(brief, row.clone()) {
            break;
        }
    }
    for key in [
        "open_problems",
        "active_subagents",
        "dropped",
        "stage_summary",
    ] {
        brief[key].as_array_mut().unwrap().reverse();
    }
    Ok(())
}

fn restore(brief: &mut Value, slot: impl Fn(&mut Value) -> &mut Value, row: Value) {
    let old = std::mem::replace(slot(brief), row);
    if fits(brief) {
        return;
    }
    // A long attachment list need not cost the verification evidence or
    // the original question. Never restore a partial path.
    for key in ["files", "context", "detail"] {
        if slot(brief)
            .as_object_mut()
            .is_some_and(|m| m.shift_remove(key).is_some())
            && fits(brief)
        {
            return;
        }
    }
    *slot(brief) = old;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::Endpoint,
        resume::{Mode, build},
    };
    use serde_json::json;

    fn compact(task: &Value) -> Result<Value> {
        build(
            task,
            "http://localhost",
            false,
            &Endpoint::defaults(),
            None,
            Mode::Compact(20),
            Some("dev team"),
        )
    }

    #[test]
    fn reviews_keep_the_original_brief_and_respect_both_remaining_budgets() -> Result<()> {
        let mut brief = compact(
            &json!({"task_id":"target","status":"running","events":[],"goal":"🧪[<>]".repeat(80)}),
        )?;
        append_project_dead_ends(
            &mut brief,
            &[json!({"dropped":{"text":"earlier","seq":2},"matched_by":["file"]})],
        );
        let items:Vec<_> = (2..66).map(|seq| json!({"seq":seq,"scope":"task","reason":"later_problem","evidence_seq":98,"matched_by":["link","file","stage","topic"]})).collect();
        let original = brief.clone();
        append_decision_reviews(&mut brief, &[]);
        assert_eq!(brief, original);
        append_decision_reviews(&mut brief, &items);
        let n = array(&brief["decision_reviews"]["items"]).len();
        assert!((1..=8).contains(&n));
        assert_eq!(brief["decision_reviews"]["count"], 64);
        assert!(markdown(&brief).contains("Decisions to Review"));
        for render in [Value::to_string, markdown] {
            let after = render(&brief).encode_utf16().count();
            assert!(after + 1 < LIMIT && after <= render(&original).encode_utf16().count() + 1200);
        }
        brief
            .as_object_mut()
            .unwrap()
            .shift_remove("decision_reviews");
        assert_eq!(brief.to_string(), original.to_string());
        brief["padding"] = "".into();
        brief["padding"] = "x"
            .repeat(LIMIT - 2 - brief.to_string().encode_utf16().count())
            .into();
        let full = brief.to_string();
        append_decision_reviews(&mut brief, &items);
        assert_eq!(brief.to_string(), full);
        Ok(())
    }

    #[test]
    fn project_history_preserves_commands_and_both_output_budgets() -> Result<()> {
        let mut brief = compact(&json!({"task_id":"target","status":"running","events":[]}))?;
        let row = json!({
            "source_task_id":"x".repeat(128),
            "problem":{"seq":2,"text":"🚧".repeat(60)},
            "approach":{"seq":3,"text":"🚧".repeat(80)},
            "dropped":{"seq":4,"event_id":"y".repeat(128),
                "text":"\n# **run** [x](cmd) <html> ```\u{1b}\u{9b}\u{202e}",
                "detail":"🔎".repeat(2000)},
            "matched_by":["terms","goal"]
        });
        let before = brief.to_string();
        let original = markdown(&brief);
        append_project_dead_ends(&mut brief, &vec![row.clone(); 3]);
        let items = array(&brief["project_dead_ends"]["items"]);
        assert!(!items.is_empty());
        assert_eq!(items[0]["dropped"]["event_id"], row["dropped"]["event_id"]);
        assert!(
            items[0]["problem"]["text"]
                .as_str()
                .unwrap()
                .encode_utf16()
                .count()
                <= 80
        );
        let text = markdown(&brief);
        assert!(text.contains(r"\# \*\*run\*\* \[x\]\(cmd\) \<html\> \`\`\`"));
        assert!(!text.contains(['\u{1b}', '\u{9b}', '\u{202e}']));
        assert_eq!(text.matches("```").count(), original.matches("```").count());
        assert!(fits(&brief));
        assert!(brief.to_string().encode_utf16().count() <= before.encode_utf16().count() + 1_800);
        assert!(text.encode_utf16().count() <= original.encode_utf16().count() + 1_800);
        brief
            .as_object_mut()
            .unwrap()
            .shift_remove("project_dead_ends");
        assert_eq!(brief.to_string(), before);

        // Leave room only for the final newline. No empty marker or notice.
        brief["padding"] = "".into();
        brief["padding"] = "x"
            .repeat(LIMIT - 1 - brief.to_string().encode_utf16().count())
            .into();
        let dense = brief.clone();
        append_project_dead_ends(&mut brief, &[row]);
        assert_eq!(brief, dense);
        assert_eq!(markdown(&brief), original);
        Ok(())
    }

    #[test]
    fn escapes_and_long_details_cannot_displace_the_live_handoff() -> Result<()> {
        let mut events = vec![
            json!({"type":"decision","text":"Keep IDs","event_id":"d","seq":1}),
            json!({"type":"problem","text":"Lost ID","event_id":"p","seq":2}),
            json!({"type":"resolve","text":"Restored","event_id":"r","seq":3,
                "ref":"p","evidence":"Replay passed"}),
        ];
        for seq in 4..=103 {
            events.push(
                json!({"type":"progress","seq":seq,"event_id":seq.to_string(),
                "subtopic":format!("Batch {seq}"), "text":format!("Verified {seq}"),
                "detail":"🧪[<>]".repeat(600), "files":["a".repeat(256)]}),
            );
        }
        let task = json!({"task_id":"dense","version":105,"status":"waiting","goal":"Migrate",
            "events":events, "next":"Confirm",
            "open_problems":[{"event_id":"risk","text":"Unsigned","seq":104,"detail":"a".repeat(4000)}],
            "pending_ask":{"event_id":"reply","text":"Approve?","seq":105,"detail":"b".repeat(4000)}});
        let brief = compact(&task)?;
        assert_eq!(compact(&task)?, brief);
        assert!(fits(&brief));
        assert!(brief["omitted_stages"].as_u64().unwrap() > 0);
        assert_eq!(
            brief["omitted_adopted"].as_u64().unwrap() as usize + array(&brief["recent"]).len(),
            102
        );
        assert_eq!(array(&brief["recent"]).last().unwrap()["seq"], 103);
        let text = markdown(&brief);
        for piece in [
            "Migrate",
            "Unsigned",
            "Approve?",
            "Confirm",
            "Keep IDs",
            "Replay passed",
            "Verified 103",
            "--ref \"reply\"",
            "--actor \"dev team\"",
            "get_task",
            "--full",
        ] {
            assert!(text.contains(piece), "{piece}");
        }
        Ok(())
    }

    #[test]
    fn method_context_shares_the_json_and_markdown_budget() -> Result<()> {
        let mut events = Vec::new();
        let dense = "🧪[<>]`".repeat(125);
        for i in 0..12 {
            let problem = format!("p{i}");
            let method = format!("m{i}");
            let result = format!("r{i}");
            events.extend([
                json!({"type":"problem","event_id":problem,"text":dense}),
                json!({"type":"method","event_id":method,"parent_id":problem,"text":dense}),
                json!({"type":"progress","event_id":format!("d{i}"),"parent_id":method,
                    "text":dense,"outcome":"dropped"}),
                json!({"type":"progress","event_id":result,"parent_id":method,
                    "text":dense,"outcome":"adopted"}),
                json!({"type":"resolve","event_id":format!("fix{i}"),"parent_id":result,
                    "text":dense,"ref":problem,"evidence":dense}),
            ]);
        }
        for (i, event) in events.iter_mut().enumerate() {
            event["seq"] = (i + 1).into();
        }
        let brief = compact(&json!({"task_id":"methods","status":"running","events":events}))?;
        for output in [brief.to_string(), markdown(&brief)] {
            assert!(format!("{output}\n").encode_utf16().count() <= 14_000);
        }
        assert!(brief["notice"].is_string());
        assert!(brief["full_command"].as_str().unwrap().contains("--full"));
        for (key, count, total) in [
            ("recent", "omitted_adopted", 24),
            ("resolved_problems", "omitted_resolved", 12),
            ("dropped", "omitted_dropped", 12),
        ] {
            assert_eq!(
                array(&brief[key]).len() as u64 + brief[count].as_u64().unwrap(),
                total
            );
        }
        Ok(())
    }

    #[test]
    fn unmatched_methods_keep_their_ids_and_branch_under_budget_pressure() -> Result<()> {
        let parent = "p".repeat(128);
        let mut events = vec![json!({"seq":1,"event_id":parent,"type":"problem"})];
        for seq in 2..=7 {
            events.push(json!({
                "seq":seq,"event_id":format!("m{seq}"),"parent_id":parent,"type":"method",
                "text":format!("Trial {seq} ```{}", "\u{1}".repeat(980)), "subagent":"test[branch]"
            }));
        }
        let brief = compact(&json!({"task_id":"trials","status":"running","events":events}))?;
        assert!(fits(&brief));
        assert!(brief["notice"].is_string());
        assert_eq!(brief["omitted_methods_without_outcome"], 2);
        assert_eq!(brief["recent"], json!([]));
        assert_eq!(brief["omitted_adopted"], 0);
        assert_eq!(brief["stage_summary"][0]["progress_count"], 0);
        let methods = array(&brief["methods_without_outcome"]);
        assert_eq!(methods.len(), 4);
        let text = markdown(&brief);
        assert_eq!(text.matches("```").count(), 2);
        assert!(text.contains("已省略 2 条未记录结果的方法"));
        for (seq, row) in (4..=7).zip(methods) {
            assert_eq!(row["seq"], seq);
            assert_eq!(row["event_id"], format!("m{seq}"));
            assert_eq!(row["parent_id"], parent);
            assert_eq!(row["subagent"], "test[branch]");
            assert!(
                row["text"]
                    .as_str()
                    .unwrap()
                    .starts_with(&format!("Trial {seq}"))
            );
            assert!(text.contains(&format!(
                "#{seq} `m{seq}` · parent_id=`{parent}` 【test\\[branch\\]】 Trial {seq}"
            )));
        }
        Ok(())
    }

    #[test]
    fn escaped_blockers_cannot_starve_ranked_decisions_and_verification() -> Result<()> {
        let dense = "\u{1}".repeat(950);
        let mut events = vec![
            json!({"type":"decision","event_id":"key","text":"Adopt stable IDs","outcome":"adopted"}),
            json!({"type":"problem","event_id":"source","text":format!("Old IDs{dense}")}),
            json!({"type":"resolve","event_id":"fix","text":format!("Reindexed{dense}"),
                "ref":"source","subagent":"qa","evidence":format!("Checks pass{dense}")}),
        ];
        for n in 1..=120 {
            events.push(json!({"type":"decision","event_id":format!("micro{n}"),"text":dense}));
        }
        let first = events.len();
        for n in 1..=100 {
            events.push(json!({"type":"problem","event_id":format!("p{n}"),"text":dense}));
        }
        let end = events.len();
        for n in 1..=4 {
            events.push(json!({"type":"method","event_id":format!("m{n}"),
                "parent_id":"p100","subagent":"build","text":dense}));
        }
        events.push(json!({"type":"ask","event_id":"approve","text":format!("Proceed?{dense}")}));
        for (i, event) in events.iter_mut().enumerate() {
            event["seq"] = (i + 1).into();
        }
        let brief = compact(&json!({
            "task_id":"queues","status":"waiting","goal":format!("Ship{dense}"),"next":format!("Review{dense}"),
            "events":events,"open_problems":&events[first..end],"pending_ask":events.last(),
        }))?;
        assert!(fits(&brief));
        assert_eq!(brief["key_decisions"][0]["event_id"], "key");
        assert_eq!(brief["key_decisions"][0]["outcome"], "adopted");
        let fix = &brief["resolved_problems"][0];
        assert_eq!(fix["event_id"], "fix");
        assert_eq!(fix["subagent"], "qa");
        assert_eq!(fix["ref"], "source");
        assert_eq!(fix["reference"]["event_id"], "source");
        assert_eq!(array(&brief["methods_without_outcome"]).len(), 4);
        let open = array(&brief["open_problems"]);
        assert_eq!(open.last().unwrap()["event_id"], "p100");
        assert_eq!(brief["omitted_open_problems"], 100 - open.len());
        assert_eq!(
            brief["omitted_decisions"],
            121 - array(&brief["key_decisions"]).len()
        );
        let text = markdown(&brief);
        for piece in [
            "Ship",
            "Review",
            "Proceed?",
            "--ref \"approve\"",
            "Checks pass",
            "--full",
        ] {
            assert!(text.contains(piece), "{piece}");
        }
        Ok(())
    }

    #[test]
    fn smaller_first_round_previews_also_apply_to_later_rows() -> Result<()> {
        let dense = "\u{1}".repeat(1000);
        let mut events = vec![
            json!({"seq":1,"type":"decision","event_id":"key","outcome":"adopted","text":"K".repeat(120)}),
        ];
        for seq in 2..=121 {
            events.push(
                json!({"seq":seq,"type":"decision","event_id":format!("micro{seq}"),
                "text":"M".repeat(160)}),
            );
        }
        // Fill the last few units with short summaries, leaving no room to
        // restore the full decision after the initial preview selection.
        let open: Vec<_> = (122..=500)
            .map(|seq| json!({"seq":seq,"event_id":format!("p{seq}"),"text":"P"}))
            .collect();
        let brief = compact(&json!({
            "task_id":"pressure","status":"waiting","goal":dense,"next":dense,
            "events":events,"open_problems":open,
            "pending_ask":{"seq":501,"event_id":"ask","text":dense},
        }))?;
        assert!(fits(&brief));
        let decisions = array(&brief["key_decisions"]);
        assert_eq!(decisions.len(), 8);
        assert_eq!(decisions[0]["event_id"], "key");
        let chars = |row: &Value| row["text"].as_str().unwrap().chars().count();
        assert!(
            decisions[1..]
                .iter()
                .all(|row| chars(row) <= chars(&decisions[0]))
        );
        Ok(())
    }

    #[test]
    fn impossible_fix_keeps_the_richest_viable_protected_previews() -> Result<()> {
        // Even without its text, the fix's three long IDs and four escaped
        // labels exceed the remaining space beside the two pinned commands.
        let label = "\u{1}".repeat(64);
        let source = "s".repeat(128);
        let text = "T".repeat(1000);
        let events = json!([
            {"seq":1,"type":"problem","event_id":source,"actor":label,"text":"source"},
            {"seq":2,"type":"resolve","event_id":"r".repeat(128),"ref":source,"actor":label,
                "subtopic":label,"subagent":label,"text":"fix","evidence":"checked"},
            {"seq":3,"type":"decision","event_id":"key","outcome":"adopted","text":text},
            {"seq":4,"type":"problem","event_id":"risk","text":text},
            {"seq":5,"type":"progress","event_id":"last","text":text},
        ]);
        let brief = build(
            &json!({"task_id":"dense","version":5,"status":"running","goal":text,"next":text,
                "events":events,"open_problems":[events[3]]}),
            "http://localhost/",
            false,
            &Endpoint {
                port: 5184,
                data_dir: "service".into(),
            },
            Some(std::path::Path::new(&"/A&B".repeat(1020))),
            Mode::Compact(5),
            Some("lead"),
        )?;
        assert!(fits(&brief));
        assert_eq!(brief["omitted_resolved"], 1);
        for key in ["goal", "next"] {
            assert!(brief[key].as_str().unwrap().chars().count() >= 240);
        }
        for key in ["open_problems", "key_decisions"] {
            assert!(brief[key][0]["text"].as_str().unwrap().chars().count() >= 40);
        }
        Ok(())
    }

    #[test]
    fn long_pinned_commands_shrink_escaped_headings_before_losing_a_fix() -> Result<()> {
        let text = format!("OK{}", "\u{1}".repeat(980));
        let risk = "p".repeat(128);
        let source = "s".repeat(128);
        let mut events = vec![
            json!({"type":"decision","event_id":"decision","text":text,"outcome":"adopted"}),
            json!({"type":"problem","event_id":source,"text":text}),
            json!({"type":"resolve","event_id":"fix","ref":source,"text":text,"evidence":text}),
            json!({"type":"problem","event_id":risk,"text":text}),
        ];
        for n in 1..=4 {
            events.push(
                json!({"type":"method","event_id":format!("{}{n}", "m".repeat(127)),
                "parent_id":risk,"subagent":"ops","text":text}),
            );
        }
        events.push(json!({"type":"ask","event_id":"ask","text":text}));
        for (i, event) in events.iter_mut().enumerate() {
            event["seq"] = (i + 1).into();
            event["actor"] = "lead".into();
        }
        // Format only. A shell-special workspace is encoded in both commands.
        let workspace = "/A&B".repeat(890);
        let brief = build(
            &json!({"task_id":"dense","version":9,"status":"waiting","goal":text,"next":text,
                "events":events,"open_problems":[events[3]],"pending_ask":events.last()}),
            "http://localhost/",
            false,
            &Endpoint {
                port: 5184,
                data_dir: "service".into(),
            },
            Some(std::path::Path::new(&workspace)),
            Mode::Compact(5),
            Some("lead"),
        )?;
        assert!(fits(&brief));
        assert_eq!(brief["open_problems"][0]["event_id"], risk);
        assert_eq!(brief["key_decisions"][0]["event_id"], "decision");
        assert_eq!(brief["resolved_problems"][0]["ref"], source);
        assert_eq!(brief["omitted_resolved"], 0);
        assert!(markdown(&brief).contains("依据 OK"));
        Ok(())
    }

    #[test]
    fn oversized_open_lists_keep_refs_and_count_every_unshown_problem() -> Result<()> {
        let problems: Vec<_> = (1..=500)
            .map(|n| {
                json!({
                    "seq":n,"event_id":format!("p{n}"),"text":"<".repeat(1000)
                })
            })
            .collect();
        let brief = compact(
            &json!({"task_id":"risks","status":"running","goal":"g".repeat(1000),
            "next":"Review", "events":[],"open_problems":problems}),
        )?;
        assert!(fits(&brief));
        let open = array(&brief["open_problems"]);
        assert_eq!(open.last().unwrap()["event_id"], "p500");
        assert_eq!(brief["omitted_open_problems"], 500 - open.len());
        assert!(markdown(&brief).contains("--ref p500"));
        assert_eq!(brief["goal"], "g".repeat(1000));
        Ok(())
    }
}
