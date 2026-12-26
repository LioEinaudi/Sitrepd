use std::{
    env, fs,
    io::{self, IsTerminal, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

use crate::{
    client::Client,
    security::auth::{self, Scope},
    session::Trace,
    transport::Connection,
    workspace,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::time::sleep;
use uuid::Uuid;

use crate::{
    args::Args,
    config::{BUILD, Endpoint, same_dir},
    protocol::MAX_SAFE,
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
    let Some(bytes) = auth::read_private(path).context(invalid)? else {
        return Ok(None);
    };
    let owner: Owner = serde_json::from_slice(&bytes).context(invalid)?;
    ensure!(owner.valid(), invalid);
    Ok(Some(owner))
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
        let mut bytes = serde_json::to_vec(&owner)?;
        bytes.push(b'\n');
        auth::write_private(&path, &bytes)?;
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

pub(crate) fn valid_health(info: &Value, target: &Endpoint) -> bool {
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

// A timeout or malformed response is never a reason to bootstrap another
// daemon or to send credentials to whatever happens to own the port.
async fn probe(endpoint: &Endpoint, timeout: Duration) -> Result<Option<Value>> {
    probe_limited(endpoint, timeout, usize::MAX).await
}

pub(crate) async fn bounded_health(endpoint: &Endpoint, limit: usize) -> Result<Option<Value>> {
    probe_limited(endpoint, HEALTH_TIMEOUT, limit).await
}

async fn probe_limited(
    endpoint: &Endpoint,
    timeout: Duration,
    limit: usize,
) -> Result<Option<Value>> {
    let port = endpoint.port;
    let probe = async {
        let Some(mut conn) = Connection::connect(port).await? else {
            return Ok::<_, anyhow::Error>(None);
        };
        conn.response_limit = limit;
        let info = conn.health(endpoint, Scope::Read).await?;
        Ok(Some(info))
    };
    match tokio::time::timeout(timeout, probe).await {
        Ok(Ok(None)) => Ok(None),
        Ok(Ok(Some(info))) if valid_health(&info, endpoint) => Ok(Some(info)),
        _ => bail!("端口 {port} 已占用或服务与数据目录不匹配，请检查 --data-dir 或改用 --port。"),
    }
}

pub async fn get_health(endpoint: &Endpoint) -> Result<Option<Value>> {
    probe(endpoint, HEALTH_TIMEOUT).await
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ServiceState {
    Offline,
    Online { instance: String, read_auth: bool },
    Unverified,
}

pub(crate) async fn probe_service(endpoint: &Endpoint) -> ServiceState {
    match bounded_health(endpoint, 16 * 1024 * 1024).await {
        Ok(None) => ServiceState::Offline,
        Ok(Some(info)) => ServiceState::Online {
            instance: info["instance"]
                .as_str()
                .expect("validated instance")
                .to_owned(),
            read_auth: info["read_auth"] != false,
        },
        Err(_) => ServiceState::Unverified,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ServiceAction {
    Up,
    Down,
    Restart,
}

/// The caller supplies the explicitly trusted management endpoint, never a
/// workspace fallback. In particular, shutdown's exclusive-lock check must
/// run in the lifecycle child, keeping the interactive client out of SQLite.
pub(crate) async fn manage(
    endpoint: &Endpoint,
    expected: ServiceState,
    action: ServiceAction,
) -> Result<ServiceState> {
    use ServiceAction::*;
    use ServiceState::*;
    ensure!(probe_service(endpoint).await == expected, "Service changed");
    let verb = match (action, &expected) {
        (Up, Offline) => "up",
        (Down, Online { .. }) => "down",
        (Restart, Online { .. }) => "restart",
        _ => bail!("Service state changed. Refresh before managing the daemon."),
    };
    let mut child = tokio::process::Command::new(env::current_exe()?);
    #[cfg(windows)]
    {
        detach_pipes();
        child.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    child
        .args([verb, "--port", &endpoint.port.to_string(), "--data-dir"])
        .arg(&endpoint.data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Online { instance, .. } = &expected {
        child.args(["--expect-instance", instance]);
    }
    if action != Down {
        child.arg("--no-open");
    }
    let status = child.status().await?;
    let after = probe_service(endpoint).await;
    ensure!(
        status.success(),
        "Daemon action failed. Check ownership and run doctor."
    );
    ensure!(
        matches!(
            (action, &after),
            (Down, Offline) | (Up | Restart, Online { .. })
        ) && after != expected,
        "Could not verify the requested service state."
    );
    Ok(after)
}

#[cfg(windows)]
pub(crate) fn detach_pipes() {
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

fn launch(
    endpoint: &Endpoint,
    stale: u64,
    privacy: Option<&str>,
    trace: Trace,
    recall: bool,
) -> Result<Child> {
    let mut log = fs::OpenOptions::new();
    let mut command = Command::new(env::current_exe()?);
    #[cfg(unix)]
    {
        use std::os::unix::{fs::OpenOptionsExt, process::CommandExt};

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
    // Forward only the resolved grants, including explicit workspace denials.
    command
        .env_remove("SITREPD_SESSION_TRACE")
        .env_remove("SITREPD_ALLOW_SESSION_QUERY");
    if trace.enabled {
        command.env("SITREPD_SESSION_TRACE", "1");
        if trace.allow_read_query {
            command.env("SITREPD_ALLOW_SESSION_QUERY", "1");
        }
    }
    if let Some(policy) = privacy {
        command.env("SITREPD_PRIVACY", policy);
    }
    let path = endpoint.data_dir.join("daemon.log");
    if let Some(meta) = crate::workspace::entry(&path)? {
        ensure!(crate::workspace::single_file(&path, &meta)?);
    }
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
        .args(recall.then_some("--enable-recall"))
        .stdin(Stdio::null())
        .stdout(fd.try_clone()?)
        .stderr(fd)
        .spawn()?)
}

pub async fn ensure_daemon(endpoint: &Endpoint) -> Result<Value> {
    ensure_tracing(endpoint, None).await
}

pub async fn ensure_tracing(endpoint: &Endpoint, trace: Option<Trace>) -> Result<Value> {
    ensure_with_stale(endpoint, 1800, None, trace, false).await
}

// Let sync distinguish contention from a failed safety or ownership check
// without parsing the launcher's localized diagnostics.
#[derive(Debug)]
pub(crate) struct DirectoryBusy(String);

impl std::fmt::Display for DirectoryBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for DirectoryBusy {}

// Only the launcher holds this non-inheritable File. Never unlink the guard:
// all waiters must coordinate on the same file, including after a crash.
pub(crate) async fn startup_guard(dir: &Path) -> Result<fs::File> {
    auth::prepare_dir(dir).context("请检查 --data-dir 权限。")?;
    let path = dir.join("startup.guard");
    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        if let Some(guard) = workspace::try_guard(&path)? {
            // Reopen without following links to check ownership and mode/DACL
            // on the exact file we locked, including pre-existing guards.
            let private = auth::open_regular(&path)?.context("missing startup.guard")?;
            ensure!(workspace::handle_identity(&private)? == workspace::handle_identity(&guard)?);
            return Ok(guard);
        }
        ensure!(
            Instant::now() < deadline,
            DirectoryBusy("等待 startup.guard 超时。".into())
        );
        sleep(Duration::from_millis(30)).await;
    }
}

pub(crate) async fn check_owner(endpoint: &Endpoint) -> Result<()> {
    let Some(owner) = read_owner(&endpoint.data_dir.join("daemon.json"))? else {
        return Ok(());
    };
    ensure!(
        same_dir(&owner.data_dir, &endpoint.data_dir),
        "daemon.json 数据目录不匹配。"
    );
    if owner.port != endpoint.port {
        let other = Endpoint {
            port: owner.port,
            data_dir: endpoint.data_dir.clone(),
        };
        // Only an explicit refusal permits stale registration recovery.
        // get_health authenticates the port and directory before returning.
        if let Some(info) = get_health(&other).await? {
            ensure!(
                info["pid"] == owner.pid && info["started_at"] == owner.started_at,
                "daemon.json 与在线服务不匹配，请检查 --data-dir。"
            );
            bail!(DirectoryBusy(format!(
                "数据目录已由端口 {0} 使用，无法以 --port {1} 启动。请复用 --port {0} 或指定其他 --data-dir。",
                owner.port, endpoint.port
            )));
        }
    }
    Ok(())
}

async fn ensure_with_stale(
    endpoint: &Endpoint,
    stale: u64,
    privacy: Option<&str>,
    trace: Option<Trace>,
    recall: bool,
) -> Result<Value> {
    let reuse = |info: Value| -> Result<Value> {
        ensure!(
            !recall || info["recall"]["enabled"] == true,
            "Recall is off. Run sitrepd restart --enable-recall --port {} --data-dir \"{}\"",
            endpoint.port,
            crate::security::terminal::TerminalText::path(&endpoint.data_dir)
        );
        ensure!(
            privacy.is_none_or(|p| info["privacy_policy"] == p),
            "请使用 sitrepd restart --privacy 更改在线服务的隐私策略。"
        );
        Ok(info)
    };
    if let Some(info) = get_health(endpoint).await? {
        return reuse(info);
    }
    let _guard = startup_guard(&endpoint.data_dir)
        .await
        .context("无法取得 startup.guard，请检查 --data-dir。")?;
    if let Some(info) = get_health(endpoint).await? {
        return reuse(info);
    }
    check_owner(endpoint).await?;
    let trace = match trace {
        Some(policy) => policy,
        None => Trace::server(&Args::default())?,
    };
    let mut child = launch(endpoint, stale, privacy, trace, recall)?;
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
            return reuse(info);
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

async fn request_stop(
    endpoint: &Endpoint,
    restart: bool,
    expected: Option<&str>,
) -> Result<Option<Owner>> {
    let owner = read_owner(&endpoint.data_dir.join("daemon.json"))?;
    let refused = "daemon.json 与在线服务的 PID、端口或数据目录不匹配，拒绝停止。";
    let Some(mut conn) = Connection::connect(endpoint.port).await? else {
        ensure!(expected.is_none() && (restart || owner.is_none()), refused);
        return Ok(None);
    };
    let owner = owner.context(refused)?;
    ensure!(owner.matches(endpoint), refused);
    let public = conn.public_health().await.context(refused)?;
    let legacy = public.get("auth_v").is_none();
    let info = if legacy {
        // A pinned TUI action always requires authenticated health.
        ensure!(expected.is_none() && public["version"] == "0.4.0", refused);
        public
    } else {
        ensure!(public["auth_v"] == 2 && public["ok"] == true, refused);
        conn.health(endpoint, Scope::Admin).await.context(refused)?
    };
    ensure!(
        valid_health(&info, endpoint)
            && expected.is_none_or(|id| info["instance"] == id)
            && info["pid"] == owner.pid
            && info["started_at"] == owner.started_at,
        refused
    );
    conn.shutdown(
        endpoint,
        legacy,
        info["instance"].as_str().context(refused)?,
    )
    .await
    .context("服务拒绝停止，请核对实例与凭据。")?;
    Ok(Some(owner))
}

fn database_released(dir: &Path) -> Result<bool> {
    let path = dir.join("sitrepd.sqlite");
    let Some(info) = crate::workspace::entry(&path)? else {
        return Ok(true);
    };
    ensure!(crate::workspace::single_file(&path, &info)?);
    let db =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::ZERO)?;
    Ok(db.execute_batch("BEGIN EXCLUSIVE; ROLLBACK;").is_ok())
}

async fn stop(endpoint: &Endpoint, restart: bool, expected: Option<&str>) -> Result<()> {
    let request = request_stop(endpoint, restart, expected);
    let Some(owner) = tokio::time::timeout(START_TIMEOUT, request)
        .await
        .context("等待服务响应超时。")??
    else {
        return Ok(());
    };
    let path = endpoint.data_dir.join("daemon.json");
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        sleep(Duration::from_millis(50)).await;
        let current = read_owner(&path)?;
        if current.is_none()
            && database_released(&endpoint.data_dir)?
            && tokio::time::timeout(HEALTH_TIMEOUT, Connection::connect(endpoint.port))
                .await??
                .is_none()
        {
            return Ok(());
        }
        ensure!(
            current.as_ref().is_none_or(|o| o == &owner),
            "服务实例已变更。"
        );
    }
    bail!("等待守护进程退出超时，请检查 daemon.json 与 daemon.log。")
}

fn open_url(address: &str) -> bool {
    // Accept only the exact loopback links generated by the CLI. Arguments go
    // directly to the platform opener and are never evaluated by a shell.
    let Some(rest) = address.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    let Some((port, query)) = rest.split_once('/') else {
        return false;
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
        return false;
    }
    #[cfg(windows)]
    let mut opener = {
        use std::os::windows::process::CommandExt;
        let Some(root) = env::var_os("SystemRoot") else {
            return false;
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
    opener
        .arg(address)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        if tokio::runtime::Handle::try_current().is_err() {
            return false;
        }
        tokio::process::Command::from(opener)
            .spawn()
            .map(reap_opener)
            .is_ok()
    }
    #[cfg(not(unix))]
    {
        opener.spawn().is_ok()
    }
}

// Dropping the task handle detaches the waiter. A long-lived terminal can
// open more dashboards even when an earlier opener is still running.
#[cfg(unix)]
fn reap_opener(mut child: tokio::process::Child) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let _ = child.wait().await;
    })
}

pub fn show_dashboard(address: &str, open: bool) {
    display(address, open, true);
}

pub(crate) fn display(address: &str, open: bool, output: bool) {
    if output {
        println!("{address}");
    }
    if !desktop_available() {
        if !output {
            return;
        }
        println!("{}", forwarding_hint(address));
    } else if open {
        open_url(address);
    }
}

fn forwarding_hint(address: &str) -> String {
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
    forwarding_line(port, &user, &host)
}

fn forwarding_line(port: u16, user: &str, host: &str) -> String {
    use crate::security::terminal::TerminalText;
    format!(
        "ssh -N -L 127.0.0.1:{port}:127.0.0.1:{port} {}@{}",
        TerminalText::resource(user),
        TerminalText::resource(host.trim())
    )
}

fn desktop_available() -> bool {
    let remote = ["SSH_TTY", "SSH_CLIENT", "SSH_CONNECTION"]
        .iter()
        .any(|key| env::var_os(key).is_some());
    let desktop = cfg!(any(windows, target_os = "macos"))
        || ["DISPLAY", "WAYLAND_DISPLAY"]
            .iter()
            .any(|key| env::var_os(key).is_some_and(|v| !v.is_empty()));
    !remote && desktop
}

pub(crate) struct DashboardTarget(String);

impl DashboardTarget {
    pub(crate) fn address(&self) -> &str {
        &self.0
    }
}

pub(crate) async fn dashboard_target(
    client: &Client,
    task: Option<&str>,
) -> Result<DashboardTarget> {
    let address = if let Some(id) = task {
        ensure!(crate::protocol::valid_id(id), "无效的 task_id。");

        let expected = client.expected_instance();
        let checked_id = crate::security::request_task_id(id);
        // Interactive links come from a pinned, authenticated task index.
        // Retain offline CLI links for ordinary IDs. Never put a digest in
        // either URL without verifying its exact deterministic task ID.
        if crate::security::unsafe_diagnostic(id)
            || (expected.is_some() && crate::security::privacy::restricted_resource(id))
        {
            ensure!(checked_id, "无效的 task_id。");
        }
        if expected.is_some() || checked_id {
            let index = tokio::time::timeout(HEALTH_TIMEOUT, client.index()).await??;
            ensure!(
                expected.is_none_or(|id| Some(id) == index.instance.as_deref())
                    && index.tasks.iter().any(|row| row["task_id"] == id),
                "无效的 task_id。"
            );
        }
        client.dashboard(id)
    } else {
        format!("http://127.0.0.1:{}/", client.endpoint.port)
    };

    Ok(DashboardTarget(address))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DashboardLaunch {
    Opened,
    Remote(String),
    Unavailable,
}

pub(crate) fn launch_dashboard(target: &DashboardTarget) -> DashboardLaunch {
    let address = target.address();
    if !desktop_available() {
        DashboardLaunch::Remote(forwarding_hint(address))
    } else if open_url(address) {
        DashboardLaunch::Opened
    } else {
        DashboardLaunch::Unavailable
    }
}

pub(crate) async fn pending_codes(client: &Client) -> Result<Vec<String>> {
    let result = client
        .admin("/api/web-auth/pending", &serde_json::json!({}))
        .await?;
    let mut codes = Vec::new();
    for item in result["codes"]
        .as_array()
        .context("Invalid pairing response")?
    {
        let code = crate::security::web::normalize(item.as_str().context("Invalid pairing code")?)?;
        ensure!(!codes.contains(&code), "Duplicate pairing code");
        codes.push(code);
    }
    Ok(codes)
}

pub(crate) async fn approve_code(client: &Client, code: &str) -> Result<()> {
    let code = crate::security::web::normalize(code)?;
    let result = client
        .admin("/api/web-auth/approve", &serde_json::json!({"code":code}))
        .await?;
    ensure!(result["ok"] == true, "未确认配对。");
    Ok(())
}

pub async fn pair(command: &str, args: &[String]) -> Result<()> {
    let open = command == "open";
    let opts = Args::parse(args, &["port", "data-dir", "task"], &[])?;
    ensure!(
        if open {
            opts.pos.is_empty()
        } else {
            opts.pos.len() == 1 && !opts.has("task")
        },
        "Usage: sitrepd open [--task ID] | sitrepd pair CODE"
    );
    let endpoint = Endpoint::resolve(opts.get("port"), opts.get("data-dir"), None)?;
    let client = Client::new(endpoint.clone(), false);
    let code = if open {
        let target = dashboard_target(&client, opts.get("task")).await?;
        let address = target.address();
        let interactive =
            desktop_available() && io::stdin().is_terminal() && io::stdout().is_terminal();
        if !interactive {
            show_dashboard(address, false);
            println!(
                "sitrepd pair <code> --port {} --data-dir \"{}\"",
                endpoint.port,
                crate::security::terminal::TerminalText::path(&endpoint.data_dir)
            );
            return Ok(());
        }
        let health = get_health(&endpoint).await?.context("服务离线。")?;
        if health["read_auth"] == false {
            show_dashboard(address, true);
            return Ok(());
        }
        let prior = pending_codes(&client).await?;
        show_dashboard(address, true);
        println!(
            "Waiting for a new browser pairing code (up to 120 seconds). Press Ctrl+C to cancel."
        );
        let deadline = Instant::now() + Duration::from_secs(120);
        let code = loop {
            ensure!(Instant::now() < deadline, "配对超时。");
            sleep(Duration::from_millis(500)).await;
            let current = pending_codes(&client).await?;
            if let Some(code) = current.into_iter().find(|item| !prior.contains(item)) {
                break code;
            }
        };
        print!("Confirm code {code} matches browser [Enter to approve / Ctrl+C to cancel] ");
        io::stdout().flush()?;
        let mut line = String::new();
        ensure!(
            io::stdin().read_line(&mut line)? > 0 && matches!(line.as_str(), "\n" | "\r\n"),
            "未确认配对。"
        );
        code
    } else {
        opts.pos[0].clone()
    };
    approve_code(&client, &code).await?;
    println!("Read-only access approved.");
    Ok(())
}

fn printable(text: &str, limit: usize) -> String {
    text.chars()
        .take(limit)
        .map(|c| {
            if crate::security::terminal::control(c) {
                ' '
            } else {
                c
            }
        })
        .collect()
}

pub(crate) fn print_health(info: &Value) {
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
    let mut args = args.to_vec();
    crate::commands::decode_options(&mut args)?;
    let args = &args;
    let start = matches!(command, "up" | "restart");
    let mut strings = vec!["port", "data-dir", "workspace"];
    if command != "up" {
        strings.push("expect-instance");
    }
    if start {
        strings.extend(["stale-seconds", "privacy"]);
    }
    let options = Args::parse(
        args,
        &strings,
        if start {
            &[
                "open",
                "no-open",
                "session-trace",
                "allow-session-query",
                "enable-recall",
            ]
        } else {
            &[]
        },
    )?;
    ensure!(
        options.pos.is_empty() && options.get("workspace") != Some(""),
        "请指定有效的 --port、--data-dir 和 --workspace。"
    );
    let expected = options.get("expect-instance");
    ensure!(
        expected.is_none_or(|id| id.len() == 36 && Uuid::parse_str(id).is_ok()),
        "Invalid --expect-instance"
    );
    // A workspace may never select which daemon to stop.
    let endpoint = Endpoint::resolve(options.get("port"), options.get("data-dir"), None)?;
    let address = format!("http://127.0.0.1:{}/", endpoint.port);
    if start {
        let message = "--stale-seconds 须为正整数，--open 和 --no-open 互斥。";
        let stale = stale_seconds(options.get("stale-seconds")).context(message)?;
        ensure!(!(options.has("open") && options.has("no-open")), message);
        let env_policy = env::var("SITREPD_PRIVACY").ok();
        let policy = options.get("privacy").or(env_policy.as_deref());
        ensure!(
            matches!(policy, None | Some("standard" | "strict" | "minimal")),
            "Invalid --privacy"
        );
        let trace = Trace::server(&options)?;
        if command == "restart" {
            stop(&endpoint, true, expected).await?;
        }
        let info = ensure_with_stale(
            &endpoint,
            stale,
            policy,
            Some(trace),
            options.has("enable-recall"),
        )
        .await?;
        ensure!(
            !trace.enabled || Trace::health(&info) == trace,
            "Session policy differs. Use sitrepd restart with the intended flags."
        );
        print_health(&info);
        show_dashboard(&address, options.has("open"));
    } else {
        stop(&endpoint, false, expected).await?;
        println!("Sitrepd 已离线 · {address}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarding_hint_screens_user_and_host_before_display() {
        let line = forwarding_line(1234, "alice\x1b]0;title\x07", "host\u{202e}\n");
        assert!(!line.chars().any(crate::security::terminal::control));
        assert!(!forwarding_line(1234, "token=CANARY", "host").contains("CANARY"));
        assert_eq!(
            forwarding_line(1234, "alice", "host\n"),
            "ssh -N -L 127.0.0.1:1234:127.0.0.1:1234 alice@host"
        );
    }

    #[cfg(unix)]
    #[test]
    fn opener_requires_a_waiter_runtime() -> Result<()> {
        let probe = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        assert!(!open_url(&format!("http://{}/", probe.local_addr()?)));
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn repeated_openers_are_reaped_before_the_terminal_exits() -> Result<()> {
        use nix::{
            errno::Errno,
            sys::wait::{WaitPidFlag, waitpid},
            unistd::Pid,
        };

        let dir = tempfile::tempdir()?;
        let mut openers = Vec::new();
        for _ in 0..3 {
            let child = tokio::process::Command::new("/usr/bin/true")
                .current_dir(dir.path())
                .spawn()?;
            let pid = Pid::from_raw(child.id().unwrap() as i32);
            openers.push((pid, reap_opener(child)));
        }
        for (pid, task) in openers {
            tokio::time::timeout(Duration::from_secs(5), task).await??;
            assert_eq!(waitpid(pid, Some(WaitPidFlag::WNOHANG)), Err(Errno::ECHILD));
        }
        Ok(())
    }

    #[tokio::test]
    async fn dashboard_links_validate_ids_and_do_not_bootstrap() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        let endpoint = Endpoint {
            port,
            data_dir: dir.path().to_owned(),
        };
        let client = Client::new(endpoint.clone(), false);
        let target = dashboard_target(&client, Some("fix:1")).await?;
        assert_eq!(
            target.address(),
            format!("http://127.0.0.1:{port}/?task=fix%3A1")
        );
        assert!(
            forwarding_hint(target.address())
                .contains(&format!("127.0.0.1:{port}:127.0.0.1:{port}"))
        );
        assert!(dashboard_target(&client, Some("a&b")).await.is_err());
        let pinned = client.for_instance("obsolete-instance");
        assert!(
            dashboard_target(&pinned, Some("token:CANARY"))
                .await
                .is_err()
        );
        drop(listener);
        assert_eq!(probe_service(&endpoint).await, ServiceState::Offline);
        assert!(
            manage(&endpoint, ServiceState::Offline, ServiceAction::Down)
                .await
                .is_err()
        );
        assert!(std::fs::read_dir(dir.path())?.next().is_none());
        Ok(())
    }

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
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        }
        auth::prepare_dir(dir.path()).unwrap();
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
