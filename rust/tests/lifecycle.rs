//! Exercise the installed CLI shape, with no user's workspace, home or service.
use std::{
    env, fs,
    io::{BufRead, BufReader},
    net::TcpListener,
    process::{Child, Command, Stdio},
    sync::Barrier,
    thread,
    time::Duration,
};

use reqwest::Client;
use serde_json::{Value, json};
use tempfile::TempDir;

fn port() -> u16 {
    let port = TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    assert_ne!(port, 4317);
    port
}

struct Fixture {
    dir: TempDir,
    port: u16,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        }
        Self { dir, port: port() }
    }

    fn command(&self, action: &str) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_sitrepd"));
        let dir = self.dir.path();
        cmd.current_dir(dir).env_clear();
        for key in ["PATH", "SystemRoot", "WINDIR"] {
            if let Some(value) = env::var_os(key) {
                cmd.env(key, value);
            }
        }
        for key in ["HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP"] {
            cmd.env(key, dir);
        }
        cmd.env("SSH_TTY", "isolated")
            .args([action, "--port", &self.port.to_string(), "--data-dir"])
            .arg(dir);
        cmd
    }

    fn run(&self, action: &str, flags: &[&str]) -> String {
        let out = self.command(action).args(flags).output().unwrap();
        assert!(
            out.status.success(),
            "{action}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}/api/{path}", self.port)
    }

    async fn get(&self, client: &Client, path: &str) -> Value {
        client
            .get(self.url(path))
            .bearer_auth(
                fs::read_to_string(self.dir.path().join("read.token"))
                    .unwrap()
                    .trim(),
            )
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // Never kill a PID from metadata. Let the CLI verify ownership itself.
        if self.dir.path().join("daemon.json").exists() {
            let _ = self.command("down").output();
        }
    }
}

fn http() -> Client {
    Client::builder()
        .no_proxy()
        // Health probes after restart must use a fresh connection, not an
        // idle pooled connection to the previous instance.
        .pool_max_idle_per_host(0)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(4))
        .build()
        .unwrap()
}

#[tokio::test]
async fn restart_preserves_history_and_rejects_mismatched_owner_or_service() {
    let f = Fixture::new();
    let http = http();
    let dir = f.dir.path();
    assert!(f.run("status", &[]).starts_with("Sitrepd 离线"));
    let output = f.run("restart", &["--open", "--stale-seconds", "77"]);
    assert!(output.starts_with("Sitrepd 在线"));
    assert!(output.contains("ssh -N -L "));
    let health = f.get(&http, "health/full").await;
    let owner_path = dir.join("daemon.json");
    let original = fs::read(&owner_path).unwrap();
    let mut owner: Value = serde_json::from_slice(&original).unwrap();
    assert_eq!(owner["pid"], health["pid"]);
    assert_eq!(owner["started_at"], health["started_at"]);
    assert_eq!(owner["port"], f.port);
    assert_eq!(owner["data_dir"], json!(dir));
    assert_eq!(f.get(&http, "tasks").await["stale_seconds"], 77);
    assert!(f.run("up", &[]).contains(health["build"].as_str().unwrap()));
    let token = fs::read_to_string(dir.join("report.token")).unwrap();
    let event = json!({"v":1,"task_id":"before","event_id":"first","actor":"test",
        "type":"start","text":"before restart","next":"verify","base_version":0});
    let receipt: Value = http
        .post(f.url("events"))
        .bearer_auth(token.trim())
        .json(&event)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(receipt["seq"], 1);
    let wrong_instance = http
        .post(f.url("shutdown"))
        .bearer_auth(fs::read_to_string(dir.join("admin.token")).unwrap().trim())
        .header("x-sitrepd-instance", "replaced")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_instance.status(), 409);
    assert_eq!(
        wrong_instance.json::<Value>().await.unwrap()["error"]["code"],
        "INSTANCE_CHANGED"
    );

    for field in ["pid", "started_at"] {
        owner[field] = if field == "pid" {
            json!(1)
        } else {
            json!("1970-01-01T00:00:00.000Z")
        };
        fs::write(&owner_path, owner.to_string()).unwrap();
        let stopped = f.command("down").output();
        let restarted = f.command("restart").output();
        fs::write(&owner_path, &original).unwrap();
        owner[field] = health[field].clone();
        for out in [stopped.unwrap(), restarted.unwrap()] {
            assert!(!out.status.success());
            assert!(String::from_utf8_lossy(&out.stderr).contains("拒绝停止"));
        }
    }
    let other = Fixture {
        dir: tempfile::tempdir().unwrap(),
        port: f.port,
    };
    assert!(!other.command("up").output().unwrap().status.success());
    assert!(!other.dir.path().join("report.token").exists());
    assert_eq!(f.get(&http, "health/full").await, health);
    let confirmed = health["instance"].as_str().unwrap();
    f.run(
        "restart",
        &["--stale-seconds", "9", "--expect-instance", confirmed],
    );
    let replacement = f.get(&http, "health/full").await;
    assert_ne!(replacement["instance"], confirmed);
    // A concurrent restart after TUI confirmation must invalidate the child action.
    for action in ["down", "restart"] {
        for pin in [confirmed, "invalid"] {
            let out = f
                .command(action)
                .args(["--expect-instance", pin])
                .output()
                .unwrap();
            assert!(!out.status.success());
            assert_eq!(f.get(&http, "health/full").await, replacement);
        }
    }
    assert_eq!(f.get(&http, "tasks").await["stale_seconds"], 9);
    assert_eq!(f.get(&http, "tasks/before").await["version"], 1);
    assert!(fs::read_to_string(dir.join("report.token")).unwrap() == token);
    f.run(
        "down",
        &[
            "--expect-instance",
            replacement["instance"].as_str().unwrap(),
        ],
    );
    assert!(!owner_path.exists());
    assert!(!dir.join("sitrepd.sqlite-wal").exists());
    assert!(!dir.join("sitrepd.sqlite-shm").exists());
}

#[test]
fn competing_launchers_return_the_same_owner_without_late_revival() {
    let f = Fixture::new();
    // Prepare the directory ACL, then simulate a slow launcher. Even after
    // successful startup the daemon child must not retain the parent's lock.
    f.run("up", &["--no-open"]);
    f.run("down", &[]);
    let guard = fs::File::options()
        .read(true)
        .write(true)
        .open(f.dir.path().join("startup.guard"))
        .unwrap();
    guard.try_lock().unwrap();
    let barrier = Barrier::new(3);
    thread::scope(|scope| {
        let jobs = (0..3)
            .map(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    f.run("up", &[])
                })
            })
            .collect::<Vec<_>>();
        thread::sleep(Duration::from_millis(200));
        assert!(!f.dir.path().join("daemon.json").exists());
        guard.unlock().unwrap();
        let outputs = jobs
            .into_iter()
            .map(|j| j.join().unwrap())
            .collect::<Vec<_>>();
        assert!(
            outputs
                .iter()
                .all(|o| o == &outputs[0] && o.contains("PID"))
        );
    });
    guard.try_lock().unwrap();
    assert!(f.run("down", &[]).starts_with("Sitrepd 已离线"));
    assert!(f.run("status", &[]).starts_with("Sitrepd 离线"));
    assert!(!f.dir.path().join("daemon.json").exists());
}

struct Foreground(Child);
impl Drop for Foreground {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn foreground_service_is_never_stopped_or_shared_with_a_second_port() {
    let f = Fixture::new();
    let http = http();
    let mut process = Foreground(f.command("serve").stdout(Stdio::piped()).spawn().unwrap());
    let mut output = BufReader::new(process.0.stdout.take().unwrap()).lines();
    assert!(output.next().unwrap().unwrap().contains("127.0.0.1"));
    let before = f.get(&http, "health/full").await;
    for action in ["down", "restart"] {
        assert!(!f.command(action).output().unwrap().status.success());
    }
    // Different port, same temporary database: the exclusive SQLite lock wins.
    let result = f
        .command("up")
        .args(["--port", &port().to_string()])
        .output()
        .unwrap();
    assert!(!result.status.success());
    assert!(!f.dir.path().join("daemon.json").exists());
    assert_eq!(f.get(&http, "health/full").await, before);
}
