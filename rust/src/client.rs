//! The CLI and MCP share a loopback-only transport. Version rebasing belongs
//! to the shared reporting layer: a transport retry never changes a report.
use crate::{
    config::{Endpoint, read_token},
    daemon,
    protocol::{AppError, safe_integer, valid_id, valid_text},
};
use reqwest::{header::CONTENT_TYPE, redirect::Policy};
use serde_json::Value;
use std::{error::Error, io, time::Duration};
use tokio::time::sleep;

fn is_refused(err: &reqwest::Error) -> bool {
    let mut cause = err.source();
    while let Some(e) = cause {
        if e.downcast_ref::<io::Error>()
            .is_some_and(|io| io.kind() == io::ErrorKind::ConnectionRefused)
        {
            return true;
        }
        cause = e.source();
    }
    false
}

pub struct Client {
    pub endpoint: Endpoint,
    auto_start: bool,
    http: reqwest::Client,
}

impl Client {
    pub fn new(endpoint: Endpoint, auto_start: bool) -> Self {
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(2))
            .build()
            .expect("HTTP client");
        Self {
            endpoint,
            auto_start,
            http,
        }
    }
    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}/{path}", self.endpoint.port)
    }
    pub fn dashboard(&self, id: &str) -> String {
        self.url(&format!("?task={}", id.replace(':', "%3A")))
    }
    /// High-level writers may need to read a version before their first POST.
    /// Check the configured service before accessing its write credential.
    pub(crate) async fn prepare_write(&self) -> Result<(), AppError> {
        if self.auto_start {
            daemon::ensure_daemon(&self.endpoint)
                .await
                .map_err(|_| AppError::new(503, "SERVICE_UNAVAILABLE", "无法确认本地服务。"))?;
        } else {
            self.require_online().await?;
        }
        Ok(())
    }

    pub(crate) async fn require_online(&self) -> Result<(), AppError> {
        match daemon::get_health(&self.endpoint).await {
            Ok(Some(_)) => Ok(()),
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
    pub async fn list(&self) -> Result<Value, AppError> {
        let mut index = self
            .request("api/tasks", None, |v| {
                v["tasks"]
                    .as_array()
                    .is_some_and(|rows| rows.iter().all(valid_row))
            })
            .await?;
        let mut rows = index["tasks"].take();
        for row in rows.as_array_mut().expect("validated index") {
            project(
                row,
                &["next", "evidence", "open_problems", "closed_problems"],
            );
        }
        Ok(rows)
    }
    pub async fn get(&self, id: &str, after: Option<u64>) -> Result<Value, AppError> {
        if !valid_id(id) {
            return Err(AppError::new(
                400,
                "INVALID_QUERY",
                "无效的 task_id 或 after_seq",
            ));
        }
        let mut path = format!("api/tasks/{}", id.replace(':', "%3A"));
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
    pub async fn report(&self, event: &Value) -> Result<Value, AppError> {
        let seq = event["base_version"].as_u64().unwrap_or_default() + 1;
        let mut receipt = self
            .request("api/events", Some(event.to_string()), |v| {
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
    async fn send(&self, url: &str, body: Option<&str>) -> anyhow::Result<reqwest::Response> {
        let request = match body {
            None => self.http.get(url),
            Some(s) => self
                .http
                .post(url)
                .bearer_auth(read_token(&self.endpoint.data_dir)?)
                .header(CONTENT_TYPE, "application/json")
                .body(s.to_owned()),
        };
        Ok(request.send().await?)
    }
    async fn request(
        &self,
        path: &str,
        body: Option<String>,
        valid: impl Fn(&Value) -> bool,
    ) -> Result<Value, AppError> {
        let mut bootstrap = self.auto_start && body.is_some();
        let url = self.url(path);
        for delay in [0, 150, 450] {
            if delay > 0 {
                sleep(Duration::from_millis(delay)).await;
            }
            let res = match self.send(&url, body.as_deref()).await {
                Ok(r) => r,
                Err(e) => {
                    if bootstrap
                        && delay != 450
                        && (e
                            .downcast_ref::<io::Error>()
                            .is_some_and(|err| err.kind() == io::ErrorKind::NotFound)
                            || e.downcast_ref::<reqwest::Error>().is_some_and(|err| {
                                // Winsock can take >2s to report connection refusal.
                                // ensure_daemon performs its own longer health probe
                                // and only launches on an explicit ECONNREFUSED.
                                is_refused(err) || (cfg!(windows) && err.is_timeout())
                            }))
                    {
                        bootstrap = false;
                        if daemon::ensure_daemon(&self.endpoint).await.is_err() {
                            break;
                        }
                    }
                    continue;
                }
            };
            let status = res.status();
            let Ok(data) = res.json::<Value>().await else {
                continue;
            };
            if status.is_client_error() {
                let e = &data["error"];
                if let (Some(code), Some(msg)) = (e["code"].as_str(), e["message"].as_str())
                    && optional(e, "version", Value::is_u64)
                {
                    let mut error = AppError::new(status.as_u16(), code, msg);
                    error.version = e["version"].as_u64();
                    return Err(error);
                }
            } else if status.is_success() && valid(&data) {
                return Ok(data);
            }
        }
        Err(if body.is_some() {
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
    strings(v, &["task_id", "actor", "goal", "updated_at", "started_at"])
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
