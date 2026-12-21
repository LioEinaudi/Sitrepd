use anyhow::{Result, ensure};
use std::{
    env,
    path::{Component, Path, PathBuf},
};

pub const BUILD: &str = env!("SITREPD_BUILD");

// The semantic CLI accepts integral Number() values, including 4.317e3.
pub fn parse_port(raw: &str) -> Option<u16> {
    let s = raw.trim();
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if s.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            return u16::from_str_radix(&s[2..], radix).ok().filter(|p| *p > 0);
        }
    }
    let n = s.parse::<f64>().ok()?;
    (n.fract() == 0.0 && (1.0..=65535.0).contains(&n)).then_some(n as u16)
}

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
            .map_or(defaults.port, |v| parse_port(v).unwrap_or_default());
        let env_dir = env::var_os("SITREPD_DATA_DIR").filter(|v| !v.is_empty());
        let path = dir
            .map(PathBuf::from)
            .or_else(|| env_dir.map(PathBuf::from))
            .unwrap_or(defaults.data_dir);
        ensure!(
            parsed != 0 && !path.as_os_str().is_empty(),
            "请指定有效的 --port、--data-dir 和 --workspace。"
        );
        Ok(Self {
            port: parsed,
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
