//! A size threshold prompts a review. Completion and authorization still
//! require a decision by the main agent.
use crate::{client::Client, protocol::MAX_SAFE, security::auth};
use serde_json::{Value, json};
use std::time::Duration;

const EVENT_THRESHOLD: u64 = 50;
const STAGE_THRESHOLD: u64 = 24;

pub(crate) fn database_id(health: &Value) -> Option<&str> {
    health["database_id"]
        .as_str()
        .filter(|id| auth::hex(id, 32))
}

// Both projections carry the stage_count maintained by Snapshot::tally.
// The index uses an open problem count and the detail uses a vector.
pub(crate) fn task_scale(task: &Value, health: &Value) -> Option<Value> {
    let events = task["version"].as_u64()?;
    let stages = task["stage_count"].as_u64()?;
    if events < EVENT_THRESHOLD && stages < STAGE_THRESHOLD {
        return None;
    }
    let status = task["status"].as_str()?;
    let open = match &task["open_problems"] {
        Value::Array(items) => !items.is_empty(),
        count => count.as_u64()? > 0,
    };
    let mut blocked_by = Vec::new();
    if !matches!(status, "running" | "waiting") {
        blocked_by.push("task_ended");
    }
    if status == "waiting" || !task["pending_ask"].is_null() {
        blocked_by.push("waiting_for_answer");
    }
    if open {
        blocked_by.push("open_problems");
    }
    if task["project"].is_null() {
        blocked_by.push("project_missing");
    }
    Some(json!({
        "event_count":events, "stage_count":stages, "threshold_reached":true,
        "rollover_ready":blocked_by.is_empty(), "blocked_by":blocked_by,
        "database_id":database_id(health)?
    }))
}

pub(crate) fn annotate(out: &mut Value, health: &Value, task: &Value) {
    if let Some(id) = database_id(health) {
        out["database_id"] = id.into();
    }
    if let Some(scale) = task_scale(task, health) {
        out["task_scale"] = scale;
    }
}

// A confirmed receipt stays confirmed even if the optional snapshot read
// fails. No task can have more stages than events.
pub(crate) async fn reported(client: &Client, health: &Value, receipt: &Value) -> Option<Value> {
    let version = receipt["version"].as_u64()?;
    if version < EVENT_THRESHOLD.min(STAGE_THRESHOLD) {
        return None;
    }
    database_id(health)?;
    let reader = Client::new(client.endpoint.clone(), false)
        .for_instance(health["instance"].as_str()?)
        .with_response_limit(16 * 1024 * 1024);
    let snapshot = tokio::time::timeout(
        Duration::from_millis(500),
        reader.get(receipt["task_id"].as_str()?, Some(MAX_SAFE)),
    )
    .await
    .ok()?
    .ok()?;
    if snapshot["version"] != version {
        return None;
    }
    task_scale(&snapshot, health)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blockers_follow_a_fixed_order_for_both_projections() {
        let health = json!({"database_id":"a".repeat(32)});
        let mut task = json!({"version":50, "stage_count":1, "status":"waiting",
            "pending_ask":{"event_id":"ask"}, "open_problems":[{}]});
        let scale = task_scale(&task, &health).unwrap();
        assert_eq!(
            scale["blocked_by"],
            json!(["waiting_for_answer", "open_problems", "project_missing"])
        );
        assert_eq!(scale["rollover_ready"], false);
        task["pending_ask"] = Value::Null;
        task["open_problems"] = 1.into();
        assert_eq!(task_scale(&task, &health).unwrap(), scale);
        task["status"] = "cancelled".into();
        assert_eq!(
            task_scale(&task, &health).unwrap()["blocked_by"],
            json!(["task_ended", "open_problems", "project_missing"])
        );
        assert!(task_scale(&task, &json!({"database_id":"unsafe"})).is_none());
    }
}
