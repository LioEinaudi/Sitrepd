//! Semantic reporting and handoff. A session pin identifies a task within an
//! independently selected service. Only unpinned reports use pointer defaults.

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::{
    env,
    io::{self, BufRead, IsTerminal},
    path::Path,
    time::Duration,
};

use crate::{
    args::Args,
    client::{Client, DeliveryOutcome},
    config::{Endpoint, absolute},
    daemon, project,
    protocol::{AppError, MAX_SAFE, assert_main_control, parse_event, valid_id, valid_text},
    resume::{self, Mode},
    security::terminal::{control, terminal},
    skill, tracking,
    workspace::{self, Pointer},
};

pub(crate) fn decode_options(args: &mut [String]) -> Result<()> {
    for arg in args.iter_mut().take_while(|arg| arg.as_str() != "--") {
        if let Some((name, token)) = arg.split_once("-b64=")
            && matches!(name, "--data-dir" | "--workspace" | "--project" | "--actor")
            && !token.is_empty()
        {
            let value = String::from_utf8(URL_SAFE_NO_PAD.decode(token)?)?;
            *arg = format!("{name}={value}");
        }
    }
    Ok(())
}

pub async fn run(command: &str, args: &[String]) -> Result<()> {
    let mut args = args.to_owned();
    // Any follow-up may reuse the encoded endpoint from a compact handoff.
    if command != "install-skill" {
        decode_options(&mut args)?;
    }
    match command {
        "init" => tracking::init(&args),
        "untrack" => tracking::untrack(&args),
        "install-skill" => skill::install(&args),
        "resume" | "brief" | "use" => handoff(command, &args).await,
        "start" | "progress" | "method" | "decision" | "problem" | "resolve" | "ask" | "answer"
        | "finish" => report(command, &args).await.map_err(|err| {
            if args
                .iter()
                .take_while(|s| s.as_str() != "--")
                .any(|s| s == "--json")
            {
                let error = err
                    .downcast_ref::<Unconfirmed>()
                    .map(Unconfirmed::error)
                    .or_else(|| err.downcast_ref::<AppError>().map(write_error));
                if let Some(value) = error {
                    return err.context(json!({"error":value}).to_string());
                }
            }
            err
        }),
        _ => bail!("未知命令。"),
    }
}

pub fn task_list(tasks: &[Value]) {
    for task in tasks {
        let goal: String = task["goal"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .map(|c| if control(c) { ' ' } else { c })
            .collect();
        let units: Vec<u16> = goal.encode_utf16().take(88).collect();
        println!(
            "{}  {}  v{}  {}",
            terminal(task["task_id"].as_str().unwrap_or_default()),
            terminal(task["status"].as_str().unwrap_or_default()),
            terminal(&task["version"].to_string()),
            String::from_utf16_lossy(&units)
        );
    }
}

fn connect(options: &Args, pointer: Option<&Pointer>) -> Result<Client> {
    ensure!(
        options.get("workspace") != Some(""),
        "请指定有效的 --port、--data-dir 和 --workspace。"
    );
    let fallback = pointer.map(Pointer::endpoint);
    let endpoint = Endpoint::resolve(
        options.get("port"),
        options.get("data-dir"),
        fallback.as_ref(),
    )?;
    Ok(Client::new(endpoint, false))
}

async fn online(client: &Client) -> Result<Value> {
    daemon::get_health(&client.endpoint)
        .await?
        .context("服务离线，请先执行 sitrepd up。")
}

pub(crate) fn pinned(explicit: Option<&str>, start: bool) -> Result<Option<String>> {
    if let Some(id) = explicit {
        ensure!(valid_id(id), "无效的 task_id。");
        return Ok(Some(id.into()));
    }
    if start {
        return Ok(None);
    }
    let pin = env::var("SITREPD_TASK").ok();
    ensure!(
        pin.as_deref().is_none_or(valid_id),
        "SITREPD_TASK 不是有效的 task_id。"
    );
    Ok(pin)
}

fn bind(
    root: &Path,
    endpoint: &Endpoint,
    id: &str,
    actor: &str,
    subtopic: Option<&str>,
    project: Option<&str>,
) -> Result<()> {
    workspace::write(
        root,
        &Pointer {
            task_id: id.into(),
            actor: actor.into(),
            port: endpoint.port,
            data_dir: endpoint.data_dir.clone(),
            subtopic: subtopic.map(str::to_owned),
            project: project.map(str::to_owned),
        },
    )
}

fn task_name(dir: &Path) -> String {
    let mut name = String::new();
    let mut hyphen = false;
    for c in dir
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .chars()
    {
        if c.is_ascii_alphanumeric() || "._-".contains(c) {
            name.push(c);
            hyphen = false;
        } else if !hyphen {
            name.push('-');
            hyphen = true;
        }
    }
    let name = name.trim_matches(['.', '_', '-']);
    let prefix = if name.is_empty() {
        "task"
    } else {
        &name[..name.len().min(110)]
    };
    format!("{prefix}-{:06x}", rand::random::<u32>() & 0xffffff)
}

fn phase<'a>(task: &'a Value, fallback: Option<&'a str>) -> Option<&'a str> {
    // A long legacy session supersedes the binding but cannot be sent as
    // subtopic. Filter after selecting the authoritative phase.
    resume::current_subtopic(task)
        .or(fallback)
        .filter(|s| valid_text(s, 64))
}

#[derive(Debug, thiserror::Error)]
#[error(
    "DELIVERY_UNCONFIRMED · 未能确认回执，请先核对历史。 queued={queued} {reason} --task {task_id} --event-id {event_id} --base-version {base_version}"
)]
pub(crate) struct Unconfirmed {
    pub task_id: String,
    pub event_id: String,
    pub base_version: u64,
    pub verified_task: Option<String>,
    pub queued: bool,
    pub reason: &'static str,
}

impl Unconfirmed {
    pub fn error(&self) -> Value {
        let mut error = json!({"status":503,"code":"DELIVERY_UNCONFIRMED","message":"未能确认回执，请先核对历史。",
            "task_id":self.task_id,"event_id":self.event_id,"base_version":self.base_version,
            "delivery":DeliveryOutcome::Unconfirmed,"queued":self.queued,"retryable":true});
        if !self.reason.is_empty() {
            error["queue_code"] = self.reason.into();
        }
        error
    }
}

pub fn write_error(app: &AppError) -> Value {
    let delivery = DeliveryOutcome::failure(app);
    let mut error = json!({"status":app.status,"code":app.code,"message":app.message,"delivery":delivery,
        "queued":false,"retryable":delivery!=DeliveryOutcome::Rejected});
    if let Some(version) = app.version {
        error["version"] = version.into();
    }
    error
}

async fn submit(
    client: &Client,
    mut event: Value,
    root: &Path,
    health: &Value,
    mut state: Value,
    automatic: bool,
    inherit: bool,
) -> Result<Value> {
    // The HTTP client handles ambiguous delivery without changing the body.
    // Only a definitive VERSION_CONFLICT permits recomputing the payload.
    for attempt in 0..=2 {
        let response = if event["type"] == "start" {
            crate::outbox::report_start(client, root, health, &event).await
        } else {
            client.report(&event).await
        };
        match response {
            Ok(ack) => return Ok(ack),
            Err(err) if err.code == "DELIVERY_UNCONFIRMED" => {
                // An explicit manual start has no authenticated task read
                // and cannot claim the deterministic begin-ID exception.
                let (queued, reason) = if event["type"] == "start"
                    && event["task_id"]
                        .as_str()
                        .is_some_and(crate::security::request_task_id)
                {
                    (false, "OUTBOX_UNAVAILABLE")
                } else {
                    crate::outbox::Delivery {
                        root,
                        health,
                        state: &state,
                        automatic,
                    }
                    .enqueue(&client.endpoint, &event)
                    .await
                };
                return Err(Unconfirmed {
                    queued,
                    reason,
                    verified_task: state["task_id"].as_str().map(str::to_owned),
                    task_id: event["task_id"].as_str().unwrap().into(),
                    event_id: event["event_id"].as_str().unwrap().into(),
                    base_version: event["base_version"].as_u64().unwrap(),
                }
                .into());
            }
            Err(err)
                if automatic
                    && attempt < 2
                    && err.status == 409
                    && err.code == "VERSION_CONFLICT" =>
            {
                let delay = rand::random_range(15..90) * (attempt + 1);
                tokio::time::sleep(Duration::from_millis(delay)).await;
                state = client
                    .get(
                        event["task_id"].as_str().unwrap_or_default(),
                        Some(MAX_SAFE),
                    )
                    .await?;
                event["base_version"] = state["version"].clone();
                if inherit {
                    if let Some(stage) = phase(&state, event["subtopic"].as_str()) {
                        event["subtopic"] = stage.into();
                    } else if let Some(fields) = event.as_object_mut() {
                        fields.shift_remove("subtopic");
                    }
                }
                event = parse_event(&event)?;
            }
            Err(err) => return Err(err.into()),
        }
    }
    unreachable!()
}

pub(crate) fn prompt(command: &str, actor: Option<&str>) -> Result<(String, String, String)> {
    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();
    let mut first = true;
    let mut read = |label: &str| -> Result<String> {
        if stdin.is_terminal() {
            eprint!("{label} > ");
        }
        let mut value = lines
            .next()
            .transpose()?
            .with_context(|| format!("--prompt 缺少{label}，未提交。"))?;
        // PowerShell may prefix the input stream with a UTF-8 signature.
        if first && value.starts_with('\u{feff}') {
            value.remove(0);
        }
        first = false;
        ensure!(
            valid_text(&value, usize::MAX),
            "--prompt 缺少{label}，未提交。"
        );
        Ok(value)
    };
    let content = match command {
        "answer" => "用户的真实答复",
        "start" => "新目标",
        _ => "阶段进展",
    };
    Ok((
        match actor {
            Some(name) => name.to_owned(),
            None => read("上报者")?,
        },
        read(content)?,
        read(if command == "start" {
            "第一步"
        } else {
            "下一步"
        })?,
    ))
}

fn report_options(command: &str, args: &[String]) -> Result<Args> {
    let mut strings = vec![
        "port",
        "data-dir",
        "workspace",
        "task",
        "actor",
        "subtopic",
        "detail",
        "files",
        "base-version",
        "event-id",
        "session-host",
        "native-session-id",
        "turn-id",
        "parent",
        "subagent",
        "outcome",
        "next",
        "ref",
        "evidence",
        "result",
    ];
    let mut flags = vec![];
    if matches!(command, "start" | "progress" | "answer") {
        flags.push("prompt");
    }
    if command == "start" {
        flags.extend(["open", "no-open", "no-bind"]);
        strings.extend(["project", "parent-task"]);
    } else {
        // Follow-up reports already print just the JSON receipt.
        flags.push("json");
    }
    let opts = Args::parse(args, &strings, &flags)?;
    if opts.has("prompt") {
        ensure!(
            opts.pos.is_empty() && !opts.has("next"),
            "--prompt 不能同时指定文本或 --next。"
        );
    }
    ensure!(
        (opts.has("prompt") || opts.pos.len() == 1) && !(opts.has("open") && opts.has("no-open")),
        "请提供一段文本，--open 与 --no-open 互斥。"
    );
    Ok(opts)
}

fn base_version(start: bool, value: Option<&str>) -> Result<Option<u64>> {
    let Some(raw) = value else { return Ok(None) };
    ensure!(
        !raw.is_empty()
            && raw.bytes().all(|b| b.is_ascii_digit())
            && (!start || raw.bytes().all(|b| b == b'0')),
        "--base-version 必须为非负整数，start 只能使用版本 0。"
    );
    // Out-of-range decimal strings still go through protocol field validation.
    Ok(Some(raw.parse().unwrap_or(MAX_SAFE + 1)))
}

fn generated_id(base: u64) -> String {
    format!(
        "e{:02}-{:010x}",
        base.saturating_add(1),
        rand::random::<u64>() & 0xffffffffff
    )
}

pub(crate) fn update_defaults(raw: &mut Value) {
    if raw["type"] == "finish" && raw.get("result").is_none() {
        raw["result"] = "done".into();
    }
}

pub(crate) struct Updated {
    pub receipt: Value,
    // Local synchronization can fail after the server accepted the event.
    pub delivery: DeliveryOutcome,
    sync_warning: &'static str,
}

/// Resolve one semantic update on an already selected service. Both adapters
/// reach this point with the target pinned and no implicit workspace lookup.
pub(crate) async fn update(
    client: &Client,
    mut raw: Value,
    binding: Option<&Pointer>,
    root: Option<&Path>,
    health: &Value,
) -> Result<Updated> {
    let cwd;
    let scope = if let Some(dir) = root {
        dir
    } else {
        cwd = workspace::tracking_root(None)?;
        &cwd
    };
    let retry = crate::outbox::before_write(client, scope, health, &raw).await?;
    let id = raw["task_id"].as_str().context("Missing task ID")?;
    // An explicit ID never inherits pointer fields. Only synchronize a
    // matching, pre-existing binding for a main agent's explicit phase.
    let sync = root.and_then(|dir| {
        let stage = raw["subtopic"]
            .as_str()
            .filter(|_| raw.get("subagent").is_none())?;
        let pointer = binding
            .cloned()
            .or_else(|| workspace::pointer(dir).ok().flatten())?;
        (pointer.task_id == id && pointer.matches(&client.endpoint))
            .then(|| (dir, pointer, stage.to_owned()))
    });
    let requested = raw.get("event_id");
    let automatic = raw.get("base_version").is_none();
    let inherit = raw.get("subtopic").is_none();
    // Outbox admission needs authenticated task metadata even when both
    // version and phase are explicit. Only explicit retries need history.
    let state = if requested.is_some()
        || automatic
        || inherit
        || crate::outbox::eligible(&raw)
        || crate::security::request_task_id(id)
    {
        client
            .get(id, Some(if requested.is_some() { 0 } else { MAX_SAFE }))
            .await?
    } else {
        Value::Null
    };
    // Restore the original base, author and even the absence of a phase on
    // an explicit retry. The server checks payload identity before version.
    let original = requested.and_then(|key| {
        state["events"]
            .as_array()?
            .iter()
            .find(|e| e["event_id"] == *key)
    });
    if automatic {
        raw["base_version"] = original
            .map_or(&state["version"], |e| &e["base_version"])
            .clone();
    }
    if raw.get("event_id").is_none() {
        raw["event_id"] = generated_id(raw["base_version"].as_u64().unwrap_or(0)).into();
    }
    if raw.get("actor").is_none() {
        raw["actor"] = original
            .and_then(|e| e["actor"].as_str())
            .or_else(|| binding.map(|p| p.actor.as_str()))
            .unwrap_or("agent")
            .into();
    }
    if inherit {
        let stage = match original {
            Some(event) => event["subtopic"].as_str(),
            None => phase(&state, binding.and_then(|p| p.subtopic.as_deref())),
        };
        if let Some(stage) = stage {
            raw["subtopic"] = stage.into();
        }
    }
    let event = parse_event(&raw)?;
    let receipt = if let Some(retry) = retry {
        retry.send(client, scope, health, &state, &event).await?
    } else {
        submit(client, event, scope, health, state, automatic, inherit).await?
    };
    let sync_error = sync
        .filter(|_| receipt["duplicate"] == false)
        .and_then(|(dir, expected, stage)| workspace::sync_subtopic(dir, &expected, &stage).err());
    Ok(Updated {
        receipt,
        delivery: DeliveryOutcome::confirmed(sync_error.is_some()),
        sync_warning: match sync_error {
            Some(e) if e.to_string().contains("符号链接") => "不允许使用符号链接。",
            _ => "请检查工作区绑定和权限。",
        },
    })
}

async fn report(command: &str, args: &[String]) -> Result<()> {
    let start = command == "start";
    let opts = report_options(command, args)?;
    let prompted = opts
        .has("prompt")
        .then(|| prompt(command, opts.get("actor")))
        .transpose()?;
    let fixed = base_version(start, opts.get("base-version"))?;
    let target = pinned(opts.get("task"), start)?;
    if let Some(agent) = opts.get("subagent") {
        ensure!(
            target.is_some(),
            "子 Agent 上报必须明确传入 --task <id> 或设置 SITREPD_TASK，不能依赖工作区指针。"
        );
        assert_main_control(&json!({"type":command,"subagent":agent}))?;
    }
    let ws = opts.get("workspace");
    let use_pointer = !start && target.is_none();
    let previous = if use_pointer {
        workspace::pointer(&workspace::root(ws)?)?
    } else {
        None
    };
    let client = connect(&opts, previous.as_ref())?;
    let binding = previous.as_ref().filter(|p| p.matches(&client.endpoint));
    let id = match target.as_deref() {
        Some(id) => id.to_owned(),
        None if start => task_name(&absolute(Path::new(ws.unwrap_or(".")))?),
        None => binding
            .context("请提供 --task、设置 SITREPD_TASK，或先用 sitrepd use <task_id> 绑定工作区。")?
            .task_id
            .clone(),
    };

    let stage = opts.get("subtopic");
    let requested = opts.get("event-id");
    let text = prompted
        .as_ref()
        .map(|p| &p.1)
        .or_else(|| opts.pos.first())
        .context("请提供一段文本。")?;
    let mut raw = json!({"v":1,"type":command,"task_id":id,"text":text});
    if let Some(actor) = opts
        .get("actor")
        .or_else(|| Some(prompted.as_ref()?.0.as_str()))
    {
        raw["actor"] = actor.into();
    }
    if let Some(base) = fixed.filter(|_| !start) {
        raw["base_version"] = base.into();
    }
    if let Some(key) = requested {
        raw["event_id"] = key.into();
    }
    for key in [
        "detail", "subagent", "outcome", "next", "ref", "evidence", "result", "project",
    ] {
        if let Some(value) = opts.get(key) {
            raw[key] = value.into();
        }
    }
    if let Some((_, _, next)) = &prompted {
        raw["next"] = next.as_str().into();
    }
    if let Some(phase) = stage {
        raw["subtopic"] = phase.into();
    }
    if let Some(parent) = opts.get("parent") {
        raw["parent_id"] = parent.into();
    }
    if let Some(parent) = opts.get("parent-task") {
        raw["parent_task"] = parent.into();
    }
    if let Some(files) = opts.get("files") {
        raw["files"] = files
            .split(',')
            .map(|s| {
                Value::from(s.trim_matches(|c: char| {
                    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
                }))
            })
            .collect();
    }
    let previous = if start {
        workspace::root(ws)
            .and_then(|root| workspace::pointer(&root))
            .ok()
            .flatten()
            .filter(|p| p.matches(&client.endpoint))
    } else {
        None
    };
    let native;
    let ack = if start {
        raw["base_version"] = fixed.unwrap_or(0).into();
        if requested.is_none() {
            raw["event_id"] = generated_id(0).into();
        }
        if raw.get("actor").is_none() {
            raw["actor"] = "agent".into();
        }
        raw = parse_event(&raw)?;
        let config = crate::project::read(&workspace::root(ws)?)?;
        let trace = crate::session::Trace::workspace(config.as_ref(), &client.endpoint);
        let health = daemon::ensure_tracing(&client.endpoint, trace).await?;
        native = crate::session::capture(&opts, trace, &health)?;
        if !opts.has("project") {
            let mut project = config
                .filter(|c| c.enabled && c.privacy.is_some() && c.matches(&client.endpoint))
                .and_then(|c| c.project)
                .or_else(|| previous.as_ref().and_then(|p| p.project.clone()));
            if requested.is_some() && target.is_some() {
                match client.get(&id, Some(MAX_SAFE)).await {
                    Ok(original) => project = original["project"].as_str().map(str::to_owned),
                    Err(err) if err.code == "TASK_NOT_FOUND" => {}
                    Err(err) => return Err(err.into()),
                }
            }
            if let Some(name) = project {
                raw["project"] = name.into();
                raw = parse_event(&raw)?;
            }
        }
        submit(
            &client,
            raw.clone(),
            &workspace::root(ws)?,
            &health,
            Value::Null,
            false,
            false,
        )
        .await?
    } else {
        let health = client.require_online().await?;
        native = if crate::session::requested(&opts) {
            let cfg = crate::project::read(&workspace::tracking_root(ws)?)?;
            let trace = crate::session::Trace::workspace(cfg.as_ref(), &client.endpoint);
            crate::session::capture(&opts, trace, &health)?
        } else {
            None
        };
        update_defaults(&mut raw);
        let dir = workspace::tracking_root(ws)?;
        let result = update(&client, raw.take(), binding, Some(&dir), &health).await?;
        if result.delivery == DeliveryOutcome::ConfirmedWithWarning {
            eprintln!("简报已送达，工作区阶段未同步。{}", result.sync_warning);
        }
        if !opts.has("json")
            && !opts.has("subagent")
            && let Some(scale) = crate::boundary::reported(&client, &health, &result.receipt).await
        {
            eprintln!(
                "task_scale {scale} · Review the deliverable before rollover (--expect-database {}).",
                scale["database_id"].as_str().unwrap()
            );
        }
        result.receipt
    };
    crate::session::post_commit(&client, &ack, native).await;
    println!("{ack}");
    if opts.has("subagent") && !opts.has("parent") {
        eprintln!(
            "简报已送达。下次使用 --subagent 时请加 --parent <派发或分支事件ID>，让画布显示分叉。"
        );
    }
    if start
        && after_start(&opts, &client, &raw, previous.as_ref())
            .await
            .is_err()
    {
        eprintln!("任务已创建，工作区绑定失败。请核对回执并用 sitrepd use 重新绑定。");
    }
    Ok(())
}

async fn after_start(
    opts: &Args,
    client: &Client,
    event: &Value,
    previous: Option<&Pointer>,
) -> Result<()> {
    let id = event["task_id"].as_str().context("无效的 task_id。")?;
    if opts.has("no-bind") {
        let sep = if id.starts_with('-') { "=" } else { " " };
        println!("未修改工作区绑定，后续上报请使用 --task{sep}{id}。");
    } else {
        if let Some(old) = previous
            .map(|p| p.task_id.as_str())
            .filter(|&old| old != id)
        {
            match client.get(old, Some(MAX_SAFE)).await {
                Ok(task) if matches!(task["status"].as_str(), Some("running" | "waiting")) => {
                    println!(
                        "⚠ 工作区原任务 {old} 仍为 {}，将更新绑定。并行启动请用 start --no-bind 保留原任务。",
                        task["status"].as_str().unwrap_or_default()
                    );
                }
                Err(err) if err.code != "TASK_NOT_FOUND" => println!(
                    "⚠ 无法确认原任务 {old} 状态。并行启动请用 start --no-bind 保留原绑定。"
                ),
                _ => {}
            }
        }
        if let Err(err) = workspace::root(opts.get("workspace")).and_then(|root| {
            bind(
                &root,
                &client.endpoint,
                id,
                event["actor"].as_str().unwrap_or_default(),
                event["subtopic"].as_str(),
                event["project"].as_str(),
            )
        }) {
            bail!("任务已创建，工作区绑定失败。{err} 请用 sitrepd use {id} 重新绑定。");
        }
    }
    if let Ok(pin) = env::var("SITREPD_TASK")
        && pin != id
    {
        let old = if valid_id(&pin) {
            pin.as_str()
        } else {
            "（无效值）"
        };
        println!(
            "提示：当前环境变量 SITREPD_TASK={old} 仍指向旧任务，后续上报请更新为 SITREPD_TASK={id} 或显式传 --task={id}。"
        );
    } else {
        println!("跨 Agent 接力时每次上报请固定 --task={id}，或在当前会话设置 SITREPD_TASK={id}。");
    }
    if let Some(hint) = resume::service_hint(&client.endpoint) {
        println!("{hint}");
    }
    daemon::show_dashboard(&client.dashboard(id), opts.has("open"));
    Ok(())
}

async fn select_active(client: &Client, as_json: bool) -> Result<Option<String>> {
    let tasks = client.list().await?;
    let all = tasks.as_array().context("任务列表无效。")?;
    let active: Vec<_> = all
        .iter()
        .filter(|t| matches!(t["status"].as_str(), Some("running" | "waiting")))
        .cloned()
        .collect();
    if active.len() == 1 {
        return Ok(active[0]["task_id"].as_str().map(str::to_owned));
    }
    let choices = if active.is_empty() { all } else { &active };
    if as_json {
        println!("{}", json!({"tasks":choices}));
    } else {
        println!("请用 sitrepd resume <task_id> 指定任务。");
        task_list(choices);
    }
    Ok(None)
}

/// Build the same JSON handoff for the CLI and MCP. Only explicit full
/// mode transfers raw history to the caller.
pub(crate) fn handoff_value(
    client: &Client,
    mut task: Value,
    from_binding: bool,
    workspace: Option<&Path>,
    mode: Mode,
    actor: Option<&str>,
) -> Result<Value> {
    let url = client.dashboard(task["task_id"].as_str().context("Missing task ID")?);
    let mut brief = resume::build(
        &task,
        &url,
        from_binding,
        &client.endpoint,
        workspace,
        mode,
        actor,
    )?;
    if mode == Mode::Full {
        // Transfer the complete stream without cloning its payloads again.
        brief["events"] = task["events"].take();
    }
    Ok(brief)
}

/// Historical advisories are optional, even after a successful start.
/// Keep the finalized brief if the service or workspace policy changes.
pub(crate) async fn enrich_handoff(
    client: &Client,
    brief: &mut Value,
    root: Option<&Path>,
    health: &Value,
) {
    if brief["mode"] != "compact" {
        return;
    }
    let privacy = || {
        root.map(project::export_privacy)
            .transpose()
            .map(Option::flatten)
    };
    let (Some(id), Some(version), Ok(local)) = (
        brief["task_id"].as_str(),
        brief["version"].as_u64(),
        privacy(),
    ) else {
        return;
    };
    let reminders = if brief["project"].is_string() {
        client
            .reminders(id, version, None, local.as_ref())
            .await
            .ok()
    } else {
        None
    };
    let reviews = client.decision_reviews(id, version, local.as_ref()).await;
    if !privacy().is_ok_and(|current| current == local) {
        return;
    }
    if let Some(response) = reminders
        && response["instance"] == health["instance"]
        && let Some(items) = response["items"].as_array()
        && !items.is_empty()
    {
        resume::append_project_dead_ends(brief, items);
    }
    if let Ok(response) = reviews
        && response["instance"] == health["instance"]
        && let Some(items) = response["items"].as_array()
        && !items.is_empty()
    {
        resume::append_decision_reviews(brief, items);
    }
}

async fn handoff(command: &str, args: &[String]) -> Result<()> {
    let rebind = command == "use";
    let opts = Args::parse(
        args,
        &[
            "workspace",
            "port",
            "data-dir",
            "actor",
            "subtopic",
            "recent",
        ],
        &["compact", "json", "full"],
    )?;
    let mode = Mode::parse(opts.has("compact"), opts.has("full"), opts.get("recent"))?;
    let compact = matches!(mode, Mode::Compact(_));
    let as_json = opts.has("json");
    ensure!(
        opts.pos.len() <= 1
            && if rebind {
                !opts.pos.is_empty() && !as_json && mode == Mode::Default
            } else {
                (!opts.has("actor") || compact) && !opts.has("subtopic")
            },
        "用法 sitrepd use <task_id> 或 sitrepd resume [task_id] [--compact [--recent N] [--actor 名称] | --full] [--json]"
    );
    ensure!(
        opts.get("actor").is_none_or(|name| valid_text(name, 64)),
        "无效的 --actor。"
    );
    let ws = opts.get("workspace");
    let target = pinned(opts.pos.first().map(String::as_str), false)?;
    let root = workspace::root(ws)?;
    let pointer = match workspace::pointer(&root) {
        Ok(p) => p,
        Err(_) if rebind => None,
        Err(err) => return Err(err),
    };
    let client = connect(
        &opts,
        if rebind || target.is_none() {
            pointer.as_ref()
        } else {
            None
        },
    )?;
    let binding = pointer.filter(|p| p.matches(&client.endpoint));
    let health = if compact || rebind || binding.is_some() || opts.has("data-dir") {
        online(&client).await?
    } else {
        Value::Null
    };
    let id = match target.or_else(|| binding.as_ref().map(|p| p.task_id.clone())) {
        Some(id) => id,
        None => match select_active(&client, as_json).await? {
            Some(id) => id,
            None => return Ok(()),
        },
    };
    ensure!(valid_id(&id), "无效的 task_id。");
    let task = client.get(&id, None).await?;
    if rebind {
        let url = client.dashboard(&id);
        bind(
            &root,
            &client.endpoint,
            &id,
            opts.get("actor")
                .or_else(|| task["actor"].as_str())
                .unwrap_or_default(),
            opts.get("subtopic").or_else(|| phase(&task, None)),
            task["project"].as_str(),
        )?;
        println!(
            "已绑定 {id} · {}\n{url}",
            task["status"].as_str().unwrap_or_default()
        );
        return Ok(());
    }
    let from_binding = opts.pos.is_empty() && binding.is_some_and(|p| p.task_id == id);
    let workspace = ws
        .or_else(|| (compact && from_binding).then_some("."))
        .map(|p| absolute(Path::new(p)))
        .transpose()?;
    let mut brief = handoff_value(
        &client,
        task,
        from_binding,
        workspace.as_deref(),
        mode,
        opts.get("actor"),
    )?;
    enrich_handoff(&client, &mut brief, Some(&root), &health).await;
    if as_json {
        println!("{brief}");
    } else {
        println!("{}", resume::markdown(&brief));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoded_options_stay_in_one_argument() -> Result<()> {
        let name = "-项目 \"$HOME\"\n";
        let token = URL_SAFE_NO_PAD.encode(name);
        let mut args = [
            format!("--project-b64={token}"),
            "--".into(),
            "--workspace-b64=YQ".into(),
        ];
        decode_options(&mut args)?;
        assert_eq!(args[0], format!("--project={name}"));
        assert_eq!(args[2], "--workspace-b64=YQ");
        Ok(())
    }

    #[test]
    fn legacy_phase_does_not_violate_protocol() {
        let session = "x".repeat(128);
        let state = json!({"last_event":{"session":session}});
        assert_eq!(resume::current_subtopic(&state), Some(session.as_str()));
        assert!(phase(&state, Some("stale")).is_none());
        let boundary = "x".repeat(64);
        let state = json!({"subtopic":boundary, "last_event":{"subagent":"qa","session":"other"}});
        assert_eq!(phase(&state, Some("old")), Some(boundary.as_str()));
    }
}
