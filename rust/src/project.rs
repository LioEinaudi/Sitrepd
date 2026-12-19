//! Opt-in workspace preferences are independent of the current task.
use crate::{
    adapter::{AdapterRegistry, Selection},
    args::Args,
    config::{Endpoint, absolute, parse_port, same_dir},
    hooks,
    protocol::valid_text,
    tracking,
    workspace::{self, Pointer},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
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
                && self.project.as_deref().is_none_or(|s| valid_text(s, 64))
                && self.data_dir.as_deref().is_none_or(|d| d.is_absolute()
                    && !d.to_string_lossy().contains('\0')
                    && (!cfg!(windows) || d.to_string_lossy().as_bytes().get(1) == Some(&b':'))),
            "Invalid .sitrepd/config.json settings. Check the version, project and endpoint."
        );
        Ok(())
    }
}

pub fn read(root: &Path) -> Result<Option<Config>> {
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
    let config: Config = serde_json::from_slice(&fs::read(path)?).ok().context(
        "Invalid .sitrepd/config.json. Check the configuration before running sitrepd enable.",
    )?;
    config.validate()?;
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
    let old = read(root)?;
    let mut config = old.clone().unwrap_or(Config {
        v: 1,
        enabled: false,
        project: None,
        port: None,
        data_dir: None,
    });
    config.enabled = enable;
    let pointer_path = root.join(".sitrepd/current.json");
    let mut remove = false;
    if enable {
        if let Some(project) = opts.get("project") {
            config.project = Some(project.to_owned());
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

pub fn configure(enable: bool, args: &[String]) -> Result<()> {
    let mut args = args.to_vec();
    crate::commands::decode_options(&mut args)?;
    let args = &args;
    let registry = AdapterRegistry::builtin();
    let opts = if enable {
        registry.parse(
            Selection::Project,
            args,
            &["workspace", "project", "port", "data-dir"],
            &["hooks", "dry-run"],
        )?
    } else {
        Args::parse(
            args,
            &["workspace", "port", "data-dir"],
            &["remove-hooks", "dry-run"],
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
    let mut change = plan(&root, &opts, enable)?;
    let _lock = if dry {
        None
    } else {
        if enable {
            tracking::validate_instructions(&root, &instructions)?;
        }
        workspace::prepare(&root, false)?;
        let guard = workspace::lock(&root, 1200)?;
        change = plan(&root, &opts, enable)?;
        Some(guard)
    };
    let Change {
        config,
        changed,
        remove,
    } = change;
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
        tracking::instructions(&root, &instructions, dry, true)?;
    }
    // Disable reminders before unbinding, even if optional hook cleanup fails.
    if !dry {
        if changed {
            workspace::replace(&file, &bytes, 0o600)?;
        }
        if remove {
            fs::remove_file(pointer_path)?;
        }
    }
    if opts.has("hooks") || opts.has("remove-hooks") {
        hooks::configure(&root, &hosts, enable, dry);
    }
    if !dry {
        println!(
            "Project tracking {} · {}",
            if enable { "enabled" } else { "disabled" },
            file.display()
        );
        if enable {
            println!(
                "请在新会话中加载项目指令。运行 sitrepd doctor{} 核对追踪设置。",
                crate::resume::workspace_option(&root)
            );
        }
    }
    Ok(())
}
