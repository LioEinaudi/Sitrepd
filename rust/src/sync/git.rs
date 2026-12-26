//! The CLI only exchanges immutable Git objects. A generation has no checkout,
//! tags, submodules, hooks, alternates, or credential material of its own.
use super::{config, format};
use crate::{security::auth, workspace};
use anyhow::{Context, Result, bail, ensure};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Output, Stdio},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    time,
};

const MIB: u64 = 1 << 20;
const DIAGNOSTICS: u64 = 4 * MIB;
const WIRE: u64 = 96 * MIB;
const INBOUND: u64 = 128 * MIB;
const OUTBOUND: u64 = 48 * MIB;
const BUDGET: &str = "VAULT_BUDGET_EXCEEDED";
const INVALID: &str = "VAULT_INVALID";
const HISTORY: &str = "REMOTE_HISTORY_CHANGED";
const URL_ERROR: &str = "REMOTE_URL_MISMATCH";
const FAILED: &str = "GIT_FAILED";
const TIMEOUT: &str = "GIT_TIMEOUT";
const UNAVAILABLE: &str = "GIT_UNAVAILABLE";
const OLD_GIT: &str = "GIT_VERSION_UNSUPPORTED";
const FETCH: &str = "REMOTE_FETCH_FAILED";
const PUSH: &str = "REMOTE_PUSH_FAILED";

const SETTINGS: &[&str] = &[
    "core.fsmonitor=false",
    "core.autocrlf=false",
    "core.eol=lf",
    "core.symlinks=false",
    "core.useReplaceRefs=false",
    "core.logAllRefUpdates=false",
    "submodule.recurse=false",
    "fetch.unpackLimit=1",
    "transfer.unpackLimit=1",
    "pack.threads=1",
    "core.bigFileThreshold=4m",
    "pack.windowMemory=16m",
    "pack.deltaCacheSize=16m",
    "gc.auto=0",
    "gc.cruftPacks=false",
    "protocol.version=2",
    "protocol.allow=never",
    "protocol.ext.allow=never",
    "protocol.git.allow=never",
    "protocol.http.allow=never",
    "protocol.file.allow=never",
    "protocol.https.allow=always",
    "protocol.ssh.allow=always",
    "http.followRedirects=false",
    "push.followTags=false",
    "remote.origin.mirror=false",
    "fetch.writeCommitGraph=false",
    "maintenance.auto=false",
    "commit.gpgSign=false",
    "push.gpgSign=false",
];

fn subprocess(program: &str, dir: &Path, quiet: bool) -> Command {
    let mut cmd = Command::new(program);
    cmd.current_dir(dir);
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_PREFIX",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_CONFIG",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_EXEC_PATH",
        "GIT_TEMPLATE_DIR",
        "GIT_SHALLOW_FILE",
        "GIT_GRAFT_FILE",
        "GIT_REPLACE_REF_BASE",
        "GIT_ALLOW_PROTOCOL",
        "GIT_SSL_NO_VERIFY",
        "GIT_CURL_VERBOSE",
        "GIT_PROXY_COMMAND",
        "GIT_AUTHOR_DATE",
        "GIT_COMMITTER_DATE",
        "GIT_IMPLICIT_WORK_TREE",
    ] {
        cmd.env_remove(key);
    }
    for (key, _) in env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name.starts_with("GIT_TRACE")
            || name.starts_with("SITREPD_")
            || name.starts_with("GIT_CONFIG_KEY_")
            || name.starts_with("GIT_CONFIG_VALUE_")
        {
            cmd.env_remove(key);
        }
    }
    cmd.env("LC_ALL", "C");
    if quiet {
        cmd.env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env("SSH_ASKPASS_REQUIRE", "never")
            .env("GIT_ASKPASS", "")
            .env("SSH_ASKPASS", "");
    }
    cmd
}

fn command(dir: &Path, hooks: &Path, quiet: bool) -> Command {
    let mut cmd = subprocess("git", dir, quiet);
    cmd.env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_AUTHOR_NAME", "sitrepd")
        .env("GIT_AUTHOR_EMAIL", "sitrepd@localhost")
        .env("GIT_COMMITTER_NAME", "sitrepd")
        .env("GIT_COMMITTER_EMAIL", "sitrepd@localhost");
    for setting in SETTINGS {
        cmd.args(["-c", setting]);
    }
    cmd.arg("-c")
        .arg(format!("core.hooksPath={}", hooks.display()));
    if quiet {
        cmd.args(["-c", "core.askPass="]);
    }
    cmd
}

#[cfg(windows)]
fn sample_file(entry: &fs::DirEntry) -> Result<Option<fs::Metadata>> {
    use std::os::windows::fs::MetadataExt;
    // DirEntry::metadata preserves the link's own reparse attributes from
    // WIN32_FIND_DATAW. Reopening a pack during a rename can hit a sharing violation.
    let info = entry.metadata()?;
    ensure!(info.file_attributes() & 0x400 == 0, "{INVALID}");
    if info.is_dir() {
        return workspace::entry(&entry.path());
    }
    Ok(Some(info))
}

/// The sampler runs while Git is writing temporary files. A disappearing
/// entry is normal there. At a stage boundary fail closed on any such race.
fn disk(path: &Path, sampling: bool, limit: u64) -> Result<()> {
    let mut total = 0;
    let mut pending = vec![path.to_owned()];
    while let Some(dir) = pending.pop() {
        let entries = match fs::read_dir(dir) {
            Err(e) if sampling && e.kind() == io::ErrorKind::NotFound => continue,
            other => other?,
        };
        for item in entries {
            let item = item?;
            #[cfg(windows)]
            let meta = if sampling {
                sample_file(&item)?
            } else {
                workspace::entry(&item.path())?
            };
            #[cfg(not(windows))]
            let meta = workspace::entry(&item.path())?;
            match meta {
                Some(m) if m.is_dir() => pending.push(item.path()),
                Some(m) if m.is_file() => {
                    ensure!(m.len() <= limit - total, "{BUDGET}");
                    total += m.len();
                }
                None if sampling => (),
                _ => bail!(INVALID),
            }
        }
    }
    Ok(())
}

#[cfg(unix)]
mod limits {
    use super::*;
    use nix::{
        libc,
        sys::signal::{Signal, killpg},
        unistd::Pid,
    };

    pub(super) fn configure(cmd: &mut Command) {
        cmd.process_group(0);
        // SAFETY: only getrlimit/setrlimit, fixed arrays and errno are used
        // after fork. Each limit is initialized before passing it to libc.
        unsafe {
            cmd.pre_exec(|| {
                for (resource, maximum) in [
                    (libc::RLIMIT_CPU, 10),
                    (libc::RLIMIT_FSIZE, 128 * 1024 * 1024),
                    #[cfg(target_os = "linux")]
                    (libc::RLIMIT_AS, 1024 * 1024 * 1024),
                ] {
                    let mut limit = libc::rlimit {
                        rlim_cur: 0,
                        rlim_max: 0,
                    };
                    if libc::getrlimit(resource, &mut limit) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                    // Preserve stricter container and shell restrictions.
                    limit.rlim_cur = limit.rlim_cur.min(maximum);
                    limit.rlim_max = limit.rlim_max.min(maximum);
                    if libc::setrlimit(resource, &limit) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
    }

    pub(super) struct Group(Pid);
    impl Drop for Group {
        fn drop(&mut self) {
            let _ = killpg(self.0, Signal::SIGKILL);
        }
    }

    pub(super) fn attach(child: &Child) -> Result<Group> {
        Ok(Group(Pid::from_raw(child.id().context(FAILED)? as i32)))
    }

    pub(super) async fn check(group: &Group) -> Result<()> {
        // ps on Darwin and Linux reports RSS in KiB. No child-supplied text
        // or environment PATH enters this watchdog command.
        let out = Command::new("/bin/ps")
            .args(["-A", "-o", "pgid=", "-o", "rss="])
            .env("LC_ALL", "C")
            .kill_on_drop(true)
            .output()
            .await?;
        ensure!(out.status.success(), "{FAILED}");
        let mut rss = 0_u64;
        for row in std::str::from_utf8(&out.stdout)?.lines() {
            let mut fields = row.split_whitespace();
            if fields.next().and_then(|x| x.parse::<i32>().ok()) == Some(group.0.as_raw()) {
                rss += fields.next().context(FAILED)?.parse::<u64>()?;
                ensure!(rss <= 256 * 1024, "{BUDGET}");
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
mod limits {
    use super::*;
    use std::{
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr,
    };
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        System::{Diagnostics::ToolHelp::*, JobObjects::*, Threading::*},
    };

    pub(super) fn configure(cmd: &mut Command) {
        crate::daemon::detach_pipes();
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }

    pub(super) fn attach(child: &Child) -> Result<OwnedHandle> {
        let pid = child.id().context(FAILED)?;
        let process = child.raw_handle().context(FAILED)?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_PROCESS_MEMORY
            | JOB_OBJECT_LIMIT_JOB_MEMORY
            | JOB_OBJECT_LIMIT_JOB_TIME;
        info.BasicLimitInformation.PerJobUserTimeLimit = 10 * 10_000_000;
        info.ProcessMemoryLimit = 256 * 1024 * 1024;
        info.JobMemoryLimit = info.ProcessMemoryLimit;
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        // SAFETY: own every acquired handle once. The child is suspended
        // until the kernel has attached all limits, including on descendants.
        unsafe {
            let raw = CreateJobObjectW(ptr::null(), ptr::null());
            ensure!(!raw.is_null(), "{FAILED}");
            let job = OwnedHandle::from_raw_handle(raw);
            ensure!(
                SetInformationJobObject(
                    raw,
                    JobObjectExtendedLimitInformation,
                    ptr::from_ref(&info).cast(),
                    size_of_val(&info) as u32
                ) != 0
                    && AssignProcessToJobObject(raw, process) != 0,
                "{FAILED}"
            );
            let raw = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            ensure!(raw != INVALID_HANDLE_VALUE, "{FAILED}");
            let snapshot = OwnedHandle::from_raw_handle(raw);
            let mut ok = Thread32First(snapshot.as_raw_handle(), &mut entry);
            while ok != 0 {
                if entry.th32OwnerProcessID == pid {
                    let raw = OpenThread(
                        THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                        0,
                        entry.th32ThreadID,
                    );
                    ensure!(!raw.is_null(), "{FAILED}");
                    let thread = OwnedHandle::from_raw_handle(raw);
                    ensure!(
                        GetProcessIdOfThread(thread.as_raw_handle()) == pid
                            && ResumeThread(thread.as_raw_handle()) == 1,
                        "{FAILED}"
                    );
                    return Ok(job);
                }
                ok = Thread32Next(snapshot.as_raw_handle(), &mut entry);
            }
        }
        bail!(FAILED)
    }
}

async fn bounded(pipe: impl AsyncRead + Unpin, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    pipe.take(limit + 1).read_to_end(&mut bytes).await?;
    ensure!(bytes.len() as u64 <= limit, "{BUDGET}");
    Ok(bytes)
}

async fn exchange(child: &mut Child, input: &[u8], cap: u64) -> Result<Output> {
    let mut writer = child.stdin.take().context(FAILED)?;
    let stdout = child.stdout.take().context(FAILED)?;
    let stderr = child.stderr.take().context(FAILED)?;
    let (written, stdout, stderr, status) = tokio::try_join!(
        async move { Ok(writer.write_all(input).await) },
        bounded(stdout, cap),
        bounded(stderr, DIAGNOSTICS),
        async { Ok(child.wait().await?) }
    )?;
    if status.success() {
        written?;
    }
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

async fn execute(
    dir: &Path,
    cmd: &mut Command,
    input: &[u8],
    cap: u64,
    duration: Duration,
    transport: Transport<'_>,
) -> Result<Output> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    limits::configure(cmd);
    let mut child = cmd.spawn().context(UNAVAILABLE)?;
    let group = limits::attach(&child)?;
    let watch = async {
        let mut timer = time::interval_at(
            time::Instant::now() + Duration::from_millis(35),
            Duration::from_millis(35),
        );
        timer.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
        loop {
            timer.tick().await;
            disk(dir, true, INBOUND)?;
            #[cfg(unix)]
            limits::check(&group).await?;
        }
    };
    let result = tokio::select! {
        result = transport.complete(exchange(&mut child, input, cap)) => result,
        result = watch => result,
        _ = time::sleep(duration) => Err(anyhow::anyhow!(TIMEOUT)),
    };
    drop(group);
    if child.id().is_some() {
        let _ = child.start_kill();
        // The job or process group may have signaled it already.
        let _ = child.wait().await;
    }
    result
}

// Helper subprocesses have no independent authority. A fresh parent accepts
// one proof for the expected action, endpoint and remaining byte allowance,
// then requires a signed receipt on that same connection.
const CONTROL: &str = "SITREPD_METER_PORT";
const KEY: &str = "SITREPD_METER_KEY";
const ENDPOINT: &str = "SITREPD_METER_ENDPOINT";
const LIMIT: &str = "SITREPD_METER_LIMIT";
const TCP: &str = "--internal-tcp-meter";
const UPLOAD: &str = "--internal-upload-pack-meter";
const RECEIVE: &str = "--internal-receive-pack-meter";

struct Permit {
    key: String,
    port: u16,
    target: String,
    action: String,
    limit: u64,
}

enum Transport<'a> {
    Local,
    Https,
    Helper {
        listener: TcpListener,
        permit: Permit,
        left: &'a AtomicU64,
        failure: &'static str,
    },
}

impl Transport<'_> {
    // Finish checking the receipt while both the process group and the
    // watchdog remain live. The proxy may outlive Git's last open pipe.
    async fn complete(self, run: impl Future<Output = Result<Output>>) -> Result<Output> {
        let Self::Helper {
            listener,
            permit,
            left,
            failure,
        } = self
        else {
            return run.await;
        };
        let handshake = permit.authenticate(listener);
        tokio::pin!(run, handshake);
        // A wrapper that skipped the meter has no authenticated socket.
        // Only allow a short grace period to establish that socket.
        let (output, socket) = tokio::select! {
            stream = &mut handshake => (None, stream.ok()),
            result = &mut run => {
                let output = result?;
                let stream = time::timeout(Duration::from_millis(250), handshake).await.ok().and_then(Result::ok);
                (Some(output), stream)
            }
        };
        // Once authenticated the helper may still be draining the remote
        // TCP connection. Both futures share execute's network deadline.
        let finish = async {
            match output {
                Some(output) => Ok(output),
                None => run.await,
            }
        };
        let verify = async {
            let Some(socket) = socket else {
                return Ok(false);
            };
            let Ok(bytes) = permit.receipt(socket).await else {
                return Ok(false);
            };
            charge(left, bytes)?;
            Ok(bytes > 0)
        };
        let (output, verified) = tokio::try_join!(finish, verify)?;
        if verified {
            return Ok(output);
        }
        // A failed connection can legitimately receive no bytes. Neither an
        // apparent success nor an unborn branch can be trusted without proof.
        ensure!(output.status.success(), "{failure}");
        bail!(FAILED)
    }
}

impl Permit {
    fn mac(&self, message: &str) -> String {
        auth::proof(
            &self.key,
            auth::Scope::Admin,
            &format!(
                "sync:{}:{}:{}:{message}",
                self.action, self.target, self.limit
            ),
            self.port,
        )
    }

    async fn authenticate(&self, listener: TcpListener) -> Result<TcpStream> {
        let (mut stream, _) = listener.accept().await?;
        drop(listener);
        let mut sig = [0; 64];
        stream.read_exact(&mut sig).await?;
        ensure!(
            bool::from(sig.ct_eq(self.mac("request").as_bytes())),
            "{FAILED}"
        );
        stream.write_all(self.mac("authorized").as_bytes()).await?;
        Ok(stream)
    }

    async fn receipt(&self, mut stream: TcpStream) -> Result<u64> {
        let mut sig = [0; 64];
        let bytes = stream.read_u64().await?;
        stream.read_exact(&mut sig).await?;
        ensure!(
            bool::from(sig.ct_eq(self.mac(&format!("received:{bytes}")).as_bytes())),
            "{FAILED}"
        );
        Ok(bytes)
    }
}

fn copy_inbound(mut source: impl Read, limit: u64, count: &mut u64) -> Result<()> {
    let mut buf = [0; 32768];
    let mut out = io::stdout().lock();
    loop {
        let next = (limit - *count + 1).min(buf.len() as u64) as usize;
        let n = source.read(&mut buf[..next])?;
        if n == 0 {
            return Ok(());
        }
        *count += n as u64;
        ensure!(*count <= limit, "{BUDGET}");
        out.write_all(&buf[..n])?;
        out.flush()?;
    }
}

fn forward(permit: &Permit, count: &mut u64) -> Result<()> {
    if permit.action == TCP {
        let server = std::net::TcpStream::connect(&permit.target)?;
        let mut upstream = server.try_clone()?;
        // The proxy may hold stdin open until it sees EOF. Only the receive
        // direction owns process termination and the final control receipt.
        std::thread::spawn(move || {
            let _ = io::copy(&mut io::stdin().lock(), &mut upstream);
            let _ = upstream.shutdown(std::net::Shutdown::Write);
        });
        return copy_inbound(server, permit.limit, count);
    }

    let path = Path::new(&permit.target);
    let empty = private_temp()?;
    let mut cmd = command(path, empty.path(), true).into_std();
    if permit.action == UPLOAD {
        cmd.args(["upload-pack", "--strict"]);
    } else {
        cmd.arg("receive-pack");
    }
    let mut child = cmd.arg(".").stdout(Stdio::piped()).spawn()?;
    let result = copy_inbound(child.stdout.take().context(FAILED)?, permit.limit, count);
    if result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    result?;
    ensure!(status.success(), "{FAILED}");
    Ok(())
}

pub(super) fn helper(args: &[String]) -> Result<()> {
    let permit = Permit {
        key: env::var(KEY)?,
        port: env::var(CONTROL)?.parse()?,
        target: env::var(ENDPOINT)?,
        action: args.first().context(FAILED)?.clone(),
        limit: env::var(LIMIT)?.parse()?,
    };
    ensure!(
        auth::hex(&permit.key, 64) && permit.limit <= WIRE && permit.port != 0,
        "{FAILED}"
    );
    match args {
        [_, host, port] if permit.action == TCP => {
            let address = authority(host, port.parse()?);
            ensure!(address.eq_ignore_ascii_case(&permit.target), "{FAILED}");
        }
        [_, path] if matches!(permit.action.as_str(), UPLOAD | RECEIVE) => {
            let target = Path::new(&permit.target);
            ensure!(
                target.is_absolute() && target.canonicalize()? == Path::new(path).canonicalize()?,
                "{FAILED}"
            );
        }
        _ => bail!(FAILED),
    }
    let mut socket = std::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, permit.port))?;
    socket.set_read_timeout(Some(Duration::from_secs(5)))?;
    socket.write_all(permit.mac("request").as_bytes())?;
    let mut sig = [0; 64];
    socket.read_exact(&mut sig)?;
    ensure!(
        bool::from(sig.ct_eq(permit.mac("authorized").as_bytes())),
        "{FAILED}"
    );
    let mut count = 0;
    let result = forward(&permit, &mut count);
    socket.write_all(&count.to_be_bytes())?;
    socket.write_all(permit.mac(&format!("received:{count}")).as_bytes())?;
    result
}

fn charge(left: &AtomicU64, n: u64) -> Result<()> {
    let mut available = left.load(Ordering::Acquire);
    loop {
        ensure!(n <= available, "{BUDGET}");
        match left.compare_exchange_weak(
            available,
            available - n,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return Ok(()),
            Err(current) => available = current,
        }
    }
}

fn authority(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

// NO_PROXY only selects the tunnel's upstream. Git itself must always
// connect to the loopback meter, even when the destination is excluded.
fn environment_proxy(remote: &url::Url, get: impl Fn(&str) -> Option<String>) -> Option<String> {
    use std::net::IpAddr;
    let first = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| get(key).filter(|value| !value.is_empty()))
    };
    let host = remote
        .host_str()?
        .trim_end_matches('.')
        .trim_matches(['[', ']']);
    let excluded = first(&["no_proxy", "NO_PROXY"]).unwrap_or_default();
    let matches = excluded.split(',').map(str::trim).any(|rule| {
        let name = match rule.rsplit_once(':') {
            Some((name, port)) if !name.contains(':') || name.ends_with(']') => {
                if port.parse::<u16>().ok() != remote.port_or_known_default() {
                    return false;
                }
                name
            }
            _ => rule,
        };
        if name == "*" {
            return true;
        }
        if let Ok(address) = host.parse::<IpAddr>() {
            return name.trim_matches(['[', ']']).parse::<IpAddr>().ok() == Some(address);
        }
        let suffix = name
            .strip_prefix("*.")
            .unwrap_or(name)
            .trim_matches('.')
            .to_ascii_lowercase();
        !suffix.is_empty()
            && host
                .strip_suffix(suffix.as_str())
                .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('.'))
    });
    if matches {
        None
    } else {
        first(&["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"])
    }
}

fn clear_proxy_environment(cmd: &mut Command) {
    for key in [
        "NO_PROXY",
        "no_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        cmd.env_remove(key);
    }
}

async fn header(stream: &mut TcpStream, charge_to: Option<&AtomicU64>) -> Result<String> {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        ensure!(bytes.len() < 16384, "{FAILED}");
        let b = stream.read_u8().await?;
        if let Some(left) = charge_to {
            charge(left, 1)?;
        }
        bytes.push(b);
    }
    Ok(String::from_utf8(bytes)?)
}

async fn via_proxy(proxy: &str, target: &str, left: &AtomicU64) -> Result<TcpStream> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use percent_encoding::percent_decode_str;
    let url = if proxy.contains("://") {
        url::Url::parse(proxy)?
    } else {
        url::Url::parse(&format!("http://{proxy}"))?
    };
    ensure!(url.scheme() == "http", "{FAILED}");
    let mut stream = TcpStream::connect(authority(
        url.host_str().context(FAILED)?,
        url.port().unwrap_or(80),
    ))
    .await?;
    let mut request = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
    if !url.username().is_empty() || url.password().is_some() {
        let login = format!("{}:{}", url.username(), url.password().unwrap_or_default());
        let encoded = STANDARD.encode(percent_decode_str(&login).collect::<Vec<_>>());
        request.push_str(&format!("Proxy-Authorization: Basic {encoded}\r\n"));
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes()).await?;
    let head = header(&mut stream, Some(left)).await?;
    ensure!(
        head.split_ascii_whitespace().nth(1) == Some("200"),
        "{FAILED}"
    );
    Ok(stream)
}

struct Tunnel {
    target: String,
    proxy: Option<String>,
    left: Arc<AtomicU64>,
}

impl Tunnel {
    async fn relay(&self, client: &mut TcpStream) -> Result<()> {
        let head = header(client, None).await?;
        let mut words = head
            .lines()
            .next()
            .context(FAILED)?
            .split_ascii_whitespace();
        ensure!(
            words.next() == Some("CONNECT")
                && words
                    .next()
                    .is_some_and(|s| s.eq_ignore_ascii_case(&self.target))
                && matches!(words.next(), Some("HTTP/1.1" | "HTTP/1.0"))
                && words.next().is_none(),
            "{URL_ERROR}"
        );
        let mut server = match &self.proxy {
            Some(proxy) => via_proxy(proxy, &self.target, &self.left).await?,
            None => TcpStream::connect(&self.target).await?,
        };
        client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        let (mut from_git, mut to_git) = client.split();
        let (mut from_server, mut to_server) = server.split();
        let upstream = async {
            tokio::io::copy(&mut from_git, &mut to_server).await?;
            to_server.shutdown().await?;
            Ok::<_, anyhow::Error>(())
        };
        let incoming = async {
            let mut buf = [0; 32768];
            loop {
                let remaining = self.left.load(Ordering::Acquire);
                let next = (remaining + 1).min(buf.len() as u64) as usize;
                let n = from_server.read(&mut buf[..next]).await?;
                if n == 0 {
                    to_git.shutdown().await?;
                    return Ok::<_, anyhow::Error>(());
                }
                charge(&self.left, n as u64)?;
                to_git.write_all(&buf[..n]).await?;
            }
        };
        // EOF on the request only closes the upstream write half. libcurl
        // can still be waiting for the last response bytes on this socket.
        match tokio::try_join!(biased; incoming, upstream) {
            Ok(_) => Ok(()),
            Err(err)
                if err.downcast_ref::<io::Error>().is_some_and(|e| {
                    matches!(
                        e.kind(),
                        io::ErrorKind::BrokenPipe
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::ConnectionAborted
                            | io::ErrorKind::NotConnected
                    )
                }) =>
            {
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    async fn serve(self: Arc<Self>, listener: TcpListener) -> Result<()> {
        let mut connections = tokio::task::JoinSet::<(Result<()>, TcpStream)>::new();
        loop {
            tokio::select! {
                biased;
                Some(result) = connections.join_next(), if !connections.is_empty() => {
                    // Keep the client socket alive until the supervisor sees
                    // fatal violations. Other failures belong to this one
                    // connection; Git may retry it after a credential challenge.
                    let (result, _socket) = result?;
                    if let Err(err) = result && matches!(err.to_string().as_str(), BUDGET | URL_ERROR) {
                        return Err(err);
                    }
                }
                next = listener.accept() => {
                    let mut socket = next?.0;
                    let tunnel = self.clone();
                    ensure!(connections.len() < 32, "{BUDGET}");
                    connections.spawn(async move {(tunnel.relay(&mut socket).await,socket)});
                }
            }
        }
    }
}

fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

// Decode literal Git shell words for the configuration-only OpenSSH probe.
// Never evaluate shell substitutions or an additional command to resolve a host.
fn ssh_word(input: &str) -> Result<(String, &str)> {
    let mut word = String::new();
    let mut delimiter = None;
    let mut chars = input.char_indices();
    while let Some((i, ch)) = chars.next() {
        match ch {
            ' ' | '\t' if delimiter.is_none() => return Ok((word, &input[i..])),
            '\r' | '\n' | '\0' => bail!(FAILED),
            _ if delimiter == Some(ch) => delimiter = None,
            '\'' | '"' if delimiter.is_none() => delimiter = Some(ch),
            '\\' if delimiter != Some('\'') => {
                let (_, next) = chars.next().context(FAILED)?;
                ensure!(!next.is_control(), "{FAILED}");
                if delimiter == Some('"') && !matches!(next, '\\' | '"' | '$' | '`') {
                    word.push('\\');
                }
                word.push(next);
            }
            '$' | '`' if delimiter != Some('\'') => bail!(FAILED),
            // Only a word-initial tilde needs shell expansion. In an
            // IdentityFile=~/... value it belongs to OpenSSH itself.
            '~' if delimiter.is_none() && i == 0 => bail!(FAILED),
            ';' | '&' | '|' | '(' | ')' | '<' | '>' | '*' | '?' | '[' | '#'
                if delimiter.is_none() =>
            {
                bail!(FAILED)
            }
            _ => word.push(ch),
        }
    }
    ensure!(delimiter.is_none(), "{FAILED}");
    Ok((word, ""))
}

fn is_openssh(program: &str) -> Result<bool> {
    let name = Path::new(program)
        .file_name()
        .and_then(|n| n.to_str())
        .context(FAILED)?;
    Ok(name.eq_ignore_ascii_case("ssh") || name.eq_ignore_ascii_case("ssh.exe"))
}

// Expand only a leading, unquoted home directory in OpenSSH arguments.
// Quote the result once for Git so its shell and the direct probe agree,
// even if the home directory contains whitespace or shell punctuation.
fn ssh_options(mut rest: &str) -> Result<String> {
    let mut options = String::new();
    while !rest.is_empty() {
        let input = rest.trim_start_matches([' ', '\t']);
        if input.is_empty() {
            break;
        }
        options.push(' ');
        if let Some(suffix) = input.strip_prefix('~') {
            ensure!(
                suffix.is_empty() || suffix.starts_with(['/', ' ', '\t']),
                "{FAILED}"
            );
            let home = env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .or_else(env::home_dir)
                .context(FAILED)?;
            ensure!(home.is_absolute(), "{FAILED}");
            let home = home.to_str().context(FAILED)?;
            let (path, tail) = ssh_word(suffix)?;
            options.push_str(&quote(&format!("{home}{path}")));
            rest = tail;
        } else {
            let (_, tail) = ssh_word(input)?;
            options.push_str(&input[..input.len() - tail.len()]);
            rest = tail;
        }
    }
    Ok(options)
}

fn ssh_command(base: &str, helper_path: &str, quiet: bool) -> Result<String> {
    // Keep a trusted SSH wrapper's executable but place our options *before*
    // any user-provided options. OpenSSH takes the first value of each key.
    let base = base.trim();
    let (exe, rest) = ssh_word(base)?;
    ensure!(!exe.is_empty(), "{FAILED}");
    let program = &base[..base.len() - rest.len()];
    let options = if is_openssh(&exe)? {
        ssh_options(rest)?
    } else {
        rest.to_owned()
    };
    // Git parses the outer -o argument using sh. The inner executable
    // path must also work when native Windows OpenSSH starts the proxy.
    ensure!(
        !helper_path.contains('%') && !helper_path.chars().any(char::is_control),
        "{FAILED}"
    );
    let helper_path = if cfg!(windows) {
        ensure!(
            !helper_path.contains(['"', '$', '`', '!', '^', '&', '|', '<', '>']),
            "{FAILED}"
        );
        format!("\"{helper_path}\"")
    } else {
        quote(helper_path)
    };
    let proxy = quote(&format!("ProxyCommand={helper_path} sync {TCP} %h %p"));
    let batch = if quiet { " -o BatchMode=yes" } else { "" };
    Ok(format!(
        "{program} -o ControlMaster=no -o ControlPath=none -o {proxy}{batch}{options}"
    ))
}

fn ssh_target(host: &str, port: u16) -> Result<String> {
    let name = !host.is_empty()
        && !host.starts_with(['-', '.'])
        && !host.contains("..")
        && host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c));
    ensure!(
        port != 0 && host.len() <= 255 && (name || host.parse::<std::net::Ipv6Addr>().is_ok()),
        "{URL_ERROR}"
    );
    Ok(authority(host, port))
}

fn configured_target(output: &[u8]) -> Result<String> {
    let mut host = None;
    let mut port = None;
    for line in std::str::from_utf8(output).context(URL_ERROR)?.lines() {
        let mut fields = line.split_ascii_whitespace();
        match fields.next() {
            Some("hostname") => {
                ensure!(host.is_none(), "{URL_ERROR}");
                host = Some(fields.next().context(URL_ERROR)?);
            }
            Some("port") => {
                let value = fields.next().context(URL_ERROR)?;
                ensure!(
                    port.is_none() && value.bytes().all(|c| c.is_ascii_digit()),
                    "{URL_ERROR}"
                );
                port = Some(value.parse().context(URL_ERROR)?);
            }
            _ => continue,
        }
        ensure!(fields.next().is_none(), "{URL_ERROR}");
    }
    ssh_target(host.context(URL_ERROR)?, port.context(URL_ERROR)?)
}

fn private_temp() -> Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let dir = builder.prefix("sitrepd-sync-").tempdir()?;
    #[cfg(windows)]
    crate::security::windows::directory(dir.path(), true)?;
    auth::verify_dir(dir.path())?;
    Ok(dir)
}

fn generated(remote: &str) -> Vec<u8> {
    let value = remote.replace('\\', "\\\\").replace('"', "\\\"");
    format!("[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tfilemode = false\n[remote \"origin\"]\n\turl = \"{value}\"\n").into_bytes()
}

fn check_version(bytes: &[u8]) -> Result<()> {
    let mut parts = std::str::from_utf8(bytes)?
        .trim()
        .strip_prefix("git version ")
        .context(OLD_GIT)?
        .split('.');
    let major = parts
        .next()
        .context(OLD_GIT)?
        .parse::<u32>()
        .context(OLD_GIT)?;
    let minor = parts
        .next()
        .context(OLD_GIT)?
        .parse::<u32>()
        .context(OLD_GIT)?;
    ensure!((major, minor) >= (2, 30), "{OLD_GIT}");
    Ok(())
}

fn parse_oid(bytes: &[u8]) -> Result<String> {
    let oid = std::str::from_utf8(bytes).context(INVALID)?.trim_end();
    ensure!(auth::hex(oid, 40), "{INVALID}");
    Ok(oid.to_string())
}

fn verify_config(dir: &Path, remote: &str) -> Result<()> {
    let path = dir.join("config");
    let meta = workspace::entry(&path)?.context(INVALID)?;
    let expected = generated(remote);
    ensure!(
        workspace::single_file(&path, &meta)?
            && meta.len() == expected.len() as u64
            && auth::read_private(&path)?.as_deref() == Some(&expected),
        "{URL_ERROR}"
    );
    for name in [
        "commondir",
        "config.worktree",
        "objects/info/alternates",
        "objects/info/http-alternates",
        "info/grafts",
        "shallow",
    ] {
        ensure!(workspace::entry(&dir.join(name))?.is_none(), "{INVALID}");
    }
    Ok(())
}

fn check_test_config(bytes: &[u8]) -> Result<()> {
    let mut seen = std::collections::BTreeSet::new();
    for pair in std::str::from_utf8(bytes)?.split_terminator('\0') {
        let (key, value) = pair.split_once('\n').context(INVALID)?;
        ensure!(seen.insert(key), "{URL_ERROR}");
        match key {
            "core.repositoryformatversion" if value == "0" => (),
            "core.bare" if value == "true" => (),
            "core.filemode"
            | "core.symlinks"
            | "core.ignorecase"
            | "core.precomposeunicode"
            | "core.autocrlf"
            | "receive.denynonfastforwards"
                if matches!(value, "true" | "false") => {}
            _ => bail!(URL_ERROR),
        }
    }
    ensure!(seen.contains("core.bare"), "{INVALID}");
    Ok(())
}

fn deadline(network: bool) -> Duration {
    let limit = Duration::from_secs(if network { 120 } else { 30 });
    #[cfg(debug_assertions)]
    if env::var("SITREPD_TEST_LOCAL_REMOTE").as_deref() == Ok("1")
        && let Ok(ms) = env::var("SITREPD_TEST_GIT_TIMEOUT_MS")
        && let Ok(ms) = ms.parse::<u64>()
    {
        return limit.min(Duration::from_millis(ms));
    }
    limit
}

pub(super) struct Git {
    dir: PathBuf,
    identity: (u64, u64),
    remote: String,
    reference: String,
    quiet: bool,
    scratch: tempfile::TempDir,
    left: Arc<AtomicU64>,
    pending: OnceLock<(Option<String>, String)>,
}

impl Git {
    pub(super) async fn new(
        dir: &Path,
        remote: &str,
        branch: &str,
        non_interactive: bool,
    ) -> Result<Self> {
        use std::io::IsTerminal;
        let scratch = private_temp()?;
        auth::prepare_dir(&scratch.path().join("hooks"))?;
        let git = Self {
            identity: config::dir_identity(dir)?,
            dir: dir.to_owned(),
            remote: remote.to_owned(),
            reference: format!("refs/heads/{branch}"),
            quiet: non_interactive || !std::io::stdin().is_terminal(),
            scratch,
            left: Arc::new(AtomicU64::new(WIRE)),
            pending: OnceLock::new(),
        };
        if fs::read_dir(dir)?.next().is_some() {
            git.verify()?;
            disk(dir, false, INBOUND)?;
        }
        let result = git
            .run(
                git.base().arg("--version"),
                &[],
                DIAGNOSTICS,
                Transport::Local,
            )
            .await?;
        ensure!(result.status.success(), "{UNAVAILABLE}");
        check_version(&result.stdout)?;
        Ok(git)
    }

    fn verify(&self) -> Result<()> {
        ensure!(
            config::dir_identity(&self.dir)? == self.identity,
            "{INVALID}"
        );
        verify_config(&self.dir, &self.remote)
    }

    fn base(&self) -> Command {
        command(&self.dir, &self.scratch.path().join("hooks"), self.quiet)
    }

    fn repo(&self) -> Result<Command> {
        self.verify()?;
        let mut cmd = self.base();
        cmd.arg("--git-dir=.");
        Ok(cmd)
    }

    async fn run(
        &self,
        cmd: &mut Command,
        input: &[u8],
        cap: u64,
        transport: Transport<'_>,
    ) -> Result<Output> {
        ensure!(
            config::dir_identity(&self.dir)? == self.identity,
            "{INVALID}"
        );
        let duration = deadline(!matches!(transport, Transport::Local));
        let out = execute(&self.dir, cmd, input, cap, duration, transport).await?;
        ensure!(
            config::dir_identity(&self.dir)? == self.identity,
            "{INVALID}"
        );
        Ok(out)
    }

    async fn plumbing(&self, args: &[&str], input: &[u8], cap: u64) -> Result<Vec<u8>> {
        let mut cmd = self.repo()?;
        cmd.env("GIT_INDEX_FILE", self.scratch.path().join("index"));
        let result = self
            .run(cmd.args(args), input, cap, Transport::Local)
            .await?;
        ensure!(result.status.success(), "{FAILED}");
        Ok(result.stdout)
    }

    async fn simple(&self, args: &[&str]) -> Result<Vec<u8>> {
        self.plumbing(args, &[], DIAGNOSTICS).await
    }

    pub(super) async fn init(&self) -> Result<()> {
        ensure!(fs::read_dir(&self.dir)?.next().is_none(), "{INVALID}");
        auth::verify_dir(&self.dir)?;
        let init = self
            .run(
                self.base().args([
                    "init",
                    "--bare",
                    "--template=",
                    "--object-format=sha1",
                    "--initial-branch",
                    self.reference.trim_start_matches("refs/heads/"),
                    ".",
                ]),
                &[],
                DIAGNOSTICS,
                Transport::Local,
            )
            .await?;
        ensure!(init.status.success(), "{FAILED}");
        // Rebuild rather than editing the template-generated local config.
        auth::publish_with(
            &self.dir.join("config"),
            &generated(&self.remote),
            true,
            &tempfile::Builder::new(),
        )?;
        self.verify()
    }

    pub(super) async fn check_remote(&self) -> Result<()> {
        let Some(path) = config::local_remote(&self.remote) else {
            ensure!(
                self.remote.starts_with("https://")
                    || self.remote.starts_with("ssh://")
                    || (!self.remote.contains("://")
                        && self.remote.contains(':')
                        && !Path::new(&self.remote).is_absolute()),
                "{URL_ERROR}"
            );
            return Ok(());
        };
        ensure!(
            env::var("SITREPD_TEST_LOCAL_REMOTE").as_deref() == Ok("1"),
            "{URL_ERROR}"
        );
        for dir in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
            workspace::directory_component(dir, &path)
                .context("UNSAFE_PATH")?
                .context(FETCH)?;
        }
        let identity = config::dir_identity(&path)?;
        // Also reject redirects within the test bare repo, including refs
        // and object fanout directories used by upload-pack/receive-pack.
        disk(&path, true, u64::MAX).context(INVALID)?;
        let file = path.join("config");
        let meta = workspace::entry(&file)?.context(INVALID)?;
        ensure!(
            meta.len() <= 65536 && workspace::single_file(&file, &meta)?,
            "{INVALID}"
        );
        for name in [
            "commondir",
            "config.worktree",
            "objects/info/alternates",
            "objects/info/http-alternates",
        ] {
            ensure!(workspace::entry(&path.join(name))?.is_none(), "{INVALID}");
        }
        let cfg = self
            .run(
                self.base().args(["config", "--file"]).arg(file).args([
                    "--no-includes",
                    "--list",
                    "-z",
                ]),
                &[],
                65536,
                Transport::Local,
            )
            .await?;
        ensure!(cfg.status.success(), "{INVALID}");
        check_test_config(&cfg.stdout)?;
        let result = self
            .run(
                self.base()
                    .arg("--git-dir")
                    .arg(&path)
                    .args(["rev-parse", "--is-bare-repository"]),
                &[],
                DIAGNOSTICS,
                Transport::Local,
            )
            .await?;
        ensure!(
            result.status.success()
                && result.stdout == b"true\n"
                && config::dir_identity(&path)? == identity,
            "{INVALID}"
        );
        Ok(())
    }

    async fn destinations(&self) -> Result<()> {
        self.check_remote().await?;
        let fetch = self.simple(&["remote", "get-url", "--all", "origin"]);
        let push = self.simple(&["remote", "get-url", "--push", "--all", "origin"]);
        let helper = self.setting(&[
            "--get-regexp",
            r"^remote\.origin\.(vcs|uploadpack|receivepack|promisor|partialclonefilter)$",
        ]);
        let (fetch, push, helper) = tokio::try_join!(fetch, push, helper)?;
        let expected = format!("{}\n", self.remote);
        ensure!(
            fetch == expected.as_bytes() && push == expected.as_bytes() && helper.is_none(),
            "{URL_ERROR}"
        );
        Ok(())
    }

    async fn setting(&self, args: &[&str]) -> Result<Option<String>> {
        let out = self
            .run(
                self.repo()?.arg("config").args(args),
                &[],
                DIAGNOSTICS,
                Transport::Local,
            )
            .await?;
        if out.status.code() == Some(1) {
            return Ok(None);
        }
        ensure!(out.status.success(), "{FAILED}");
        Ok(Some(
            String::from_utf8(out.stdout)?
                .trim_end_matches('\n')
                .to_owned(),
        ))
    }

    async fn upstream(&self, url: &url::Url) -> Result<Option<String>> {
        let mut proxy = self.setting(&["--get", "remote.origin.proxy"]).await?;
        if proxy.is_none() {
            proxy = self
                .setting(&["--get-urlmatch", "http.proxy", &self.remote])
                .await?;
        }
        if proxy.is_none() {
            proxy = environment_proxy(url, |key| env::var(key).ok());
        }
        Ok(proxy.filter(|s| !s.is_empty()))
    }

    async fn https(&self, listener: TcpListener, args: &[&str]) -> Result<Output> {
        let url = url::Url::parse(&self.remote)?;
        let origin = url.origin().ascii_serialization();
        let local = format!("http://{}", listener.local_addr()?);
        let mut cmd = self.repo()?;
        clear_proxy_environment(&mut cmd);
        for key in [
            "remote.origin.proxy",
            "http.proxy",
            &format!("http.{origin}.proxy"),
        ] {
            cmd.arg("-c").arg(format!("{key}={local}"));
        }
        cmd.env("GIT_ALLOW_PROTOCOL", "https")
            .args(["-c", "http.noProxy="])
            .args(args);
        let tunnel = Arc::new(Tunnel {
            target: authority(
                url.host_str().context(URL_ERROR)?,
                url.port().unwrap_or(443),
            ),
            left: self.left.clone(),
            proxy: self.upstream(&url).await?,
        });
        let start = self.left.load(Ordering::Acquire);
        let result = tokio::select! {
            biased;
            err = tunnel.serve(listener) => {err?; bail!(FAILED)},
            result = self.run(&mut cmd, &[],DIAGNOSTICS,Transport::Https) => result?,
        };
        ensure!(
            !result.status.success() || self.left.load(Ordering::Acquire) < start,
            "{FAILED}"
        );
        Ok(result)
    }

    async fn ssh_base(&self) -> Result<String> {
        if let Ok(cmd) = env::var("GIT_SSH_COMMAND")
            && !cmd.trim().is_empty()
        {
            return Ok(cmd);
        }
        if let Some(cmd) = self.setting(&["--get", "core.sshCommand"]).await?
            && !cmd.trim().is_empty()
        {
            return Ok(cmd);
        }
        Ok(env::var("GIT_SSH")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| quote(&v.replace('\\', "/")))
            .unwrap_or_else(|| "ssh".into()))
    }

    #[cfg(windows)]
    async fn windows_ssh(&self, base: String) -> Result<String> {
        // Git for Windows adds its own usr/bin to PATH. Use that exact SSH
        // for both the configuration probe and Git, even when the parent
        // can only see Git/cmd or a different system OpenSSH installation.
        let (program, rest) = ssh_word(base.trim())?;
        if !program.eq_ignore_ascii_case("ssh") && !program.eq_ignore_ascii_case("ssh.exe") {
            return Ok(base);
        }
        let output = self
            .run(self.base().arg("--exec-path"), &[], 32768, Transport::Local)
            .await?;
        ensure!(output.status.success(), "{FAILED}");
        let exec = Path::new(
            std::str::from_utf8(&output.stdout)
                .context(FAILED)?
                .trim_end(),
        );
        if exec.is_absolute()
            && exec.ends_with("libexec/git-core")
            && let Some(root) = exec.ancestors().nth(3)
        {
            let bundled = root.join("usr/bin/ssh.exe");
            if bundled.is_file() {
                let binary = bundled.to_str().context(FAILED)?.replace('\\', "/");
                return Ok(format!("{}{rest}", quote(&binary)));
            }
        }
        Ok(base)
    }

    async fn ssh_endpoint(&self, ssh: &str) -> Result<String> {
        let (destination, port) = if self.remote.starts_with("ssh://") {
            let url = url::Url::parse(&self.remote).context(URL_ERROR)?;
            let host = url.host_str().context(URL_ERROR)?.trim_matches(['[', ']']);
            let destination = if url.username().is_empty() {
                host.to_owned()
            } else {
                format!("{}@{host}", url.username())
            };
            (destination, url.port())
        } else {
            (
                self.remote.split_once(':').context(URL_ERROR)?.0.to_owned(),
                None,
            )
        };
        ensure!(!destination.starts_with('-'), "{URL_ERROR}");
        let host = destination.rsplit('@').next().context(URL_ERROR)?;
        let literal = ssh_target(host, port.unwrap_or(22))?;
        let (program, mut rest) = ssh_word(ssh)?;
        if !is_openssh(&program)? {
            // A custom wrapper need not implement -G. It may only connect
            // to the literal endpoint already validated in the remote URL.
            return Ok(literal);
        }

        // ProxyCommand receives %h and %p after HostName, Port and Match
        // processing. Resolve those with the same options and destination
        // as Git, without opening an SSH connection or issuing a permit.
        let mut probe = subprocess(&program, &self.dir, self.quiet);
        probe.arg("-G");
        while !rest.is_empty() {
            let (arg, tail) = ssh_word(rest.trim_start_matches([' ', '\t']))?;
            probe.arg(arg);
            rest = tail;
        }
        if let Some(port) = port {
            probe.arg("-p").arg(port.to_string());
        }
        probe.arg("--").arg(destination);
        let result = self
            .run(&mut probe, &[], 128 * 1024, Transport::Local)
            .await?;
        ensure!(result.status.success(), "{FAILED}");
        configured_target(&result.stdout)
    }

    async fn network(&self, args: &[&str]) -> Result<Output> {
        self.destinations().await?;
        // DNS, socket shutdown and proxy parsing errors can contain hostnames
        // or platform-specific text. Keep only our own diagnostic categories.
        self.transfer(args)
            .await
            .map_err(|error| match error.to_string().as_str() {
                BUDGET | TIMEOUT | FAILED | UNAVAILABLE | URL_ERROR | INVALID => error,
                _ if args.first() == Some(&"push") => anyhow::anyhow!(PUSH),
                _ => anyhow::anyhow!(FETCH),
            })
    }

    async fn transfer(&self, args: &[&str]) -> Result<Output> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        if self.remote.starts_with("https://") {
            return self.https(listener, args).await;
        }
        let mut cmd = self.repo()?;
        let exe = env::current_exe()?;
        let helper_path = exe.to_str().context(FAILED)?.replace('\\', "/");
        let (action, target) = if let Some(path) = config::local_remote(&self.remote) {
            let helper_path = quote(&helper_path);
            let (action, option) = if args.first() == Some(&"push") {
                (RECEIVE, "--receive-pack")
            } else {
                (UPLOAD, "--upload-pack")
            };
            cmd.env("GIT_ALLOW_PROTOCOL", "file")
                .args(["-c", "protocol.file.allow=always"])
                .arg(args[0])
                .arg(format!("{option}={helper_path} sync {action}"))
                .args(&args[1..]);
            (action, path.to_str().context(INVALID)?.to_owned())
        } else {
            let base = self.ssh_base().await?;
            #[cfg(windows)]
            let base = self.windows_ssh(base).await?;
            let ssh = ssh_command(&base, &helper_path, self.quiet)?;
            let target = self.ssh_endpoint(&ssh).await?;
            cmd.env("GIT_ALLOW_PROTOCOL", "ssh")
                .env("GIT_SSH_VARIANT", "ssh")
                .env("GIT_SSH_COMMAND", ssh)
                .args(args);
            (TCP, target)
        };
        let permit = Permit {
            port: listener.local_addr()?.port(),
            key: auth::random(),
            action: action.into(),
            target,
            limit: self.left.load(Ordering::Acquire),
        };
        cmd.env(CONTROL, permit.port.to_string())
            .env(KEY, &permit.key)
            .env(ENDPOINT, &permit.target)
            .env(LIMIT, permit.limit.to_string());
        let transport = Transport::Helper {
            listener,
            permit,
            left: &self.left,
            failure: if args.first() == Some(&"push") {
                PUSH
            } else {
                FETCH
            },
        };
        self.run(&mut cmd, &[], DIAGNOSTICS, transport).await
    }

    async fn inventory(&self, publishing: bool) -> Result<()> {
        let (budget, objects) = if publishing {
            (OUTBOUND, 65536)
        } else {
            (INBOUND, 131072)
        };
        disk(&self.dir, false, budget)?;
        let headers = self
            .plumbing(
                &[
                    "cat-file",
                    "--batch-all-objects",
                    "--batch-check=%(objectname) %(objecttype) %(objectsize)",
                ],
                &[],
                objects * 72,
            )
            .await?;
        object_limits(&headers, budget, objects)
    }

    async fn fast_forward(&self, last: &str, current: &str) -> Result<()> {
        ensure!(auth::hex(last, 40) && auth::hex(current, 40), "{HISTORY}");
        self.simple(&["merge-base", "--is-ancestor", last, current])
            .await
            .context(HISTORY)?;
        if last != current {
            // Lowercase 'a' excludes additions. No rename, delete or change
            // to any already verified bytes may survive the comparison.
            let changed = self
                .simple(&[
                    "diff-tree",
                    "--no-renames",
                    "--diff-filter=a",
                    "--no-commit-id",
                    "--name-only",
                    "-r",
                    "-z",
                    last,
                    current,
                ])
                .await?;
            ensure!(changed.is_empty(), "{HISTORY}");
        }
        Ok(())
    }

    async fn compact(&self, publishing: bool) -> Result<()> {
        self.simple(&["repack", "-a", "-d"]).await?;
        self.simple(&["prune", "--expire=now"]).await?;
        self.inventory(publishing).await?;
        let remaining = self
            .simple(&[
                "fsck",
                "--full",
                "--strict",
                "--unreachable",
                "--no-dangling",
            ])
            .await?;
        ensure!(remaining.is_empty(), "{INVALID}");
        Ok(())
    }

    async fn branch_commit(&self) -> Result<String> {
        let commit = format!("{}^{{commit}}", self.reference);
        parse_oid(
            &self
                .simple(&["rev-parse", "--verify", &commit])
                .await
                .context(INVALID)?,
        )
    }

    pub(super) async fn fetch(&self, last: Option<&str>) -> Result<Option<String>> {
        let spec = format!("{}:{}", self.reference, self.reference);
        let out = self
            .network(&[
                "fetch",
                "--refmap=",
                "--no-tags",
                "--no-write-fetch-head",
                "--no-recurse-submodules",
                "--no-auto-maintenance",
                "--quiet",
                "origin",
                &spec,
            ])
            .await?;
        if !out.status.success() {
            // An empty branch is a publishable starting point only for a
            // device which has never anchored an existing remote history.
            let missing = format!("fatal: couldn't find remote ref {}", self.reference);
            if std::str::from_utf8(&out.stderr).is_ok_and(|text| text.lines().any(|s| s == missing))
            {
                ensure!(last.is_none(), "{HISTORY}");
                self.inventory(false).await?;
                return Ok(None);
            }
            bail!(FETCH);
        }
        // Do not read bodies, traverse commits or unpack deltas with fsck
        // until every object header (also unreachable objects) passes.
        self.inventory(false).await?;
        self.simple(&["fsck", "--full", "--strict", "--no-dangling"])
            .await
            .context(INVALID)?;
        let oid = self.branch_commit().await?;
        if let Some(last) = last {
            self.fast_forward(last, &oid).await?;
            if oid == last {
                return Ok(Some(oid));
            }
        }
        self.tree(&oid, false).await?;
        self.compact(false).await?;
        Ok(Some(oid))
    }

    async fn tree(&self, oid: &str, publishing: bool) -> Result<Vec<Blob>> {
        ensure!(auth::hex(oid, 40), "{INVALID}");
        let max = if publishing { 32768 } else { 65536 };
        let listing = self
            .plumbing(&["ls-tree", "-r", "-l", "-z", oid], &[], (max + 1) * 256)
            .await?;
        parse_tree(&listing, max)
    }

    pub(super) async fn read(&self, oid: &str) -> Result<format::Files> {
        let tree = self.tree(oid, false).await?;
        let mut input = Vec::new();
        for blob in &tree {
            writeln!(input, "{}", blob.oid)?;
        }
        let bytes = self
            .plumbing(
                &["cat-file", "--batch", "--buffer"],
                &input,
                INBOUND + tree.len() as u64 * 72,
            )
            .await?;
        let mut rest = bytes.as_slice();
        let mut files = BTreeMap::new();
        for blob in tree {
            let header = format!("{} blob {}\n", blob.oid, blob.size);
            let row = rest.strip_prefix(header.as_bytes()).context(INVALID)?;
            ensure!(row.get(blob.size) == Some(&b'\n'), "{INVALID}");
            ensure!(
                files.insert(blob.path, row[..blob.size].to_vec()).is_none(),
                "{INVALID}"
            );
            rest = &row[blob.size + 1..];
        }
        ensure!(
            rest.is_empty()
                && files.get("manifest.json").map(Vec::as_slice) == Some(format::MANIFEST),
            "{INVALID}"
        );
        Ok(files)
    }

    pub(super) async fn commit(
        &self,
        parent: Option<&str>,
        additions: &format::Files,
    ) -> Result<String> {
        ensure!(!additions.is_empty(), "{INVALID}");
        if let Some(oid) = parent {
            ensure!(auth::hex(oid, 40), "{INVALID}");
            self.simple(&["read-tree", oid]).await?;
        } else {
            ensure!(
                additions.get("manifest.json").map(Vec::as_slice) == Some(format::MANIFEST),
                "{INVALID}"
            );
        }
        let mut info = Vec::new();
        let mut total = 0;
        for (path, bytes) in additions {
            ensure!(format::valid_path(path), "{INVALID}");
            total += bytes.len() as u64;
            ensure!(
                bytes.len() as u64 <= DIAGNOSTICS && total <= OUTBOUND,
                "{BUDGET}"
            );
            let oid = parse_oid(
                &self
                    .plumbing(&["hash-object", "-w", "--stdin"], bytes, 128)
                    .await?,
            )?;
            add_index_entry(&mut info, &oid, path)?;
        }
        self.plumbing(&["update-index", "-z", "--index-info"], &info, DIAGNOSTICS)
            .await?;
        let tree = parse_oid(&self.simple(&["write-tree"]).await?)?;
        let mut args = vec!["commit-tree", &tree];
        if let Some(oid) = parent {
            args.extend(["-p", oid]);
        }
        let commit = parse_oid(&self.plumbing(&args, b"Append task history\n", 128).await?)?;
        if let Some(oid) = parent {
            self.fast_forward(oid, &commit).await?;
        }
        self.tree(&commit, true).await?;
        self.simple(&[
            "update-ref",
            &self.reference,
            &commit,
            parent.unwrap_or("0000000000000000000000000000000000000000"),
        ])
        .await?;
        self.compact(true).await?;
        ensure!(
            self.pending
                .set((parent.map(String::from), commit.clone()))
                .is_ok(),
            "{INVALID}"
        );
        Ok(commit)
    }

    pub(super) async fn push(&self, parent: Option<&str>) -> Result<()> {
        let (audited, oid) = self.pending.get().context(INVALID)?;
        ensure!(parent == audited.as_deref(), "{INVALID}");
        disk(&self.dir, false, OUTBOUND)?;
        ensure!(self.branch_commit().await? == *oid, "{INVALID}");
        let spec = format!("{}:{}", self.reference, self.reference);
        let lease = format!(
            "--force-with-lease={}:{}",
            self.reference,
            parent.unwrap_or_default()
        );
        let out = self
            .network(&[
                "push",
                "--porcelain",
                "--no-verify",
                "--no-follow-tags",
                &lease,
                "origin",
                &spec,
            ])
            .await?;
        if !out.status.success() {
            let summary = String::from_utf8_lossy(&out.stdout);
            let diagnostics = String::from_utf8_lossy(&out.stderr);
            if summary.contains("(stale info)")
                || summary.contains("(fetch first)")
                || summary.contains("(non-fast-forward)")
                || diagnostics.contains("cannot lock ref")
            {
                bail!("LEASE_RACE");
            }
            bail!(PUSH);
        }
        Ok(())
    }
}

fn object_limits(headers: &[u8], budget: u64, objects: u64) -> Result<()> {
    let mut total = 0;
    for (i, line) in std::str::from_utf8(headers)
        .context(INVALID)?
        .lines()
        .enumerate()
    {
        let mut fields = line.split(' ');
        ensure!(
            fields.next().is_some_and(|s| auth::hex(s, 40))
                && matches!(fields.next(), Some("commit" | "tree" | "blob")),
            "{INVALID}"
        );
        let n = fields
            .next()
            .context(INVALID)?
            .parse::<u64>()
            .context(INVALID)?;
        ensure!(fields.next().is_none(), "{INVALID}");
        ensure!(
            (i as u64) < objects && n <= DIAGNOSTICS && total <= budget && n <= budget - total,
            "{BUDGET}"
        );
        total += n;
    }
    Ok(())
}

fn add_index_entry(info: &mut Vec<u8>, oid: &str, path: &str) -> Result<()> {
    ensure!(auth::hex(oid, 40) && format::valid_path(path), "{INVALID}");
    write!(info, "100644 {oid}\t{path}\0")?;
    Ok(())
}

struct Blob {
    oid: String,
    size: usize,
    path: String,
}

fn parse_tree(listing: &[u8], max: u64) -> Result<Vec<Blob>> {
    let mut tree = Vec::new();
    let mut total = 0;
    let mut manifest = false;
    ensure!(listing.ends_with(&[0]), "{INVALID}");
    for line in std::str::from_utf8(listing)
        .context(INVALID)?
        .split_terminator('\0')
    {
        let (head, path) = line.split_once('\t').context(INVALID)?;
        let mut fields = head.split_ascii_whitespace();
        ensure!(
            fields.next() == Some("100644")
                && fields.next() == Some("blob")
                && format::valid_path(path),
            "{INVALID}"
        );
        let oid = fields.next().context(INVALID)?;
        let size = fields
            .next()
            .context(INVALID)?
            .parse::<usize>()
            .context(INVALID)?;
        ensure!(auth::hex(oid, 40) && fields.next().is_none(), "{INVALID}");
        total += size as u64;
        ensure!(
            tree.len() as u64 <= max && size as u64 <= DIAGNOSTICS && total <= INBOUND,
            "{BUDGET}"
        );
        manifest |= path == "manifest.json";
        tree.push(Blob {
            oid: oid.to_owned(),
            size,
            path: path.to_owned(),
        });
    }
    ensure!(manifest, "{INVALID}");
    Ok(tree)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noninteractive_git_and_ssh_options_win() -> Result<()> {
        let dir = private_temp()?;
        let cmd = command(dir.path(), dir.path(), true);
        let envs = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?, v?.to_str()?)))
            .collect::<BTreeMap<_, _>>();
        for (key, value) in [
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GCM_INTERACTIVE", "never"),
            ("SSH_ASKPASS_REQUIRE", "never"),
            ("GIT_ASKPASS", ""),
            ("SSH_ASKPASS", ""),
        ] {
            assert_eq!(envs[key], value);
        }
        let args = cmd
            .as_std()
            .get_args()
            .filter_map(|s| s.to_str())
            .collect::<Vec<_>>();
        assert!(args.windows(2).any(|a| a == ["-c", "core.askPass="]));
        assert!(args.contains(&"protocol.file.allow=never"));
        let ssh = ssh_command(
            "'path with spaces/ssh' -o ControlMaster=auto -J other",
            "bin/sitrepd",
            true,
        )?;
        assert!(
            ssh.starts_with("'path with spaces/ssh' -o ControlMaster=no -o ControlPath=none -o ")
        );
        assert!(ssh.find("ProxyCommand=").unwrap() < ssh.find("-J other").unwrap());
        assert!(ssh.contains("--internal-tcp-meter %h %p") && ssh.contains("BatchMode=yes"));
        assert!(!ssh.contains("ProxyJump=none"));
        assert!(ssh_command("ssh", "/bin/%h/sitrepd", true).is_err());
        assert!(check_version(b"git version 2.30.0.windows.1\n").is_ok());
        assert!(check_version(b"git version 2.29.99\n").is_err());
        assert!(check_version(b"other app 3.0.0\n").is_err());
        Ok(())
    }

    #[tokio::test]
    async fn ssh_permit_uses_configured_hostname_user_and_port() -> Result<()> {
        let dir = private_temp()?;
        let mut git = Git::new(dir.path(), "git@alias.test:vault.git", "main", true).await?;
        let config = dir.path().join("ssh config");
        auth::write_private(
            &config,
            b"Host alias.test\n  HostName target.example.test\nMatch user git\n  Port 2222\n",
        )?;
        let file = quote(&config.to_str().context(FAILED)?.replace('\\', "/"));
        let base = format!("ssh -F {file}");
        #[cfg(windows)]
        let base = git.windows_ssh(base).await?;
        let ssh = ssh_command(&base, "bin with spaces/sitrepd", true)?;
        assert_eq!(git.ssh_endpoint(&ssh).await?, "target.example.test:2222");
        git.remote = "ssh://git@alias.test:2223/vault.git".into();
        assert_eq!(git.ssh_endpoint(&ssh).await?, "target.example.test:2223");
        git.remote = "ssh://other@alias.test/vault.git".into();
        assert_eq!(git.ssh_endpoint(&ssh).await?, "target.example.test:22");
        let wrapper = ssh_command("'bin with spaces/custom-wrapper'", "sitrepd", true)?;
        assert_eq!(git.ssh_endpoint(&wrapper).await?, "alias.test:22");
        git.remote = "ssh://-Eprobe@alias.test/vault.git".into();
        assert_eq!(
            git.ssh_endpoint(&ssh).await.unwrap_err().to_string(),
            URL_ERROR
        );
        assert!(!dir.path().join("probe@alias.test").try_exists()?);
        Ok(())
    }

    #[test]
    fn ssh_permit_rejects_ambiguous_or_unsafe_configuration() -> Result<()> {
        assert_eq!(
            configured_target(b"hostname ::1\r\nport 22\r\n")?,
            "[::1]:22"
        );
        for output in [
            "hostname example.test\n",
            "port 22\n",
            "hostname example.test\nport 22\nport 2222\n",
            "hostname a\nhostname b\nport 22\n",
            "hostname a b\nport 22\n",
            "hostname -oProxyCommand=other\nport 22\n",
            "hostname host;true\nport 22\n",
            "hostname a\nport 0\n",
            "hostname a\nport 65536\n",
            "hostname a\nport +22\n",
        ] {
            assert!(configured_target(output.as_bytes()).is_err());
        }
        assert!(ssh_word("$(command)").is_err());
        assert!(ssh_options("-F ~user/config").is_err());
        assert!(ssh_options("-F ~/$(command)").is_err());
        assert_eq!(ssh_options("-F '~/.ssh/config'")?, " -F '~/.ssh/config'");
        for value in [
            "IdentityFile=~/.ssh/id_ed25519",
            "UserKnownHostsFile=~/.ssh/known_hosts",
        ] {
            let option = format!(" -o {value}");
            assert_eq!(ssh_options(&option)?, option);
            assert!(ssh_command(&format!("ssh{option}"), "sitrepd", true)?.ends_with(&option));
        }
        assert!(ssh_word("'unterminated").is_err());
        assert_eq!(ssh_word(&quote("one's config"))?.0, "one's config");
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn native_ssh_proxy_preserves_windows_executable_boundaries() -> Result<()> {
        let ssh = ssh_command("ssh.exe", "C:/Program Files/sitrepd.exe", true)?;
        assert!(ssh.contains(
            r#"-o 'ProxyCommand="C:/Program Files/sitrepd.exe" sync --internal-tcp-meter %h %p'"#
        ));
        for unsafe_char in ['"', '$', '`', '!', '^', '&', '|', '<', '>', '%', '\n'] {
            let path = format!("C:/bin{unsafe_char}/sitrepd.exe");
            assert!(ssh_command("ssh.exe", &path, true).is_err());
        }
        Ok(())
    }

    #[test]
    fn no_proxy_selects_only_the_https_upstream() -> Result<()> {
        for (target, rules, direct) in [
            ("git.example.org", "*", true),
            ("git.example.org", "other.test, GIT.Example.org", true),
            ("git.example.org", ".example.org:443", true),
            ("git.example.org:8443", "*.example.org:8443", true),
            ("git.example.org:8443", "example.org:443", false),
            ("git.example.org", "ample.org", false),
            ("192.0.2.1", "192.0.2.1", true),
            ("192.0.2.1", "0.2.1", false),
            ("[::1]:8443", "[::1]:8443", true),
            ("[::1]", "::1", true),
            ("[::1]", "[::2]", false),
        ] {
            let url = url::Url::parse(&format!("https://{target}/vault"))?;
            let selected = environment_proxy(&url, |key| match key {
                "NO_PROXY" => Some(rules.into()),
                "HTTPS_PROXY" => Some("http://proxy.invalid".into()),
                _ => None,
            });
            assert_eq!(
                selected.as_deref(),
                (!direct).then_some("http://proxy.invalid"),
                "{target} {rules}"
            );
        }
        let mut cmd = Command::new("git");
        cmd.env("NO_PROXY", "*")
            .env("https_proxy", "http://proxy.invalid");
        clear_proxy_environment(&mut cmd);
        assert!(cmd.as_std().get_envs().all(|(_, value)| value.is_none()));
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn live_sample_survives_pack_rename_and_boundary_checks_current_size() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let pack = dir.path().join("temporary.pack");
        fs::write(&pack, b"pack")?;
        let entry = fs::read_dir(dir.path())?.next().unwrap()?;
        let renamed = dir.path().join("final.pack");
        fs::rename(pack, &renamed)?;
        assert_eq!(sample_file(&entry)?.unwrap().len(), 4);
        fs::write(renamed, b"larger")?;
        assert_eq!(disk(dir.path(), false, 4).unwrap_err().to_string(), BUDGET);
        Ok(())
    }

    #[test]
    fn reject_extra_urls_and_repository_execution_options() -> Result<()> {
        const BARE: &str = "core.bare\ntrue\0core.repositoryformatversion\n0\0";
        check_test_config(BARE.as_bytes())?;
        for option in [
            "remote.origin.pushurl",
            "remote.origin.url",
            "remote.origin.vcs",
            "core.sshcommand",
            "core.hookspath",
            "include.path",
            "filter.smudge",
            "alias.show",
            "core.bare",
        ] {
            assert!(check_test_config(format!("{BARE}{option}\ntrue\0").as_bytes()).is_err());
        }
        let dir = private_temp()?;
        let remote = "https://example.invalid/vault";
        let config = dir.path().join("config");
        auth::write_private(&config, &generated(remote))?;
        verify_config(dir.path(), remote)?;
        let mut changed = generated(remote);
        changed.extend(b"\tpushurl = https://example.invalid/other\n");
        auth::write_private(&config, &changed)?;
        assert!(verify_config(dir.path(), remote).is_err());
        Ok(())
    }

    #[test]
    fn budget_includes_every_object_and_all_connections() -> Result<()> {
        let oid = "f".repeat(40);
        let inventory = format!("{oid} blob 4194304\n{oid} tree 32\n{oid} commit 120\n");
        object_limits(inventory.as_bytes(), DIAGNOSTICS + 152, 3)?;
        assert!(object_limits(inventory.as_bytes(), DIAGNOSTICS + 151, 3).is_err());
        assert!(object_limits(inventory.as_bytes(), INBOUND, 2).is_err());
        for invalid in ["blob 4194305", "tag 5", "commit 8388608"] {
            assert!(
                object_limits(
                    format!("{inventory}{oid} {invalid}\n").as_bytes(),
                    INBOUND,
                    4
                )
                .is_err()
            );
        }
        let remaining = AtomicU64::new(WIRE);
        charge(&remaining, WIRE - 12)?;
        charge(&remaining, 12)?;
        assert!(charge(&remaining, 1).is_err());
        for entry in ["120000 blob", "160000 commit", "100755 blob", "040000 tree"] {
            assert!(parse_tree(format!("{entry} {oid} 7\tmanifest.json\0").as_bytes(), 2).is_err());
        }
        Ok(())
    }

    #[tokio::test]
    async fn many_index_records_travel_over_stdin() -> Result<()> {
        let dir = private_temp()?;
        let git = Git::new(dir.path(), "https://example.invalid/vault", "main", true).await?;
        git.init().await?;
        let oid = parse_oid(
            &git.plumbing(&["hash-object", "-w", "--stdin"], format::MANIFEST, 128)
                .await?,
        )?;
        let mut rows = Vec::new();
        add_index_entry(&mut rows, &oid, "manifest.json")?;
        for index in 1..=512 {
            add_index_entry(
                &mut rows,
                &oid,
                &format!(
                    "v1/tasks/00/{:064x}/{index:010}-{index:010}-0000000000000000.ndjson",
                    0
                ),
            )?;
        }
        assert!(rows.len() > 65536);
        git.plumbing(&["update-index", "-z", "--index-info"], &rows, DIAGNOSTICS)
            .await?;
        let tree = parse_oid(&git.simple(&["write-tree"]).await?)?;
        assert_eq!(git.tree(&tree, false).await?.len(), 513);
        // A readable tree is not a commit. Simulate a damaged loose ref
        // directly, since update-ref can reject the invalid branch itself.
        fs::write(dir.path().join(&git.reference), format!("{tree}\n"))?;
        assert_eq!(git.branch_commit().await.unwrap_err().to_string(), INVALID);
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn preserve_stricter_file_limits_on_exec() -> Result<()> {
        use nix::libc;
        const MARKER: &str = "--skip=git-file-limit";
        const SOFT: libc::rlim_t = 1024 * 1024;
        const HARD: libc::rlim_t = 2 * SOFT;
        fn limits() -> io::Result<libc::rlimit> {
            let mut limit = libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            // SAFETY: limit is a live, writable rlimit structure.
            if unsafe { libc::getrlimit(libc::RLIMIT_FSIZE, &mut limit) } != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(limit)
        }
        if env::args().any(|arg| arg == MARKER) {
            let limit = limits()?;
            ensure!(limit.rlim_cur <= SOFT && limit.rlim_max <= HARD);
            return Ok(());
        }
        let dir = private_temp()?;
        let mut cmd = Command::new(env::current_exe()?);
        cmd.current_dir(dir.path()).args([
            "--exact",
            "sync::git::tests::preserve_stricter_file_limits_on_exec",
            MARKER,
        ]);
        // SAFETY: this child-only hook uses the same async-signal-safe
        // operations as the production limits hook that will run after it.
        unsafe {
            cmd.pre_exec(|| {
                let mut limit = limits()?;
                limit.rlim_cur = limit.rlim_cur.min(SOFT);
                limit.rlim_max = limit.rlim_max.min(HARD);
                if libc::setrlimit(libc::RLIMIT_FSIZE, &limit) != 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let out = execute(
            dir.path(),
            &mut cmd,
            &[],
            DIAGNOSTICS,
            deadline(false),
            Transport::Local,
        )
        .await?;
        assert!(out.status.success());
        Ok(())
    }

    #[tokio::test]
    async fn signed_receipt_can_follow_git_exit_and_still_enforces_the_limit() -> Result<()> {
        #[cfg(unix)]
        use std::os::unix::process::ExitStatusExt;
        #[cfg(windows)]
        use std::os::windows::process::ExitStatusExt;
        for (success, bytes, failure, expected) in [
            (true, 1_u64, FETCH, None),
            (true, 0, FETCH, Some(FAILED)),
            (false, 0, FETCH, Some(FETCH)),
            (false, 0, PUSH, Some(PUSH)),
            (false, 2, FETCH, Some(BUDGET)),
        ] {
            let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
            let addr = listener.local_addr()?;
            let permit = Permit {
                key: auth::random(),
                port: addr.port(),
                target: addr.to_string(),
                action: TCP.into(),
                limit: 1,
            };
            let request = permit.mac("request");
            let authorized = permit.mac("authorized");
            let signature = permit.mac(&format!("received:{bytes}"));
            let left = AtomicU64::new(1);
            let transport = Transport::Helper {
                listener,
                permit,
                left: &left,
                failure,
            };
            let authenticated = tokio::sync::Notify::new();
            let exit = async {
                if bytes > 0 {
                    authenticated.notified().await;
                }
                Ok(Output {
                    status: std::process::ExitStatus::from_raw(if success { 0 } else { 1 }),
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                })
            };
            let send = async {
                let mut socket = TcpStream::connect(addr).await?;
                socket.write_all(request.as_bytes()).await?;
                let mut ack = [0; 64];
                socket.read_exact(&mut ack).await?;
                assert_eq!(ack.as_slice(), authorized.as_bytes());
                authenticated.notify_one();
                // A WAN round trip can delay the final FIN well past the
                // grace period for a wrapper that never started the helper.
                if bytes > 0 {
                    time::sleep(Duration::from_millis(400)).await;
                }
                socket.write_u64(bytes).await?;
                socket.write_all(signature.as_bytes()).await?;
                Ok::<_, anyhow::Error>(())
            };
            let (result, sent) = tokio::join!(transport.complete(exit), send);
            sent?;
            assert_eq!(result.err().map(|e| e.to_string()).as_deref(), expected);
            assert_eq!(left.load(Ordering::Acquire), if bytes == 1 { 0 } else { 1 });
        }
        Ok(())
    }

    #[tokio::test]
    async fn direct_children_and_pipe_holding_descendants_expire_together() -> Result<()> {
        const MARKER: &str = "--skip=git-process-probe";
        let depth = env::args().filter(|arg| arg == MARKER).count();
        let args = [
            "--exact",
            "sync::git::tests::direct_children_and_pipe_holding_descendants_expire_together",
            "--nocapture",
            MARKER,
        ];
        if depth == 2 {
            let socket = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
            fs::write("bound", socket.local_addr()?.to_string())?;
            std::thread::sleep(Duration::from_secs(30));
            drop(socket);
        } else if depth == 1 {
            std::process::Command::new(env::current_exe()?)
                .args(args)
                .arg(MARKER)
                .status()?;
        } else {
            let dir = private_temp()?;
            let mut cmd = Command::new(env::current_exe()?);
            cmd.current_dir(dir.path()).args(args);
            let err = execute(
                dir.path(),
                &mut cmd,
                &[],
                DIAGNOSTICS,
                Duration::from_secs(3),
                Transport::Local,
            )
            .await
            .unwrap_err();
            assert_eq!(err.to_string(), TIMEOUT);
            let addr = fs::read_to_string(dir.path().join("bound"))?;
            time::timeout(Duration::from_secs(3), async {
                while std::net::TcpListener::bind(&addr).is_err() {
                    time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn connect_retries_and_half_closes_preserve_security_failures() -> Result<()> {
        async fn connect(
            proxy: std::net::SocketAddr,
            server: &TcpListener,
        ) -> Result<(TcpStream, TcpStream)> {
            let mut client = TcpStream::connect(proxy).await?;
            client
                .write_all(format!("CONNECT {} HTTP/1.1\r\n\r\n", server.local_addr()?).as_bytes())
                .await?;
            let service = server.accept().await?.0;
            assert!(header(&mut client, None).await?.starts_with("HTTP/1.1 200"));
            Ok((client, service))
        }
        for expected in [BUDGET, URL_ERROR] {
            let server = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
            let proxy = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
            let addr = proxy.local_addr()?;
            let tunnel = Arc::new(Tunnel {
                target: server.local_addr()?.to_string(),
                proxy: None,
                left: Arc::new(AtomicU64::new(128)),
            });
            let traffic = async {
                // An incomplete CONNECT and a late TLS close on a previous
                // connection must not terminate the next authenticated retry.
                drop(TcpStream::connect(addr).await?);
                let (mut first, mut remote) = connect(addr, &server).await?;
                remote.write_all(b"401").await?;
                first.read_exact(&mut [0; 3]).await?;
                drop(first);
                let _ = remote.write_all(b"trailer").await;
                drop(remote);
                let (mut client, mut service) = connect(addr, &server).await?;
                client.write_all(b"request").await?;
                client.shutdown().await?;
                let mut request = Vec::new();
                service.read_to_end(&mut request).await?;
                assert_eq!(request, b"request");
                service.write_all(b"complete response").await?;
                service.shutdown().await?;
                let mut response = Vec::new();
                client.read_to_end(&mut response).await?;
                assert_eq!(response, b"complete response");
                if expected == BUDGET {
                    let (client, mut service) = connect(addr, &server).await?;
                    drop(client);
                    service.write_all(&[7; 256]).await?;
                } else {
                    let mut other = TcpStream::connect(addr).await?;
                    other
                        .write_all(format!("CONNECT {addr} HTTP/1.1\r\n\r\n").as_bytes())
                        .await?;
                }
                Ok::<_, anyhow::Error>(())
            };
            let (result, sent) = time::timeout(Duration::from_secs(10), async {
                tokio::join!(tunnel.serve(proxy), traffic)
            })
            .await?;
            sent?;
            assert_eq!(result.unwrap_err().to_string(), expected);
        }
        Ok(())
    }

    #[tokio::test]
    async fn connect_tunnel_counts_raw_bytes_before_forwarding() -> Result<()> {
        let server = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let proxy = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let target = server.local_addr()?.to_string();
        let tunnel = Tunnel {
            target: target.clone(),
            proxy: None,
            left: Arc::new(AtomicU64::new(12)),
        };
        let mut client = TcpStream::connect(proxy.local_addr()?).await?;
        let relay = async { tunnel.relay(&mut proxy.accept().await?.0).await };
        let traffic = async {
            client
                .write_all(format!("CONNECT {target} HTTP/1.1\r\n\r\n").as_bytes())
                .await?;
            let mut service = server.accept().await?.0;
            assert!(header(&mut client, None).await?.starts_with("HTTP/1.1 200"));
            service.write_all(&[1; 12]).await?;
            client.read_exact(&mut [0; 12]).await?;
            service.write_all(&[2]).await?;
            let mut b = [0; 1];
            assert_eq!(client.read(&mut b).await?, 0);
            Ok::<_, anyhow::Error>(())
        };
        let (result, client_result) = time::timeout(Duration::from_secs(10), async {
            tokio::join!(relay, traffic)
        })
        .await?;
        client_result?;
        assert_eq!(result.unwrap_err().to_string(), BUDGET);
        assert_eq!(tunnel.left.load(Ordering::Acquire), 0);
        Ok(())
    }
}
