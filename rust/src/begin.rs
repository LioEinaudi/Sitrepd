//! One serialized decision per workspace. Never infer a binding from the
//! daemon's list of tasks, even when it contains exactly one running task.
use crate::{
    args::Args,
    client::Client,
    commands, daemon, project,
    protocol::{parse_event, valid_id},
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

struct Request {
    options: Args,
    intent: String,
    event: Value,
}

impl Request {
    fn parse(args: &[String]) -> Result<Self> {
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
            ],
            &["open", "no-open", "json", "prompt"],
        )?;
        let intent = options.get("intent").unwrap_or("auto").to_string();
        ensure!(
            matches!(
                intent.as_str(),
                "auto" | "continue" | "new" | "follow-up" | "parallel"
            ),
            "Invalid --intent"
        );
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
        let mut event = json!({"v":1,"type":"start","base_version":0,"event_id":"begin","task_id":"pending","actor":actor,"text":goal,"next":next});
        for key in ["project", "subtopic"] {
            if let Some(value) = options.get(key) {
                event[key] = value.into();
            }
        }
        Ok(Self {
            options,
            intent,
            event: parse_event(&event)?,
        })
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

fn handoff(
    action: &str,
    client: &Client,
    root: &Path,
    task: &Value,
    bound: bool,
    actor: &str,
) -> Result<Value> {
    let id = task["task_id"].as_str().context("Invalid task ID")?;
    let mut brief = resume::build(
        task,
        &client.dashboard(id),
        false,
        &client.endpoint,
        Some(root),
        Mode::Compact(5),
    )?;
    resume::pin_actor(&mut brief, actor);
    let mut out = response(action);
    out["task_id"] = id.into();
    out["bound"] = bound.into();
    out["status"] = task["status"].clone();
    if task["status"] == "running" && action != "requires_terminal" {
        out["reporting_hint"] = resume::REPORTING_HINT.into();
    }
    if let Some(command) = brief["handoff_command"].as_str() {
        out["commands"] = json!([command]);
    } else if bound {
        out["commands"] = intent_commands(client, root, id, &["follow-up", "new"]);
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

async fn execute(req: Request, root: &Path) -> Result<Value> {
    // Fast path before even creating the persistent lock guard.
    match project::read(root) {
        Ok(Some(c)) if !c.enabled => return Ok(response("disabled")),
        Ok(None) if workspace::entry(&root.join(".sitrepd/current.json"))?.is_none() => {
            return Ok(response("not_enabled"));
        }
        Err(e) => return Ok(problem("invalid_config", &e.to_string(), root)),
        _ => {}
    }
    let lock = workspace::lock(root, 1500)
        .context("Cannot lock private workspace. Check Git exclusions and concurrent writers.")?;
    let config = project::read(root)?;
    if config.as_ref().is_some_and(|c| !c.enabled) {
        return Ok(response("disabled"));
    }
    let pointer = match workspace::pointer(root) {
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
    let opts = &req.options;
    let intent = req.intent.as_str();
    let previous = pointer.as_ref().map(|p| p.task_id.as_str());
    if let Some(expected) = opts.get("expect-task")
        && previous != Some(expected)
    {
        return Ok(problem(
            "binding_changed",
            "The workspace binding changed. Check the current task before choosing an intent.",
            root,
        ));
    }
    let endpoint = project::endpoint(opts, config.as_ref(), pointer.as_ref())?;
    if let Some(p) = &pointer {
        if !p.matches(&endpoint) {
            let mut result = problem(
                "endpoint_mismatch",
                "The binding points to another service. Verify the endpoint before untracking.",
                root,
            );
            result["task_id"] = json!(p.task_id);
            return Ok(result);
        }
    } else if matches!(intent, "continue" | "follow-up") {
        return Ok(problem(
            "missing_binding",
            "No current task. Verify the intended task ID and run sitrepd use, or choose new.",
            root,
        ));
    }

    daemon::ensure_daemon(&endpoint).await?;
    let client = Client::new(endpoint, false);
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
                result["task_id"] = json!(p.task_id);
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
                out["reason"] = "goal_mismatch".into();
                out["diagnostic"] = "For non-interactive use, replace --prompt in the chosen command with the original goal, --actor and --next. Use --intent parallel for independent concurrent work.".into();
                out["bound"] = true.into();
                for key in ["task_id", "goal", "status", "updated_at"] {
                    out[key] = current[key].clone();
                }
                out["commands"] =
                    intent_commands(&client, root, &p.task_id, &["continue", "new", "parallel"]);
                return Ok(out);
            }
            Decision::Handoff(action) => {
                return handoff(
                    action,
                    &client,
                    root,
                    &current,
                    true,
                    event["actor"].as_str().context("Missing actor")?,
                );
            }
            Decision::Create => {}
        }
        if intent == "follow-up" {
            event["parent_task"] = json!(p.task_id);
            if !opts.has("project") && current["project"].is_string() {
                event["project"] = current["project"].clone();
            }
        }
    }
    if event.get("project").is_none()
        && let Some(name) = config.and_then(|c| c.project)
    {
        event["project"] = name.into();
    }
    let id = task_id(root, opts.get("request-id"));
    event["task_id"] = json!(id);
    let event = parse_event(&event)?;
    let flags = resume::location(&client.endpoint, Some(root), true);
    let recover = |action: &str, error: &str, recovery: &str| {
        let mut result = response(action);
        result["diagnostic"] = error.into();
        result["task_id"] = json!(id);
        result["commands"] = json!([
            format!("sitrepd doctor --json{flags}"),
            format!("sitrepd {recovery}{flags} -- {id}")
        ]);
        result
    };
    let receipt = match client.report(&event).await {
        Ok(receipt) => receipt,
        Err(err) if err.code == "DELIVERY_UNCONFIRMED" => {
            // The write may have committed. Keep the original identity even
            // for a generated UUID, without claiming success or rebinding.
            let mut out = recover(
                "error",
                "Start delivery unconfirmed. Check this task ID before retrying to avoid a duplicate.",
                "resume --compact",
            );
            out["code"] = err.code.into();
            out["event_id"] = event["event_id"].clone();
            out["base_version"] = event["base_version"].clone();
            return Ok(out);
        }
        Err(err) => return Err(err.into()),
    };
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
    let mut out = handoff(
        action,
        &client,
        root,
        &task,
        bind,
        event["actor"].as_str().context("Missing actor")?,
    )?;
    if previous != Some(&id) {
        out["previous_task_id"] = json!(previous);
    }
    Ok(out)
}

pub async fn run(args: &[String]) -> Result<()> {
    let req = Request::parse(args)?;
    let root = workspace::tracking_root(req.options.get("workspace"))?;
    let open = req.options.has("open");
    let out = execute(req, &root)
        .await
        .unwrap_or_else(|e| problem("error", &e.to_string(), &root));
    println!("{out}");
    if open && let Some(url) = out["handoff"]["url"].as_str() {
        daemon::display(url, true, false);
    }
    Ok(())
}
