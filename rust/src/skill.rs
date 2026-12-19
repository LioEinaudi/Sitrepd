use crate::{
    adapter::{AdapterRegistry, Selection},
    config::absolute,
    workspace,
};
use anyhow::{Context, Result, ensure};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

const BUNDLE: &[u8] = include_bytes!("../../skills/agent-report/SKILL.md");

fn sync(root: &Path, host: &str) -> Result<()> {
    let mut dir = root.to_owned();
    // Validate every component of multi-level destinations.
    for name in &Path::new(host).join("skills/agent-report") {
        dir.push(name);
        match workspace::entry(&dir)
            .with_context(|| format!("Skill 目录必须是普通目录 {}", dir.display()))?
        {
            Some(info) => ensure!(info.is_dir(), "Skill 目录必须是普通目录 {}", dir.display()),
            None => fs::create_dir_all(&dir)?,
        }
    }
    let file = dir.join("SKILL.md");
    let status = if let Some(info) = workspace::entry(&file)? {
        ensure!(
            workspace::single_file(&file, &info)?,
            "Skill 目标必须是普通文件 {}",
            file.display()
        );
        if fs::read(&file)? == BUNDLE {
            println!("up-to-date {}", file.display());
            return Ok(());
        }
        "updated"
    } else {
        "installed"
    };
    workspace::replace(&file, BUNDLE, 0o666)?;
    println!("{status} {}", file.display());
    Ok(())
}

pub fn install(args: &[String]) -> Result<()> {
    let registry = AdapterRegistry::builtin();
    let options = registry.parse(Selection::Skill, args, &["project"], &[])?;
    ensure!(
        options.pos.is_empty(),
        "用法 sitrepd install-skill [宿主选项] [--all] [--project 目录]，详见 sitrepd --help"
    );
    let dir = if let Some(project) = options.get("project") {
        ensure!(!project.trim().is_empty(), "--project 目录不能为空。");
        PathBuf::from(project)
    } else {
        ["HOME", "USERPROFILE"]
            .into_iter()
            .filter_map(env::var_os)
            .find(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(env::home_dir)
            .context("未找到用户目录。")?
    };
    let root = absolute(&dir)?;
    for host in registry.skill_dirs(&options) {
        sync(&root, host)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_shares_only_the_project_destination() {
        let dirs = |args: &[&str]| {
            let args: Vec<_> = args.iter().map(|s| s.to_string()).collect();
            let registry = AdapterRegistry::builtin();
            registry.skill_dirs(
                &registry
                    .parse(Selection::Skill, &args, &["project"], &[])
                    .unwrap(),
            )
        };
        assert_eq!(dirs(&[]), [".claude", ".agents", ".gemini/config"]);
        assert_eq!(dirs(&["--all"]), dirs(&[]));
        assert_eq!(dirs(&["--generic"]), [".agents"]);
        assert_eq!(dirs(&["--generic", "--all"]), dirs(&[]));
        assert_eq!(
            dirs(&["--generic", "--codex", "--agy"]),
            [".agents", ".gemini/config"]
        );
        assert_eq!(dirs(&["--generic", "--agy", "--project", "."]), [".agents"]);
        assert_eq!(dirs(&["--agy"]), [".gemini/config"]);
        assert_eq!(dirs(&["--codex", "--agy"]), [".agents", ".gemini/config"]);
        assert_eq!(dirs(&["--project", ".", "--all"]), [".claude", ".agents"]);
        assert_eq!(dirs(&["--project", ".", "--agy"]), [".agents"]);
        assert_eq!(dirs(&["--project", ".", "--codex", "--agy"]), [".agents"]);
    }

    #[test]
    fn refuse_hardlink() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let other = temp.path().join("other");
        let dir = temp.path().join(".agents/skills/agent-report");
        fs::create_dir_all(&dir)?;
        fs::write(&other, b"original")?;
        fs::hard_link(&other, dir.join("SKILL.md"))?;
        assert!(sync(temp.path(), ".agents").is_err());
        assert_eq!(fs::read(other)?, b"original");
        Ok(())
    }
}
