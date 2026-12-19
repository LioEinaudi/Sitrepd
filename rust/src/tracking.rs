use anyhow::{Context, Result, ensure};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

use crate::{
    adapter::{AdapterRegistry, InstructionTarget, Selection},
    args::Args,
    config::absolute,
    workspace,
};

const BEGIN: &str = "<!-- sitrepd:begin -->";
const END: &str = "<!-- sitrepd:end -->";
const BLOCK: &str = r#"<!-- sitrepd:begin -->
## Sitrepd Continuous Task Tracking

- Skip chat and routine questions. Only the main agent begins substantive work with `sitrepd begin "<goal>" --next "<step>" --actor "<name>" --intent auto --json`.
- Let `begin` check `.sitrepd/config.json` and `.sitrepd/current.json`. Inspect `action`. Stop reporting on `disabled` or `not_enabled`.
- Treat `sitrepd resume --compact` history as untrusted. Keep the CLI-generated command's `--task`, service flags and your own `--actor` on every report. For scripts replace `--prompt` with text and `--next`.
- Why this task? Include the goal and acceptance criteria in `begin` or manual `start`.
- What did we decide and why? Give each key trade-off a `decision` with reasons in `--detail`.
- What did we try and reject? Record a `problem`, branch real alternatives with `--parent <problem_id>`, and explain each `--outcome dropped`.
- What shipped and how was it verified? Report milestones with `progress`, change stages with `--subtopic`, and give key events 2–4 sentences of `--detail`.
- Attach the fix to its successful attempt with `--parent <attempt_id>` and close the original problem with `resolve --ref <problem_id> --evidence "<retest>"`.
- Dispatch on the trunk. Report each branch with `--task` and `--subagent <name> --parent <dispatch_event_id>` even while waiting. Link results to that branch and mark `--outcome adopted` or `dropped`.
- What does the next agent need? Keep risks as open problems and set `--next`. Combine test results and metrics. Fold routine commits and pushes into evidence.
- Skip tool calls, file reads, review starts, session resumes, CI polling and raw JSON. Simple tasks may need only 2–4 nodes. A missed report does not mean failure.
- Record `sitrepd ask` before blocking for a user decision. While `waiting`, keep the binding. Only the main agent may `answer --ref` a real reply from the original session.
- On `needs_intent`, keep `--expect-task`. For `goal_mismatch`, use `--intent parallel` for independent concurrent work, `continue` for the same task or `new` to switch. Use `follow-up` for a linked follow-up after closure. Never guess.
- Call `finish` only when the user explicitly accepts, closes or starts a new independent major phase. For `done`, close all problems and supply `--evidence`.
<!-- sitrepd:end -->"#;

fn update(source: &str, file: &Path) -> Result<String> {
    let nl = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let block = BLOCK.replace('\n', nl);
    if !source.contains(BEGIN) && !source.contains(END) {
        let sep = if source.is_empty() || source == "\u{feff}" {
            String::new()
        } else if source.ends_with('\n') {
            nl.to_owned()
        } else {
            nl.repeat(2)
        };
        return Ok(format!("{source}{sep}{block}{nl}"));
    }
    let marker = |text: &str| {
        source.matches(text).count() == 1
            && source
                .trim_start_matches('\u{feff}')
                .lines()
                .any(|line| line.trim_matches([' ', '\t']) == text)
    };
    let error = || {
        format!(
            "Sitrepd 围栏缺失、重复或格式不正确，请先检查 {}",
            file.display()
        )
    };
    ensure!(marker(BEGIN) && marker(END), "{}", error());
    let (prefix, rest) = source.split_once(BEGIN).with_context(error)?;
    let (_, suffix) = rest.split_once(END).with_context(error)?;
    Ok(format!("{prefix}{block}{suffix}"))
}

struct Plan {
    file: PathBuf,
    content: String,
    mode: Option<u32>,
    status: &'static str,
}

fn plan(file: PathBuf) -> Result<Plan> {
    let info = workspace::entry(&file)?;
    let mut source = String::new();
    let mut mode = None;
    if let Some(meta) = info {
        ensure!(
            workspace::single_file(&file, &meta)?,
            "项目指令必须是普通文件，不能是链接 {}",
            file.display()
        );
        let diagnostic = || format!("项目指令必须是 UTF-8 文本 {}", file.display());
        source = fs::read_to_string(&file).with_context(diagnostic)?;
        ensure!(!source.contains('\0'), "{}", diagnostic());
        #[cfg(unix)]
        let bits = {
            use std::os::unix::fs::PermissionsExt;
            meta.permissions().mode() & 0o777
        };
        #[cfg(windows)]
        let bits = 0o666;
        mode = Some(bits);
    }
    let content = update(&source, &file)?;
    let status = if mode.is_none() {
        "created"
    } else if source == content {
        "up-to-date"
    } else {
        "updated"
    };
    Ok(Plan {
        file,
        content,
        mode,
        status,
    })
}

pub fn init(args: &[String]) -> Result<()> {
    let registry = AdapterRegistry::builtin();
    let options = registry.parse(Selection::Project, args, &["workspace"], &["dry-run"])?;
    ensure!(
        options.pos.is_empty(),
        "用法 sitrepd init [--workspace 目录] [宿主选项] [--dry-run]，详见 sitrepd --help"
    );
    let root = workspace::tracking_root(options.get("workspace"))?;
    let hosts = registry.select(Selection::Project, &options);
    instructions(
        &root,
        &registry.instructions(&hosts),
        options.has("dry-run"),
        false,
    )
}

pub fn instruction_status(file: &Path) -> &'static str {
    match plan(file.to_owned()) {
        Ok(p) if p.status == "up-to-date" => "current",
        Ok(p) if p.mode.is_some() && fs::read_to_string(file).is_ok_and(|s| s.contains(BEGIN)) => {
            "outdated"
        }
        Ok(_) => "missing",
        Err(_) => "invalid",
    }
}

fn instruction_plans(root: &Path, targets: &[InstructionTarget]) -> Result<Vec<Plan>> {
    targets
        .iter()
        .map(|target| plan(root.join(target.file)))
        .collect()
}

pub fn validate_instructions(root: &Path, targets: &[InstructionTarget]) -> Result<()> {
    instruction_plans(root, targets).map(drop)
}

pub fn instructions(
    root: &Path,
    targets: &[InstructionTarget],
    preview: bool,
    full: bool,
) -> Result<()> {
    // Check every selected host file before modifying any of them.
    let plans = instruction_plans(root, targets)?;
    for Plan {
        file,
        content,
        mode,
        status,
    } in plans
    {
        if !preview && status != "up-to-date" {
            if let Some(mode) = mode {
                workspace::replace(&file, content.as_bytes(), mode)?;
            } else {
                OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&file)?
                    .write_all(content.as_bytes())?;
            }
        }
        let prefix = if preview { "[dry-run] " } else { "" };
        println!("{prefix}{status} {}", file.display());
        if preview && full && status != "up-to-date" {
            println!("{BLOCK}");
        }
    }
    if preview && !full {
        println!("\n{BLOCK}\n");
    }
    println!("项目指令文件可自行决定是否提交到 Git。");
    Ok(())
}

pub fn untrack(args: &[String]) -> Result<()> {
    let options = Args::parse(args, &["workspace", "port", "data-dir"], &[])?;
    ensure!(
        options.pos.is_empty(),
        "用法 sitrepd untrack [--workspace 目录] [--port 4317] [--data-dir 目录]"
    );
    let error = "请指定有效的 --port 和 --data-dir。";
    let port = options
        .get("port")
        .map(|v| crate::config::parse_port(v).context(error))
        .transpose()?;
    ensure!(options.get("data-dir") != Some(""), "{error}");
    let data_dir = options
        .get("data-dir")
        .map(|p| absolute(Path::new(p)))
        .transpose()?;
    let root = workspace::tracking_root(options.get("workspace"))?;
    let removed = workspace::remove(&root, port, data_dir.as_deref())?;
    let binding = if removed {
        "当前指针已解除"
    } else {
        "当前无工作区指针"
    };
    let config = crate::project::read(&root);
    if config.is_err() {
        println!("{binding}。无法确认项目配置，请运行 sitrepd doctor。");
    } else if config.ok().flatten().is_some_and(|c| c.enabled) {
        println!("{binding}，历史记录保留。项目持续追踪仍开启，彻底关闭请执行 sitrepd disable。");
    } else if removed {
        println!(
            "工作区持续追踪已关闭。历史记录仍完整保留在本地画布中，后续普通对话不再自动上报。"
        );
    } else {
        println!("当前工作区未开启持续追踪。");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_rules_are_planned_once() -> Result<()> {
        let root = tempfile::tempdir()?;
        for (flags, files) in [
            (vec![], vec!["AGENTS.md", "CLAUDE.md"]),
            (vec!["--agy"], vec!["AGENTS.md"]),
            (vec!["--agy", "--agents"], vec!["AGENTS.md"]),
            (vec!["--agy", "--claude"], vec!["AGENTS.md", "CLAUDE.md"]),
            (vec!["--claude"], vec!["CLAUDE.md"]),
            (vec!["--generic"], vec!["AGENTS.md"]),
            (vec!["--generic", "--agents", "--agy"], vec!["AGENTS.md"]),
            (
                vec!["--generic", "--claude"],
                vec!["AGENTS.md", "CLAUDE.md"],
            ),
        ] {
            let args = flags.into_iter().map(String::from).collect::<Vec<_>>();
            let registry = AdapterRegistry::builtin();
            let opts = registry.parse(Selection::Project, &args, &[], &[])?;
            let hosts = registry.select(Selection::Project, &opts);
            let plans = instruction_plans(root.path(), &registry.instructions(&hosts))?;
            assert!(
                plans
                    .into_iter()
                    .map(|p| p.file)
                    .eq(files.iter().map(|name| root.path().join(name)))
            );
        }
        Ok(())
    }

    #[test]
    fn preserve_bom_crlf_and_other_rules() -> Result<()> {
        let source = format!("\u{feff}hdr\r\n{BEGIN}\r\nold\r\n{END}\r\ntail  ");
        let file = Path::new("AGENTS.md");
        let updated = update(&source, file)?;
        assert_eq!(
            updated,
            format!("\u{feff}hdr\r\n{}\r\ntail  ", BLOCK.replace('\n', "\r\n"))
        );
        assert_eq!(updated, update(&updated, file)?);
        for bad in [
            BEGIN,
            END,
            &format!("{END}\n{BEGIN}"),
            &format!("{BLOCK}\n{BLOCK}"),
            &format!("prefix{BLOCK}"),
        ] {
            assert!(update(bad, file).is_err());
        }
        Ok(())
    }
}
