use anyhow::{Result, ensure};
use std::{
    env,
    fs::{self, DirBuilder, OpenOptions},
    io::{ErrorKind, Write},
    path::{Component, Path, PathBuf},
};

pub const BUILD: &str = env!("SITREPD_BUILD");

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoint {
    pub port: u16,
    pub data_dir: PathBuf,
}

impl Endpoint {
    pub fn defaults() -> Self {
        let home = env::home_dir().expect("无法定位用户目录");
        Self {
            port: 4317,
            data_dir: home.join(".local").join("share").join("sitrepd"),
        }
    }
    pub fn resolve(port: Option<&str>, dir: Option<&str>, fallback: Option<&Self>) -> Result<Self> {
        let defaults = fallback.cloned().unwrap_or_else(Self::defaults);
        let env_port = env::var("SITREPD_PORT").ok();
        let parsed = port
            .or(env_port.as_deref())
            .map_or(f64::from(defaults.port), |v| {
                v.trim().parse().unwrap_or(0.0)
            });
        let env_dir = env::var_os("SITREPD_DATA_DIR").filter(|v| !v.is_empty());
        let path = dir
            .map(PathBuf::from)
            .or_else(|| env_dir.map(PathBuf::from))
            .unwrap_or(defaults.data_dir);
        ensure!(
            parsed.fract() == 0.0
                && (1.0..=65535.0).contains(&parsed)
                && !path.as_os_str().is_empty(),
            "请指定有效的 --port、--data-dir 和 --workspace。"
        );
        Ok(Self {
            port: parsed as u16,
            data_dir: absolute(&path)?,
        })
    }
}

// Resolve lexically, including paths that do not yet exist. Never turn a
// pointer into a different endpoint by following symlinks.
pub fn absolute(path: &Path) -> Result<PathBuf> {
    let mut result = PathBuf::new();
    for part in std::path::absolute(path)?.components() {
        match part {
            Component::CurDir => (),
            Component::ParentDir => {
                result.pop();
            }
            _ => result.push(part.as_os_str()),
        }
    }
    Ok(result)
}

pub fn same_dir(a: &Path, b: &Path) -> bool {
    let (Ok(a), Ok(b)) = (absolute(a), absolute(b)) else {
        return false;
    };
    if cfg!(windows) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

pub fn read_token(dir: &Path) -> Result<String> {
    let raw = fs::read_to_string(dir.join("write.token"))?;
    let token = raw.trim();
    ensure!(
        token.len() == 64
            && token
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "写入凭据格式无效"
    );
    Ok(token.to_owned())
}

pub fn init_data_dir(dir: &Path) -> Result<String> {
    let mut builder = DirBuilder::new();
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        builder.mode(0o700);
        options.mode(0o600);
    }
    builder.recursive(true).create(dir)?;
    match options
        .write(true)
        .create_new(true)
        .open(dir.join("write.token"))
    {
        Ok(mut f) => {
            let token = format!(
                "{:032x}{:032x}",
                rand::random::<u128>(),
                rand::random::<u128>()
            );
            f.write_all(token.as_bytes())?;
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e.into()),
    }
    read_token(dir)
}
