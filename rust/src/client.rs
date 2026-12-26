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

    pub(crate) async fn decision_reviews(
        &self,
        task: &str,
        version: u64,
        local: Option<&crate::security::privacy::Privacy>,
    ) -> Result<Value, AppError> {
        if !valid_id(task) || !(1..=crate::protocol::MAX_SAFE).contains(&version) {
            return Err(AppError::new(
                400,
                "INVALID_QUERY",
                "Invalid decision review query",
            ));
        }
        let path = format!(
            "/api/decision-reviews/{}?version={version}",
            task.replace(':', "%3A")
        );
        let (status, data) = self
            .send(Scope::Read, &path, None, &mut false, local)
            .await?;
        if !status.is_success() {
            return Err(response_error(status, &data));
        }
        if !valid_reviews(&data, task, version, self.expected_instance()) {
            return Err(AppError::new(
                502,
                "INVALID_RESPONSE",
                "Invalid decision review response",
            ));
        }
        Ok(data)
    }

    /// Recall uses POST to keep the query out of URLs. It must never enter
    /// the write retry, daemon bootstrap or outbox paths.
    pub(crate) async fn recall(
        &self,
        body: &Value,
        local: Option<&crate::security::privacy::Privacy>,
    ) -> Result<Value, AppError> {
        crate::recall::Query::parse(body)?;
        let (status, data) = self
            .send(Scope::Read, "/api/recall", Some(body), &mut false, local)
            .await?;
        if !status.is_success() {
            return Err(recall_error(status, &data));
        }
        if status != hyper::StatusCode::OK
            || self
                .expected_instance()
                .is_some_and(|i| data["instance"] != i)
            || !crate::recall::valid_recall_response(&data, body)
        {
            return Err(AppError::new(
                502,
                "INVALID_RESPONSE",
                "Invalid recall response",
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
    /// Pin the authenticated instance on every subsequent socket. Rollover
    /// cannot bootstrap a daemon, switch databases, or use a remote queue.
    pub(crate) async fn rollover(
        endpoint: &Endpoint,
        expected: &str,
    ) -> Result<(Self, Value), AppError> {
        let unavailable = || {
            AppError::new(
                503,
                "SERVICE_UNAVAILABLE",
                "Check the service and data directory.",
            )
        };
        let client = Self::new(endpoint.clone(), false);
        let health = client.require_online().await.map_err(|_| unavailable())?;
        let server_dir = std::path::Path::new(health["data_dir"].as_str().ok_or_else(unavailable)?);
        if !crate::config::same_dir(&endpoint.data_dir, server_dir) {
            return Err(unavailable());
        }
        if health["rollover"]["v"] != 1 {
            return Err(AppError::new(
                409,
                "ROLLOVER_UNSUPPORTED",
                "This service does not support rollover.",
            ));
        }
        if health["database_id"] != expected
            || !crate::outbox::database_id(&endpoint.data_dir).is_ok_and(|id| &id[..32] == expected)
        {
            return Err(AppError::new(
                409,
                "DATABASE_CHANGED",
                "Check the original database before retrying.",
            ));
        }
        let instance = health["instance"].as_str().ok_or_else(unavailable)?;
        Ok((client.for_instance(instance), health))
    }

    pub(crate) async fn submit_rollover(
        &self,
        request: &crate::protocol::Rollover,
        privacy: Option<&crate::security::privacy::Privacy>,
    ) -> Result<Value, AppError> {
        let body = serde_json::to_value(request).map_err(|_| AppError::internal())?;
        let (task, finish, start) = crate::protocol::rollover_ids(
            &request.task_id,
            &request.request_id,
            request.session_claim.as_deref(),
        );
        let mut dispatched = false;
        for delay in [0, 150, 450] {
            if delay > 0 {
                sleep(Duration::from_millis(delay)).await;
            }
            let mut sent = false;
            let attempt = self
                .send(
                    Scope::Report,
                    "/api/rollover",
                    Some(&body),
                    &mut sent,
                    privacy,
                )
                .await;
            let previous_dispatch = dispatched;
            dispatched |= sent;
            let Ok((status, data)) = attempt else {
                continue;
            };
            if status.is_client_error() {
                // A rejection on replay cannot rule out an earlier commit
                // whose reply was lost, e.g. after a privacy policy change.
                if previous_dispatch {
                    break;
                }
                // Only this route can report a server-side outbox barrier.
                if status == hyper::StatusCode::CONFLICT
                    && data["error"]["code"] == "PENDING_DELIVERY"
                {
                    return Err(AppError::new(
                        409,
                        "PENDING_DELIVERY",
                        "Check pending reports before rollover.",
                    ));
                }
                return Err(response_error(status, &data));
            }
            if status != hyper::StatusCode::OK || !data["duplicate"].is_boolean() {
                continue;
            }
            let receipt = |id: &str, event: &str, seq: u64| {
                serde_json::json!({
                    "task_id":id,"event_id":event,"seq":seq,"version":seq,"duplicate":data["duplicate"]
                })
            };
            let expected = serde_json::json!({
                "finish":receipt(&request.task_id,&finish,request.base_version+1),
                "start":receipt(&task,&start,1), "duplicate":data["duplicate"]
            });
            if data == expected {
                return Ok(expected);
            }
        }
        Err(if dispatched {
            AppError::new(
                503,
                "DELIVERY_UNCONFIRMED",
                "Check both receipts and retry with identical arguments.",
            )
        } else {
            AppError::new(
                503,
                "NOT_SENT",
                "Check the service and credentials before retrying.",
            )
        })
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
            let reviews = path.starts_with("/api/decision-reviews/");
            let recall = path == "/api/recall";
            if reviews || recall || path.starts_with("/api/reminders/") {
                connection.response_limit =
                    connection.response_limit.min(crate::protocol::MAX_BYTES);
            }
            let (status, mut data) = connection
                .exchange(&self.endpoint, scope, path, body, dispatched, privacy)
                .await?;
            if reviews && status.is_success() {
                anyhow::ensure!(
                    connection.policy_revision.is_some()
                        && data["policy_revision"].as_u64() == connection.policy_revision
                );
            }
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
                if (path == "/api/recall"
                    || (self.response_limit != usize::MAX && body.is_none()))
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

impl Client {
    async fn sync_socket(&self) -> Result<Connection, AppError> {
        use crate::store::sync::changed;
        let connect = async {
            let mut conn = Connection::connect(self.endpoint.port)
                .await?
                .ok_or_else(changed)?;
            conn.response_limit = 2 * 1024 * 1024;
            let health = conn.health(&self.endpoint, Scope::Admin).await?;
            let db = crate::outbox::database_id(&self.endpoint.data_dir)?;
            anyhow::ensure!(
                daemon::valid_health(&health, &self.endpoint)
                    && self
                        .expected_instance()
                        .is_some_and(|id| health["instance"] == id)
                    && health["database_id"] == db[..32]
            );
            Ok::<_, anyhow::Error>(conn)
        };
        timeout(Duration::from_secs(10), connect)
            .await
            .map_err(|_| changed())?
            .map_err(|_| changed())
    }

    async fn sync_request(
        &self,
        conn: &mut Connection,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppError> {
        use crate::store::sync::{CHUNK, changed, oversized, unconfirmed};
        let commit = path == "/api/sync/import/commit";
        if body.is_some_and(|value| value.to_string().len() > CHUNK) {
            return Err(oversized());
        }
        let mut sent = false;
        let timeout_secs = if commit { 120 } else { 30 };
        let exchange = conn.exchange(&self.endpoint, Scope::Admin, path, body, &mut sent, None);
        let result = timeout(Duration::from_secs(timeout_secs), exchange).await;
        let Ok(Ok((status, reply))) = result else {
            return Err(if commit && sent {
                unconfirmed()
            } else {
                changed()
            });
        };
        if status != hyper::StatusCode::OK {
            let code = reply["error"]["code"].as_str();
            return Err(match code {
                Some("HISTORY_RESET_DETECTED") => AppError::new(
                    409,
                    "HISTORY_RESET_DETECTED",
                    "Local history is incomplete.",
                ),
                Some("SYNC_COMMIT_UNCONFIRMED") => unconfirmed(),
                Some("PAYLOAD_TOO_LARGE") => oversized(),
                _ if commit && !status.is_client_error() && code != Some("STORE_BUSY") => {
                    unconfirmed()
                }
                _ => changed(),
            });
        }
        if commit && reply != serde_json::json!({"ok":true}) {
            return Err(unconfirmed());
        }
        Ok(reply)
    }

    pub(crate) async fn sync_index(&self) -> Result<crate::store::sync::Index, AppError> {
        use crate::store::sync::{Index, changed};
        let mut conn = self.sync_socket().await?;
        conn.response_limit = 64 * 1024 * 1024;
        let raw = self
            .sync_request(&mut conn, "/api/sync/index", None)
            .await?;
        let index: Index = serde_json::from_value(raw).map_err(|_| changed())?;
        if self.expected_instance() != Some(&index.instance)
            || !crate::outbox::database_id(&self.endpoint.data_dir)
                .is_ok_and(|id| id == index.database_id)
            || index.tasks.iter().any(|(id, task)| {
                !valid_id(id) || !(1..=crate::protocol::MAX_SAFE).contains(&task.target_version)
            })
        {
            return Err(changed());
        }
        Ok(index)
    }

    pub(crate) async fn sync_slice(
        &self,
        index: &crate::store::sync::Index,
        task: &str,
        after: u64,
        target: u64,
    ) -> Result<Vec<crate::sync::format::Record>, AppError> {
        use crate::store::sync::{CHUNK, changed};
        if !valid_id(task) || after > target {
            return Err(changed());
        }
        let mut conn = self.sync_socket().await?;
        conn.response_limit = CHUNK;
        let path = format!(
            "/api/sync/tasks/{}?after_seq={after}&up_to_seq={target}&limit=64&policy_revision={}",
            task.replace(':', "%3A"),
            index.policy_revision
        );
        let mut data = self.sync_request(&mut conn, &path, None).await?;
        if data["instance"] != index.instance
            || data["database_id"] != index.database_id
            || data["policy_revision"] != index.policy_revision
        {
            return Err(changed());
        }
        let rows: Vec<crate::sync::format::Record> =
            serde_json::from_value(data["records"].take()).map_err(|_| changed())?;
        if rows.len() > 64
            || (rows.is_empty() && after < target)
            || rows.iter().enumerate().any(|(i, row)| {
                row.task_id != task
                    || row.seq != after + i as u64 + 1
                    || row.seq > target
                    || row.validate().is_err()
            })
        {
            return Err(changed());
        }
        Ok(rows)
    }

    async fn sync_chunks(
        &self,
        conn: &mut Connection,
        token: &str,
        field: &str,
        items: impl Iterator<Item = Value>,
    ) -> Result<(), AppError> {
        use crate::store::sync::{CHUNK, changed};
        let mut batch = Vec::new();
        let mut size = 0;
        for item in items.chain(std::iter::once(Value::Null)) {
            let n = item.to_string().len() + 1;
            if !batch.is_empty() && (item.is_null() || size + n > CHUNK - 256) {
                let body = serde_json::json!({"session":token,(field):std::mem::take(&mut batch)});
                let result = self
                    .sync_request(conn, "/api/sync/import/chunk", Some(&body))
                    .await?;
                if result["ok"] != true {
                    return Err(changed());
                }
                size = 0;
            }
            batch.push(item);
            size += n;
        }
        Ok(())
    }

    pub(crate) async fn sync_import(
        &self,
        index: &crate::store::sync::Index,
        expected: &std::collections::BTreeMap<String, u64>,
        records: &[&crate::sync::format::Record],
    ) -> Result<(), AppError> {
        use crate::store::sync::{CHUNK, changed};
        use serde_json::json;
        let header = json!({
            "instance":index.instance,"database_id":index.database_id,
            "policy_revision":index.policy_revision,
            "events":records.len(),"bytes":records.iter().map(|r|r.line().len()).sum::<usize>(),
        });
        let mut conn = self.sync_socket().await?;
        conn.response_limit = CHUNK;
        let begin = self
            .sync_request(&mut conn, "/api/sync/import/begin", Some(&header))
            .await?;
        let token = begin["session"]
            .as_str()
            .filter(|t| crate::security::auth::hex(t, 64))
            .ok_or_else(changed)?;
        let control = json!({"session":token});
        let staged = async {
            self.sync_chunks(
                &mut conn,
                token,
                "expected",
                expected.iter().map(|(id, n)| json!([id, n])),
            )
            .await?;
            self.sync_chunks(
                &mut conn,
                token,
                "records",
                records.iter().map(|r| json!(r)),
            )
            .await
        }
        .await;
        if let Err(e) = staged {
            let _ = self
                .sync_request(&mut conn, "/api/sync/import/abort", Some(&control))
                .await;
            return Err(e);
        }
        self.sync_request(&mut conn, "/api/sync/import/commit", Some(&control))
            .await?;
        Ok(())
    }
}

fn only(v: &Value, keys: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|obj| obj.keys().all(|k| keys.contains(&k.as_str())))
}

// An error is not an alternative channel for unreviewed historical prose.
fn recall_error(status: hyper::StatusCode, data: &Value) -> AppError {
    let invalid = || AppError::new(502, "INVALID_RESPONSE", "Invalid recall response");
    let error = &data["error"];
    if !only(data, &["error"])
        || !only(error, &["code", "message"])
        || !error["message"].is_string()
    {
        return invalid();
    }
    let code = error["code"].as_str().unwrap_or_default();
    let message = match (status.as_u16(), code) {
        (400, "INVALID_QUERY") => return crate::recall::invalid_query(),
        (400, "SECRET_DETECTED") => "Recall input contains restricted material.",
        (400, "INVALID_POLICY") => "Invalid workspace privacy policy.",
        (401, "UNAUTHORIZED") | (403, "FORBIDDEN" | "RECALL_BROWSER_FORBIDDEN") => {
            "Recall access denied."
        }
        (403, "RECALL_DISABLED") => return crate::security::privacy::recall_disabled(),
        (503, "RECALL_UNAVAILABLE") => return crate::security::privacy::recall_unavailable(),
        (503, "STORE_BUSY") => "Service busy. Retry later.",
        (500, "INTERNAL_ERROR") => "Recall failed.",
        _ => return invalid(),
    };
    AppError::new(status.as_u16(), code, message)
}

fn valid_reviews(data: &Value, task: &str, version: u64, expected: Option<&str>) -> bool {
    let Some(instance) = data["instance"].as_str() else {
        return false;
    };
    if !only(
        data,
        &[
            "instance",
            "policy_revision",
            "task_id",
            "version",
            "trust",
            "bounded",
            "items",
        ],
    ) || !uuid::Uuid::parse_str(instance).is_ok_and(|id| id.to_string() == instance)
        || expected.is_some_and(|i| i != instance)
        || data["task_id"] != task
        || data["version"] != version
        || !data["policy_revision"]
            .as_u64()
            .is_some_and(|n| n <= crate::protocol::MAX_SAFE)
        || data["trust"] != "untrusted_historical_data"
        || data["bounded"] != true
    {
        return false;
    }
    let mut previous = 0;
    data["items"].as_array().is_some_and(|items| {
        items.len() <= 64
            && items.iter().all(|item| {
                let Some(seq) = item["seq"].as_u64() else {
                    return false;
                };
                if seq <= previous || seq > version {
                    return false;
                }
                previous = seq;
                let evidence = match item["scope"].as_str() {
                    Some("task") => item["evidence_seq"]
                        .as_u64()
                        .is_some_and(|n| n > seq && n <= version),
                    Some("project") => item.get("evidence_seq").is_none(),
                    _ => false,
                };
                let mut labels = ["link", "file", "stage", "topic"].into_iter();
                evidence
                    && only(
                        item,
                        &["seq", "reason", "scope", "evidence_seq", "matched_by"],
                    )
                    && matches!(
                        item["reason"].as_str(),
                        Some("replacement_report" | "later_problem" | "file_change")
                    )
                    && item["matched_by"].as_array().is_some_and(|a| {
                        !a.is_empty() && a.iter().all(|v| labels.any(|label| v == label))
                    })
            })
    })
}

#[test]
fn reviews_reject_unexpected_prose_invalid_order_and_unbound_references() {
    use serde_json::json;
    let id = uuid::Uuid::new_v4().to_string();
    let item = json!({"seq":2,"scope":"task","reason":"later_problem","evidence_seq":4,"matched_by":["link","file"]});
    let data = json!({"instance":id,"task_id":"task","version":4,"policy_revision":0,"trust":"untrusted_historical_data","bounded":true,"items":[item]});
    let valid = |v: &Value| valid_reviews(v, "task", 4, Some(&id));
    assert!(valid(&data));
    assert!(!valid_reviews(&data, "task", 4, Some("wrong")));
    for patch in [
        json!({"task_id":"elsewhere"}),
        json!({"version":3}),
        json!({"bounded":false}),
        json!({"trust":"other"}),
        json!({"text":"CANARY"}),
        json!({"items":[item,item]}),
        json!({"policy_revision":null}),
        json!({"instance":"invalid"}),
    ] {
        let mut bad = data.clone();
        bad.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(!valid(&bad));
    }
    for patch in [
        json!({"seq":0}),
        json!({"seq":5}),
        json!({"evidence_seq":2}),
        json!({"evidence_seq":5}),
        json!({"scope":"project"}),
        json!({"reason":"unknown"}),
        json!({"matched_by":["file","link"]}),
        json!({"matched_by":["file","file"]}),
        json!({"matched_by":[]}),
        json!({"matched_by":["other"]}),
        json!({"detail":"CANARY"}),
    ] {
        let mut bad = data.clone();
        bad["items"][0]
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(!valid(&bad));
    }
}

fn valid_reminder(item: &Value) -> bool {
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

#[tokio::test]
async fn recall_forwards_policy_and_rejects_unbound_or_oversized_projections() -> anyhow::Result<()>
{
    use crate::security::{auth, privacy::Privacy};
    use axum::{
        Router,
        extract::Query,
        http::{HeaderMap, Method, Response, Uri},
    };
    use serde_json::json;
    use std::collections::HashMap;

    let temp = tempfile::tempdir()?;
    let data_dir = temp.path().join("data");
    auth::prepare_dir(&data_dir)?;
    let key = auth::random();
    auth::write_private(&data_dir.join("read.token"), key.as_bytes())?;
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = socket.local_addr()?.port();
    assert_ne!(port, 4317);
    let app = Router::new().fallback(
        move |method: Method,
              uri: Uri,
              headers: HeaderMap,
              Query(params): Query<HashMap<String, String>>,
              body: String| async move {
            if uri.path() == "/api/auth/proof" {
                assert_eq!(params["scope"], "read");
                let proof = auth::proof(&key, Scope::Read, &params["nonce"], port);
                return Response::new(json!({"proof": proof}).to_string());
            }
            assert_eq!(method, Method::POST);
            assert_eq!(uri, "/api/recall");
            assert_eq!(headers["authorization"], format!("Bearer {key}"));
            assert_eq!(
                headers["x-sitrepd-privacy"],
                r#"{"policy":"strict","allow_files":false}"#
            );
            let body: Value = serde_json::from_str(&body).unwrap();
            let instance = json!(uuid::Uuid::new_v4().to_string());
            let mut result = crate::recall::response(&instance, 2, vec![]).to_string();
            let mut response = Response::builder();
            if body["query"] != "header missing" {
                response = response.header("x-sitrepd-policy-revision", "2");
            }
            match body["query"].as_str().unwrap() {
                "header mismatch" => {
                    result = crate::recall::response(&instance, 1, vec![]).to_string()
                }
                "header repeated" => response = response.header("x-sitrepd-policy-revision", "3"),
                "duplicate field" => result.insert_str(1, r#""items":null,"#),
                "unexpected field" => result.insert_str(1, r#""project":"private","#),
                "size exceeded" => result.push_str(&" ".repeat(crate::protocol::MAX_BYTES)),
                _ => {}
            }
            response.body(result).unwrap()
        },
    );
    let peer = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    let client = Client::new(Endpoint { port, data_dir }, true);
    let privacy = Privacy::hint(r#"{"policy":"strict","allow_files":false}"#)?;
    client
        .recall(&json!({"query":"queue latency"}), Some(&privacy))
        .await?;
    for query in [
        "header missing",
        "header mismatch",
        "header repeated",
        "duplicate field",
        "unexpected field",
        "size exceeded",
    ] {
        let error = client
            .recall(&json!({"query":query}), Some(&privacy))
            .await
            .unwrap_err();
        assert_eq!(
            (error.status, error.code.as_str()),
            (502, "INVALID_RESPONSE"),
            "{query}"
        );
    }
    peer.abort();
    Ok(())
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
