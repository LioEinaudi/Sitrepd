use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client as Http, redirect::Policy};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::time::sleep;
use uuid::Uuid;

use crate::{
    args::Args,
    client::Client,
    config::{BUILD, Endpoint, read_token, same_dir},
    protocol::MAX_SAFE,
    workspace,
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const START_TIMEOUT: Duration = Duration::from_secs(5);
// Standard Winsock sockets can spend ~2 s retrying a refused loopback
// connection. Never treat a request timeout as evidence of a vacant port.
#[cfg(windows)]
const HEALTH_TIMEOUT: Duration = Duration::from_millis(2800);
#[cfg(not(windows))]
const HEALTH_TIMEOUT: Duration = Duration::from_millis(1200);

#[derive(Debug, Serialize, Deserialize, PartialEq)]
struct Owner {
    pid: u32,
    port: u16,
    data_dir: PathBuf,
    started_at: String,
}

impl Owner {
    fn valid(&self) -> bool {
        (1..=i32::MAX as u32).contains(&self.pid)
            && self.port > 0
            && self.data_dir.is_absolute()
            && self.started_at.ends_with('Z')
            && chrono::DateTime::parse_from_rfc3339(&self.started_at).is_ok()
    }

    fn matches(&self, endpoint: &Endpoint) -> bool {
        self.port == endpoint.port && same_dir(&self.data_dir, &endpoint.data_dir)
    }
}

fn read_owner(path: &Path) -> Result<Option<Owner>> {
    let invalid = "无法读取 daemon.json，请检查数据目录和守护进程状态。";
    match fs::read(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        result => {
            let owner: Owner =
                serde_json::from_slice(&result.context(invalid)?).context(invalid)?;
            ensure!(owner.valid(), invalid);
            Ok(Some(owner))
        }
    }
}

/// Held only by a managed server, from after the exclusive database lock until
/// the service has drained all requests and closed SQLite.
pub struct Registration {
    path: PathBuf,
    owner: Owner,
}

impl Registration {
    pub fn new(endpoint: &Endpoint, started_at: &str) -> Result<Self> {
        let owner = Owner {
            pid: std::process::id(),
            port: endpoint.port,
            data_dir: endpoint.data_dir.clone(),
            started_at: started_at.into(),
        };
        let path = endpoint.data_dir.join("daemon.json");
        let mut tmp = tempfile::NamedTempFile::new_in(&endpoint.data_dir)?;
        serde_json::to_writer(&mut tmp, &owner)?;
        tmp.write_all(b"\n")?;
        tmp.persist(&path)?;
        Ok(Self { path, owner })
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        if matches!(read_owner(&self.path), Ok(Some(current)) if current == self.owner) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn http() -> Result<Http> {
    Ok(Http::builder()
        .no_proxy()
        .redirect(Policy::none())
        .build()?)
}

fn valid_health(info: &Value, target: &Endpoint) -> bool {
    let Ok(owner) = serde_json::from_value::<Owner>(info.clone()) else {
        return false;
    };
    owner.valid()
        && owner.matches(target)
        && info["ok"] == true
        && info["instance"]
            .as_str()
            .is_some_and(|id| id.len() == 36 && Uuid::parse_str(id).is_ok())
        && ["build", "version"]
            .iter()
            .all(|key| info.get(*key).is_none_or(Value::is_string))
}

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

async fn health_request(port: u16) -> Result<Option<Value>> {
    use axum::body::{Body, to_bytes};
    use hyper::{Request, client::conn::http1};
    use hyper_util::rt::TokioIo;
    let socket = tokio::net::TcpSocket::new_v4()?;
    #[cfg(windows)]
    fast_loopback(&socket);
    let stream = match socket.connect(([127, 0, 0, 1], port).into()).await {
        Ok(stream) => stream,
        Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let host = if port == 80 {
        "127.0.0.1".to_owned()
    } else {
        format!("127.0.0.1:{port}")
    };
    let request = Request::get("/api/health")
        .header("host", host)
        .header("connection", "close")
        .body(Body::empty())?;
    let response = sender.send_request(request).await?;
    ensure!(response.status().is_success(), "health");
    let body = to_bytes(Body::new(response.into_body()), 256 * 1024).await?;
    Ok(Some(serde_json::from_slice(&body)?))
}

// A timeout or malformed response is never a reason to bootstrap another
// daemon or to send credentials to whatever happens to own the port.
async fn probe(endpoint: &Endpoint, timeout: Duration) -> Result<Option<Value>> {
    let port = endpoint.port;
    match tokio::time::timeout(timeout, health_request(port)).await {
        Ok(Ok(None)) => Ok(None),
        Ok(Ok(Some(info))) if valid_health(&info, endpoint) => Ok(Some(info)),
        _ => bail!("端口 {port} 已占用或服务与数据目录不匹配，请检查 --data-dir 或改用 --port。"),
    }
}

pub async fn get_health(endpoint: &Endpoint) -> Result<Option<Value>> {
    probe(endpoint, HEALTH_TIMEOUT).await
}

#[cfg(windows)]
fn detach_pipes() {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};

    // Redirecting the child's stdio does not prevent Windows from also
    // passing through the original inheritable CLI / MCP pipe handles.
    // Those extra handles keep a caller waiting for EOF until daemon exit.
    for handle in [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ] {
        // SAFETY: standard handles live for the process lifetime. Only clear
        // the inheritance bit, never close or transfer ownership. Absent or
        // non-inheritable console handles need no action.
        unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
    }
}

fn launch(endpoint: &Endpoint, stale: u64) -> Result<Child> {
    let mut dir = fs::DirBuilder::new();
    let mut log = fs::OpenOptions::new();
    let mut command = Command::new(env::current_exe()?);
    #[cfg(unix)]
    {
        use std::os::unix::{
            fs::{DirBuilderExt, OpenOptionsExt},
            process::CommandExt,
        };
        dir.mode(0o700);
        log.mode(0o600);
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        detach_pipes();
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        command.creation_flags(0x00000008 | 0x00000200);
    }
    dir.recursive(true).create(&endpoint.data_dir)?;
    let fd = log
        .create(true)
        .append(true)
        .open(endpoint.data_dir.join("daemon.log"))?;
    Ok(command
        .args([
            "serve",
            "--daemon",
            "--port",
            &endpoint.port.to_string(),
            "--data-dir",
        ])
        .arg(&endpoint.data_dir)
        .args(["--stale-seconds", &stale.to_string()])
        .stdin(Stdio::null())
        .stdout(fd.try_clone()?)
        .stderr(fd)
        .spawn()?)
}

pub async fn ensure_daemon(endpoint: &Endpoint) -> Result<Value> {
    ensure_with_stale(endpoint, 1800).await
}

async fn ensure_with_stale(endpoint: &Endpoint, stale: u64) -> Result<Value> {
    if let Some(info) = get_health(endpoint).await? {
        return Ok(info);
    }
    if let Some(owner) = read_owner(&endpoint.data_dir.join("daemon.json"))? {
        ensure!(
            same_dir(&owner.data_dir, &endpoint.data_dir),
            "daemon.json 数据目录不匹配。"
        );
    }
    let mut child = launch(endpoint, stale)?;
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        // Observe exit first. A refusal seen before a rival binds can be stale
        // by the time our child loses the bind race and exits.
        let exited = child.try_wait()?.is_some();
        let info = probe(
            endpoint,
            (deadline - Instant::now()).max(Duration::from_millis(1)),
        )
        .await?;
        // A competing launcher may have won. Wait for our losing child to
        // exit before declaring success so it can't bind after a later down.
        if let Some(info) = info
            && (info["pid"] == child.id() || exited)
        {
            return Ok(info);
        }
        if exited {
            break;
        }
        sleep(Duration::from_millis(60)).await;
    }
    bail!(
        "无法启动守护进程，请检查 --port、--data-dir 和 {}。",
        endpoint.data_dir.join("daemon.log").display()
    )
}

async fn stop(endpoint: &Endpoint) -> Result<()> {
    let path = endpoint.data_dir.join("daemon.json");
    let owner = read_owner(&path)?;
    let info = get_health(endpoint).await?;
    let refused = "daemon.json 与在线服务的 PID、端口或数据目录不匹配，拒绝停止。";
    let (owner, info) = match (owner, info) {
        (None, None) => return Ok(()),
        (Some(owner), Some(info)) => (owner, info),
        _ => bail!(refused),
    };
    ensure!(
        owner.matches(endpoint)
            && info["pid"] == owner.pid
            && info["started_at"] == owner.started_at,
        refused
    );
    let reject = "服务拒绝停止，请核对实例与凭据。";
    let response = http()?
        .post(format!("http://127.0.0.1:{}/api/shutdown", endpoint.port))
        .timeout(Duration::from_secs(2))
        .bearer_auth(read_token(&endpoint.data_dir)?)
        .header(
            "x-sitrepd-instance",
            info["instance"].as_str().context(reject)?,
        )
        .send()
        .await
        .context(reject)?;
    ensure!(
        response.status().is_success()
            && response.json::<Value>().await.context(reject)?["instance"] == info["instance"],
        reject
    );
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        sleep(Duration::from_millis(50)).await;
        if read_owner(&path)?.as_ref() != Some(&owner) {
            return Ok(());
        }
    }
    bail!("等待守护进程退出超时，请检查 daemon.json 与 daemon.log。")
}

fn open_url(address: &str) {
    // Accept only the exact loopback links generated by the CLI. Arguments go
    // directly to the platform opener and are never evaluated by a shell.
    let Some(rest) = address.strip_prefix("http://127.0.0.1:") else {
        return;
    };
    let Some((port, query)) = rest.split_once('/') else {
        return;
    };
    if port.parse::<u16>().is_err()
        || !(query.is_empty()
            || query.strip_prefix("?task=").is_some_and(|id| {
                !id.is_empty()
                    && id
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"._:%-".contains(&c))
            }))
    {
        return;
    }
    #[cfg(windows)]
    let mut opener = {
        use std::os::windows::process::CommandExt;
        let Some(root) = env::var_os("SystemRoot") else {
            return;
        };
        let mut cmd = Command::new(PathBuf::from(root).join("System32/rundll32.exe"));
        cmd.arg("url.dll,FileProtocolHandler")
            .creation_flags(0x08000000);
        cmd
    };
    #[cfg(not(windows))]
    let mut opener = Command::new(if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    });
    let _ = opener
        .arg(address)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

pub fn show_dashboard(address: &str, open: bool) {
    println!("{address}");
    let remote = ["SSH_TTY", "SSH_CLIENT", "SSH_CONNECTION"]
        .iter()
        .any(|key| env::var_os(key).is_some());
    let desktop = cfg!(any(windows, target_os = "macos"))
        || ["DISPLAY", "WAYLAND_DISPLAY"]
            .iter()
            .any(|key| env::var_os(key).is_some_and(|v| !v.is_empty()));
    if remote || !desktop {
        let port = url::Url::parse(address)
            .ok()
            .and_then(|url| url.port())
            .unwrap_or(80);
        let user = env::var("USER")
            .or_else(|_| env::var("USERNAME"))
            .unwrap_or_else(|_| "<user>".into());
        let host = env::var("COMPUTERNAME")
            .or_else(|_| env::var("HOSTNAME"))
            .or_else(|_| fs::read_to_string("/etc/hostname"))
            .unwrap_or_else(|_| "<host>".to_string());
        println!(
            "ssh -N -L 127.0.0.1:{port}:127.0.0.1:{port} {user}@{}",
            host.trim()
        );
    } else if open {
        open_url(address);
    }
}

fn printable(text: &str, limit: usize) -> String {
    text.chars()
        .take(limit)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

fn print_health(info: &Value) {
    let label = |key: &str| {
        printable(
            info[key]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("未知"),
            128,
        )
    };
    println!(
        "Sitrepd 在线 · PID {} · 版本 {} ({})",
        info["pid"],
        label("version"),
        label("build")
    );
    if info["version"] != VERSION || info["build"] != BUILD {
        println!(
            "⚠ 守护进程版本或构建指纹与 CLI {VERSION} ({BUILD}) 不一致，请使用相同的端口和数据目录执行 sitrepd restart。"
        );
    }
}

pub fn stale_seconds(value: Option<&str>) -> Option<u64> {
    let number = value.unwrap_or("1800").trim().parse::<f64>().ok()?;
    (number.fract() == 0.0 && (1.0..=MAX_SAFE as f64).contains(&number)).then_some(number as u64)
}

pub async fn run(command: &str, args: &[String]) -> Result<()> {
    let start = matches!(command, "up" | "restart");
    let mut strings = vec!["port", "data-dir", "workspace"];
    if start {
        strings.push("stale-seconds");
    }
    let options = Args::parse(
        args,
        &strings,
        if start { &["open", "no-open"] } else { &[] },
    )?;
    ensure!(
        options.pos.is_empty() && options.get("workspace") != Some(""),
        "请指定有效的 --port、--data-dir 和 --workspace。"
    );
    // A workspace may select what status shows but never which daemon to stop.
    let pointer = if command == "status" {
        workspace::pointer(&workspace::root(options.get("workspace"))?)?
    } else {
        None
    };
    let fallback = pointer.as_ref().map(workspace::Pointer::endpoint);
    let endpoint = Endpoint::resolve(
        options.get("port"),
        options.get("data-dir"),
        fallback.as_ref(),
    )?;
    let address = format!("http://127.0.0.1:{}/", endpoint.port);
    if start {
        let message = "--stale-seconds 须为正整数，--open 和 --no-open 互斥。";
        let stale = stale_seconds(options.get("stale-seconds")).context(message)?;
        ensure!(!(options.has("open") && options.has("no-open")), message);
        if command == "restart" && get_health(&endpoint).await?.is_some() {
            stop(&endpoint).await?;
        }
        print_health(&ensure_with_stale(&endpoint, stale).await?);
        show_dashboard(&address, options.has("open"));
    } else if command == "down" {
        stop(&endpoint).await?;
        println!("Sitrepd 已离线 · {address}");
    } else {
        let info = get_health(&endpoint).await?;
        if let Some(info) = &info {
            print_health(info);
        } else {
            println!("Sitrepd 离线");
        }
        println!(
            "端口 {} · {address}\n数据目录 {}",
            endpoint.port,
            endpoint.data_dir.display()
        );
        if info.is_none() {
            return Ok(());
        }
        let binding = pointer.filter(|p| p.matches(&endpoint));
        let list = Client::new(endpoint, false).list().await?;
        let tasks = list.as_array().context("读取失败，请检查本地汇报服务。")?;
        let current = binding.and_then(|p| tasks.iter().find(|t| t["task_id"] == p.task_id));
        if let Some(row) = current {
            println!(
                "工作区任务 {} · {}",
                row["task_id"].as_str().unwrap_or_default(),
                row["status"].as_str().unwrap_or_default()
            );
        } else {
            println!("工作区任务 无");
        }
        println!("最近任务");
        crate::commands::task_list(&tasks[..tasks.len().min(10)]);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_exact_health_identity_but_supports_legacy_builds() {
        let dir = tempfile::tempdir().unwrap();
        let endpoint = Endpoint {
            port: 1111,
            data_dir: dir.path().to_owned(),
        };
        let info = serde_json::json!({
            "ok":true,"instance":Uuid::new_v4().to_string(),"port":1111,
            "pid":100,"data_dir":dir.path(),"started_at":"2025-01-01T00:00:00.000Z"
        });
        assert!(valid_health(&info, &endpoint));
        for (key, invalid) in [
            ("pid", 0.into()),
            ("port", 1112.into()),
            ("build", Value::Null),
            ("started_at", "not-a-date".into()),
            ("instance", "not-a-uuid".into()),
            ("data_dir", "relative".into()),
            ("ok", false.into()),
        ] {
            let mut other = info.clone();
            other[key] = invalid;
            assert!(!valid_health(&other, &endpoint));
        }
    }

    #[test]
    fn registration_preserves_replacement_even_when_pid_is_reused() {
        let dir = tempfile::tempdir().unwrap();
        let endpoint = Endpoint {
            port: 1111,
            data_dir: dir.path().to_owned(),
        };
        let path = dir.path().join("daemon.json");
        let old = Registration::new(&endpoint, "2025-01-01T00:00:00.000Z").unwrap();
        let new = Registration::new(&endpoint, "2025-01-01T00:00:00.001Z").unwrap();
        drop(old);
        assert_eq!(read_owner(&path).unwrap().unwrap(), new.owner);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        drop(new);
        assert!(!path.exists());
    }
}
