//! One serialized decision per workspace. Never infer a binding from the
//! daemon's list of tasks, even when it contains exactly one running task.
use crate::{
    args::Args,
    client::Client,
    commands, daemon, project,
    protocol::{AppError, parse_event, valid_id, valid_text},
    resume::{self, Mode},
    workspace::{self, Pointer},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use uuid::Uuid;

fn response(action: &str) -> Value {
    json!({"v":1,"action":action,"task_id":null,"status":null,"bound":false,
        "handoff":null,"commands":[],"diagnostic":null})
}

fn problem(action: &str, detail: &str, root: &Path) -> Value {
    let mut out = response(action);
    out["diagnostic"] = detail.into();
    out["commands"] = json!([format!(
        "sitrepd doctor --json{}",
        resume::workspace_option(root)
    )]);
    out
}

struct Request<'a> {
    intent: &'a str,
    request_id: Option<&'a str>,
    expect_task: Option<&'a str>,
    event: Value,
}

fn valid_intent(intent: &str) -> bool {
    matches!(
        intent,
        "auto" | "continue" | "new" | "follow-up" | "parallel"
    )
}

fn start_event(
    actor: &str,
    goal: &str,
    next: &str,
    project: Option<&str>,
    subtopic: Option<&str>,
) -> Result<Value, AppError> {
    let mut event = json!({"v":1,"type":"start","base_version":0,"event_id":"begin","task_id":"pending","actor":actor,"text":goal,"next":next});
    for (key, value) in [("project", project), ("subtopic", subtopic)] {
        if let Some(value) = value {
            event[key] = value.into();
        }
    }
    parse_event(&event)
}

impl<'a> Request<'a> {
    fn cli(options: &'a Args) -> Result<Self> {
        let intent = options.get("intent").unwrap_or("auto");
        ensure!(valid_intent(intent), "Invalid --intent");
        ensure!(
            !(options.has("open") && options.has("no-open")),
            "Conflicting dashboard options"
        );
        ensure!(
            options.get("request-id").is_none_or(valid_id),
            "Invalid --request-id"
        );
        ensure!(
            options.get("expect-task").is_none_or(valid_id),
            "Invalid --expect-task"
        );
        let (actor, goal, next) = if options.has("prompt") {
            ensure!(
                options.pos.is_empty() && !options.has("actor") && !options.has("next"),
                "Use --prompt alone for actor, goal and next step"
            );
            commands::prompt("start", None)?
        } else {
            ensure!(options.pos.len() == 1, "Supply one goal");
            (
                options.get("actor").context("Missing --actor")?.to_owned(),
                options.pos[0].clone(),
                options.get("next").context("Missing --next")?.to_owned(),
            )
        };
        Ok(Self {
            intent,
            request_id: options.get("request-id"),
            expect_task: options.get("expect-task"),
            event: start_event(
                &actor,
                &goal,
                &next,
                options.get("project"),
                options.get("subtopic"),
            )?,
        })
    }

    fn mcp(args: &'a Value) -> Result<Self, AppError> {
        let invalid = || AppError::new(400, "INVALID_EVENT", "Invalid begin_task arguments.");
        let fields = args.as_object().ok_or_else(invalid)?;
        for (key, value) in fields {
            let text = value.as_str().ok_or_else(invalid)?;
            let valid = match key.as_str() {
                // Field limits and nonblank checks are shared with CLI and v1.
                "goal" | "actor" | "next" | "project" | "subtopic" => true,
                "intent" => valid_intent(text),
                "request_id" | "expect_task" => valid_id(text),
                "workspace" => valid_text(text, 4096) && !text.contains('\0'),
                _ => false,
            };
            if !valid {
                return Err(invalid());
            }
        }
        let get = |key: &str| fields.get(key).and_then(Value::as_str);
        Ok(Self {
            intent: get("intent").unwrap_or("auto"),
            request_id: get("request_id"),
            expect_task: get("expect_task"),
            event: start_event(
                get("actor").ok_or_else(invalid)?,
                get("goal").ok_or_else(invalid)?,
                get("next").ok_or_else(invalid)?,
                get("project"),
                get("subtopic"),
            )?,
        })
    }
}

// Only these error actions carry an ID from a locally built start or a
// successful, identity-checked task read. Other IDs can be pointer input.
pub(crate) fn verified_error_id(out: &Value) -> Option<&str> {
    if out["action"] == "requires_terminal"
        || (out["action"] == "error" && out["code"] == "DELIVERY_UNCONFIRMED")
    {
        out["task_id"].as_str()
    } else {
        None
    }
}

fn task_id(root: &Path, request: Option<&str>) -> String {
    if let Some(key) = request {
        let mut hash = Sha256::new();
        #[cfg(windows)]
        hash.update(root.to_string_lossy().to_lowercase().as_bytes());
        #[cfg(not(windows))]
        hash.update(root.as_os_str().as_encoded_bytes());
        hash.update([0]);
        hash.update(key.as_bytes());
        format!("begin-{:x}", hash.finalize())
    } else {
        format!("begin-{}", Uuid::new_v4())
    }
}

fn intent_commands(client: &Client, root: &Path, id: &str, intents: &[&str]) -> Value {
    let flags = resume::location(&client.endpoint, Some(root), true);
    intents
        .iter()
        .map(|intent| {
            Value::String(format!(
                "sitrepd begin --intent {intent} --prompt --json{flags} --expect-task={id}"
            ))
        })
        .collect()
}

async fn handoff(
    action: &str,
    client: &Client,
    health: &Value,
    root: &Path,
    task: Value,
    bound: bool,
    actor: &str,
) -> Result<Value> {
    let id = task["task_id"].as_str().context("Invalid task ID")?;
    let mut out = response(action);
    crate::boundary::annotate(&mut out, health, &task);
    out["task_id"] = id.into();
    out["bound"] = bound.into();
    out["status"] = task["status"].clone();
    if task["status"] == "running" && action != "requires_terminal" {
        out["reporting_hint"] = resume::REPORTING_HINT.into();
    }
    let id = id.to_owned();
    let mut brief = commands::handoff_value(
        client,
        task,
        false,
        Some(root),
        Mode::Compact(5),
        Some(actor),
    )?;
    if matches!(
        action,
        "created" | "resumed" | "duplicate" | "parallel" | "follow-up" | "waiting"
    ) {
        commands::enrich_handoff(client, &mut brief, Some(root), health).await;
    }
    if let Some(command) = brief["handoff_command"].as_str() {
        out["commands"] = json!([command]);
    } else if bound {
        out["commands"] = intent_commands(client, root, &id, &["follow-up", "new"]);
    }
    out["handoff"] = brief;
    Ok(out)
}

enum Decision {
    Create,
    Handoff(&'static str),
    GoalMismatch,
}

fn decision(task: &Value, intent: &str, goal: &str) -> Decision {
    use Decision::*;
    // A fresh binding may belong to a concurrent run. Neither its age,
    // version nor actor proves that two requests share a goal.
    let same_goal = task["goal"]
        .as_str()
        .is_some_and(|bound| bound.split_whitespace().eq(goal.split_whitespace()));
    match (task["status"].as_str().unwrap_or_default(), intent) {
        (_, "parallel") => Create,
        ("waiting", _) => Handoff("waiting"),
        (_, "new") => Create,
        ("running", "follow-up") => Handoff("requires_terminal"),
        ("running", "auto") if !same_goal => GoalMismatch,
        ("running", _) => Handoff("resumed"),
        (_, "follow-up") => Create,
        _ => Handoff("needs_intent"),
    }
}

enum Service<'a> {
    Cli(&'a Args),
    Mcp(&'a Client),
}

async fn execute(req: Request<'_>, root: &Path, service: Service<'_>) -> Result<Value> {
    // Fast path before even creating the persistent lock guard.
    match project::read(root) {
        Ok(Some(c)) if !c.enabled => return Ok(response("disabled")),
        Ok(None) if workspace::entry(&root.join(".sitrepd/current.json"))?.is_none() => {
            return Ok(response("not_enabled"));
        }
        Err(e) => return Ok(problem("invalid_config", &e.to_string(), root)),
        _ => {}
    }
    // The lock may sleep and Git checks may block. Keep the async workers
    // available for the current lock holder's HTTP requests.
    let dir = root.to_owned();
    let (lock, config, pointer) = tokio::task::spawn_blocking(move || -> Result<_> {
        let lock = workspace::lock(&dir, 1500).context(
            "Cannot lock private workspace. Check Git exclusions and concurrent writers.",
        )?;
        let config = project::read(&dir)?;
        let pointer = if config.as_ref().is_some_and(|c| !c.enabled) {
            Ok(None)
        } else {
            workspace::pointer(&dir)
        };
        Ok((lock, config, pointer))
    })
    .await??;
    if config.as_ref().is_some_and(|c| !c.enabled) {
        return Ok(response("disabled"));
    }
    let pointer = match pointer {
        Ok(p) => p,
        Err(_) => {
            return Ok(problem(
                "invalid_pointer",
                "Check current.json. Use sitrepd use with a verified task ID and endpoint to rebind.",
                root,
            ));
        }
    };
    if pointer.is_none() && config.is_none() {
        return Ok(response("not_enabled"));
    }
    let intent = req.intent;
    let previous = pointer.as_ref().map(|p| p.task_id.as_str());
    if let Some(expected) = req.expect_task
        && previous != Some(expected)
    {
        return Ok(problem(
            "binding_changed",
            "The workspace binding changed. Check the current task before choosing an intent.",
            root,
        ));
    }
    let local;
    let client = match service {
        Service::Cli(opts) => {
            let endpoint = project::endpoint(opts, config.as_ref(), pointer.as_ref())?;
            local = Client::new(endpoint, false);
            &local
        }
        Service::Mcp(client) => {
            // Workspace files may veto the adapter's service, never redirect it.
            if config
                .as_ref()
                .is_some_and(|c| !c.matches(&client.endpoint))
            {
                return Ok(problem(
                    "endpoint_mismatch",
                    "The project and MCP adapter specify different services.",
                    root,
                ));
            }
            client
        }
    };
    if let Some(p) = &pointer {
        if !p.matches(&client.endpoint) {
            let mut result = problem(
                "endpoint_mismatch",
                "The binding points to another service. Verify the endpoint before untracking.",
                root,
            );
            if !crate::security::unsafe_diagnostic(&p.task_id) {
                result["task_id"] = json!(p.task_id);
            }
            return Ok(result);
        }
    } else if matches!(intent, "continue" | "follow-up") {
        return Ok(problem(
            "missing_binding",
            "No current task. Verify the intended task ID and run sitrepd use, or choose new.",
            root,
        ));
    }

    let (reporting, health) = match service {
        Service::Cli(opts) => {
            let trace = crate::session::Trace::workspace(config.as_ref(), &client.endpoint);
            let health = daemon::ensure_tracing(&client.endpoint, trace).await?;
            (Some((opts, trace)), health)
        }
        Service::Mcp(_) => (None, client.prepare_write().await?),
    };
    let mut event = req.event;
    if let Some(p) = &pointer {
        let current = match client.get(&p.task_id, None).await {
            Ok(task) => task,
            Err(e) if e.code == "TASK_NOT_FOUND" => {
                let mut result = problem(
                    "task_not_found",
                    "Verify the service and task ID. Untrack only if the binding is obsolete.",
                    root,
                );
                crate::boundary::annotate(&mut result, &health, &Value::Null);
                if !crate::security::unsafe_diagnostic(&p.task_id) {
                    result["task_id"] = json!(p.task_id);
                }
                result["commands"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!(format!(
                        "sitrepd untrack{}",
                        resume::location(&client.endpoint, Some(root), true)
                    )));
                return Ok(result);
            }
            Err(e) => return Err(e.into()),
        };
        let goal = event["text"].as_str().context("Invalid goal")?;
        match decision(&current, intent, goal) {
            Decision::GoalMismatch => {
                // Do not offer a report command until ownership is confirmed.
                let mut out = response("needs_intent");
                crate::boundary::annotate(&mut out, &health, &current);
                out["reason"] = "goal_mismatch".into();
                out["diagnostic"] = "For non-interactive use, replace --prompt in the chosen command with the original goal, --actor and --next. Use --intent parallel for independent concurrent work.".into();
                out["bound"] = true.into();
                for key in ["task_id", "goal", "status", "updated_at"] {
                    out[key] = current[key].clone();
                }
                out["commands"] =
                    intent_commands(client, root, &p.task_id, &["continue", "new", "parallel"]);
                return Ok(out);
            }
            Decision::Handoff(action) => {
                drop(lock);
                return handoff(
                    action,
                    client,
                    &health,
                    root,
                    current,
                    true,
                    event["actor"].as_str().context("Missing actor")?,
                )
                .await;
            }
            Decision::Create => {}
        }
        if intent == "follow-up" {
            event["parent_task"] = json!(p.task_id);
            if event.get("project").is_none()
                && current["project"].is_string()
                && config.as_ref().is_none_or(|c| c.privacy.is_none())
            {
                event["project"] = current["project"].clone();
            }
        }
    }
    if event.get("project").is_none()
        && let Some(name) = config.and_then(|c| c.project)
    {
        event["project"] = name.into();
    }
    let id = task_id(root, req.request_id);
    event["task_id"] = json!(id);
    let event = parse_event(&event)?;
    let flags = resume::location(&client.endpoint, Some(root), true);
    let recover = |action: &str, error: &str, recovery: &str| {
        let mut result = response(action);
        crate::boundary::annotate(&mut result, &health, &Value::Null);
        result["diagnostic"] = error.into();
        result["task_id"] = json!(id);
        result["commands"] = json!([
            format!("sitrepd doctor --json{flags}"),
            format!("sitrepd {recovery}{flags} -- {id}")
        ]);
        result
    };
    // A read-only handoff from begin creates no event and needs no native context.
    let native = match reporting {
        Some((opts, trace)) => crate::session::capture(opts, trace, &health)?,
        None => None,
    };
    let receipt = match crate::outbox::report_start(client, root, &health, &event).await {
        Ok(receipt) => receipt,
        Err(err) if err.code == "DELIVERY_UNCONFIRMED" => {
            // The write may have committed. Keep the original identity even
            // for a generated UUID, without claiming success or rebinding.
            let mut out = recover(
                "error",
                "Start delivery unconfirmed. Check this task ID before retrying to avoid a duplicate.",
                "resume --compact",
            );
            out["delivery"] = json!(crate::client::DeliveryOutcome::Unconfirmed);
            let (queued, reason) = crate::outbox::Delivery {
                root,
                health: &health,
                state: &Value::Null,
                automatic: false,
            }
            .enqueue(&client.endpoint, &event)
            .await;
            out["queued"] = queued.into();
            if !reason.is_empty() {
                out["queue_code"] = reason.into();
            }
            out["retryable"] = true.into();
            out["code"] = err.code.into();
            out["event_id"] = event["event_id"].clone();
            out["base_version"] = event["base_version"].clone();
            return Ok(out);
        }
        Err(err) => return Err(err.into()),
    };
    crate::session::post_commit(client, &receipt, native).await;
    let duplicate = receipt["duplicate"] == true;
    // A delayed retry must never overwrite a later unrelated binding.
    let bind = intent != "parallel" && (!duplicate || previous == Some(&id));
    if bind && !duplicate {
        let pointer = Pointer {
            task_id: id.clone(),
            port: client.endpoint.port,
            data_dir: client.endpoint.data_dir.clone(),
            actor: event["actor"].as_str().unwrap().to_owned(),
            project: event["project"].as_str().map(str::to_owned),
            subtopic: event["subtopic"].as_str().map(str::to_owned),
        };
        if lock.save_pointer(&pointer).is_err() {
            return Ok(recover(
                "reported",
                "Task created but binding failed. Verify the workspace before retrying with use.",
                "use",
            ));
        }
    }
    let Ok(task) = client.get(&id, None).await else {
        // An acknowledged write needs only a read. Rebinding here would
        // displace unrelated work for parallel starts or delayed retries.
        let mut out = recover(
            "reported",
            "Report accepted. Check the service and resume by ID.",
            "resume --compact",
        );
        out["bound"] = bind.into();
        return Ok(out);
    };
    let action = if duplicate {
        "duplicate"
    } else {
        match intent {
            "parallel" => "parallel",
            "follow-up" => "follow-up",
            _ => "created",
        }
    };
    drop(lock);
    let mut out = handoff(
        action,
        client,
        &health,
        root,
        task,
        bind,
        event["actor"].as_str().context("Missing actor")?,
    )
    .await?;
    if previous != Some(&id) {
        out["previous_task_id"] = json!(previous);
    }
    Ok(out)
}

/// The MCP adapter has already resolved and validated the workspace root.
pub(crate) async fn begin_task(args: &Value, root: &Path, client: &Client) -> Result<Value> {
    execute(Request::mcp(args)?, root, Service::Mcp(client)).await
}

pub async fn run(args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    commands::decode_options(&mut args)?;
    let options = Args::parse(
        &args,
        &[
            "workspace",
            "project",
            "port",
            "data-dir",
            "actor",
            "next",
            "subtopic",
            "intent",
            "expect-task",
            "request-id",
            "session-host",
            "native-session-id",
            "turn-id",
        ],
        &["open", "no-open", "json", "prompt"],
    )?;
    let req = Request::cli(&options)?;
    let root = workspace::tracking_root(options.get("workspace"))?;
    let open = options.has("open");
    let out = execute(req, &root, Service::Cli(&options))
        .await
        .unwrap_or_else(|e| {
            let mut out = problem("error", &e.to_string(), &root);
            if let Some(app) = e.downcast_ref::<AppError>() {
                out["delivery"] = json!(crate::client::DeliveryOutcome::failure(app));
                out["code"] = json!(app.code);
            }
            out
        });
    if out["action"] == "error"
        && crate::security::auth::any_string(&out, &|s| {
            crate::security::unsafe_task_diagnostic(s, verified_error_id(&out))
        })
    {
        println!("{}", response("error"));
        return Ok(());
    }
    println!("{out}");
    if open && let Some(url) = out["handoff"]["url"].as_str() {
        daemon::display(url, true, false);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_fields_are_data_and_follow_the_start_schema() {
        let args = json!({
            "actor": "worker", "goal": "--prompt", "next": "--open",
            "project": "site", "subtopic": "check", "intent": "parallel",
            "request_id": "retry-1", "expect_task": "-current",
        });
        let request = Request::mcp(&args).unwrap();
        assert_eq!(request.intent, "parallel");
        assert_eq!(request.request_id, Some("retry-1"));
        assert_eq!(request.expect_task, Some("-current"));
        assert_eq!(request.event["text"], "--prompt");
        assert_eq!(request.event["next"], "--open");
        assert_eq!(request.event["project"], "site");
        assert_eq!(request.event["subtopic"], "check");
        assert!(request.event.get("request_id").is_none());
        assert!(request.event.get("expect_task").is_none());

        for (key, value) in [
            ("goal", json!(" ")),
            ("actor", json!("🧪".repeat(33))),
            ("next", json!("n".repeat(1001))),
            ("project", Value::Null),
            ("subtopic", json!(1)),
            ("intent", json!("resume")),
            ("request_id", json!("../other")),
            ("expect_task", json!(".")),
            ("__proto__", json!("untrusted")),
            ("port", json!("4000")),
            ("task_id", json!("override")),
        ] {
            let mut invalid = args.clone();
            invalid[key] = value;
            let error = Request::mcp(&invalid).err().expect(key);
            assert_eq!((error.status, error.code.as_str()), (400, "INVALID_EVENT"));
        }
    }
}
