//! Exercise the interactive client's authenticated operations against a real
//! daemon without installing signal handlers in the parent test process.
use crate::{
    client::Client,
    config::Endpoint,
    daemon::{self, ServiceState},
    export::{
        self, ExportFormat, OutputOptions,
        selection::{ContextMode, SelectionRequest, Selector},
    },
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{env, fs, net::TcpListener, path::Path, process::Stdio, time::Duration};
use tokio::{process::Command, time};

async fn pairing(ep: &Endpoint, client: &Client) -> Result<()> {
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(4))
        .build()?;
    let origin = format!("http://127.0.0.1:{}", ep.port);
    let challenge = || async {
        let response: Value = http
            .post(format!("{origin}/api/web-auth/start"))
            .header("origin", &origin)
            .header("sec-fetch-site", "same-origin")
            .header("x-sitrepd-web-auth", "1")
            .json(&json!({}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok::<_, anyhow::Error>(
            response["code"]
                .as_str()
                .context("missing code")?
                .to_owned(),
        )
    };
    let prior = challenge().await?;
    assert!(daemon::pending_codes(client).await? == [prior.clone()]);
    let chosen = challenge().await?;
    let stale = Client::new(ep.clone(), false).for_instance(&uuid::Uuid::new_v4().to_string());
    assert!(daemon::pending_codes(&stale).await.is_err());
    assert!(daemon::approve_code(&stale, &chosen).await.is_err());
    assert_eq!(daemon::pending_codes(client).await?.len(), 2);
    daemon::approve_code(client, &chosen.replace('-', "").to_ascii_lowercase()).await?;
    assert!(daemon::approve_code(client, &chosen).await.is_err());
    assert!(daemon::pending_codes(client).await? == [prior]);
    Ok(())
}

async fn publish(root: &Path, client: &Client) -> Result<()> {
    for line in include_str!("../../../demo/method.ndjson").lines().take(4) {
        client.report(&serde_json::from_str(line)?).await?;
    }
    let ep = &client.endpoint;
    let snapshot = export::load_task(export::TaskTarget {
        task: Some("method-latency".into()),
        port: Some(ep.port.to_string()),
        data_dir: Some(ep.data_dir.to_str().unwrap().into()),
        workspace: Some(root.to_str().unwrap().into()),
    })
    .await?;
    let plan = snapshot.select(&SelectionRequest {
        selectors: vec![Selector::Seq(4), Selector::Seq(3)],
        context: ContextMode::SelectedOnly,
    })?;
    for (format, file) in [
        (ExportFormat::Json, "result.json"),
        (ExportFormat::Md, "result.md"),
    ] {
        let prepared = snapshot.prepare_export(&plan, format)?;
        let path = root.join(file);
        let out = OutputOptions {
            path: path.clone(),
            force: false,
        };
        let preview = prepared.preview_for(Some(&out))?;
        assert_eq!(preview.selected, [3, 4]);
        assert!(!path.exists());
        let artifact = prepared.write(out).await?;
        let content = fs::read_to_string(path)?;
        assert_eq!(content.len(), artifact.bytes);
        assert_eq!(artifact.bytes, preview.estimate.bytes);
        assert!(content.contains("Index items") && content.contains("736 ms"));
        assert!(!content.contains("800 ms"));
    }
    Ok(())
}

#[tokio::test]
async fn authenticated_actions() -> Result<()> {
    const PORT: &str = "SITREPD_TEST_PIN_PORT";
    if let Ok(raw) = env::var(PORT) {
        let port: u16 = raw.parse()?;
        let root = env::temp_dir();
        ensure!(port != 0 && port != 4317);
        ensure!(root.canonicalize()? == env::current_dir()?.canonicalize()?);
        ensure!(
            root.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("sitrepd-pin-")
        );
        ensure!(!root.join("data").exists());
        return crate::server::serve(&[
            "--daemon".into(),
            "--port".into(),
            raw,
            "--data-dir".into(),
            root.join("data").to_str().unwrap().into(),
        ])
        .await;
    }

    let dir = tempfile::Builder::new().prefix("sitrepd-pin-").tempdir()?;
    let root = dir.path();
    #[cfg(unix)]
    let root = root.canonicalize()?;
    #[cfg(unix)]
    let root = root.as_path();
    let port = TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
    assert_ne!(port, 4317);
    let ep = Endpoint {
        port,
        data_dir: root.join("data"),
    };
    let mut command = Command::new(env::current_exe()?);
    command.current_dir(root).env_clear();
    for key in ["PATH", "SystemRoot", "WINDIR"] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    for key in ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"] {
        command.env(key, root);
    }
    let mut child = command
        .env(PORT, port.to_string())
        .args(["--exact", "pinned_admin::authenticated_actions"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    time::timeout(Duration::from_secs(10), async {
        while !ep.data_dir.join("daemon.json").exists() {
            ensure!(
                child.try_wait()?.is_none(),
                "fixture exited before registration"
            );
            time::sleep(Duration::from_millis(20)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    let ServiceState::Online {
        instance,
        read_auth: true,
    } = daemon::probe_service(&ep).await
    else {
        bail!("fixture identity not verified");
    };
    let client = Client::new(ep.clone(), false).for_instance(&instance);
    pairing(&ep, &client).await?;
    publish(root, &client).await?;
    daemon::run(
        "down",
        &[
            "--port".into(),
            port.to_string(),
            "--data-dir".into(),
            ep.data_dir.to_str().unwrap().into(),
        ],
    )
    .await?;
    assert!(
        time::timeout(Duration::from_secs(5), child.wait())
            .await??
            .success()
    );
    Ok(())
}
