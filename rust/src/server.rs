use std::{convert::Infallible, io, net::Ipv4Addr, sync::Arc, time::Duration};

use crate::security::{
    auth::{self, Keys, Scope},
    privacy::{self, Level, Privacy, Registry},
    web::Sessions,
};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    body::{Body, to_bytes},
    extract::Request,
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use chrono::{SecondsFormat, Utc};
use hyper::{server::conn::http1, service::service_fn};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    server::graceful::GracefulShutdown,
};
use percent_encoding::percent_decode_str;
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    sync::{Mutex, Notify},
    time::timeout,
};
use url::Url;
use uuid::Uuid;

use crate::{
    args::Args,
    assets,
    config::{self, Endpoint},
    daemon::{Registration, stale_seconds},
    protocol::{AppError, MAX_BYTES, MAX_SAFE, Rollover, valid_id},
    recall, replay, session,
    store::{Store, sync as history_sync},
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const IMPORT_IDLE: Duration = Duration::from_secs(30);
const START_ERROR: &str =
    "启动失败，请检查端口、数据目录、数据库版本及参数。--temp 与 --data-dir 互斥。";

struct Server {
    port: u16,
    keys: Arc<Keys>,
    imports: Arc<tokio::sync::Semaphore>,
    trace: session::Trace,
    dir: std::path::PathBuf,
    public: Value,
    seeded: bool,
    recall_enabled: bool,
    database_id: Option<String>,
    sessions: Mutex<Sessions>,
    health: Value,
    stale: u64,
    demo: bool,
    stop: Option<Arc<Notify>>,
    store: Arc<Mutex<Store>>,
    advisories: Arc<tokio::sync::Semaphore>,
}

fn recall_configured(registry: &Registry, dir: &std::path::Path, startup: Option<&str>) -> bool {
    startup.is_some_and(|id| {
        registry.recall_configured(id)
            && crate::outbox::database_id(dir).ok().as_deref() == Some(id)
            && registry.current()
    })
}

fn browser_route(path: &str) -> bool {
    matches!(
        path,
        "/api/web-auth/start" | "/api/web-auth/poll" | "/api/web-auth/logout"
    )
}
fn unauthorized() -> AppError {
    AppError::new(401, "UNAUTHORIZED", "需要有效凭据")
}
fn guard(req: &Request, port: u16) -> Result<(), AppError> {
    let headers = req.headers();
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let suffix = if port == 80 {
        String::new()
    } else {
        format!(":{port}")
    };
    if headers.get_all(header::HOST).iter().count() != 1
        || (host != format!("127.0.0.1{suffix}") && host != format!("localhost{suffix}"))
    {
        return Err(AppError::new(403, "BAD_HOST", "仅允许本机访问"));
    }
    if req.uri().path().starts_with("/api/sync/")
        && headers.keys().any(|name| {
            name.as_str().starts_with("sec-fetch-")
                || matches!(
                    name.as_str(),
                    "origin" | "cookie" | "referer" | "x-sitrepd-tab" | "x-sitrepd-web-auth"
                )
        })
    {
        return Err(AppError::new(
            403,
            "SYNC_BROWSER_FORBIDDEN",
            "Native client required.",
        ));
    }
    if req.uri().path() == "/api/recall" {
        if req.uri().query().is_some() {
            return Err(recall::invalid_query());
        }
        if [
            "cookie",
            "x-sitrepd-tab",
            "x-sitrepd-web-auth",
            "origin",
            "sec-fetch-site",
        ]
        .iter()
        .any(|key| headers.contains_key(*key))
        {
            return Err(AppError::new(
                403,
                "RECALL_BROWSER_FORBIDDEN",
                "Recall requires a native client.",
            ));
        }
    }
    if req.uri().path() == "/api/rollover" {
        if req.uri().query().is_some() {
            return Err(AppError::new(
                400,
                "INVALID_QUERY",
                "切换任务不接受查询参数",
            ));
        }
        if headers.iter().any(|(name, value)| {
            // Native fetch clients also set Sec-Fetch-Mode: cors.
            (name.as_str().starts_with("sec-fetch-")
                && !(name == "sec-fetch-mode" && value == "cors"))
                || matches!(
                    name.as_str(),
                    "cookie" | "x-sitrepd-tab" | "x-sitrepd-web-auth" | "origin"
                )
        }) {
            return Err(AppError::new(403, "READ_ONLY", "浏览器只读"));
        }
    }
    let origin = headers.get(header::ORIGIN);
    let site = headers.get("sec-fetch-site");
    let web_post = req.method() == Method::POST && browser_route(req.uri().path());
    if req.method() == Method::POST && !web_post && (origin.is_some() || site.is_some()) {
        return Err(AppError::new(403, "READ_ONLY", "浏览器只读"));
    }
    let bad = || AppError::new(403, "BAD_ORIGIN", "不允许跨站访问");
    let expected = format!("http://{host}");
    if headers.get_all(header::ORIGIN).iter().count() > 1
        || headers.get_all("sec-fetch-site").iter().count() > 1
        || origin.is_some_and(|o| o != expected.as_str())
        || site.is_some_and(|s| s != "same-origin" && s != "none")
        || (web_post
            && (!origin.is_some_and(|o| o == expected.as_str())
                || !site.is_some_and(|s| s == "same-origin")
                || !headers.get("x-sitrepd-web-auth").is_some_and(|v| v == "1")))
    {
        return Err(bad());
    }
    for name in [
        "authorization",
        "cookie",
        "content-type",
        "x-sitrepd-tab",
        "x-sitrepd-web-auth",
        "x-sitrepd-read-proof",
        "x-sitrepd-privacy",
    ] {
        if headers.get_all(name).iter().count() > 1 {
            return Err(unauthorized());
        }
    }
    if headers.contains_key(header::AUTHORIZATION)
        && (headers.contains_key(header::COOKIE)
            || headers.contains_key("x-sitrepd-tab")
            || headers.contains_key("x-sitrepd-web-auth")
            || origin.is_some()
            || site.is_some())
    {
        return Err(unauthorized());
    }
    Ok(())
}

async fn bounded_body(request: Request) -> Result<axum::body::Bytes, AppError> {
    let (limit, message) = if request.uri().path().starts_with("/api/sync/") {
        (history_sync::CHUNK, "Sync request exceeds 32 KiB.")
    } else if request.uri().path() == "/api/rollover" {
        (40 * 1024, "切换任务请求不能超过 40 KiB")
    } else {
        (MAX_BYTES, "单条简报不能超过 16 KiB")
    };
    let too_large = || AppError::new(413, "PAYLOAD_TOO_LARGE", message);
    if request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .is_some_and(|n| n > limit as u64)
    {
        return Err(too_large());
    }
    timeout(REQUEST_TIMEOUT, to_bytes(request.into_body(), limit))
        .await
        .map_err(|_| AppError::new(408, "REQUEST_TIMEOUT", "请求超时"))?
        .map_err(|_| too_large())
}

async fn json_bytes_body(request: Request) -> Result<axum::body::Bytes, AppError> {
    let media_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap_or_default();
    if !media_type.trim().eq_ignore_ascii_case("application/json") {
        return Err(AppError::new(
            415,
            "CONTENT_TYPE",
            "仅接受 application/json",
        ));
    }
    bounded_body(request).await
}

async fn json_body(request: Request) -> Result<Value, AppError> {
    let bytes = json_bytes_body(request).await?;
    // TextDecoder('utf-8', { fatal: true }) accepts a leading BOM.
    let value: Value =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
            .map_err(|_| AppError::new(400, "INVALID_JSON", "请提交 UTF-8 JSON"))?;
    Ok(value)
}

async fn rollover_body(req: Request) -> Result<Value, AppError> {
    privacy::decode_object(&json_bytes_body(req).await?)
        .ok_or_else(|| AppError::new(400, "INVALID_JSON", "请提交无重复键的 JSON 对象"))
}

fn task_query(url: &Url, encoded: &str) -> Result<(String, u64), AppError> {
    let invalid = || AppError::new(400, "INVALID_QUERY", "无效的 task_id 或 after_seq");
    let id = percent_decode_str(encoded)
        .decode_utf8()
        .map_err(|_| invalid())?;
    if !valid_id(&id) {
        return Err(invalid());
    }
    let mut params = url.query_pairs();
    let after = match params.next() {
        None => 0,
        Some((name, cursor))
            if name == "after_seq"
                && params.next().is_none()
                && cursor.bytes().all(|b| b.is_ascii_digit()) =>
        {
            cursor
                .parse::<u64>()
                .ok()
                .filter(|n| *n <= MAX_SAFE)
                .ok_or_else(invalid)?
        }
        _ => return Err(invalid()),
    };
    Ok((id.into_owned(), after))
}

fn revision_response(value: &Value, revision: Option<u64>) -> Response {
    let mut response = json_response(value);
    if let Some(n) = revision {
        response
            .headers_mut()
            .insert("x-sitrepd-policy-revision", n.into());
    }
    response
}

fn json_response(value: &Value) -> Response {
    json_bytes(serde_json::to_vec(value).expect("serializable JSON"))
}

fn json_bytes(bytes: Vec<u8>) -> Response {
    (
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        bytes,
    )
        .into_response()
}

fn rejection(error: AppError) -> Response {
    let mut details = json!({"error":{"code":error.code,"message":error.message}});
    if let Some(version) = error.version {
        details["error"]["version"] = version.into();
    }
    let mut response = json_response(&details);
    *response.status_mut() =
        StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    response
}

fn secure(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
}

impl Server {
    /// Queue before spawning blocking work. The service owns exactly one
    /// connection, and slow fsync calls must not block health checks or IO.
    async fn query<F, T>(&self, op: F) -> Result<T, AppError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Store) -> Result<T, AppError> + Send + 'static,
    {
        self.with_store(move |mut store| op(&mut store)).await
    }

    async fn with_store<F, T>(&self, op: F) -> Result<T, AppError>
    where
        T: Send + 'static,
        F: FnOnce(tokio::sync::OwnedMutexGuard<Store>) -> Result<T, AppError> + Send + 'static,
    {
        let store = self.store.clone().lock_owned().await;
        tokio::task::spawn_blocking(move || op(store))
            .await
            .map_err(|_| AppError::internal())?
    }

    fn require(&self, h: &HeaderMap, scopes: &[Scope]) -> Result<(), AppError> {
        let key = h.get(header::AUTHORIZATION).ok_or_else(unauthorized)?;
        let scope = self
            .keys
            .identify(key.as_bytes())
            .ok_or_else(unauthorized)?;
        if !scopes.contains(&scope) {
            return Err(AppError::new(403, "FORBIDDEN", "凭据权限不足。"));
        }
        Ok(())
    }
    async fn read(&self, h: &HeaderMap) -> Result<(), AppError> {
        if h.contains_key(header::AUTHORIZATION) {
            return self.require(h, &[Scope::Read]);
        }
        if self.seeded {
            return Ok(());
        }
        self.sessions.lock().await.access(h, self.port, false)
    }
    async fn advisory(
        &self,
        reviews: bool,
        url: &Url,
        encoded: &str,
        headers: &HeaderMap,
    ) -> Result<Response, AppError> {
        self.read(headers).await?;
        let invalid = || AppError::new(400, "INVALID_QUERY", "Invalid advisory query");
        let task = percent_decode_str(encoded)
            .decode_utf8()
            .map_err(|_| invalid())?
            .into_owned();
        if !valid_id(&task) {
            return Err(invalid());
        }
        let (mut version, mut problem) = (None, None);
        for (key, value) in url.query_pairs() {
            let n = value
                .parse::<u64>()
                .ok()
                .filter(|n| (1..=MAX_SAFE).contains(n) && value.bytes().all(|b| b.is_ascii_digit()))
                .ok_or_else(invalid)?;
            match key.as_ref() {
                "version" if version.is_none() => version = Some(n),
                "problem_seq" if !reviews && problem.is_none() => problem = Some(n),
                _ => return Err(invalid()),
            }
        }
        let version = version.ok_or_else(invalid)?;
        let local = headers
            .get("x-sitrepd-privacy")
            .map(|v| Privacy::hint(v.to_str().map_err(|_| invalid())?))
            .transpose()?;
        let _permit = self
            .advisories
            .try_acquire()
            .map_err(|_| AppError::new(503, "STORE_BUSY", "Busy"))?;
        let id = task.clone();
        if reviews {
            let (mut scan, targets) = self
                .with_store(move |store| {
                    let (mut scan, events) = store.review_target(&id, version, local.as_ref())?;
                    drop(store);
                    let targets = scan.targets(events, version);
                    Ok((scan, targets))
                })
                .await?;
            let snapshot = scan.snapshot;
            let id = task.clone();
            let items = self
                .with_store(move |store| {
                    snapshot.check(&store, &id, version)?;
                    let sources = scan.sources(&store, &targets)?;
                    drop(store);
                    Ok(scan.evaluate(targets, sources))
                })
                .await?;
            let id = task.clone();
            self.query(move |store| snapshot.check(store, &id, version))
                .await?;
            let body = json!({"instance":self.health["instance"],"policy_revision":snapshot.revision,
                "task_id":task,"version":version,"trust":"untrusted_historical_data","bounded":true,"items":items});
            if body.to_string().len() > MAX_BYTES {
                return Err(AppError::internal());
            }
            return Ok(revision_response(&body, Some(snapshot.revision)));
        }
        let (revision, mut items) = self
            .with_store(move |store| {
                let inputs = store.reminder_inputs(&id, version, problem, local.as_ref())?;
                let revision = store.policy_revision;
                drop(store);
                Ok((revision, crate::reminders::rank(inputs)))
            })
            .await?;
        let id = task.clone();
        let (current, valid) = self
            .query(move |s| {
                s.history_version(&id, version)?;
                Ok((
                    s.policy_revision,
                    s.policy_revision == revision && s.privacy.current(),
                ))
            })
            .await?;
        if !valid {
            items.clear();
        }
        let mut body = json!({"instance":self.health["instance"],"policy_revision":current,"task_id":task,"version":version,
            "trust":"untrusted_historical_data","items":items});
        if let Some(n) = problem {
            body["problem_seq"] = n.into();
        }
        while body.to_string().len() > MAX_BYTES {
            body["items"].as_array_mut().unwrap().pop();
        }
        Ok(revision_response(&body, Some(current)))
    }

    async fn recall(&self, req: Request) -> Result<Response, AppError> {
        self.require(req.headers(), &[Scope::Read])?;
        if !self.recall_enabled || self.seeded {
            return Err(privacy::recall_disabled());
        }
        let local = req
            .headers()
            .get("x-sitrepd-privacy")
            .map(|h| Privacy::hint(h.to_str().map_err(|_| recall::invalid_query())?))
            .transpose()?;
        let body =
            recall::decode(&json_bytes_body(req).await?).ok_or_else(recall::invalid_query)?;
        self.keys.reject_credentials(&body)?;
        let query = recall::Query::parse(&body)?;
        let instance = self.health["instance"].clone();
        let dir = self.dir.clone();
        let startup = self
            .database_id
            .clone()
            .ok_or_else(privacy::recall_unavailable)?;
        let body = if !query.signals.viable() {
            self.query(move |s| {
                crate::store::recall::verify_binding(s, &dir, &startup)?;
                Ok(recall::response(&instance, s.policy_revision, vec![]))
            })
            .await?
        } else {
            let permit = self
                .advisories
                .clone()
                .try_acquire_owned()
                .map_err(|_| AppError::new(503, "STORE_BUSY", "Busy"))?;
            let store = self.store.clone();
            tokio::task::spawn_blocking(move || {
                // Keep the permit even if the requester disconnects.
                let _permit = permit;
                crate::store::recall::search(
                    &store,
                    &dir,
                    &startup,
                    &query,
                    local.as_ref(),
                    &instance,
                )
            })
            .await
            .map_err(|_| privacy::recall_unavailable())??
        };
        Ok(revision_response(&body, body["policy_revision"].as_u64()))
    }

    fn proof(&self, url: &Url, peer: Option<&Arc<SyncPeer>>) -> Result<Response, AppError> {
        let invalid = || AppError::new(400, "INVALID_QUERY", "Invalid proof request");
        let mut scope = None;
        let mut nonce = None;
        for (key, value) in url.query_pairs() {
            match key.as_ref() {
                "scope" if scope.is_none() => {
                    scope = Some(Scope::parse(&value).ok_or_else(invalid)?)
                }
                "nonce" if nonce.is_none() && auth::hex(&value, 32) => nonce = Some(value),
                _ => return Err(invalid()),
            }
        }
        let scope = scope.ok_or_else(invalid)?;
        let proof = auth::proof(
            self.keys.key(scope).ok_or_else(session::disabled)?,
            scope,
            &nonce.ok_or_else(invalid)?,
            self.port,
        );
        if let Some(peer) = peer {
            peer.admin
                .store(scope == Scope::Admin, std::sync::atomic::Ordering::Release);
        }
        Ok(json_response(&json!({"proof":proof})))
    }
    async fn route(&self, req: Request) -> Result<Response, AppError> {
        guard(&req, self.port)?;
        let uri = req.uri();
        let raw = uri.path_and_query().map_or("", |path| path.as_str());
        let invalid = || AppError::new(400, "INVALID_PATH", "请求路径无效");
        if uri.scheme().is_some()
            || uri.authority().is_some()
            || !raw.starts_with('/')
            || raw.starts_with("//")
            || raw.contains('\\')
        {
            return Err(invalid());
        }
        if uri.path().starts_with("/api/sync/") {
            self.require(req.headers(), &[Scope::Admin])?;
            let peer = req
                .extensions()
                .get::<Arc<SyncPeer>>()
                .cloned()
                .ok_or_else(unauthorized)?;
            if !peer.admin.swap(false, std::sync::atomic::Ordering::AcqRel) {
                return Err(unauthorized());
            }
            return self.sync(req, peer).await;
        }
        if uri.path() == "/api/session-links" || uri.path().starts_with("/api/session-links/") {
            self.trace.locate()?;
            self.require(req.headers(), &[Scope::Session])?;
            let dir = self.dir.clone();
            let trace = self.trace;
            let result = match *req.method() {
                Method::POST if raw == "/api/session-links" => {
                    let body = json_body(req).await?;
                    self.keys.reject_credentials(&body)?;
                    self.query(move |s| session::link(&dir, s, body)).await?
                }
                Method::POST if raw == "/api/session-links/rollover" => {
                    let body = rollover_body(req).await?;
                    self.keys.reject_credentials(&body)?;
                    self.query(move |s| session::link_rollover(&dir, s, body))
                        .await?
                }
                Method::GET => {
                    let lookup = session::Lookup::parse(uri)?;
                    self.with_store(move |s| lookup.execute(&dir, s, trace))
                        .await?
                }
                _ => {
                    return Err(AppError::new(
                        405,
                        "METHOD_NOT_ALLOWED",
                        "Invalid session operation",
                    ));
                }
            };
            return Ok(json_response(&result));
        }
        if req.method() == Method::POST {
            if browser_route(raw) {
                let headers = req.headers().clone();
                let path = raw.to_owned();
                if !json_body(req).await?.is_object() {
                    return Err(AppError::new(400, "INVALID_JSON", "Expected JSON object"));
                }
                return self
                    .sessions
                    .lock()
                    .await
                    .browser(&path, &headers, self.port);
            }
            if raw == "/api/rollover" {
                self.require(req.headers(), &[Scope::Report])?;
                if self.seeded {
                    return Err(AppError::new(403, "READ_ONLY", "演示数据只读。"));
                }
                let hint = req
                    .headers()
                    .get("x-sitrepd-privacy")
                    .map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned());
                let body = rollover_body(req).await?;
                self.keys.reject_credentials(&body)?;
                let request = Rollover::parse(&body)?;
                let dir = self.dir.clone();
                let startup = self.database_id.clone().unwrap_or_default();
                let receipt = self
                    .query(move |s| s.rollover(&dir, &startup, &request, hint.as_deref()))
                    .await?;
                return Ok(json_response(&receipt));
            }
            if raw == "/api/events" {
                self.require(req.headers(), &[Scope::Report])?;
                if self.seeded {
                    return Err(AppError::new(403, "READ_ONLY", "演示数据只读。"));
                }
                let hint = req
                    .headers()
                    .get("x-sitrepd-privacy")
                    .map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned());
                let body = json_body(req).await?;
                self.keys.reject_credentials(&body)?;
                return Ok(json_response(
                    &self
                        .query(move |s| s.report_with_policy(&body, hint.as_deref()))
                        .await?,
                ));
            }
            if raw == "/api/recall" {
                return self.recall(req).await;
            }
            self.require(req.headers(), &[Scope::Admin])?;
            if raw == "/api/privacy/recall" {
                if self.seeded {
                    return Err(AppError::new(403, "READ_ONLY", "演示数据只读。"));
                }
                let body = privacy::decode_object(&json_bytes_body(req).await?)
                    .ok_or_else(|| AppError::new(400, "INVALID_POLICY", "Invalid recall grant"))?;
                self.keys.reject_credentials(&body)?;
                let dir = self.dir.clone();
                let startup = self.database_id.clone();
                let enabled = self.recall_enabled;
                let configured = self
                    .query(move |s| {
                        let id = crate::outbox::database_id(&dir)
                            .map_err(|_| privacy::recall_unavailable())?;
                        if startup.as_ref() != Some(&id) && body["op"] == "grant" {
                            return Err(privacy::recall_unavailable());
                        }
                        if s.privacy.apply_recall(body, &id, enabled)? {
                            s.policy_revision += 1;
                        }
                        Ok(recall_configured(&s.privacy, &dir, startup.as_deref()))
                    })
                    .await?;
                return Ok(json_response(&json!({"ok":true,"configured":configured})));
            }
            if raw == "/api/privacy/policy" {
                let body = json_body(req).await?;
                self.keys.reject_credentials(&body)?;
                return Ok(json_response(
                    &self
                        .query(move |s| {
                            let result = s.privacy.apply(body)?;
                            s.policy_revision += 1;
                            Ok(result)
                        })
                        .await?,
                ));
            }
            if matches!(
                raw,
                "/api/web-auth/approve" | "/api/web-auth/pending" | "/api/web-auth/revoke-all"
            ) {
                let headers = req.headers().clone();
                let path = raw.to_owned();
                let body = if path == "/api/web-auth/approve" {
                    json_body(req).await?
                } else {
                    // Even empty administrative commands can carry a JSON
                    // body. Finish reading it before reusing the connection.
                    bounded_body(req).await?;
                    Value::Null
                };
                return Ok(json_response(
                    &self
                        .sessions
                        .lock()
                        .await
                        .admin(&path, &body, &headers, self.port, &self.keys)?,
                ));
            }
        }
        if req.method() == Method::POST
            && raw == "/api/shutdown"
            && let Some(stop) = &self.stop
        {
            let instance = &self.health["instance"];
            let mut instances = req.headers().get_all("x-sitrepd-instance").iter();
            if instances.next().and_then(|v| v.to_str().ok()) != instance.as_str()
                || instances.next().is_some()
            {
                return Err(AppError::new(
                    409,
                    "INSTANCE_CHANGED",
                    "服务实例已变更，请重新核对状态",
                ));
            }
            let mut response = json_response(&json!({"ok":true, "instance":instance}));
            response
                .headers_mut()
                .insert(header::CONNECTION, HeaderValue::from_static("close"));
            stop.notify_one();
            return Ok(response);
        }
        if req.method() != Method::GET {
            return Err(AppError::new(405, "METHOD_NOT_ALLOWED", "请求方法无效"));
        }
        match raw {
            "/api/health" => return Ok(json_response(&self.public)),
            "/api/health/full" => {
                self.require(req.headers(), &[Scope::Read, Scope::Admin])?;
                let mut full = self.health.clone();
                let store = self.store.lock().await;
                full["privacy"] = store.privacy.metadata();
                full["rollover"] = json!({"v":1});
                let configured =
                    recall_configured(&store.privacy, &self.dir, self.database_id.as_deref());
                full["recall"] =
                    json!({"v":1,"enabled":self.recall_enabled,"configured":configured});
                return Ok(json_response(&full));
            }
            "/api/tasks" => {
                self.read(req.headers()).await?;
                let (tasks, revision) = self
                    .query(|s| Ok((s.list()?, s.privacy.current().then_some(s.policy_revision))))
                    .await?;
                let mut index = json!({
                    "stale_seconds": self.stale,
                    "server_time": Utc::now().timestamp_millis(),
                    "demo": self.demo,
                    "instance": self.health["instance"]
                });
                index["tasks"] = tasks;
                return Ok(revision_response(&index, revision));
            }
            _ => {}
        }
        let url = Url::parse(&format!("http://127.0.0.1{raw}")).map_err(|_| invalid())?;
        if url.path() == "/api/auth/proof" {
            return self.proof(&url, req.extensions().get());
        }
        if let Some(encoded) = uri.path().strip_prefix("/api/reminders/") {
            return self.advisory(false, &url, encoded, req.headers()).await;
        }
        if let Some(encoded) = uri.path().strip_prefix("/api/decision-reviews/") {
            return self.advisory(true, &url, encoded, req.headers()).await;
        }
        if let Some(encoded) = url
            .path()
            .strip_prefix("/api/tasks/")
            .filter(|id| !id.is_empty() && !id.contains('/'))
        {
            self.read(req.headers()).await?;
            let (id, after) = task_query(&url, encoded)?;
            return Ok(json_bytes(
                self.query(move |s| s.detail_json(&id, after)).await?,
            ));
        }
        match assets::find(url.path()) {
            Some((kind, bytes)) => Ok(([(header::CONTENT_TYPE, kind)], bytes).into_response()),
            None => Err(AppError::new(404, "NOT_FOUND", "未找到资源")),
        }
    }

    async fn handle(self: Arc<Self>, req: Request) -> Result<Response, Infallible> {
        let sync = req.uri().path().starts_with("/api/sync/");
        let mut response = self.route(req).await.unwrap_or_else(rejection);
        // An early 413 can leave bytes unread on this socket. Tell HTTP/1
        // clients explicitly that they must establish a new proof.
        if sync && response.status() == StatusCode::PAYLOAD_TOO_LARGE {
            response
                .headers_mut()
                .insert(header::CONNECTION, HeaderValue::from_static("close"));
        }
        secure(response.headers_mut());
        Ok(response)
    }
}

// Per-socket proof and import lifetime. The service owns no upload handle:
// disconnect, cancellation and process exit all release the anonymous file.
#[derive(Default)]
struct SyncPeer {
    admin: std::sync::atomic::AtomicBool,
    revision: Mutex<Option<u64>>,
    upload: Mutex<Option<Upload>>,
}

// Hyper also times the wait for the *next* header on a keep-alive
// connection. Preserve the ordinary deadline except during an authenticated
// upload, where no incoming bytes for up to 30 seconds are allowed.
struct PeerTimer(Arc<SyncPeer>);

impl hyper::rt::Timer for PeerTimer {
    fn sleep(&self, duration: Duration) -> std::pin::Pin<Box<dyn hyper::rt::Sleep>> {
        self.sleep_until(self.now() + duration)
    }

    fn sleep_until(
        &self,
        mut deadline: std::time::Instant,
    ) -> std::pin::Pin<Box<dyn hyper::rt::Sleep>> {
        if let Ok(slot) = self.0.upload.try_lock()
            && let Some(upload) = slot.as_ref()
        {
            deadline = deadline.max(upload.idle.into_std() + IMPORT_IDLE);
        }
        TokioTimer::new().sleep_until(deadline)
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ImportHeader {
    instance: String,
    database_id: String,
    policy_revision: u64,
    events: usize,
    bytes: usize,
}

struct Upload {
    token: String,
    header: ImportHeader,
    spool: std::fs::File,
    identity: (u64, u64, u64),
    expected: usize,
    metadata_bytes: usize,
    events: usize,
    bytes: usize,
    idle: tokio::time::Instant,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl Upload {
    fn new(
        dir: &std::path::Path,
        header: ImportHeader,
        permit: tokio::sync::OwnedSemaphorePermit,
    ) -> Result<Self> {
        use crate::{sync::config::dir_identity, workspace::handle_identity};
        auth::verify_dir(dir)?;
        let directory = dir_identity(dir)?;
        let spool = tempfile::tempfile_in(dir)?;
        let identity = handle_identity(&spool)?;
        ensure!(
            spool.metadata()?.is_file()
                && identity.0 == directory.0
                && dir_identity(dir)? == directory
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            // Linux O_TMPFILE can inherit a permissive process umask.
            // Restrict the anonymous handle before spooling the first byte.
            spool.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            let metadata = spool.metadata()?;
            ensure!(
                identity.2 == 0
                    && metadata.uid() == nix::unistd::geteuid().as_raw()
                    && metadata.mode() & 0o7777 == 0o600
            );
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(identity.2 == 1 && spool.metadata()?.file_attributes() & 0x400 == 0);
            crate::security::windows::verify(&spool, false)?;
        }
        Ok(Self {
            token: auth::random(),
            header,
            spool,
            identity,
            expected: 0,
            metadata_bytes: 0,
            events: 0,
            bytes: 0,
            idle: tokio::time::Instant::now(),
            _permit: permit,
        })
    }

    fn expire(peer: &Arc<SyncPeer>, token: String) {
        let weak = Arc::downgrade(peer);
        tokio::spawn(async move {
            let mut deadline = tokio::time::Instant::now() + IMPORT_IDLE;
            loop {
                tokio::time::sleep_until(deadline).await;
                let Some(peer) = weak.upgrade() else { break };
                let mut slot = peer.upload.lock().await;
                let Some(upload) = slot.as_ref().filter(|u| u.token == token) else {
                    break;
                };
                deadline = upload.idle + IMPORT_IDLE;
                if deadline <= tokio::time::Instant::now() {
                    slot.take();
                    break;
                }
            }
        });
    }

    fn chunk(&mut self, body: &Value) -> Result<(), AppError> {
        use history_sync::{MAX_EVENTS, MAX_IMPORT, invalid, oversized};
        use std::io::Write;
        if body.as_object().is_none_or(|o| o.len() != 2) {
            return Err(invalid());
        }
        if let Some(pairs) = body["expected"]
            .as_array()
            .filter(|a| !a.is_empty() && self.events == 0)
        {
            for pair in pairs {
                let (id, v): (String, u64) =
                    serde_json::from_value(pair.clone()).map_err(|_| invalid())?;
                if !valid_id(&id) || v > MAX_SAFE {
                    return Err(invalid());
                }
                let line = format!("{pair}\n");
                self.metadata_bytes += line.len();
                self.expected += 1;
                if self.expected > MAX_EVENTS
                    || self.header.bytes > MAX_IMPORT - self.metadata_bytes
                {
                    return Err(oversized());
                }
                self.spool
                    .write_all(line.as_bytes())
                    .map_err(|_| AppError::internal())?;
            }
        } else if let Some(records) = body["records"]
            .as_array()
            .filter(|a| !a.is_empty() && self.expected > 0)
        {
            for value in records {
                let mut line = serde_json::to_vec(value).map_err(|_| invalid())?;
                crate::sync::format::Record::parse(&line).map_err(|_| invalid())?;
                line.push(b'\n');
                self.events += 1;
                self.bytes += line.len();
                if self.events > self.header.events || self.bytes > self.header.bytes {
                    return Err(oversized());
                }
                self.spool
                    .write_all(&line)
                    .map_err(|_| AppError::internal())?;
            }
        } else {
            return Err(invalid());
        }
        self.idle = tokio::time::Instant::now();
        Ok(())
    }

    fn commit(
        mut self,
        store: &mut Store,
        binding: &history_sync::Binding,
    ) -> Result<(), AppError> {
        use history_sync::invalid;
        use std::io::{BufRead, BufReader, Seek};
        if binding.instance != self.header.instance
            || binding.database_id != self.header.database_id
            || self.events != self.header.events
            || self.bytes != self.header.bytes
            || crate::workspace::handle_identity(&self.spool).ok() != Some(self.identity)
            || self.spool.metadata().map_err(|_| invalid())?.len()
                != (self.metadata_bytes + self.bytes) as u64
        {
            return Err(invalid());
        }
        self.spool.rewind().map_err(|_| invalid())?;
        let mut lines = BufReader::new(self.spool).split(b'\n');
        let mut expected = std::collections::BTreeMap::new();
        for _ in 0..self.expected {
            let line = lines.next().ok_or_else(invalid)?.map_err(|_| invalid())?;
            let (task, seq): (String, u64) =
                serde_json::from_slice(&line).map_err(|_| invalid())?;
            if expected.insert(task, seq).is_some() {
                return Err(invalid());
            }
        }
        let records = lines.map(|line| {
            let line = line.map_err(|_| invalid())?;
            crate::sync::format::Record::parse(&line)
                .map(std::borrow::Cow::Owned)
                .map_err(|_| invalid())
        });
        store.sync_import(binding, self.header.policy_revision, &expected, records)
    }
}

impl Server {
    async fn sync(&self, req: Request, peer: Arc<SyncPeer>) -> Result<Response, AppError> {
        use history_sync::{changed, invalid, oversized};
        let binding = history_sync::Binding {
            dir: self.dir.clone(),
            instance: self.health["instance"].as_str().ok_or_else(changed)?.into(),
            database_id: self.database_id.clone().ok_or_else(changed)?,
            keys: self.keys.clone(),
        };
        let uri = req.uri().clone();
        if req.method() == Method::GET {
            if !bounded_body(req).await?.is_empty() {
                return Err(invalid());
            }
            if uri.path() == "/api/sync/index" && uri.query().is_none() {
                let index = self.query(move |s| s.sync_index(&binding)).await?;
                *peer.revision.lock().await = Some(index.policy_revision);
                return Ok(json_bytes(
                    serde_json::to_vec(&index).map_err(|_| AppError::internal())?,
                ));
            }
            let encoded = uri
                .path()
                .strip_prefix("/api/sync/tasks/")
                .ok_or_else(invalid)?;
            let task = percent_decode_str(encoded)
                .decode_utf8()
                .map_err(|_| invalid())?
                .into_owned();
            let (mut after, mut target, mut limit, mut revision) = (None, None, None, None);
            for (key, value) in
                url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
            {
                let number = value
                    .parse::<u64>()
                    .ok()
                    .filter(|n| *n <= MAX_SAFE && value.bytes().all(|b| b.is_ascii_digit()))
                    .ok_or_else(invalid)?;
                match key.as_ref() {
                    "after_seq" if after.is_none() => after = Some(number),
                    "up_to_seq" if target.is_none() => target = Some(number),
                    "limit" if limit.is_none() && (1..=64).contains(&number) => {
                        limit = Some(number as usize)
                    }
                    "policy_revision" if revision.is_none() => revision = Some(number),
                    _ => return Err(invalid()),
                }
            }
            let revision = revision
                .or(*peer.revision.lock().await)
                .ok_or_else(changed)?;
            let read = binding.clone();
            let records = self
                .query(move |s| {
                    s.sync_slice(
                        &read,
                        revision,
                        &task,
                        after.ok_or_else(invalid)?,
                        target.ok_or_else(invalid)?,
                        limit.ok_or_else(invalid)?,
                    )
                })
                .await?;
            return Ok(json_response(
                &json!({"instance":binding.instance,"database_id":binding.database_id,
                "policy_revision":revision,"records":records}),
            ));
        }
        if req.method() != Method::POST || uri.query().is_some() {
            return Err(invalid());
        }
        if self.seeded {
            return Err(AppError::new(403, "READ_ONLY", "Demo data is read only."));
        }
        let op = uri
            .path()
            .strip_prefix("/api/sync/import/")
            .ok_or_else(invalid)?;
        let body = privacy::decode_object(&json_bytes_body(req).await?).ok_or_else(invalid)?;
        let mut slot = peer.upload.lock().await;
        if slot
            .as_ref()
            .is_some_and(|s| s.idle.elapsed() >= IMPORT_IDLE)
        {
            slot.take();
        }
        if op == "begin" {
            let header: ImportHeader = serde_json::from_value(body).map_err(|_| invalid())?;
            if !(1..=history_sync::MAX_IMPORT).contains(&header.bytes)
                || !(1..=history_sync::MAX_EVENTS).contains(&header.events)
            {
                return Err(oversized());
            }
            if header.database_id != binding.database_id
                || header.instance != binding.instance
                || header.policy_revision != self.store.lock().await.policy_revision
            {
                return Err(changed());
            }
            let permit = self
                .imports
                .clone()
                .try_acquire_owned()
                .map_err(|_| AppError::new(409, "SYNC_BUSY", "Another import is active."))?;
            let upload =
                Upload::new(&self.dir, header, permit).map_err(|_| AppError::internal())?;
            Upload::expire(&peer, upload.token.clone());
            let reply = json_response(&json!({"session":upload.token}));
            *slot = Some(upload);
            return Ok(reply);
        }
        let mut upload = slot.take().ok_or_else(invalid)?;
        if body["session"] != upload.token {
            return Err(invalid());
        }
        match op {
            "chunk" => {
                upload.chunk(&body)?;
                *slot = Some(upload);
            }
            "abort" | "commit" if body.as_object().is_some_and(|o| o.len() == 1) => {
                drop(slot);
                if op == "commit" {
                    self.query(move |s| {
                        upload.commit(s, &binding).map_err(|e| {
                            if e.status >= 500 && e.code != "SYNC_COMMIT_UNCONFIRMED" {
                                AppError::new(409, "SYNC_ROLLED_BACK", "Import rolled back.")
                            } else {
                                e
                            }
                        })
                    })
                    .await?;
                }
            }
            _ => return Err(invalid()),
        }
        Ok(json_response(&json!({"ok":true})))
    }
}

async fn interrupted() -> io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate())?;
        tokio::select! {
            _ = terminate.recv() => Ok(()),
            result = tokio::signal::ctrl_c() => result,
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await
}

async fn listen(listener: TcpListener, server: Arc<Server>, stop: Arc<Notify>) -> io::Result<()> {
    let graceful = GracefulShutdown::new();
    let signal = interrupted();
    tokio::pin!(signal);
    loop {
        let (stream, _) = tokio::select! {
            _ = stop.notified() => break,
            result = &mut signal => { result?; break; },
            result = listener.accept() => result?,
        };
        stream.set_nodelay(true)?;
        let state = server.clone();
        let peer = Arc::new(SyncPeer::default());
        let conn = http1::Builder::new()
            .timer(PeerTimer(peer.clone()))
            .header_read_timeout(REQUEST_TIMEOUT)
            .serve_connection(
                TokioIo::new(stream),
                service_fn(move |mut req| {
                    req.extensions_mut().insert(peer.clone());
                    state.clone().handle(req.map(Body::new))
                }),
            );
        let watched = graceful.watch(conn);
        tokio::spawn(async move {
            let _ = watched.await;
        });
    }
    drop(listener);
    graceful.shutdown().await;
    // A client can disconnect while a blocking transaction is still running.
    drop(server.store.lock().await);
    Ok(())
}

pub async fn serve(args: &[String]) -> Result<()> {
    let opts = Args::parse(
        args,
        &["port", "data-dir", "stale-seconds", "lang", "privacy"],
        &[
            "temp",
            "seed",
            "demo",
            "daemon",
            "enable-recall",
            "session-trace",
            "allow-session-query",
        ],
    )
    .map_err(|_| anyhow::anyhow!(START_ERROR))?;
    let temp = opts.has("temp");
    let seed = opts.has("seed");
    let demo = opts.has("demo");
    let recall_enabled = opts.has("enable-recall");
    ensure!(
        !recall_enabled || !(seed || demo),
        "--enable-recall cannot be used with --seed or --demo"
    );
    let daemon = opts.has("daemon");
    let trace = if seed {
        session::Trace::default()
    } else {
        session::Trace::server(&opts)?
    };
    let lang = opts.get("lang");
    ensure!(
        lang.is_none() || (seed && matches!(lang, Some("zh" | "en"))),
        "--lang 仅用于 --seed，可选 zh 或 en。"
    );
    ensure!(
        opts.pos.is_empty()
            && !(temp && opts.has("data-dir"))
            && !(daemon && (temp || demo))
            && (!seed || temp && demo),
        START_ERROR
    );
    let stale = stale_seconds(opts.get("stale-seconds")).context(START_ERROR)?;
    let floor = Level::configured(opts.get("privacy")).context(START_ERROR)?;
    let mut endpoint =
        Endpoint::resolve(opts.get("port"), opts.get("data-dir"), None).context(START_ERROR)?;
    if temp {
        let mut dir = tempfile::Builder::new();
        dir.prefix("sitrepd-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // prepare_dir cannot set the mode on an existing directory.
            dir.permissions(std::fs::Permissions::from_mode(0o700));
        }
        endpoint.data_dir = dir.tempdir().context(START_ERROR)?.keep();
    }
    let port = endpoint.port;
    // Do not initialize credentials or open the database until the port is ours.
    let listener = match TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await {
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
            bail!("端口已占用，请改用 --port 指定端口")
        }
        result => result.context(START_ERROR)?,
    };
    auth::prepare_dir(&endpoint.data_dir).context(START_ERROR)?;
    for name in [
        "sitrepd.sqlite",
        "sitrepd.sqlite-wal",
        "sitrepd.sqlite-shm",
        "sitrepd.sqlite-journal",
    ] {
        let path = endpoint.data_dir.join(name);
        if let Some(meta) = crate::workspace::entry(&path)? {
            ensure!(crate::workspace::single_file(&path, &meta)?, START_ERROR);
        }
    }
    // Establish identity on both sides of opening SQLite. On a fresh
    // service, close the creation handle before SQLite takes its locks.
    let database = endpoint.data_dir.join("sitrepd.sqlite");
    if crate::workspace::entry(&database)?.is_none() {
        crate::workspace::guard_options()
            .create_new(true)
            .open(&database)
            .context(START_ERROR)?;
    }
    let before = crate::outbox::database_id(&endpoint.data_dir).ok();
    ensure!(!recall_enabled || before.is_some(), START_ERROR);
    let mut store = match Store::open(&database, true) {
        Err(e) if e.code == "STORE_BUSY" => {
            bail!("数据目录已被其他服务占用，请复用已有服务或指定其他 --data-dir。")
        }
        result => result.context(START_ERROR)?,
    };
    let database_id = crate::outbox::database_id(&endpoint.data_dir).ok();
    ensure!(before == database_id, START_ERROR);
    let keys = Keys::init(&endpoint.data_dir, trace.enabled).context(START_ERROR)?;
    crate::outbox::prepare_rollover(&endpoint.data_dir).context(START_ERROR)?;
    store.privacy = Registry::load(&endpoint.data_dir, floor).context(START_ERROR)?;
    let english = lang == Some("en");
    if seed {
        replay::seed(&mut store, english)?;
    }
    let started_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let _owner = daemon
        .then(|| Registration::new(&endpoint, &started_at))
        .transpose()
        .context(START_ERROR)?;
    let public = json!({"ok":true,"version":env!("CARGO_PKG_VERSION"),"build":config::BUILD,"demo":demo,"auth_v":2,"read_auth":!seed});
    ensure!(
        database_id == crate::outbox::database_id(&endpoint.data_dir).ok(),
        START_ERROR
    );
    let mut health = json!({
        "privacy_policy":store.privacy.floor(),
        "database_id":database_id.as_ref().map(|id|&id[..32]),
        "pid": std::process::id(), "port": port, "data_dir": endpoint.data_dir,
        "instance": Uuid::new_v4().to_string(), "started_at": started_at,
    });
    health
        .as_object_mut()
        .unwrap()
        .extend(public.as_object().unwrap().clone());
    if trace.enabled {
        health["session_trace"] = json!(trace);
    }
    let stop = Arc::new(Notify::new());
    let server = Arc::new(Server {
        port,
        keys: Arc::new(keys),
        imports: Arc::new(tokio::sync::Semaphore::new(1)),
        trace,
        dir: endpoint.data_dir.clone(),
        public,
        seeded: seed,
        recall_enabled,
        database_id,
        sessions: Mutex::default(),
        health,
        stale,
        demo,
        stop: daemon.then(|| stop.clone()),
        store: Arc::new(Mutex::new(store)),
        advisories: Arc::new(tokio::sync::Semaphore::new(2)),
    });
    let task = tokio::spawn(listen(listener, server, stop.clone()));
    println!(
        "Agent 简报  http://127.0.0.1:{port}/\n数据目录  {}",
        crate::security::terminal::TerminalText::path(&endpoint.data_dir)
    );
    if seed {
        println!(
            "{}",
            if english {
                "Replayed all 24 demo reports. Open docs-move in Help Center Migration to explore 15 nodes across 3 stages."
            } else {
                "已回放全部 24 条模拟简报。在「帮助中心迁移」项目树中打开 docs-move，查看 3 个阶段和 15 个节点。"
            }
        );
    }
    task.await??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recall_fixture() -> Result<(tempfile::TempDir, Server)> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path().join("service");
        auth::prepare_dir(&dir)?;
        let mut store = Store::open(&dir.join("sitrepd.sqlite"), true)?;
        store.privacy = Registry::load(&dir, None)?;
        let keys = Keys::init(&dir, false)?;
        let server = Server {
            port: 0,
            keys: Arc::new(keys),
            imports: Arc::new(tokio::sync::Semaphore::new(1)),
            trace: session::Trace::default(),
            database_id: Some(crate::outbox::database_id(&dir)?),
            dir,
            public: Value::Null,
            seeded: false,
            recall_enabled: false,
            sessions: Mutex::default(),
            health: json!({"instance":Uuid::new_v4().to_string()}),
            stale: 0,
            demo: false,
            stop: None,
            store: Arc::new(Mutex::new(store)),
            advisories: Arc::new(tokio::sync::Semaphore::new(0)),
        };
        Ok((temp, server))
    }

    #[tokio::test]
    async fn recall_rejects_an_open_store_with_a_different_database_on_disk() -> Result<()> {
        let (_original, mut server) = recall_fixture()?;
        let (_replacement, other) = recall_fixture()?;
        server.recall_enabled = true;
        server.advisories.add_permits(1);
        // Model a path swap during startup without renaming a locked file.
        // The open connection still belongs to the first database.
        server.dir = other.dir;
        let id = crate::outbox::database_id(&server.dir)?;
        let mut registry = Registry::load(&server.dir, None)?;
        for project in ["Orders", "Billing"] {
            registry.apply_recall(json!({"op":"grant","project":project}), &id, true)?;
        }
        server.store.lock().await.privacy = registry;
        let request = |path: &str, scope: Scope, body: Option<Value>| {
            let builder = if body.is_some() {
                Request::post(path)
            } else {
                Request::get(path)
            };
            builder
                .header(header::HOST, "127.0.0.1:0")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", server.keys.key(scope).unwrap()),
                )
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.map(|v| v.to_string()).unwrap_or_default()))
                .unwrap()
        };
        let admin = |op| {
            request(
                "/api/privacy/recall",
                Scope::Admin,
                Some(json!({"op":op,"project":"Orders"})),
            )
        };
        let health = server
            .route(request("/api/health/full", Scope::Read, None))
            .await?;
        let full: Value = serde_json::from_slice(&to_bytes(health.into_body(), MAX_BYTES).await?)?;
        assert_eq!(full["recall"]["configured"], false);
        assert_eq!(
            server.route(admin("grant")).await.unwrap_err().code,
            "RECALL_UNAVAILABLE"
        );
        let revoke = server.route(admin("revoke")).await?;
        let result: Value =
            serde_json::from_slice(&to_bytes(revoke.into_body(), MAX_BYTES).await?)?;
        assert_eq!(result, json!({"ok":true,"configured":false}));
        assert_eq!(
            server
                .store
                .lock()
                .await
                .privacy
                .recall_sources(&id)
                .unwrap()
                .len(),
            1
        );
        for query in ["retry queue", "fix tests"] {
            let search = request("/api/recall", Scope::Read, Some(json!({"query":query})));
            assert_eq!(
                server.route(search).await.unwrap_err().code,
                "RECALL_UNAVAILABLE"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn disabled_recall_never_locks_history_and_noise_bypasses_advisories() -> Result<()> {
        let (_temp, mut server) = recall_fixture()?;
        let read = format!("Bearer {}", server.keys.key(Scope::Read).unwrap());
        let request = |query: &str| {
            Request::post("/api/recall")
                .header(header::AUTHORIZATION, &read)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"query":query}).to_string()))
                .unwrap()
        };
        let lock = server.store.lock().await;
        let denied = timeout(
            Duration::from_secs(1),
            server.recall(request("retry queue")),
        )
        .await?;
        assert_eq!(denied.unwrap_err().code, "RECALL_DISABLED");
        drop(lock);
        server.recall_enabled = true;
        let response = server.recall(request("fix tests")).await?;
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), MAX_BYTES).await?)?;
        assert_eq!(body["items"], json!([]));
        assert_eq!(
            server
                .recall(request("retry queue"))
                .await
                .unwrap_err()
                .code,
            "STORE_BUSY"
        );
        Ok(())
    }

    #[test]
    fn guard_checks_authority_origin_and_browser_write_boundary() {
        let mut req = Request::builder()
            .method(Method::POST)
            .header(header::HOST, "localhost:1234")
            .body(Body::empty())
            .unwrap();
        let denied = |r: &Request| guard(r, 1234).unwrap_err().code;
        guard(&req, 1234).unwrap();
        req.headers_mut().insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer secret"),
        );
        guard(&req, 1234).unwrap();
        req.headers_mut().insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:1234"),
        );
        assert_eq!(denied(&req), "READ_ONLY");
        *req.method_mut() = Method::GET;
        req.headers_mut().remove(header::AUTHORIZATION);
        guard(&req, 1234).unwrap();
        req.headers_mut()
            .insert("sec-fetch-site", HeaderValue::from_static("same-site"));
        assert_eq!(denied(&req), "BAD_ORIGIN");
        req.headers_mut()
            .append(header::HOST, HeaderValue::from_static("localhost:1234"));
        assert_eq!(denied(&req), "BAD_HOST");
        let std_port = Request::builder()
            .header(header::HOST, "127.0.0.1")
            .body(Body::empty())
            .unwrap();
        guard(&std_port, 80).unwrap();
    }

    #[test]
    fn strict_cursor_and_percent_decoded_task_id() {
        let query = |id: &str, params: &str| {
            let url = Url::parse(&format!("http://127.0.0.1/api/tasks/{id}?{params}")).unwrap();
            task_query(&url, id)
        };
        assert_eq!(
            query("id%3A-1", "after_seq=0001").unwrap(),
            ("id:-1".into(), 1)
        );
        assert_eq!(
            query("t", "after_seq=9007199254740991").unwrap().1,
            MAX_SAFE
        );
        for params in [
            "after_seq=",
            "after_seq=0.1",
            "after_seq=9007199254740992",
            "after_seq=1&after_seq=1",
            "after_seq=%2B1",
            "after_seq=-0",
            "other=1",
        ] {
            assert_eq!(query("t", params).unwrap_err().code, "INVALID_QUERY");
        }
        for id in ["%ee", "id%2f1", "%00", "%", "%25"] {
            assert_eq!(query(id, "").unwrap_err().code, "INVALID_QUERY");
        }
    }

    #[tokio::test]
    async fn body_validates_utf8_byte_boundary() {
        let parse = |bytes: Vec<u8>| {
            let req = Request::builder()
                .header(header::CONTENT_TYPE, "Application/JSON; charset=utf-8")
                .body(Body::from(bytes))
                .unwrap();
            json_body(req)
        };
        let mut payload = b"\xef\xbb\xbf{}".to_vec();
        payload.resize(MAX_BYTES, b' ');
        assert_eq!(parse(payload.clone()).await.unwrap(), json!({}));
        payload.push(b' ');
        assert_eq!(parse(payload).await.unwrap_err().status, 413);
        assert_eq!(
            parse(b"{\"text\":\"\xff\"}".to_vec())
                .await
                .unwrap_err()
                .code,
            "INVALID_JSON"
        );
    }
}
