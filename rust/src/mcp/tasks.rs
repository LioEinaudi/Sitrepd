//! High-level MCP bindings. Only the server process selects the service.
//! Neither arguments nor project files can redirect its write credential.
use crate::{
    begin,
    client::Client,
    commands, project,
    protocol::{AppError, assert_main_control, parse_event, safe_integer, valid_id, valid_text},
    resume::Mode,
    workspace::{self, Pointer},
};
use anyhow::Result;
use rmcp::model::CallToolResult;
use serde_json::{Value, json};
use std::path::{Component, Path, PathBuf};

fn invalid_query() -> AppError {
    AppError::new(400, "INVALID_QUERY", "请检查任务 ID、工作区和交接选项。")
}

fn invalid_event() -> AppError {
    AppError::new(400, "INVALID_EVENT", "请提供合法的续报字段和明确的目标。")
}

pub(super) fn root(value: Option<&Value>) -> Result<PathBuf, AppError> {
    let invalid = || AppError::new(400, "INVALID_WORKSPACE", "请指定有效的本地工作区目录。");
    let path = match value {
        Some(v) => v.as_str().ok_or_else(invalid)?,
        None => ".",
    };
    // Check the original path before absolute() can collapse a parent step.
    if !valid_text(path, 4096)
        || path.contains('\0')
        || Path::new(path)
            .components()
            .any(|c| c == Component::ParentDir)
    {
        return Err(invalid());
    }
    #[cfg(windows)]
    if let Some(Component::Prefix(prefix)) = Path::new(path).components().next()
        && (!matches!(prefix.kind(), std::path::Prefix::Disk(_)) || !Path::new(path).is_absolute())
    {
        return Err(invalid());
    }
    workspace::tracking_root(Some(path)).map_err(|_| invalid())
}

struct Target {
    id: String,
    root: Option<PathBuf>,
    binding: Option<Pointer>,
}

impl Target {
    fn resolve(
        client: &Client,
        args: &Value,
        invalid_target: fn() -> AppError,
    ) -> Result<Self, AppError> {
        let root = args.get("workspace").map(|v| root(Some(v))).transpose()?;
        if let Some(task) = args.get("task_id") {
            let id = task
                .as_str()
                .filter(|id| valid_id(id))
                .ok_or_else(invalid_target)?;
            // As for a CLI pin, never import an author, phase or endpoint from
            // the pointer. This also permits independent parallel tasks.
            return Ok(Self {
                id: id.into(),
                root,
                binding: None,
            });
        }
        let dir = root.as_deref().ok_or_else(invalid_target)?;
        let config = project::read(dir)
            .map_err(|_| AppError::new(400, "INVALID_CONFIG", "工作区配置无效。"))?;
        if config.as_ref().is_some_and(|c| !c.enabled) {
            return Err(AppError::new(409, "DISABLED", "该工作区已停用跟踪。"));
        }
        let pointer = workspace::pointer(dir)
            .map_err(|_| AppError::new(400, "INVALID_POINTER", "工作区绑定无效。"))?
            .ok_or_else(|| AppError::new(404, "MISSING_BINDING", "工作区没有当前任务。"))?;
        if !pointer.matches(&client.endpoint)
            || config.is_some_and(|c| !c.matches(&client.endpoint))
        {
            return Err(AppError::new(
                409,
                "ENDPOINT_MISMATCH",
                "请检查 MCP 端口和数据目录。",
            ));
        }
        Ok(Self {
            id: pointer.task_id.clone(),
            root,
            binding: Some(pointer),
        })
    }
}

fn handoff_mode(args: &Value) -> Result<Mode, AppError> {
    if args
        .as_object()
        .ok_or_else(invalid_query)?
        .keys()
        .any(|key| {
            !matches!(
                key.as_str(),
                "task_id" | "workspace" | "mode" | "recent" | "actor"
            )
        })
    {
        return Err(invalid_query());
    }
    let full = args["mode"] == "full";
    if args.get("mode").is_some_and(|v| !full && v != "compact")
        || args
            .get("actor")
            .is_some_and(|v| full || !v.as_str().is_some_and(|s| valid_text(s, 64)))
    {
        return Err(invalid_query());
    }
    let recent = args
        .get("recent")
        .map(|n| safe_integer(n).ok_or_else(invalid_query))
        .transpose()?
        .map(|n| n.to_string());
    Mode::parse(!full, full, recent.as_deref()).map_err(|_| invalid_query())
}

async fn handoff(client: &Client, args: &Value) -> Result<Value> {
    let mode = handoff_mode(args)?;
    let target = Target::resolve(client, args, invalid_query)?;
    let health = client.require_online().await?;
    let task = client.get(&target.id, None).await?;
    let mut brief = commands::handoff_value(
        client,
        task,
        target.binding.is_some(),
        target.root.as_deref(),
        mode,
        args["actor"].as_str(),
    )?;
    commands::enrich_handoff(client, &mut brief, target.root.as_deref(), &health).await;
    Ok(brief)
}

// Validate with stand-ins before an opted-in write can start the service.
// Preserve absence of version and event_id for automatic mode and retries.
fn validate_update(raw: &Value) -> Result<(), AppError> {
    let mut check = raw.clone();
    let fields = check.as_object_mut().ok_or_else(invalid_event)?;
    fields.entry("event_id").or_insert(json!("pending"));
    fields.entry("base_version").or_insert(json!(0));
    parse_event(&check).map(|_| ())
}

async fn report(client: &Client, mut args: Value) -> Result<Value> {
    assert_main_control(&args)?;
    if args["type"] == "start"
        || args.get("v").is_some()
        || args.get("session").is_some()
        || (args.get("subagent").is_some() && args.get("task_id").is_none())
    {
        return Err(invalid_event().into());
    }
    let target = Target::resolve(client, &args, invalid_event)?;
    args.as_object_mut()
        .ok_or_else(invalid_event)?
        .shift_remove("workspace");
    args["task_id"] = target.id.into();
    args["v"] = 1.into();
    commands::update_defaults(&mut args);
    validate_update(&args)?;
    let health = client.prepare_write().await?;
    let missing_parent = args.get("subagent").is_some() && args.get("parent_id").is_none();
    let mut result = commands::update(
        client,
        args,
        target.binding.as_ref(),
        target.root.as_deref(),
        &health,
    )
    .await?;
    if missing_parent {
        eprintln!("Report accepted. Include parent_id on the next branch update.");
    }
    if result.delivery == crate::client::DeliveryOutcome::ConfirmedWithWarning {
        result.receipt["warning"] = "SUBTOPIC_NOT_SYNCED".into();
    }
    if let Some(scale) = crate::boundary::reported(client, &health, &result.receipt).await {
        result.receipt["task_scale"] = scale;
    }
    Ok(result.receipt)
}

async fn dispatch(client: &Client, name: &str, args: Value) -> Result<Value> {
    match name {
        "begin_task" => begin::begin_task(&args, &root(args.get("workspace"))?, client).await,
        "report_update" => report(client, args).await,
        "rollover_task" => {
            let request = crate::rollover::Input::parse(&args)?;
            let dir = root(args.get("workspace"))?;
            request
                .execute(&dir, Some(&client.endpoint), &Default::default())
                .await
        }
        "get_handoff" => handoff(client, &args).await,
        _ => unreachable!(),
    }
}

pub(super) async fn call(client: &Client, name: &str, args: Value) -> CallToolResult {
    match dispatch(client, name, args).await {
        Ok(mut out) => {
            if name == "begin_task"
                && let Some(action) = out["action"].as_str()
                && matches!(
                    action,
                    "error"
                        | "binding_changed"
                        | "endpoint_mismatch"
                        | "invalid_pointer"
                        | "invalid_config"
                        | "missing_binding"
                        | "task_not_found"
                        | "requires_terminal"
                )
            {
                let code = out["code"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| action.to_ascii_uppercase());
                let message = out["diagnostic"]
                    .as_str()
                    .unwrap_or("Follow-up requires a terminal task.");
                out["error"] = json!({"code":code,"message":message});
                for key in [
                    "delivery",
                    "queued",
                    "retryable",
                    "task_id",
                    "event_id",
                    "base_version",
                    "queue_code",
                ] {
                    if let Some(value) = out.get(key).cloned() {
                        out["error"][key] = value;
                    }
                }
                let verified = begin::verified_error_id(&out).map(str::to_owned);
                return super::failure(out, verified.as_deref());
            }
            CallToolResult::structured(out)
        }
        Err(err) => {
            // Never serialize an arbitrary I/O error, its context, or a server
            // response body. Preserve retry coordinates for ambiguous writes.
            if let Some(retry) = err.downcast_ref::<crate::rollover::DeliveryError>() {
                return super::failure(json!({"error":retry.error()}), Some(retry.source_id()));
            }
            let retry = err.downcast_ref::<commands::Unconfirmed>();
            let error = if let Some(retry) = retry {
                retry.error()
            } else if let Some(app) = err.downcast_ref::<AppError>() {
                if name == "get_handoff" {
                    super::public_error(app)
                } else {
                    commands::write_error(app)
                }
            } else {
                json!({"status":500,"code":"INTERNAL_ERROR","message":"任务操作未完成，请检查工作区与本地服务。"})
            };
            super::failure(
                json!({"error":error}),
                retry.and_then(|e| e.verified_task.as_deref()),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_preflight_preserves_omissions_and_rejects_invalid_v1_fields() {
        let raw =
            json!({"v":1,"task_id":"p","type":"progress","actor":"dev","text":"ok","next":"test"});
        validate_update(&raw).unwrap();
        assert!(raw.get("event_id").is_none() && raw.get("base_version").is_none());
        for (key, bad) in [
            ("actor", json!("🧪".repeat(33))),
            ("next", Value::Null),
            ("base_version", json!(-1)),
            ("event_id", json!("..")),
            ("ref", json!("problem")),
            ("__proto__", json!({})),
        ] {
            let mut args = raw.clone();
            args[key] = bad;
            assert_eq!(
                validate_update(&args).unwrap_err().code,
                "INVALID_EVENT",
                "{key}"
            );
        }
        let mut finish = json!({"v":1,"task_id":"p","type":"finish","actor":"dev","text":"ok"});
        commands::update_defaults(&mut finish);
        assert_eq!(finish["result"], "done");
        assert!(validate_update(&finish).is_err());
        finish["evidence"] = "tests".into();
        validate_update(&finish).unwrap();
    }

    #[test]
    fn handoff_options_are_strict_and_compact_by_default() {
        assert!(matches!(handoff_mode(&json!({})), Ok(Mode::Compact(5))));
        assert!(matches!(
            handoff_mode(&json!({"recent":20})),
            Ok(Mode::Compact(20))
        ));
        for input in [
            json!({"mode":"full","actor":"dev"}),
            json!({"mode":null}),
            json!({"recent":1.5}),
            json!({"after_seq":0}),
            json!({"actor":" "}),
        ] {
            assert!(matches!(handoff_mode(&input), Err(e) if e.code == "INVALID_QUERY"));
        }
    }
}
