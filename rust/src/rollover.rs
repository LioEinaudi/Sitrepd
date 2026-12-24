//! One caller-pinned delivery for both the CLI and the optional MCP tool.
use crate::{
    args::Args,
    client::Client,
    config::Endpoint,
    project,
    protocol::{AppError, Rollover, rollover_ids},
    session,
    workspace::{self, Pointer, RolloverBinding},
};
use anyhow::Result;
use serde_json::{Value, json};
use std::path::Path;

fn invalid() -> AppError {
    AppError::new(
        400,
        "INVALID_ROLLOVER",
        "Check the source, version, database, request ID and both deliverables.",
    )
}

pub(crate) struct Input {
    request: Rollover,
    no_bind: bool,
}

impl Input {
    // Complete validation of caller pins precedes even workspace discovery.
    pub fn parse(args: &Value) -> Result<Self, AppError> {
        if args.get("subagent").is_some() {
            return Err(AppError::new(
                403,
                "SUBAGENT_FORBIDDEN",
                "Only the main agent may roll over a task.",
            ));
        }
        let mut body = json!({"v":1});
        for (key, value) in args.as_object().ok_or_else(invalid)? {
            match key.as_str() {
                "workspace" if value.is_string() => (),
                "no_bind" if value.is_boolean() => (),
                "expect_database" if value.is_string() => {
                    body["expected_database_id"] = value.clone()
                }
                "task_id" | "base_version" | "request_id" | "actor" | "summary" | "evidence"
                | "goal" | "next" | "detail" | "subtopic" | "files"
                    if !value.is_null() =>
                {
                    body[key] = value.clone()
                }
                _ => return Err(invalid()),
            }
        }
        if body.get("expected_database_id").is_none() {
            return Err(invalid());
        }
        let request = Rollover::parse(&body)?;
        // Recovery must be able to display all coordinates safely. The
        // server verifies a generated begin ID before any possible POST.
        if crate::security::unsafe_task_diagnostic(&request.task_id, Some(&request.task_id)) {
            return Err(invalid());
        }
        Ok(Self {
            request,
            no_bind: args["no_bind"] == true,
        })
    }

    fn cli(opts: &Args) -> Result<Self, AppError> {
        let no_bind = opts.has("no-bind");
        if !opts.pos.is_empty() || opts.has(if no_bind { "expect-task" } else { "task" }) {
            return Err(invalid());
        }
        let mut args = json!({
            "no_bind":no_bind, "task_id":opts.get(if no_bind {"task"} else {"expect-task"}),
            "base_version":opts.get("base-version").and_then(|s| s.parse::<u64>().ok()),
            "expect_database":opts.get("expect-database"), "request_id":opts.get("request-id")
        });
        for key in [
            "actor",
            "summary",
            "evidence",
            "goal",
            "next",
            "detail",
            "subtopic",
            "subagent",
            "workspace",
        ] {
            if let Some(s) = opts.get(key) {
                args[key] = s.into();
            }
        }
        if let Some(files) = opts.get("files") {
            args["files"] = files.split(',').map(|s| Value::from(s.trim())).collect();
        }
        Self::parse(&args)
    }

    pub async fn execute(
        self,
        root: &Path,
        fixed: Option<&Endpoint>,
        opts: &Args,
    ) -> Result<Value> {
        let mut request = self.request;
        let binding = if self.no_bind {
            None
        } else {
            Some(RolloverBinding::read(root).await?)
        };
        let current = binding.as_ref().and_then(|b| b.current.as_ref());
        let config = project::rollover_config(root)?;
        let endpoint = match fixed {
            Some(ep) => ep.clone(),
            None => project::endpoint(opts, config.as_ref(), current).map_err(|_| invalid())?,
        };
        if current.is_some_and(|p| !p.matches(&endpoint))
            || config.as_ref().is_some_and(|cfg| !cfg.matches(&endpoint))
        {
            return Err(AppError::new(
                409,
                "ENDPOINT_MISMATCH",
                "Check the original workspace endpoint.",
            )
            .into());
        }
        let expected = request
            .expected_database_id
            .as_deref()
            .ok_or_else(invalid)?;
        let (client, health) = Client::rollover(&endpoint, expected).await?;
        let trace = session::Trace::workspace(config.as_ref(), &endpoint);
        let native = session::capture(opts, trace, &health)?;
        request.session_claim = native.as_ref().map(session::rollover_claim);
        let (task, finish, start) = rollover_ids(
            &request.task_id,
            &request.request_id,
            request.session_claim.as_deref(),
        );
        let source = client
            .get(&request.task_id, Some(request.base_version))
            .await?;
        let committed = source["status"] == "done"
            && source["events"].as_array().is_some_and(|events| {
                events
                    .iter()
                    .any(|e| e["seq"] == request.base_version + 1 && e["event_id"] == finish)
            });
        if let Some(binding) = &binding {
            binding.validate_source(&request.task_id, committed)?;
        }
        request.project = config.as_ref().and_then(|cfg| cfg.project.clone());
        if !committed {
            crate::outbox::check_rollover(&endpoint.data_dir, expected, &request.task_id).await?;
        }
        let mut out = json!({
            "request_id":request.request_id,"previous_task_id":request.task_id,"task_id":task,
            "base_version":request.base_version,"expected_database_id":expected,
            "finish_event_id":finish,"start_event_id":start,"session_claim":request.session_claim
        });
        let privacy = config.as_ref().and_then(|cfg| cfg.privacy.as_ref());
        let receipt = match client.submit_rollover(&request, privacy).await {
            Ok(receipt) => receipt,
            Err(error) if matches!(error.code.as_str(), "NOT_SENT" | "DELIVERY_UNCONFIRMED") => {
                return Err(DeliveryError {
                    error,
                    coordinates: out,
                }
                .into());
            }
            Err(error) => return Err(error.into()),
        };
        out.as_object_mut()
            .unwrap()
            .extend(receipt.as_object().unwrap().clone());
        out["bound"] = false.into();
        if let Some(binding) = binding {
            let successor = Pointer {
                task_id: task.clone(),
                actor: request.actor.clone(),
                project: source["project"].as_str().map(str::to_owned),
                subtopic: request.subtopic.clone(),
                port: endpoint.port,
                data_dir: endpoint.data_dir,
            };
            match binding.rebind(root, &request.task_id, &successor) {
                Ok(true) => out["bound"] = true.into(),
                Ok(false) => out["warning"] = "DUPLICATE_NOT_REBOUND".into(),
                Err(_) => {
                    out["warning"] = "BINDING_NOT_SYNCED".into();
                    out["recovery_command"] = format!("sitrepd use {task}").into();
                }
            }
        }
        if !session::post_rollover(&client, &request, native).await {
            out["session_warning"] = "SESSION_LINK_NOT_SYNCED".into();
        }
        Ok(out)
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{error}")]
pub(crate) struct DeliveryError {
    error: AppError,
    coordinates: Value,
}

impl DeliveryError {
    pub fn source_id(&self) -> &str {
        self.coordinates["previous_task_id"].as_str().unwrap()
    }
    pub fn error(&self) -> Value {
        let mut error = crate::commands::write_error(&self.error);
        error
            .as_object_mut()
            .unwrap()
            .extend(self.coordinates.as_object().unwrap().clone());
        error
    }
}

async fn cli(argv: &[String]) -> Result<Value> {
    let opts = Args::rollover(argv).map_err(|_| invalid())?;
    let input = Input::cli(&opts)?;
    let root = workspace::tracking_root(opts.get("workspace"))
        .map_err(|_| AppError::new(400, "INVALID_WORKSPACE", "Check the workspace directory."))?;
    input.execute(&root, None, &opts).await
}

pub async fn run(argv: &[String]) -> Result<()> {
    let json = argv.iter().any(|arg| arg == "--json");
    let out = cli(argv).await.map_err(|err| {
        let error = err
            .downcast_ref::<DeliveryError>()
            .map(DeliveryError::error)
            .or_else(|| {
                err.downcast_ref::<AppError>()
                    .map(crate::commands::write_error)
            })
            .unwrap_or_else(|| crate::commands::write_error(&AppError::internal()));
        err.context(json!({"error":error}).to_string())
    })?;
    if json {
        println!("{out}");
    } else {
        println!(
            "{} -> {} (bound={}, duplicate={})",
            out["previous_task_id"], out["task_id"], out["bound"], out["duplicate"]
        );
        if out.get("warning").is_some() || out.get("session_warning").is_some() {
            eprintln!("{out}");
        }
    }
    Ok(())
}
