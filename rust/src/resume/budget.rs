use super::{array, markdown, shorten};
use anyhow::{Result, ensure};
use serde_json::Value;

// Measure the actual compact payload in both formats, including escaping and
// room for println!'s newline. MCP's transport envelope is not part of the brief.
const LIMIT: usize = 14_000;

fn fits(brief: &Value) -> bool {
    brief.to_string().encode_utf16().count() < LIMIT
        && markdown(brief).encode_utf16().count() < LIMIT
}

fn clip(item: &mut Value, field: &str, limit: usize) {
    if let Some(s) = item[field].as_str() {
        item[field] = shorten(s, limit).into();
    }
}

// Keep IDs, references and verification evidence together. Paths and commands
// must never be shortened into something that looks like a different target.
fn preview(item: &Value) -> Value {
    let mut row = item.clone();
    for key in ["files", "context"] {
        row.as_object_mut().unwrap().shift_remove(key);
    }
    clip(&mut row, "detail", 80);
    for key in ["text", "evidence", "next"] {
        clip(&mut row, key, 160);
    }
    if let Some(reference) = row.get_mut("reference") {
        clip(reference, "text", 120);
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
        if key != "recent" {
            rows.reverse();
        }
        (key, count, rows)
    });
    let ask = brief["pending_ask"].take();
    if !ask.is_null() {
        brief["pending_ask"] = preview(&ask);
    }
    // Reserve all four method identities before adding historical sections.
    // Only their text can shrink, never their branch, seq, ID or parent.
    let methods = brief["methods_without_outcome"].take();
    brief["methods_without_outcome"] = array(&methods).iter().map(preview).collect();
    if !fits(brief) {
        for method in brief["methods_without_outcome"].as_array_mut().unwrap() {
            clip(method, "text", 40);
        }
    }
    // Escaped control characters can expand a valid 1000-unit field sixfold.
    for field in ["next", "goal"] {
        if !fits(brief) {
            clip(brief, field, 240);
        }
    }
    ensure!(
        fits(brief),
        "固定命令超出紧凑简报预算，请使用 resume --full。"
    );

    // Reserve summaries for the live handoff first. Restore extra detail
    // in the same priority order, then spend any slack on historical context.
    let [open, decisions, fixes, recent, active, dropped, stages] = sections;
    let primary = [open, decisions, fixes, recent, active];
    for (key, count, rows) in &primary {
        append(brief, key, count, rows.iter().map(preview));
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
    for (key, _, rows) in primary {
        let kept = array(&brief[key]).len();
        for (i, row) in rows.into_iter().take(kept).enumerate() {
            if brief[key][i] != row {
                restore(brief, |b| &mut b[key][i], row);
            }
        }
    }
    let (key, count, rows) = dropped;
    append(brief, key, count, rows.iter().map(preview));
    for (i, row) in rows.into_iter().take(array(&brief[key]).len()).enumerate() {
        restore(brief, |b| &mut b[key][i], row);
    }
    let (key, count, rows) = stages;
    append(brief, key, count, rows.into_iter());
    for (key, _) in SECTIONS {
        if key != "recent" {
            brief[key].as_array_mut().unwrap().reverse();
        }
    }
    Ok(())
}

fn append(brief: &mut Value, key: &str, count: &str, rows: impl Iterator<Item = Value>) {
    for row in rows {
        let remaining = brief[count].as_u64().unwrap();
        brief[count] = (remaining - 1).into();
        brief[key].as_array_mut().unwrap().push(row);
        if !fits(brief) {
            brief[key].as_array_mut().unwrap().pop();
            brief[count] = remaining.into();
            break;
        }
    }
}

fn restore(brief: &mut Value, slot: impl Fn(&mut Value) -> &mut Value, row: Value) {
    let old = std::mem::replace(slot(brief), row);
    if !fits(brief) {
        *slot(brief) = old;
    }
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
