use crate::{
    adapter::{AdapterRegistry, Selection},
    config::absolute,
    security::config_guard::{Batch, SHIPPED_SKILLS, State, hash},
};
use anyhow::{Context, Result, ensure};
#[cfg(test)]
use std::fs;
use std::{
    env,
    path::{Path, PathBuf},
};

const BUNDLE: &[u8] = include_bytes!("../../skills/agent-report/SKILL.md");

pub fn file(host: &str) -> String {
    format!("{host}/skills/agent-report/SKILL.md")
}

pub fn home() -> Result<PathBuf> {
    absolute(
        &["HOME", "USERPROFILE"]
            .into_iter()
            .filter_map(env::var_os)
            .find(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(env::home_dir)
            .context("未找到用户目录。")?,
    )
}

pub fn conflict(batch: &Batch, state: &State) -> bool {
    let Some(bytes) = &state.bytes else {
        return false;
    };
    if bytes == BUNDLE || batch.owns(&state.path, &hash(bytes)) {
        return false;
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return true;
    };
    let normalized = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .replace("\r\n", "\n");
    normalized != std::str::from_utf8(BUNDLE).unwrap().replace("\r\n", "\n")
        && !SHIPPED_SKILLS.contains(&hash(normalized.as_bytes()).as_str())
}

pub fn plan(batch: &mut Batch, hosts: &[&str], remove: bool) -> Result<Vec<PathBuf>> {
    let mut dirs = Vec::new();
    for host in hosts {
        let name = file(host);
        let path = batch
            .root
            .join(name.replace('/', std::path::MAIN_SEPARATOR_STR));
        let state = State::read(&batch.root, &name)?;
        let conflict = conflict(batch, &state) && !batch.force;
        let action = if remove { "remove" } else { "replace" };
        ensure!(
            !conflict || batch.dry,
            "conflict: inspect {name} or rerun with --force to back up and {action} it"
        );
        let status = if conflict {
            "conflict"
        } else if remove {
            batch.record(&name, None);
            if state.bytes.is_none() {
                continue;
            }
            dirs.push(path.parent().unwrap().to_owned());
            batch.change(state, None);
            "remove"
        } else {
            let mut contents = Vec::new();
            if state
                .bytes
                .as_deref()
                .is_some_and(|old| old.starts_with("\u{feff}".as_bytes()))
            {
                contents.extend_from_slice("\u{feff}".as_bytes());
            }
            contents.extend_from_slice(BUNDLE);
            let status = match state.bytes.as_deref() {
                Some(b) if b == contents => "up-to-date",
                Some(_) => "updated",
                None => "installed",
            };
            batch.record(&name, Some(&contents));
            batch.change(state, Some(contents));
            status
        };
        batch.report(format!("{status} {}", path.display()));
    }
    Ok(dirs)
}

pub fn install(args: &[String]) -> Result<()> {
    let registry = AdapterRegistry::builtin();
    let options = registry.parse(Selection::Skill, args, &["project"], &["dry-run", "force"])?;
    ensure!(
        options.pos.is_empty(),
        "用法 sitrepd install-skill [宿主选项] [--all] [--project 目录] [--dry-run] [--force]"
    );
    let project = options.get("project");
    let root = if let Some(p) = project {
        ensure!(!p.trim().is_empty(), "--project 目录不能为空。");
        let selected = absolute(Path::new(p))?;
        crate::security::config_guard::directories(&selected)?;
        let dir = crate::workspace::root(Some(p))?;
        ensure!(
            crate::config::same_dir(&dir, &selected) || !crate::config::same_dir(&dir, &home()?),
            "Project resolves to the home directory. Select a separate workspace or omit --project for global Skills."
        );
        dir
    } else {
        home()?
    };
    let mut batch = Batch::open(
        &root,
        project.is_none(),
        options.has("dry-run"),
        options.has("force"),
    )?;
    plan(&mut batch, &registry.skill_dirs(&options), false)?;
    batch.commit("install-skill")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_skill_is_lf_and_upgrade_hashes_remain_known_and_unique() {
        use crate::security::config_guard::SHIPPED_BLOCKS;
        use std::collections::BTreeSet;
        assert!(!BUNDLE.contains(&b'\r'));
        for history in [SHIPPED_BLOCKS.as_slice(), SHIPPED_SKILLS.as_slice()] {
            assert_eq!(history.iter().collect::<BTreeSet<_>>().len(), history.len());
        }
        for digest in [
            "68b9fe5d63174bb087c73d598a1d412539c32031d8f015707a7a104a2c2ffc3f", // v0.3.x
            "d0c9d9469bcbf652e431c0245a4ff92908411703ee95fb79266e1f7c3c057f1e", // v0.4.0
            "2af1acd1b712d3f099c8c16949ebdaa53750375be5b9da0c86768428b3df36fe", // v0.5.x
        ] {
            assert!(SHIPPED_SKILLS.contains(&digest));
        }
        assert!(
            SHIPPED_BLOCKS
                .contains(&"92baf411a4e4f8fc97cbac788adf772eec89002834595db823c729bf36a069a4")
        );
        for (text, history) in [
            (
                include_str!("../../tests/fixtures/pre-rollover-block.txt"),
                SHIPPED_BLOCKS.as_slice(),
            ),
            (
                include_str!("../../tests/fixtures/pre-rollover-skill.txt"),
                SHIPPED_SKILLS.as_slice(),
            ),
        ] {
            let digest = hash(text.replace("\r\n", "\n").as_bytes());
            assert!(history.contains(&digest.as_str()));
        }
    }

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
        assert!(State::read(&temp.path().canonicalize()?, &file(".agents")).is_err());
        assert_eq!(fs::read(other)?, b"original");
        Ok(())
    }
}
