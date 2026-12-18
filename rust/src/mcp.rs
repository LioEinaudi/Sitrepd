use crate::{
    args::Args,
    client::Client,
    config::Endpoint,
    protocol::{AppError, parse_event, safe_integer, valid_id},
};
use anyhow::{Result, ensure};
use rmcp::{
    ErrorData, RoleServer, ServerHandler, ServiceExt,
    model::{
        CallToolRequestParams, CallToolResult, Implementation, ListToolsResult,
        PaginatedRequestParams, ServerCapabilities, ServerInfo, Tool,
    },
    service::RequestContext,
};
use serde_json::{Value, json};

mod tasks;

// Retain the archived low-level discovery page. A cursor advertises the
// semantic tools without changing either v1 declaration.
const TASKS_CURSOR: &str = "task-tools-v1";

struct Adapter {
    client: Client,
    tools: Vec<Tool>,
}

impl ServerHandler for Adapter {
    fn get_info(&self) -> ServerInfo {
        ServerInfo::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("sitrepd", env!("CARGO_PKG_VERSION")))
    }
    async fn list_tools(
        &self,
        params: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let (low_level, tasks) = self.tools.split_at(2);
        match params.and_then(|p| p.cursor).as_deref() {
            None => Ok(ListToolsResult {
                next_cursor: Some(TASKS_CURSOR.into()),
                ..ListToolsResult::with_all_items(low_level.to_vec())
            }),
            Some(TASKS_CURSOR) => Ok(ListToolsResult::with_all_items(tasks.to_vec())),
            _ => Err(ErrorData::invalid_params("Invalid tools/list cursor", None)),
        }
    }
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        // Keep the original map (including "__proto__") until strict validation.
        let args = Value::Object(request.arguments.unwrap_or_default());
        let result = match request.name.as_ref() {
            name @ ("begin_task" | "report_update" | "get_handoff") => {
                return Ok(tasks::call(&self.client, name, args).await);
            }
            "report_event" => match parse_event(&args) {
                Ok(e) => self.client.report(&e).await,
                Err(e) => Err(e),
            },
            "get_task" => {
                let id = args["task_id"].as_str().unwrap_or_default();
                let cursor = args.get("after_seq").and_then(safe_integer);
                if !valid_id(id)
                    || args
                        .as_object()
                        .unwrap()
                        .keys()
                        .any(|k| k != "task_id" && k != "after_seq")
                    || (args.get("after_seq").is_some() && cursor.is_none())
                {
                    return Ok(CallToolResult::structured_error(
                        json!({"error":{"code":"INVALID_QUERY","message":"请提供合法的 task_id 和可选的非负整数 after_seq。"}}),
                    ));
                }
                self.client.get(id, cursor).await
            }
            _ => {
                return Ok(CallToolResult::structured_error(
                    json!({"error":{"code":"UNKNOWN_TOOL","message":"未知工具。"}}),
                ));
            }
        };
        Ok(match result {
            Ok(value) => CallToolResult::structured(value),
            Err(AppError {
                status,
                code,
                message,
                version,
            }) => {
                let mut error = json!({"status":status,"code":code,"message":message});
                if let Some(v) = version {
                    error["version"] = v.into()
                }
                CallToolResult::structured_error(json!({"error":error}))
            }
        })
    }
}

pub async fn run(argv: &[String]) -> Result<()> {
    let args = Args::parse(argv, &["port", "data-dir"], &["auto-start"])?;
    ensure!(
        args.pos.is_empty(),
        "用法 sitrepd mcp [--auto-start] [--port 4317] [--data-dir 目录]"
    );
    ensure!(args.get("data-dir") != Some(""), "请指定非空数据目录。");
    let endpoint = Endpoint::resolve(args.get("port"), args.get("data-dir"), None)?;
    let auto = args.has("auto-start") || std::env::var("SITREPD_AUTO_START").as_deref() == Ok("1");
    Adapter {
        client: Client::new(endpoint, auto),
        tools: serde_json::from_str(include_str!("tools.json"))?,
    }
    .serve(rmcp::transport::stdio())
    .await?
    .waiting()
    .await?;
    Ok(())
}
