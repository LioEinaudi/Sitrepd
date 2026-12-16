use crate::{args::Args, config::absolute, workspace};
use anyhow::{Context, Result, ensure};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

const BUNDLE: &[u8] = include_bytes!("../../skills/agent-report/SKILL.md");

fn sync(root: &Path, host: &str) -> Result<()> {
    let mut dir = root.to_owned();
    for name in [host, "skills", "agent-report"] {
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
    let options = Args::parse(args, &["project"], &["all", "codex", "claude"])?;
    ensure!(
        options.pos.is_empty(),
        "用法 sitrepd-rust install-skill [--claude] [--codex] [--all] [--project 目录]"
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
    let all = options.has("all") || (!options.has("claude") && !options.has("codex"));
    if all || options.has("claude") {
        sync(&root, ".claude")?;
    }
    if all || options.has("codex") {
        sync(&root, ".agents")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
