//! Opt-in workspace preferences are independent of the current task.
use crate::{
    adapter::{AdapterRegistry, Selection},
    args::Args,
    client::Client,
    config::{Endpoint, absolute, parse_port, same_dir},
    hooks,
    security::config_guard::{Batch, State},
    security::privacy::{Level, Privacy, valid_project},
    tracking,
    workspace::{self, Pointer},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Serialize, Deserialize, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
pub struct Config {
    v: u8,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_dir: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub privacy: Option<Privacy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_trace: Option<crate::session::Trace>,
}

pub const FILE: &str = ".sitrepd/config.json";

impl Config {
    pub(crate) fn matches(&self, endpoint: &Endpoint) -> bool {
        self.port.is_none_or(|port| port == endpoint.port)
            && self
                .data_dir
                .as_deref()
                .is_none_or(|path| same_dir(path, &endpoint.data_dir))
    }

    fn validate(&self) -> Result<()> {
        ensure!(
            self.v == 1
                && self.port != Some(0)
                && self.project.as_deref().is_none_or(valid_project)
                && self.data_dir.as_deref().is_none_or(|d| d.is_absolute()
                    && !d.to_string_lossy().contains('\0')
                    && (!cfg!(windows) || d.to_string_lossy().as_bytes().get(1) == Some(&b':'))),
            "Invalid .sitrepd/config.json settings. Check the version, project and endpoint."
        );
        Ok(())
    }
}

pub fn read(root: &Path) -> Result<Option<Config>> {
    let config = read_settings(root)?;
    ensure!(
        config
            .as_ref()
            .is_none_or(|c| !c.enabled || c.privacy.is_none() || c.project.is_some()),
        "Project privacy needs a project. Run sitrepd enable --privacy <level>."
    );
    Ok(config)
}

/// An unnamed workspace may still point to a task created with an explicit project.
/// Never assign a project to an unnamed source or relax local privacy on a retry.
pub(crate) fn rollover_config(root: &Path) -> Result<Option<Config>, crate::protocol::AppError> {
    use crate::protocol::AppError;
    let config = read_settings_checked(root, true)
        .map_err(|_| AppError::new(400, "INVALID_CONFIG", "Check workspace settings."))?;
    if let Some(cfg) = &config {
        if !cfg.enabled {
            return Err(AppError::new(
                409,
                "DISABLED",
                "Workspace tracking is disabled.",
            ));
        }
        if cfg.privacy.is_some() && cfg.project.is_none() {
            return Err(AppError::new(
                400,
                "INVALID_CONFIG",
                "Project privacy requires a project.",
            ));
        }
    }
    Ok(config)
}

// The editor can repair an incomplete preference or disable tracking.
// Operational callers always use read() and require a usable policy key.
fn read_settings(root: &Path) -> Result<Option<Config>> {
    read_settings_checked(root, false)
}

/// Export cannot interpret an explicit null or a positional array as an
/// omitted restriction. Validate the original bytes from the same read.
pub(crate) fn export_privacy(root: &Path) -> Result<Option<Privacy>> {
    let Some(config) = read_settings_checked(root, true)? else {
        return Ok(None);
    };
    ensure!(!config.enabled || config.privacy.is_none() || config.project.is_some());
    Ok(config.privacy)
}

fn read_settings_checked(root: &Path, strict: bool) -> Result<Option<Config>> {
    let Some(directory) = workspace::entry(&root.join(".sitrepd"))? else {
        return Ok(None);
    };
    ensure!(directory.is_dir(), "Unsafe .sitrepd directory");
    let path = root.join(FILE);
    let Some(info) = workspace::entry(&path)? else {
        return Ok(None);
    };
    ensure!(
        workspace::single_file(&path, &info)? && info.len() <= 65536,
        "Unsafe .sitrepd/config.json"
    );
    let bytes = fs::read(path)?;
    let config: Config = serde_json::from_slice(&bytes).ok().context(
        "Invalid .sitrepd/config.json. Check the configuration before running sitrepd enable.",
    )?;
    config.validate()?;
    if strict {
        let json: serde_json::Value = serde_json::from_slice(&bytes)?;
        ensure!(
            json.is_object()
                && json.get("privacy") == serde_json::to_value(&config)?.get("privacy")
        );
    }
    Ok(Some(config))
}

// Explicit project settings win over ambient defaults. An unspecified setting
// still follows the existing environment -> pointer -> built-in resolution.
pub fn endpoint(
    options: &Args,
    config: Option<&Config>,
    pointer: Option<&Pointer>,
) -> Result<Endpoint> {
    let port = config.and_then(|c| c.port).map(|p| p.to_string());
    let dir = config
        .and_then(|c| c.data_dir.as_ref())
        .and_then(|p| p.to_str());
    Endpoint::resolve(
        options.get("port").or(port.as_deref()),
        options.get("data-dir").or(dir),
        pointer.map(Pointer::endpoint).as_ref(),
    )
}

struct Change {
    config: Config,
    changed: bool,
    remove: bool,
}

fn plan(root: &Path, opts: &Args, enable: bool) -> Result<Change> {
    let port = opts
        .get("port")
        .map(|s| parse_port(s).context("Invalid --port"))
        .transpose()?;
    ensure!(opts.get("data-dir") != Some(""), "Empty --data-dir");
    let dir = opts
        .get("data-dir")
        .map(|s| absolute(Path::new(s)))
        .transpose()?;
    let old = read_settings(root)?;
    let mut config = old.clone().unwrap_or(Config {
        v: 1,
        enabled: false,
        project: None,
        port: None,
        data_dir: None,
        privacy: None,
        session_trace: None,
    });
    config.enabled = enable;
    if !enable && config.session_trace.is_some() {
        config.session_trace = Some(Default::default());
    } else if enable {
        crate::session::configure(opts, &mut config.session_trace)?;
    }
    let pointer_path = root.join(".sitrepd/current.json");
    let mut remove = false;
    if enable {
        if let Some(project) = opts.get("project") {
            config.project = Some(project.to_owned());
        }
        if let Some(level) = opts.get("privacy") {
            config.privacy.get_or_insert_default().policy = Level::parse(level)?;
        }
        if config.privacy.is_some() {
            // Scope the policy to this workspace even if no logical name
            // was supplied. Do not disclose the local folder name in reports.
            config.project.get_or_insert_with(|| {
                let hash = format!("{:x}", Sha256::digest(root.as_os_str().as_encoded_bytes()));
                format!("workspace-{}", &hash[..16])
            });
        }
        config.port = port.or(config.port);
        if let Some(path) = &dir {
            ensure!(
                !path.try_exists()? || path.is_dir(),
                "--data-dir must be a directory"
            );
        }
        config.data_dir = dir.or(config.data_dir);
        config.validate()?;
    } else {
        let pointer = match workspace::pointer(root) {
            Ok(pointer) => pointer,
            // Unconditional opt-out must also work with a damaged pointer.
            // Never bypass privacy checks or guess the endpoint for a guard.
            Err(error) if port.is_none() && dir.is_none() => {
                workspace::check_private(root)?;
                let Some(info) = workspace::entry(&pointer_path)? else {
                    return Err(error);
                };
                ensure!(
                    workspace::single_file(&pointer_path, &info)?,
                    "Unsafe binding file"
                );
                remove = true;
                None
            }
            Err(error) => return Err(error),
        };
        if let Some(binding) = &pointer {
            remove = true;
            ensure!(
                port.is_none_or(|p| p == binding.port)
                    && dir
                        .as_deref()
                        .is_none_or(|d| same_dir(d, &binding.data_dir)),
                "Endpoint mismatch. Check sitrepd doctor before disabling."
            );
        } else if port.is_some() || dir.is_some() {
            let expected = endpoint(&Args::default(), old.as_ref(), None)?;
            ensure!(
                port.is_none_or(|p| p == expected.port)
                    && dir
                        .as_deref()
                        .is_none_or(|d| same_dir(d, &expected.data_dir)),
                "Endpoint mismatch."
            );
        }
    }
    Ok(Change {
        changed: old.as_ref() != Some(&config),
        config,
        remove,
    })
}

pub async fn configure(enable: bool, args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    crate::commands::decode_options(&mut args)?;
    let args = &args;
    let registry = AdapterRegistry::builtin();
    let opts = if enable {
        registry.parse(
            Selection::Project,
            args,
            &["workspace", "project", "port", "data-dir", "privacy"],
            &[
                "hooks",
                "dry-run",
                "force",
                "session-trace",
                "no-session-trace",
                "allow-session-query",
                "no-allow-session-query",
            ],
        )?
    } else {
        Args::parse(
            args,
            &["workspace", "port", "data-dir"],
            &["remove-hooks", "dry-run", "force"],
        )?
    };
    ensure!(opts.pos.is_empty(), "Unexpected positional argument.");
    let hosts = registry.select(Selection::Project, &opts);
    let instructions = registry.instructions(&hosts);
    let root = workspace::tracking_root(opts.get("workspace"))?;
    let dry = opts.has("dry-run");
    let file = root.join(FILE);
    // Validate before touching Git or creating the persistent guard. Never
    // apply the optimistic snapshot after waiting for a concurrent writer.
    if !dry {
        plan(&root, &opts, enable)?;
        if enable {
            tracking::validate_instructions(&root, &instructions)?;
        }
    }
    let mut batch = Batch::open(&root, false, dry, opts.has("force"))?;
    let original = State::read(&root, FILE)?;
    let pointer = if enable {
        None
    } else {
        Some(State::read(&root, ".sitrepd/current.json")?)
    };
    let Change {
        config,
        changed,
        remove,
    } = plan(&root, &opts, enable)?;
    let pointer_path = root.join(".sitrepd/current.json");
    let mut bytes = serde_json::to_vec_pretty(&config)?;
    bytes.push(b'\n');
    if dry {
        workspace::prepare(&root, true)?;
        println!(
            "[dry-run] {} {}\n{}",
            if !changed { "unchanged" } else { "write" },
            file.display(),
            String::from_utf8_lossy(&bytes)
        );
        if remove {
            println!("[dry-run] remove {}", pointer_path.display());
        }
    }
    if enable {
        tracking::plan(&mut batch, &instructions, false)?;
    }
    if changed {
        batch.change(original, Some(bytes));
    }
    if remove {
        batch.change(pointer.context("Missing pointer state")?, None);
    }
    if opts.has("hooks") || opts.has("remove-hooks") {
        hooks::plan(&mut batch, &hosts, enable, false)?;
    }
    batch.commit(if enable { "enable" } else { "disable" })?;
    if !dry {
        println!(
            "Project tracking {} · {}",
            if enable { "enabled" } else { "disabled" },
            file.display()
        );
        if enable {
            if config.privacy.is_some() {
                sync_privacy(&root, &opts, &config, true).await?;
            }
            println!(
                "请在新会话中加载项目指令。运行 sitrepd doctor{} 核对追踪设置。",
                crate::resume::workspace_option(&root)
            );
        }
    }
    Ok(())
}

pub async fn privacy(args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    crate::commands::decode_options(&mut args)?;
    if args.first().is_some_and(|s| s == "recall") {
        return recall_grant(&args[1..]).await;
    }
    let opts = Args::parse(&args, &["workspace", "port", "data-dir"], &[])?;
    ensure!(opts.pos == ["apply"], "Expected sitrepd privacy apply");
    let root = workspace::tracking_root(opts.get("workspace"))?;
    workspace::check_private(&root)?;
    let config = read(&root)?.context("Run sitrepd enable --privacy <level> first.")?;
    sync_privacy(&root, &opts, &config, false).await
}

async fn recall_grant(args: &[String]) -> Result<()> {
    let opts = Args::parse_repeatable(
        args,
        &["project", "port", "data-dir"],
        &["file-signals"],
        &[],
    )?;
    let signals = opts.has("file-signals");
    let project = opts.get("project");
    ensure!(
        project.is_none_or(crate::security::privacy::valid_source),
        "Invalid --project"
    );
    let body = match (opts.pos.as_slice(), project, signals) {
        ([op], Some(name), _) if op == "grant" => {
            json!({"op":"grant","project":name,"file_signals":signals})
        }
        ([op], Some(name), false) if op == "revoke" => json!({"op":"revoke","project":name}),
        ([op], None, false) if op == "revoke-all" => json!({"op":"revoke_all"}),
        _ => anyhow::bail!(
            "Expected grant --project NAME [--file-signals], revoke --project NAME or revoke-all"
        ),
    };
    let endpoint = Endpoint::resolve(opts.get("port"), opts.get("data-dir"), None)?;
    let result = Client::new(endpoint, false)
        .admin("/api/privacy/recall", &body)
        .await?;
    ensure!(
        result["ok"] == true
            && result["configured"].is_boolean()
            && result.as_object().is_some_and(|m| m.len() == 2),
        "Invalid grant response"
    );
    println!(
        "Recall settings saved. Sources configured: {}",
        result["configured"]
    );
    Ok(())
}

async fn sync_privacy(
    root: &Path,
    opts: &Args,
    config: &Config,
    allow_offline: bool,
) -> Result<()> {
    let (project, privacy) = config
        .project
        .as_ref()
        .zip(config.privacy.as_ref())
        .context("Configure project and privacy in .sitrepd/config.json first.")?;
    let ep = endpoint(opts, Some(config), workspace::pointer(root)?.as_ref())?;
    let body = json!({"project": project, "privacy": privacy});
    match Client::new(ep, false)
        .admin("/api/privacy/policy", &body)
        .await
    {
        Ok(_) => println!("Project privacy policy applied."),
        Err(e)
            if allow_offline
                && matches!(e.code.as_str(), "SERVICE_OFFLINE" | "SERVICE_UNAVAILABLE") =>
        {
            eprintln!(
                "Privacy saved locally only. Run sitrepd privacy apply when the service is available."
            );
        }
        Err(e) => return Err(e.into()),
    }
    Ok(())
}
