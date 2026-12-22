//! Real loopback transport with scoped read proofs and valid JSON padded
//! just beyond the selected route's byte limit.
use super::*;
use crate::{security::auth::Scope, transport::Connection};
use axum::{
    Router,
    body::Bytes,
    extract::Query,
    http::{HeaderMap, StatusCode, Uri},
};
use std::collections::HashMap;
use tokio::{net::TcpListener, task::JoinHandle};

pub(crate) struct Server {
    _root: tempfile::TempDir,
    task: JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(crate) async fn fixture(oversized: &str) -> Result<(Args, Server)> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    #[cfg(unix)]
    let root = root.canonicalize()?;
    let data = root.join("data");
    auth::prepare_dir(&data)?;
    let key = auth::random();
    auth::write_private(&data.join("read.token"), key.as_bytes())?;
    let bearer = format!("Bearer {key}");
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    assert_ne!(port, 4317);
    let opts = Args::parse(
        &[
            format!("--workspace={}", root.display()),
            format!("--data-dir={}", data.display()),
            format!("--port={port}"),
        ],
        &["workspace", "data-dir", "port"],
        &[],
    )?;
    let body = |path: &str, value: Value, limit: usize| {
        let mut bytes = value.to_string().into_bytes();
        if oversized == path {
            bytes.resize(limit + 1, b' ');
        }
        Bytes::from(bytes)
    };
    let instance = uuid::Uuid::new_v4().to_string();
    let public = body("/api/health", json!({"ok": true}), 256 * 1024);
    let full = body(
        "/api/health/full",
        json!({
            "ok": true, "auth_v": 2, "pid": std::process::id(), "port": port,
            "data_dir": data, "started_at": "2026-01-01T00:00:00Z", "instance": instance,
        }),
        MAX_RESPONSE,
    );
    let tasks = body(
        "/api/tasks",
        json!({"instance": instance, "tasks": []}),
        MAX_RESPONSE,
    );
    let app = Router::new().fallback(
        move |uri: Uri, headers: HeaderMap, Query(q): Query<HashMap<String, String>>| async move {
            let response = match uri.path() {
                "/api/health" => public,
                "/api/auth/proof" if q.get("scope").is_some_and(|s| s == "read") => {
                    let nonce = q.get("nonce").ok_or(StatusCode::BAD_REQUEST)?;
                    let proof = auth::proof(&key, Scope::Read, nonce, port);
                    Bytes::from(json!({"proof":proof}).to_string())
                }
                _ if headers
                    .get("authorization")
                    .is_none_or(|value| value.as_bytes() != bearer.as_bytes()) =>
                {
                    return Err(StatusCode::FORBIDDEN);
                }
                "/api/health/full" => full,
                "/api/tasks" => tasks,
                _ => return Err(StatusCode::NOT_FOUND),
            };
            Ok(response)
        },
    );
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    Ok((opts, Server { _root: temp, task }))
}

#[tokio::test]
async fn diagnostic_limits_cover_public_health_full_health_and_index() -> Result<()> {
    // Doctor goes directly to full health. Exercise the separate public
    // probe on the same fixture without adding a request to inspection.
    for path in ["/api/health", "/api/health/full", "/api/tasks"] {
        let (opts, _server) = fixture(path).await?;
        let target = resolve(&opts, InspectionMode::Doctor)?;
        let mut conn = Connection::connect(target.endpoint.port).await?.unwrap();
        assert_eq!(conn.public_health().await.is_err(), path == "/api/health");
        let report = inspect(&target).await?;
        let lines = report.lines().join("\n");
        assert_eq!(report.info.is_err(), path == "/api/health/full");
        assert_eq!(report.index.is_some(), path == "/api/health");
        assert_eq!(
            lines.contains("Service · state unverified"),
            path == "/api/health/full"
        );
        assert_eq!(
            lines.contains("Could not read tasks."),
            path == "/api/tasks"
        );
    }
    Ok(())
}
