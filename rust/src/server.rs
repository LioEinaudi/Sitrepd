use std::{convert::Infallible, io, net::Ipv4Addr, sync::Arc, time::Duration};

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
use subtle::ConstantTimeEq;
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
    protocol::{AppError, MAX_BYTES, MAX_SAFE, valid_id},
    replay,
    store::Store,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const START_ERROR: &str =
    "启动失败，请检查端口、数据目录、数据库版本及参数。--temp 与 --data-dir 互斥。";

struct Server {
    port: u16,
    token: String,
    health: Value,
    stale: u64,
    demo: bool,
    stop: Option<Arc<Notify>>,
    store: Arc<Mutex<Store>>,
}

fn guard(req: &Request, port: u16, token: &str) -> Result<(), AppError> {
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
    let origin = headers.get(header::ORIGIN);
    let site = headers.get("sec-fetch-site").filter(|v| !v.is_empty());
    if headers.get_all(header::ORIGIN).iter().count() > 1
        || headers.get_all("sec-fetch-site").iter().count() > 1
        || origin.is_some_and(|v| v != format!("http://{host}").as_str())
        || site.is_some_and(|v| v != "same-origin" && v != "none")
    {
        return Err(AppError::new(403, "BAD_ORIGIN", "不允许跨站访问"));
    }
    if req.method() == Method::POST {
        if origin.is_some() || site.is_some() {
            return Err(AppError::new(403, "READ_ONLY", "浏览器只读"));
        }
        let provided = headers
            .get(header::AUTHORIZATION)
            .map_or(&[][..], HeaderValue::as_bytes);
        let expected = format!("Bearer {token}");
        if !bool::from(provided.ct_eq(expected.as_bytes())) {
            return Err(AppError::new(401, "UNAUTHORIZED", "需要有效的写入凭据"));
        }
    }
    Ok(())
}

async fn event_body(request: Request, token: &str) -> Result<Value, AppError> {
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
    let too_large = || AppError::new(413, "PAYLOAD_TOO_LARGE", "单条简报不能超过 16 KiB");
    if request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .is_some_and(|n| n > MAX_BYTES as u64)
    {
        return Err(too_large());
    }
    let bytes = timeout(REQUEST_TIMEOUT, to_bytes(request.into_body(), MAX_BYTES))
        .await
        .map_err(|_| AppError::new(408, "REQUEST_TIMEOUT", "请求超时"))?
        .map_err(|_| too_large())?;
    // TextDecoder('utf-8', { fatal: true }) accepts a leading BOM.
    let value: Value =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
            .map_err(|_| AppError::new(400, "INVALID_JSON", "请提交 UTF-8 JSON"))?;
    let contains = |v: &Value| v.as_str().is_some_and(|text| text.contains(token));
    if value.as_object().is_some_and(|o| {
        o.values()
            .any(|v| contains(v) || v.as_array().is_some_and(|a| a.iter().any(contains)))
    }) {
        return Err(AppError::new(
            400,
            "INVALID_EVENT",
            "请勿在简报中包含写入凭据",
        ));
    }
    Ok(value)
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
        let mut store = self.store.clone().lock_owned().await;
        tokio::task::spawn_blocking(move || op(&mut store))
            .await
            .map_err(|_| AppError::internal())?
    }

    async fn route(&self, req: Request) -> Result<Response, AppError> {
        guard(&req, self.port, &self.token)?;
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
        if req.method() == Method::POST && raw == "/api/events" {
            let body = event_body(req, &self.token).await?;
            return Ok(json_response(&self.query(move |s| s.report(&body)).await?));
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
            "/api/health" => return Ok(json_response(&self.health)),
            "/api/tasks" => {
                let tasks = self.query(|s| s.list()).await?;
                let mut index = json!({
                    "stale_seconds": self.stale,
                    "server_time": Utc::now().timestamp_millis(),
                    "demo": self.demo,
                    "instance": self.health["instance"]
                });
                index["tasks"] = tasks;
                return Ok(json_response(&index));
            }
            _ => {}
        }
        let url = Url::parse(&format!("http://127.0.0.1{raw}")).map_err(|_| invalid())?;
        if let Some(encoded) = url
            .path()
            .strip_prefix("/api/tasks/")
            .filter(|id| !id.is_empty() && !id.contains('/'))
        {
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
        let mut response = self.route(req).await.unwrap_or_else(rejection);
        secure(response.headers_mut());
        Ok(response)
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
    let mut builder = http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(REQUEST_TIMEOUT);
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
        let conn = builder.serve_connection(
            TokioIo::new(stream),
            service_fn(move |req| state.clone().handle(req.map(Body::new))),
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
        &["port", "data-dir", "stale-seconds", "lang"],
        &["temp", "seed", "demo", "daemon"],
    )
    .map_err(|_| anyhow::anyhow!(START_ERROR))?;
    let temp = opts.has("temp");
    let seed = opts.has("seed");
    let demo = opts.has("demo");
    let daemon = opts.has("daemon");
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
    let mut endpoint =
        Endpoint::resolve(opts.get("port"), opts.get("data-dir"), None).context(START_ERROR)?;
    if temp {
        let mut dir = tempfile::Builder::new();
        dir.prefix("sitrepd-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // init_data_dir cannot set the mode on an existing directory.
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
    let token = config::init_data_dir(&endpoint.data_dir).context(START_ERROR)?;
    let store = match Store::open(&endpoint.data_dir.join("sitrepd.sqlite"), true) {
        Err(e) if e.code == "STORE_BUSY" => {
            bail!("数据目录已被其他服务占用，请复用已有服务或指定其他 --data-dir。")
        }
        result => result.context(START_ERROR)?,
    };
    let started_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let _owner = daemon
        .then(|| Registration::new(&endpoint, &started_at))
        .transpose()
        .context(START_ERROR)?;
    let health = json!({
        "ok": true, "pid": std::process::id(), "port": port, "data_dir": endpoint.data_dir,
        "instance": Uuid::new_v4().to_string(), "started_at": started_at,
        "version": env!("CARGO_PKG_VERSION"), "build": config::BUILD
    });
    let stop = Arc::new(Notify::new());
    let server = Arc::new(Server {
        port,
        token,
        health,
        stale,
        demo,
        stop: daemon.then(|| stop.clone()),
        store: Arc::new(Mutex::new(store)),
    });
    let task = tokio::spawn(listen(listener, server, stop.clone()));
    let english = lang == Some("en");
    if seed && let Err(err) = replay::seed(&endpoint, english).await {
        stop.notify_one();
        task.await??;
        return Err(err);
    }
    println!(
        "Agent 简报  http://127.0.0.1:{port}/\n数据目录  {}",
        endpoint.data_dir.display()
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

    #[test]
    fn guard_checks_authority_origin_and_browser_write_boundary() {
        let mut req = Request::builder()
            .method(Method::POST)
            .header(header::HOST, "localhost:1234")
            .body(Body::empty())
            .unwrap();
        let denied = |r: &Request| guard(r, 1234, "secret").unwrap_err().code;
        assert_eq!(denied(&req), "UNAUTHORIZED");
        req.headers_mut().insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer secret"),
        );
        guard(&req, 1234, "secret").unwrap();
        req.headers_mut().insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:1234"),
        );
        assert_eq!(denied(&req), "READ_ONLY");
        *req.method_mut() = Method::GET;
        guard(&req, 1234, "secret").unwrap();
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
        guard(&std_port, 80, "secret").unwrap();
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
    async fn body_validates_utf8_byte_boundary_and_credential_leaks() {
        let parse = |bytes: Vec<u8>| {
            let req = Request::builder()
                .header(header::CONTENT_TYPE, "Application/JSON; charset=utf-8")
                .body(Body::from(bytes))
                .unwrap();
            event_body(req, "secret")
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
        for report in [
            json!({"text":"secret"}),
            json!({"files":["x","secret/abc"]}),
        ] {
            assert_eq!(
                parse(report.to_string().into_bytes())
                    .await
                    .unwrap_err()
                    .code,
                "INVALID_EVENT"
            );
        }
    }
}
