use super::{Action, Lookup, Trace, context, invalid};
use crate::{
    adapter::{AdapterRegistry, NativeSessionContext},
    args::Args,
    client::Client,
    commands::decode_options,
    project,
    protocol::{AppError, Rollover},
    security::{auth::Scope, config_guard::hash},
    workspace,
};
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

pub fn requested(opts: &Args) -> bool {
    ["session-host", "native-session-id", "turn-id"]
        .iter()
        .any(|key| opts.has(key))
}

// Only an explicit host selects an environment source. A nested CLI may
// inherit identifiers belonging to more than one host.
pub fn capture(
    opts: &Args,
    workspace: Option<Trace>,
    health: &Value,
) -> Result<Option<NativeSessionContext>, AppError> {
    if !requested(opts) {
        return Ok(None);
    }
    workspace
        .unwrap_or_else(|| Trace::health(health))
        .locate()?;
    let host = opts.get("session-host").ok_or_else(invalid)?;
    let captured;
    let id = if let Some(id) = opts.get("native-session-id") {
        id
    } else {
        Trace::health(health).locate()?;
        captured = AdapterRegistry::builtin()
            .find(host)
            .and_then(|h| h.session())
            .and_then(|driver| driver.capture_from_env())
            .ok_or_else(invalid)?;
        &captured.native_session_id
    };
    context(host, id, opts.get("turn-id")).map(Some)
}

pub async fn post_commit(client: &Client, receipt: &Value, native: Option<NativeSessionContext>) {
    let Some(native) = native else { return };
    let mut link = json!(native);
    link["task_id"] = receipt["task_id"].clone();
    link["event_id"] = receipt["event_id"].clone();
    // A link is an independent write. Never feed its outcome into report
    // retries, the event receipt, or the workspace pointer.
    let result = client
        .scoped(Scope::Session, "/api/session-links", Some(&link))
        .await;
    if !matches!(result, Ok(ref v) if v["duplicate"].is_boolean() && v["session_ref"].is_string()) {
        eprintln!("event committed, session unlinked");
    }
}

// Only the caller's host and session own the pair. A later turn can finish
// recording the links after an interrupted response in the original turn.
pub fn rollover_claim(native: &NativeSessionContext) -> String {
    let host = &native.host;
    let id = &native.native_session_id;
    let key = format!(
        "sitrepd:rollover:session:v1\0{}:{host}\0{}:{id}",
        host.len(),
        id.len()
    );
    hash(key.as_bytes())[..32].to_owned()
}

pub async fn post_rollover(
    client: &Client,
    request: &Rollover,
    native: Option<NativeSessionContext>,
) -> bool {
    let Some(native) = native else { return true };
    let mut link = json!(native);
    link["task_id"] = json!(request.task_id);
    link["request_id"] = json!(request.request_id);
    client
        .scoped(Scope::Session, "/api/session-links/rollover", Some(&link))
        .await
        .is_ok_and(|ack| {
            ["finish", "start"].iter().all(|&key| {
                ack[key]["session_ref"].is_string() && ack[key]["duplicate"].is_boolean()
            })
        })
}

impl Lookup {
    async fn fetch(self, client: &Client) -> Result<Value, AppError> {
        self.validate()?;
        let mut path = "/api/session-links".to_owned();
        if let Some(reference) = self.reference {
            path.push('/');
            path.push_str(&reference);
        }
        if let Some(task) = self.task {
            path.push_str("?task_id=");
            path.push_str(&task);
        }
        if let Some(event) = self.event {
            path.push_str("&event_id=");
            path.push_str(&event);
        }
        path.push_str(match self.action {
            Action::Query => "&action=query",
            Action::ResumeHint => "&action=resume-hint",
            Action::Locate => "",
        });
        client.scoped(Scope::Session, &path, None).await
    }
}

pub async fn tool(client: &Client, query: bool, args: Value) -> Result<Value, AppError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Selector {
        task_id: String,
        event_id: String,
    }
    let args: Selector = serde_json::from_value(args).map_err(|_| invalid())?;
    let action = if query { Action::Query } else { Action::Locate };
    // A project can restrict access but cannot redirect the MCP connection.
    let config = workspace::tracking_root(None)
        .and_then(|root| project::read(&root))
        .map_err(|_| invalid())?;
    if let Some(trace) = Trace::local(config.as_ref()) {
        trace.authorize(action)?;
    }
    Lookup {
        task: Some(args.task_id),
        event: Some(args.event_id),
        reference: None,
        action,
    }
    .fetch(client)
    .await
}

pub async fn run(args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    decode_options(&mut args)?;
    let opts = Args::parse(
        &args,
        &["task", "event", "ref", "workspace", "port", "data-dir"],
        &["json"],
    )?;
    ensure!(
        opts.pos.len() == 1,
        "Expected session locate, list, query or resume-hint"
    );
    let event = opts.get("event").map(str::to_owned);
    let reference = opts.get("ref").map(str::to_owned);
    let action = match opts.pos[0].as_str() {
        "locate" if event.is_some() || reference.is_some() => Action::Locate,
        "list" if event.is_none() && reference.is_none() && opts.has("task") => Action::Locate,
        "query" if opts.has("task") => Action::Query,
        "resume-hint" if opts.has("task") => Action::ResumeHint,
        _ => return Err(invalid().into()),
    };
    let root = workspace::tracking_root(opts.get("workspace"))?;
    let config = project::read(&root)?;
    let pointer = if !opts.has("task") && reference.is_none() {
        workspace::pointer(&root)?
    } else {
        None
    };
    let ep = project::endpoint(&opts, config.as_ref(), pointer.as_ref())?;
    if let Some(trace) = Trace::local(config.as_ref()) {
        trace.authorize(action)?;
    }
    let task = opts
        .get("task")
        .map(str::to_owned)
        .or_else(|| pointer.filter(|p| p.matches(&ep)).map(|p| p.task_id));
    let lookup = Lookup {
        task,
        event,
        reference,
        action,
    };
    let result = lookup.fetch(&Client::new(ep, false)).await?;
    if opts.has("json") {
        println!("{result}");
    } else {
        println!("{}", serde_json::to_string_pretty(&result)?);
    }
    Ok(())
}
