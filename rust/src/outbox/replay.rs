use super::*;
use crate::client::DeliveryOutcome;

pub(super) enum ResultState {
    Confirmed,
    Pending(&'static str),
    Blocked(Block),
    Expired,
}
use ResultState::*;

pub(super) fn remaining(entry: &Entry, time: i64) -> Result<std::time::Duration, ResultState> {
    if entry.expired(time) {
        return Err(Expired);
    }
    if time < entry.created_ms {
        return Err(Pending("CLOCK_SKEW"));
    }
    Ok(std::time::Duration::from_millis(
        (TTL - (time - entry.created_ms)) as u64,
    ))
}

fn history(task: &Value) -> &[Value] {
    task["events"].as_array().expect("validated task")
}
fn existing(entry: &Entry, task: &Value) -> Option<ResultState> {
    let mut old = history(task)
        .iter()
        .find(|e| e["event_id"] == entry.event["event_id"])?
        .clone();
    let map = old.as_object_mut()?;
    map.shift_remove("seq");
    map.shift_remove("received_at");
    let same = parse_event(&old).is_ok_and(|original| {
        if entry.verification() {
            hash(original.to_string().as_bytes()) == entry.anchor
        } else {
            original == entry.event
        }
    });
    Some(if same {
        Confirmed
    } else {
        Blocked(Block::EventIdConflict)
    })
}

fn invalid(e: &Value, task: &Value) -> Option<Block> {
    if !matches!(task["status"].as_str(), Some("running" | "waiting")) {
        return Some(Block::TaskEnded);
    }
    if let Some(id) = e.get("parent_id")
        && !history(task).iter().any(|p| p["event_id"] == *id)
    {
        return Some(Block::InvalidParentId);
    }
    if let Some(id) = e.get("ref")
        && !task["open_problems"]
            .as_array()?
            .iter()
            .any(|p| p["event_id"] == *id)
    {
        return Some(Block::InvalidRef);
    }
    None
}

fn independent(entry: &Entry, task: &Value) -> bool {
    let e = &entry.event;
    let base = e["base_version"].as_u64().unwrap();
    let events = history(task);
    entry.automatic
        && anchor(task) == entry.anchor
        && base > 0
        && base < events.len() as u64
        && task["version"] == events.len() as u64
        && events
            .iter()
            .enumerate()
            .skip(base as usize)
            .all(|(i, peer)| {
                peer["seq"] == i + 1
                    && peer["base_version"] == i
                    && peer["subagent"].is_string()
                    && peer["subagent"] != e["subagent"]
                    && peer["event_id"] != e["parent_id"]
                    && peer["event_id"] != e["ref"]
            })
}

fn failure(error: &AppError) -> ResultState {
    match error.code.as_str() {
        "WAITING_FOR_ANSWER" => Pending("WAITING_FOR_ANSWER"),
        "TASK_NOT_FOUND" => Blocked(Block::TaskNotFound),
        "TASK_ENDED" => Blocked(Block::TaskEnded),
        "EVENT_ID_CONFLICT" => Blocked(Block::EventIdConflict),
        "VERSION_CONFLICT" => Blocked(Block::VersionConflict),
        "INVALID_PARENT_ID" => Blocked(Block::InvalidParentId),
        "INVALID_REF" => Blocked(Block::InvalidRef),
        "PRIVACY_BLOCKED" | "SECRET_DETECTED" => Blocked(Block::PrivacyBlocked),
        _ if matches!(error.status, 401 | 403) => Blocked(Block::Unauthorized),
        _ if DeliveryOutcome::failure(error) != DeliveryOutcome::Rejected => {
            Pending("TRANSPORT_UNAVAILABLE")
        }
        _ => Blocked(Block::Rejected),
    }
}

pub(super) async fn recover(
    queue: &mut Queue,
    i: usize,
    client: &Client,
    root: &Path,
    health: &Value,
) -> Result<ResultState> {
    let mut entry = queue.records[i].entry.clone();
    let ep = &client.endpoint;
    if health["database_id"] != entry.database[..32] || database_id(&ep.data_dir)? != entry.database
    {
        return Ok(Blocked(Block::DestinationChanged));
    }
    // A pass after the first is reachable only through an authenticated
    // 409. Read again, including concurrent changes since the last POST.
    for attempt in 0..=2 {
        if let Err(state) = remaining(&entry, now()) {
            return Ok(state);
        }
        let e = &entry.event;
        let task = match client.get(e["task_id"].as_str().unwrap(), None).await {
            Ok(task) => task,
            Err(err) => return Ok(entry.blocked.map_or_else(|| failure(&err), Blocked)),
        };
        // Explicit flush may confirm a manual retry, including a missing
        // start. A blocked record can never reach a POST or a rebase.
        if let Some(reason) = entry.blocked {
            return Ok(if matches!(existing(&entry, &task), Some(Confirmed)) {
                Confirmed
            } else {
                Blocked(reason)
            });
        }
        if let Some(done) = existing(&entry, &task) {
            return Ok(done);
        }
        if entry.verification() {
            return Ok(Blocked(Block::EventIdConflict));
        }
        if let Some(reason) = invalid(e, &task) {
            return Ok(Blocked(reason));
        }
        if task["status"] == "waiting" && e.get("subagent").is_none() {
            return Ok(Pending("WAITING_FOR_ANSWER"));
        }
        if anchor(&task) != entry.anchor || task["version"].as_u64() < e["base_version"].as_u64() {
            return Ok(Blocked(Block::DestinationChanged));
        }
        if let Err(error) = screen(root, ep, health, e, task["project"].as_str()) {
            // Configuration races, IO failures and missing proof are
            // transient. Only a policy rejection may mark the entry.
            if error
                .downcast_ref::<AppError>()
                .is_some_and(|e| matches!(e.code.as_str(), "PRIVACY_BLOCKED" | "SECRET_DETECTED"))
            {
                return Ok(Blocked(Block::PrivacyBlocked));
            }
            return Err(error);
        }
        if attempt > 0 {
            if !independent(&entry, &task) {
                return Ok(Blocked(Block::VersionConflict));
            }
            entry.event["base_version"] = task["version"].clone();
            if parse_event(&entry.event).is_err() {
                return Ok(Blocked(Block::Rejected));
            }
            queue.replace(i, entry.clone())?;
        }
        // Bound the entire transport retry loop, including its backoff.
        let remaining = match remaining(&entry, now()) {
            Ok(duration) => duration,
            Err(state) => return Ok(state),
        };
        let Ok(response) = tokio::time::timeout(remaining, client.report(&entry.event)).await
        else {
            return Ok(Expired);
        };
        match response {
            Ok(_) => return Ok(Confirmed),
            Err(err)
                if attempt < 2
                    && entry.automatic
                    && err.status == 409
                    && err.code == "VERSION_CONFLICT" =>
            {
                continue;
            }
            Err(err) => return Ok(failure(&err)),
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rebase_requires_complete_independent_history_and_open_refs() {
        let mut task = json!({"status":"running","version":2,"events":[{"seq":1,"event_id":"issue"},{"seq":2,"base_version":1,"event_id":"x","subagent":"qa"}],"open_problems":[{"event_id":"issue"}]});
        let mut entry = Entry {
            v: 1,
            order: 1,
            created_ms: 1,
            port: 1,
            database: String::new(),
            workspace: String::new(),
            automatic: true,
            blocked: None,
            anchor: anchor(&task),
            event: json!({"base_version":1,"parent_id":"issue","ref":"issue"}),
        };
        assert!(independent(&entry, &task));
        assert_eq!(invalid(&entry.event, &task), None);
        entry.automatic = false;
        assert!(!independent(&entry, &task));
        entry.automatic = true;
        entry.event["subagent"] = "qa".into();
        assert!(!independent(&entry, &task));
        task["events"][1]["subagent"] = Value::Null;
        assert!(!independent(&entry, &task));
        task["open_problems"] = json!([]);
        assert_eq!(invalid(&entry.event, &task), Some(Block::InvalidRef));
        entry.event["parent_id"] = "unknown".into();
        assert_eq!(invalid(&entry.event, &task), Some(Block::InvalidParentId));
    }
}
