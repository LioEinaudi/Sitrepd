//! A single direct TCP socket per exchange. Hyper's connection sender
//! cannot follow redirects, use proxies, retry, or reconnect under us.
use crate::{
    config::Endpoint,
    security::auth::{self, Scope},
};
use anyhow::{Context, Result, ensure};
use axum::body::{Body, to_bytes};
use hyper::{Request, StatusCode, body::Body as _, client::conn::http1::SendRequest};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use std::{future::poll_fn, io, pin::Pin};
use subtle::ConstantTimeEq;

// The Windows default retries even a refused loopback SYN for about two
// seconds. Only change this health socket. An unsupported ioctl falls back
// to Winsock defaults, and the longer Windows deadline still applies.
#[cfg(windows)]
fn fast_loopback(socket: &tokio::net::TcpSocket) {
    use std::{os::windows::io::AsRawSocket, ptr};
    use windows_sys::Win32::Networking::WinSock::{
        SIO_TCP_INITIAL_RTO, TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS, TCP_INITIAL_RTO_PARAMETERS,
        WSAIoctl,
    };
    let params = TCP_INITIAL_RTO_PARAMETERS {
        Rtt: u16::MAX,
        MaxSynRetransmissions: TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS as u8,
    };
    let mut count = 0;
    // SAFETY: synchronous call, borrowed live socket and ABI parameters.
    // Both buffers outlive the call. No callback or overlapped state.
    unsafe {
        WSAIoctl(
            socket.as_raw_socket() as usize,
            SIO_TCP_INITIAL_RTO,
            ptr::from_ref(&params).cast(),
            size_of_val(&params) as u32,
            ptr::null_mut(),
            0,
            &mut count,
            ptr::null_mut(),
            None,
        );
    }
}

#[derive(Debug, thiserror::Error)]
#[error("invalid or oversized response")]
pub(crate) struct InvalidResponse;

// Distinguish a size violation (including chunked bodies) from an interrupted read.
async fn bounded_json(mut body: Body, limit: usize, recall: bool) -> Result<Value> {
    ensure!(body.size_hint().lower() <= limit as u64, InvalidResponse);
    let mut bytes = Vec::new();
    while let Some(frame) = poll_fn(|cx| Pin::new(&mut body).poll_frame(cx)).await {
        if let Ok(chunk) = frame?.into_data() {
            ensure!(chunk.len() <= limit - bytes.len(), InvalidResponse);
            bytes.extend_from_slice(&chunk);
        }
    }
    if recall {
        crate::recall::decode(&bytes).context(InvalidResponse)
    } else {
        serde_json::from_slice(&bytes).context(InvalidResponse)
    }
}

#[tokio::test]
async fn bounded_json_checks_declared_and_streamed_sizes() {
    let streamed = Body::from_stream(Body::from("[1]").into_data_stream());
    assert_eq!(streamed.size_hint().lower(), 0);
    for body in [Body::from("[1]"), streamed] {
        assert!(
            bounded_json(body, 2, false)
                .await
                .unwrap_err()
                .is::<InvalidResponse>()
        );
    }
    assert_eq!(
        bounded_json(Body::from("[1]"), 3, false).await.unwrap()[0],
        1
    );
}

pub struct Connection {
    pub response_limit: usize,
    pub policy_revision: Option<u64>,
    port: u16,
    host: String,
    sender: SendRequest<Body>,
}
impl Connection {
    pub async fn connect(port: u16) -> Result<Option<Self>> {
        let socket = tokio::net::TcpSocket::new_v4()?;
        #[cfg(windows)]
        fast_loopback(&socket);
        let stream = match socket.connect(([127, 0, 0, 1], port).into()).await {
            Ok(stream) => stream,
            Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        stream.set_nodelay(true)?;
        let (sender, connection) =
            hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        let host = if port == 80 {
            "127.0.0.1".into()
        } else {
            format!("127.0.0.1:{port}")
        };
        Ok(Some(Self {
            port,
            host,
            sender,
            response_limit: usize::MAX,
            policy_revision: None,
        }))
    }
    async fn send(&mut self, request: Request<Body>, limit: usize) -> Result<(StatusCode, Value)> {
        // Reading a response can finish before Hyper's dispatcher grants
        // another send slot. Wait on this socket even after a valid proof.
        self.sender.ready().await?;
        let recall = request.uri().path() == "/api/recall";
        let response = self.sender.send_request(request).await?;
        let status = response.status();
        let mut revisions = response
            .headers()
            .get_all("x-sitrepd-policy-revision")
            .iter();
        self.policy_revision = revisions.next().and_then(|h| {
            let value = h.to_str().ok()?;
            if recall && (revisions.next().is_some() || !value.bytes().all(|b| b.is_ascii_digit()))
            {
                return None;
            }
            value.parse().ok()
        });
        let body = Body::new(response.into_body());
        if recall || (limit != usize::MAX && status.is_success()) {
            let data = bounded_json(body, limit, recall).await?;
            if recall && status.is_success() {
                ensure!(
                    self.policy_revision.is_some()
                        && data["policy_revision"].as_u64() == self.policy_revision,
                    InvalidResponse
                );
            }
            return Ok((status, data));
        }
        let bytes = to_bytes(body, limit).await?;
        Ok((status, serde_json::from_slice(&bytes)?))
    }
    pub async fn public_health(&mut self) -> Result<Value> {
        let request = Request::get("/api/health")
            .header("host", &self.host)
            .body(Body::empty())?;
        let (status, info) = self.send(request, 256 * 1024).await?;
        ensure!(status == StatusCode::OK);
        Ok(info)
    }
    async fn authenticate(&mut self, endpoint: &Endpoint, scope: Scope) -> Result<String> {
        let nonce = format!("{:032x}", rand::random::<u128>());
        let request = Request::get(format!(
            "/api/auth/proof?scope={}&nonce={nonce}",
            scope.name()
        ))
        .header("host", &self.host)
        .body(Body::empty())?;
        let (status, value) = self.send(request, 1024).await?;
        // A competing launch can connect as soon as bind succeeds, while
        // the new daemon is still publishing the keys. Wait for its public
        // response before opening the private file.
        if scope == Scope::Session && status == StatusCode::FORBIDDEN {
            return Err(crate::session::disabled().into());
        }
        let key = scope.load(&endpoint.data_dir)?;
        let expected = auth::proof(&key, scope, &nonce, self.port);
        ensure!(
            status == StatusCode::OK
                && value["proof"]
                    .as_str()
                    .is_some_and(|s| bool::from(expected.as_bytes().ct_eq(s.as_bytes()))),
            "invalid daemon proof"
        );
        Ok(key)
    }
    pub async fn health(&mut self, endpoint: &Endpoint, scope: Scope) -> Result<Value> {
        let (status, info) = self
            .authorized(endpoint, scope, "/api/health/full", None)
            .await?;
        ensure!(status == StatusCode::OK && info["auth_v"] == 2);
        Ok(info)
    }
    pub async fn authorized(
        &mut self,
        endpoint: &Endpoint,
        scope: Scope,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(StatusCode, Value)> {
        self.exchange(endpoint, scope, path, body, &mut false, None)
            .await
    }

    // Keep the phase outside the timed future. Cancellation after dispatch
    // must not turn a possibly committed POST into a failed connection.
    pub async fn exchange(
        &mut self,
        endpoint: &Endpoint,
        scope: Scope,
        path: &str,
        body: Option<&Value>,
        dispatched: &mut bool,
        privacy: Option<&crate::security::privacy::Privacy>,
    ) -> Result<(StatusCode, Value)> {
        let key = self.authenticate(endpoint, scope).await?;
        let request = if let Some(value) = body {
            let mut post = Request::post(path).header("content-type", "application/json");
            if matches!(path, "/api/recall" | "/api/rollover")
                && let Some(p) = privacy
            {
                post = post.header("x-sitrepd-privacy", serde_json::to_string(p)?);
            }
            if path == "/api/web-auth/approve" {
                let read = Scope::Read.load(&endpoint.data_dir)?;
                let code =
                    crate::security::web::normalize(value["code"].as_str().unwrap_or_default())?;
                post = post.header(
                    "x-sitrepd-read-proof",
                    auth::delegation(&read, &code, self.port),
                );
            }
            post.header("host", &self.host)
                .header("authorization", format!("Bearer {key}"))
                .body(Body::from(value.to_string()))?
        } else {
            let mut get = Request::get(path);
            if let Some(p) = privacy {
                get = get.header("x-sitrepd-privacy", serde_json::to_string(p)?);
            }
            get.header("host", &self.host)
                .header("authorization", format!("Bearer {key}"))
                .body(Body::empty())?
        };
        self.sender.ready().await?;
        *dispatched = true;
        self.send(request, self.response_limit).await
    }
    // Only called by explicit down/restart after checking the private
    // registration against health on this very connection.
    pub async fn shutdown(
        &mut self,
        endpoint: &Endpoint,
        legacy: bool,
        instance: &str,
    ) -> Result<()> {
        let key = if legacy {
            auth::credential(&endpoint.data_dir, "write")?
                .ok_or_else(|| anyhow::anyhow!("missing legacy credential"))?
        } else {
            self.authenticate(endpoint, Scope::Admin).await?
        };
        let request = Request::post("/api/shutdown")
            .header("host", &self.host)
            .header("authorization", format!("Bearer {key}"))
            .header("x-sitrepd-instance", instance)
            .body(Body::empty())?;
        let (status, result) = self.send(request, 4096).await?;
        ensure!(status == StatusCode::OK && result["instance"] == instance);
        Ok(())
    }
}

#[tokio::test]
async fn next_request_waits_for_the_same_http1_dispatcher() -> Result<()> {
    use hyper::{Response, service::service_fn};
    use std::{convert::Infallible, time::Duration};

    let (client, peer) = tokio::io::duplex(4096);
    let (mut sender, driver) = hyper::client::conn::http1::handshake(TokioIo::new(client)).await?;
    // Consume Hyper's initial send slot. Keep the dispatcher paused until
    // the next request polls, making the readiness race deterministic.
    let first = sender.send_request(Request::get("/first").body(Body::empty())?);
    let mut connection = Connection {
        response_limit: usize::MAX,
        policy_revision: None,
        sender,
        host: "localhost".into(),
        port: 80,
    };
    let next = connection.public_health();
    tokio::pin!(next);
    tokio::select! {
        biased;
        result = &mut next => panic!("second request completed before dispatch: {result:?}"),
        _ = std::future::ready(()) => {}
    }

    tokio::spawn(driver);
    let service = service_fn(|request: Request<hyper::body::Incoming>| async move {
        let path = Value::from(request.uri().path());
        Ok::<_, Infallible>(Response::new(Body::from(path.to_string())))
    });
    tokio::spawn(
        hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(peer), service),
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        let body = to_bytes(Body::new(first.await?.into_body()), 1024).await?;
        assert_eq!(body, "\"/first\"");
        assert_eq!(next.await?, "/api/health");
        Ok::<_, anyhow::Error>(())
    })
    .await?
}
