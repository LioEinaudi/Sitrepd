//! The CLI and MCP share a loopback-only transport. Version rebasing belongs
//! to the shared reporting layer: a transport retry never changes a report.
use crate::{
    config::Endpoint,
    daemon,
    protocol::{AppError, safe_integer, valid_id, valid_text},
    security::auth::Scope,
    transport::Connection,
};
use serde_json::Value;
use std::time::Duration;
use tokio::time::{sleep, timeout};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DeliveryOutcome {
    NotSent,
    Confirmed,
    Unconfirmed,
    Rejected,
    ConfirmedWithWarning,
}

impl DeliveryOutcome {
    pub(crate) fn failure(error: &AppError) -> Self {
        Self::failure_code(&error.code)
    }
    fn failure_code(code: &str) -> Self {
        match code {
            "DELIVERY_UNCONFIRMED" => Self::Unconfirmed,
            "NOT_SENT"
            | "SERVICE_OFFLINE"
            | "SERVICE_UNAVAILABLE"
            | "READ_FAILED"
            | "PENDING_DELIVERY" => Self::NotSent,
            _ => Self::Rejected,
        }
    }
    pub(crate) fn confirmed(warning: bool) -> Self {
        if warning {
            Self::ConfirmedWithWarning
        } else {
            Self::Confirmed
        }
    }
}
pub struct Client {
    pub endpoint: Endpoint,
    auto_start: bool,
    response_limit: usize,
    expected_instance: Option<Box<str>>,
}

/// An authenticated snapshot. Older services may omit the freshness clock.
pub struct TaskIndex {
    pub policy_revision: Option<u64>,
    pub tasks: Vec<Value>,
    pub server_time: Option<i64>,
    pub stale_seconds: Option<u64>,
    pub instance: Option<String>,
}

impl Client {
    pub fn new(endpoint: Endpoint, auto_start: bool) -> Self {
        Self {
            endpoint,
            auto_start,
            response_limit: usize::MAX,
            expected_instance: None,
        }
    }
    pub(crate) fn for_instance(mut self, instance: &str) -> Self {
        self.expected_instance = Some(instance.into());
        self
    }
    pub(crate) fn expected_instance(&self) -> Option<&str> {
        self.expected_instance.as_deref()
    }
    pub(crate) fn with_response_limit(mut self, bytes: usize) -> Self {
        self.response_limit = bytes;
        self
    }
    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}/{path}", self.endpoint.port)
    }
    pub fn dashboard(&self, id: &str) -> String {
        self.url(&format!("?task={}", id.replace(':', "%3A")))
    }
    /// High-level writers may need to read a version before their first POST.
    /// Check the configured service before accessing its write credential.
    pub(crate) async fn prepare_write(&self) -> Result<Value, AppError> {
        if self.auto_start {
            daemon::ensure_daemon(&self.endpoint)
                .await
                .map_err(|_| AppError::new(503, "SERVICE_UNAVAILABLE", "无法确认本地服务。"))
        } else {
            self.require_online().await
        }
    }

    pub(crate) async fn require_online(&self) -> Result<Value, AppError> {
        match daemon::bounded_health(&self.endpoint, self.response_limit).await {
            Ok(Some(health)) => Ok(health),
            Ok(None) => Err(AppError::new(
                503,
                "SERVICE_OFFLINE",
                "服务离线，请先启动服务。",
            )),
            Err(_) => Err(AppError::new(
                503,
                "SERVICE_UNAVAILABLE",
                "无法确认本地服务或数据目录。",
            )),
        }
    }
    pub async fn index(&self) -> Result<TaskIndex, AppError> {
        let mut index = self
            .request("/api/tasks", None, |v| {
                v["tasks"]
                    .as_array()
                    .is_some_and(|rows| rows.iter().all(valid_row))
            })
            .await?;
        let tasks = std::mem::take(index["tasks"].as_array_mut().expect("validated index"));
        let mut snapshot = TaskIndex {
            policy_revision: index["policy_revision"].as_u64(),
            tasks,
            server_time: index["server_time"]
                .as_i64()
                .filter(|&t| t >= 0 && chrono::DateTime::from_timestamp_millis(t).is_some()),
            stale_seconds: safe_integer(&index["stale_seconds"]).filter(|&s| s > 0),
            instance: index["instance"].as_str().map(str::to_owned),
        };
        for row in &mut snapshot.tasks {
            project(
                row,
                &["next", "evidence", "open_problems", "closed_problems"],
            );
            if !row["updated_at"].is_string() {
                row["updated_at"] = Value::Null;
            }
        }
        Ok(snapshot)
    }
    pub async fn list(&self) -> Result<Value, AppError> {
        Ok(Value::Array(self.index().await?.tasks))
    }
    pub async fn get(&self, id: &str, after: Option<u64>) -> Result<Value, AppError> {
        if !valid_id(id) {
            return Err(AppError::new(
                400,
                "INVALID_QUERY",
                "无效的 task_id 或 after_seq",
            ));
        }
        let mut path = format!("/api/tasks/{}", id.replace(':', "%3A"));
        if let Some(n) = after {
            path.push_str(&format!("?after_seq={n}"));
        }
        let mut task = self
            .request(&path, None, |v| v["task_id"] == id && valid_task(v))
            .await?;
        project(
            &mut task,
            &[
                "problem_counts",
                "subtopic",
                "subagent_states",
                "events",
                "last_event",
                "next",
                "open_problems",
                "pending_ask",
            ],
        );
        if let Some(counts) = task["problem_counts"].as_object_mut() {
            counts.retain(|k, _| matches!(k.as_str(), "open" | "closed"));
        }
        Ok(task)
    }
    pub(crate) async fn reminders(
        &self,
        task: &str,
        version: u64,
        problem: Option<u64>,
        local: Option<&crate::security::privacy::Privacy>,
    ) -> Result<Value, AppError> {
        if !valid_id(task) {
            return Err(AppError::new(400, "INVALID_QUERY", "Invalid task ID"));
        }
        let mut path = format!(
            "/api/reminders/{}?version={version}",
            task.replace(':', "%3A")
        );
        if let Some(n) = problem {
            path.push_str(&format!("&problem_seq={n}"));
        }
        let (status, data) = self
            .send(Scope::Read, &path, None, &mut false, local)
            .await?;
        if !status.is_success() {
            return Err(response_error(status, &data));
        }
        if data["task_id"] != task
            || data["version"] != version
            || data["problem_seq"] != serde_json::json!(problem)
            || data["trust"] != "untrusted_historical_data"
            || !data["instance"].is_string()
            || self
                .expected_instance()
                .is_some_and(|i| data["instance"] != i)
            || !data["policy_revision"].is_u64()
            || !data["items"]
                .as_array()
                .is_some_and(|items| items.len() <= 3 && items.iter().all(valid_reminder))
        {
            return Err(AppError::new(
                502,
                "INVALID_RESPONSE",
                "Invalid reminder response",
            ));
        }
        Ok(data)
    }

    pub async fn report(&self, event: &Value) -> Result<Value, AppError> {
        let seq = event["base_version"].as_u64().unwrap_or_default() + 1;
        let mut receipt = self
            .request("/api/events", Some(event), |v| {
                v["task_id"] == event["task_id"]
                    && v["event_id"] == event["event_id"]
                    && v["seq"] == seq
                    && v["version"]
                        .as_u64()
                        .is_some_and(|n| match v["duplicate"].as_bool() {
                            Some(true) => n >= seq,
                            Some(false) => n == seq,
                            None => false,
                        })
            })
            .await?;
        receipt
            .as_object_mut()
            .expect("validated receipt")
            .retain(|key, _| {
                matches!(
                    key.as_str(),
                    "task_id" | "event_id" | "seq" | "version" | "duplicate"
                )
            });
        Ok(receipt)
    }
    async fn send(
        &self,
        scope: Scope,
        path: &str,
        body: Option<&Value>,
        dispatched: &mut bool,
        privacy: Option<&crate::security::privacy::Privacy>,
    ) -> Result<(hyper::StatusCode, Value), AppError> {
        let exchange = async {
            let Some(mut connection) = Connection::connect(self.endpoint.port).await? else {
                return Ok::<_, anyhow::Error>(None);
            };
            connection.response_limit = self.response_limit;
            // A pairing confirmation must reach the same authenticated
            // instance the user saw. Check on the very socket used to send
            // the command, so a replacement cannot win a reconnect race.
            if let Some(instance) = self.expected_instance() {
                let health = Box::pin(connection.health(&self.endpoint, Scope::Read)).await?;
                anyhow::ensure!(
                    daemon::valid_health(&health, &self.endpoint) && health["instance"] == instance,
                    "Service instance changed"
                );
            }
            if path.starts_with("/api/reminders/") {
                connection.response_limit =
                    connection.response_limit.min(crate::protocol::MAX_BYTES);
            }
            let (status, mut data) = connection
                .exchange(&self.endpoint, scope, path, body, dispatched, privacy)
                .await?;
            if path == "/api/tasks" && status.is_success() && data.is_object() {
                data["policy_revision"] = connection.policy_revision.into();
            }
            Ok(Some((status, data)))
        };
        match timeout(Duration::from_secs(3), exchange).await {
            Ok(Ok(Some(value))) => Ok(value),
            Ok(Ok(None)) => Err(AppError::new(
                503,
                "SERVICE_OFFLINE",
                "服务离线，请先启动服务。",
            )),
            Ok(Err(e)) if e.is::<AppError>() => Err(e.downcast::<AppError>().unwrap()),
            Ok(Err(e))
                if self.response_limit != usize::MAX
                    && body.is_none()
                    && *dispatched
                    && e.is::<crate::transport::InvalidResponse>() =>
            {
                Err(AppError::new(502, "INVALID_RESPONSE", "Invalid response"))
            }
            _ => Err(AppError::new(
                503,
                "SERVICE_UNAVAILABLE",
                "无法验证服务或凭据。",
            )),
        }
    }
    pub async fn admin(&self, path: &str, body: &Value) -> Result<Value, AppError> {
        self.scoped(Scope::Admin, path, Some(body)).await
    }

    pub async fn scoped(
        &self,
        scope: Scope,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppError> {
        let (status, value) = self.send(scope, path, body, &mut false, None).await?;
        if status.is_success() {
            Ok(value)
        } else {
            Err(response_error(status, &value))
        }
    }
    async fn request(
        &self,
        path: &str,
        body: Option<&Value>,
        valid: impl Fn(&Value) -> bool,
    ) -> Result<Value, AppError> {
        let mut bootstrap = self.auto_start && body.is_some();
        let scope = if body.is_some() {
            Scope::Report
        } else {
            Scope::Read
        };
        let mut dispatched = false;
        for delay in [0, 150, 450] {
            if delay > 0 {
                sleep(Duration::from_millis(delay)).await;
            }
            // A failed handshake on a retry is not a malformed task response.
            // Only delivery decisions need to remember any previous dispatch.
            let mut attempt_dispatched = false;
            let attempt = self
                .send(scope, path, body, &mut attempt_dispatched, None)
                .await;
            dispatched |= attempt_dispatched;
            let (status, data) = match attempt {
                Ok(value) => value,
                Err(e) if e.code == "INVALID_RESPONSE" => return Err(e),
                Err(e) => {
                    if bootstrap && e.code == "SERVICE_OFFLINE" && delay != 450 {
                        bootstrap = false;
                        if daemon::ensure_daemon(&self.endpoint).await.is_err() {
                            break;
                        }
                    }
                    continue;
                }
            };
            if status.is_client_error() {
                return Err(response_error(status, &data));
            } else if status.is_success() && valid(&data) {
                return Ok(data);
            } else if status.is_success() && body.is_none() && self.response_limit != usize::MAX {
                return Err(AppError::new(502, "INVALID_RESPONSE", "Invalid response"));
            }
        }
        Err(if body.is_some() && !dispatched {
            AppError::new(503, "NOT_SENT", "未提交，请核对服务与凭据后重试。")
        } else if body.is_some() {
            AppError::new(
                503,
                "DELIVERY_UNCONFIRMED",
                "未送达或未能确认回执。请检查服务与数据目录，恢复后用原 ID 和内容重试。",
            )
        } else {
            AppError::new(503, "READ_FAILED", "读取失败，请检查本地汇报服务。")
        })
    }
}

fn valid_reminder(item: &Value) -> bool {
    let only = |v: &Value, keys: &[&str]| {
        v.as_object()
            .is_some_and(|obj| obj.keys().all(|k| keys.contains(&k.as_str())))
    };
    let part = |e: &Value| e["seq"].as_u64().is_some_and(|n| n > 0) && e["text"].is_string();
    let d = &item["dropped"];
    only(
        item,
        &[
            "source_task_id",
            "source_started_at",
            "problem",
            "approach",
            "dropped",
            "matched_by",
        ],
    ) && optional(item, "source_task_id", |v| v.as_str().is_some_and(valid_id))
        && item["source_started_at"].is_string()
        && optional(item, "problem", |p| part(p) && only(p, &["seq", "text"]))
        && optional(item, "approach", |a| {
            part(a)
                && only(a, &["seq", "text", "type"])
                && matches!(a["type"].as_str(), Some("decision" | "method"))
        })
        && part(d)
        && only(d, &["seq", "event_id", "type", "text", "detail"])
        && optional(d, "detail", Value::is_string)
        && d["event_id"].as_str().is_some_and(valid_id)
        && matches!(d["type"].as_str(), Some("progress" | "decision" | "method"))
        && item["matched_by"].as_array().is_some_and(|a| {
            a.iter().all(|v| {
                matches!(
                    v.as_str(),
                    Some("file" | "stem" | "directory" | "terms" | "stage" | "goal")
                )
            })
        })
        && !crate::security::auth::any_string(item, &|s| {
            crate::security::terminal::restricted(s, crate::security::privacy::restricted_text)
        })
}

fn response_error(status: hyper::StatusCode, data: &Value) -> AppError {
    let e = &data["error"];
    if let (Some(code), Some(message)) = (e["code"].as_str(), e["message"].as_str())
        && DeliveryOutcome::failure_code(code) == DeliveryOutcome::Rejected
        && optional(e, "version", Value::is_u64)
        && !crate::security::unsafe_diagnostic(code)
        && !crate::security::unsafe_diagnostic(message)
    {
        let mut error = AppError::new(status.as_u16(), code, message);
        error.version = e["version"].as_u64();
        return error;
    }
    AppError::new(502, "INVALID_RESPONSE", "本地服务返回异常错误信息。")
}

#[tokio::test]
async fn bounded_read_retries_a_bad_proof_after_a_dispatched_request() -> anyhow::Result<()> {
    use crate::security::auth;
    use axum::{
        Router,
        extract::Query,
        http::{StatusCode, Uri},
    };
    use std::{
        collections::HashMap,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
    };

    let temp = tempfile::tempdir()?;
    let data_dir = temp.path().join("data");
    auth::prepare_dir(&data_dir)?;
    let key = auth::random();
    auth::write_private(&data_dir.join("read.token"), key.as_bytes())?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    assert!(!matches!(port, 4317 | 4318));
    let count = Arc::new(AtomicUsize::new(0));
    let step = count.clone();
    let app = Router::new().fallback(
        move |uri: Uri, Query(query): Query<HashMap<String, String>>| async move {
            match (step.fetch_add(1, Ordering::SeqCst), uri.path()) {
                (0 | 3, "/api/auth/proof") => {
                    let proof = auth::proof(&key, Scope::Read, &query["nonce"], port);
                    (
                        StatusCode::OK,
                        serde_json::json!({"proof": proof}).to_string(),
                    )
                }
                (1, "/api/tasks") => (StatusCode::INTERNAL_SERVER_ERROR, "{}".into()),
                (2, "/api/auth/proof") => (StatusCode::OK, "{".into()),
                (4, "/api/tasks") => (StatusCode::OK, r#"{"tasks":[]}"#.into()),
                _ => (StatusCode::BAD_REQUEST, "{}".into()),
            }
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = Client::new(Endpoint { port, data_dir }, false).with_response_limit(1024);
    let result = client.index().await;
    server.abort();
    assert!(result?.tasks.is_empty());
    assert_eq!(count.load(Ordering::SeqCst), 5);
    Ok(())
}

#[test]
fn server_errors_cannot_claim_local_delivery_phases() {
    for code in [
        "DELIVERY_UNCONFIRMED",
        "NOT_SENT",
        "SERVICE_OFFLINE",
        "SERVICE_UNAVAILABLE",
        "READ_FAILED",
        "PENDING_DELIVERY",
    ] {
        let error = response_error(
            hyper::StatusCode::BAD_REQUEST,
            &serde_json::json!({"error":{"code":code,"message":"invalid"}}),
        );
        assert_eq!(error.code, "INVALID_RESPONSE");
        assert_eq!(DeliveryOutcome::failure(&error), DeliveryOutcome::Rejected);
    }
}

// Match the reference client's public projection. Never forward extra server
// properties to a host. Historical events and branch names are opaque data.
fn project(value: &mut Value, fields: &[&str]) {
    value
        .as_object_mut()
        .expect("validated task")
        .retain(|k, _| {
            matches!(
                k.as_str(),
                "task_id"
                    | "version"
                    | "actor"
                    | "goal"
                    | "updated_at"
                    | "started_at"
                    | "status"
                    | "project"
                    | "parent_task"
                    | "stage_count"
            ) || fields.contains(&k.as_str())
        });
}

fn optional(v: &Value, key: &str, check: impl Fn(&Value) -> bool) -> bool {
    v.get(key).is_none_or(check)
}
fn strings(v: &Value, keys: &[&str]) -> bool {
    keys.iter().all(|k| v[*k].is_string())
}
fn nullable_string(v: &Value) -> bool {
    v.is_null() || v.is_string()
}
fn number(v: &Value) -> bool {
    safe_integer(v).is_some()
}

fn common(v: &Value) -> bool {
    strings(v, &["task_id", "actor", "goal", "started_at"])
        && matches!(
            v["status"].as_str(),
            Some("running" | "waiting" | "done" | "failed" | "cancelled")
        )
        && v["version"].as_u64().is_some_and(|n| n > 0)
        && optional(v, "project", |p| {
            p.as_str().is_some_and(|s| valid_text(s, 64))
        })
        && optional(v, "parent_task", |p| p.as_str().is_some_and(valid_id))
        && optional(v, "stage_count", number)
}
fn valid_row(v: &Value) -> bool {
    common(v)
        && optional(v, "next", nullable_string)
        && optional(v, "evidence", Value::is_string)
        && optional(v, "open_problems", number)
        && optional(v, "closed_problems", number)
}
fn valid_task(v: &Value) -> bool {
    common(v)
        && v["updated_at"].is_string()
        && v.get("next").is_some_and(nullable_string)
        && v["events"].is_array()
        && v["last_event"].is_object()
        && v["open_problems"].is_array()
        && v.get("pending_ask")
            .is_some_and(|q| q.is_object() || q.is_null())
        && optional(v, "subtopic", Value::is_string)
        && optional(v, "problem_counts", |c| {
            number(&c["open"]) && number(&c["closed"])
        })
        && optional(v, "subagent_states", |s| {
            s.as_object().is_some_and(|m| {
                m.values().all(|b| {
                    b["event_id"].as_str().is_some_and(valid_id)
                        && number(&b["seq"])
                        && b["updated_at"].is_string()
                        && b["actor"].as_str().is_some_and(|v| valid_text(v, 64))
                        && ["text", "next"]
                            .iter()
                            .all(|k| b[*k].as_str().is_some_and(|v| valid_text(v, 1000)))
                        && optional(b, "outcome", |o| o == "adopted" || o == "dropped")
                })
            })
        })
}
