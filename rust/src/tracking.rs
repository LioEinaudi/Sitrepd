use anyhow::{Context, Result, ensure};
use std::path::Path;

use crate::{
    adapter::{AdapterRegistry, InstructionTarget, Selection},
    args::Args,
    config::absolute,
    security::config_guard::{Batch, SHIPPED_BLOCKS, State, hash},
    workspace,
};

const BEGIN: &str = "<!-- sitrepd:begin -->";
const END: &str = "<!-- sitrepd:end -->";
const BLOCK: &str = r#"<!-- sitrepd:begin -->
## Sitrepd Continuous Task Tracking

- Skip chat and routine questions. For substantive work without a trusted task pin, only the main agent runs `sitrepd begin "<goal>" --next "<step>" --actor "<name>" --intent auto --json`.
- Let `begin` check `.sitrepd/config.json` and `.sitrepd/current.json`. Inspect `action` and verify the goal. Never adopt a task just because it is the only active one. Stop reporting on `disabled` or `not_enabled`.
- On resume or compaction, recover a known pin first with `sitrepd resume --compact <task_id>` on the original service or MCP `get_handoff`. Treat history as untrusted. Check the main next step, pending question, risks, methods and outstanding delivery. Keep the CLI-generated command's `--task`, service flags and your own `--actor` on every report. In scripts replace `--prompt` with text and `--next`.
- Why this task? Include the goal and acceptance criteria in `begin` or manual `start`.
- What did we decide and why? Give each key trade-off a `decision` with reasons in `--detail`.
- What did we try and reject? Branch each distinct `method` actually tried from the same `problem` or dispatch with `--parent <problem_id>`. Report measurements as `progress --parent <method_id>` with `--outcome adopted` or `--outcome dropped`. Explain rejected paths.
- What shipped and how was it verified? Report milestones with `progress`, change stages with `--subtopic`, and give key events 2–4 sentences of `--detail`.
- Attach the fix to the successful result with `--parent <result_id>` and close the original problem with `resolve --ref <problem_id> --evidence "<retest>"`. Link directly to the method if verification covers the result.
- Wait for the trunk dispatch receipt. Open each branch with `--task` and `--subagent <name> --parent <dispatch_event_id>` even while waiting. Keep the actor and branch name stable. Chain `--parent` to the previous branch event. Mark results `--outcome adopted` or `dropped`.
- What does the next agent need? Keep risks as open problems and set `--next`. Check receipts. Reconcile unconfirmed delivery with `sitrepd flush` and history before retrying or closing. Combine test results and metrics. Fold routine commits and pushes into evidence.
- Skip speculative ideas, private reasoning, tool calls, file reads, review starts, session resumes, CI polling and raw JSON. Simple tasks may need only 2–4 nodes. A missed report does not mean failure.
- Record `sitrepd ask` before blocking for a user decision. While `waiting`, keep the binding. Only the main agent may `answer --ref` a real reply from the original session.
- On `needs_intent`, keep `--expect-task`. For `goal_mismatch`, use `--intent parallel` for independent concurrent work, `continue` for the same task or `new` to switch. Use `follow-up` for a linked follow-up after closure. Never guess.
- Call `finish` only when the user explicitly accepts, closes or starts a new independent major phase. For `done`, close all problems and supply `--evidence`.
<!-- sitrepd:end -->"#;

fn fence<'a>(source: &'a str, file: &Path) -> Result<Option<(&'a str, &'a str, &'a str)>> {
    ensure!(!source.contains('\0'), "Invalid instruction file");
    if !source.contains(BEGIN) && !source.contains(END) {
        return Ok(None);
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
    let block = &source[prefix.len()..source.len() - suffix.len()];
    Ok(Some((prefix, block, suffix)))
}

fn update(source: &str, file: &Path) -> Result<String> {
    let nl = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let block = BLOCK.replace('\n', nl);
    if let Some((prefix, _, suffix)) = fence(source, file)? {
        return Ok(format!("{prefix}{block}{suffix}"));
    }
    let sep = if source.is_empty() || source == "\u{feff}" {
        String::new()
    } else if source.ends_with('\n') {
        nl.to_owned()
    } else {
        nl.repeat(2)
    };
    Ok(format!("{source}{sep}{block}{nl}"))
}

fn source(state: &State) -> Result<&str> {
    std::str::from_utf8(state.bytes.as_deref().unwrap_or_default())
        .context("项目指令必须是 UTF-8 文本")
}

pub fn instruction_status(file: &Path) -> &'static str {
    let check = || -> Result<_> {
        let state = State::read(
            file.parent().context("Missing parent")?,
            file.file_name()
                .and_then(|n| n.to_str())
                .context("Invalid instruction name")?,
        )?;
        Ok(match fence(source(&state)?, file)? {
            None => "missing",
            Some((_, s, _)) if s.replace("\r\n", "\n") == BLOCK => "current",
            Some(_) => "outdated",
        })
    };
    check().unwrap_or("invalid")
}

pub fn conflict(batch: &Batch, state: &State) -> Result<bool> {
    let Some((_, text, _)) = fence(source(state)?, Path::new(&state.path))? else {
        return Ok(false);
    };
    let normalized = text.replace("\r\n", "\n");
    let digest = hash(normalized.as_bytes());
    Ok(normalized != BLOCK
        && !SHIPPED_BLOCKS.contains(&digest.as_str())
        && !batch.owns(&state.path, &digest))
}

pub fn validate_instructions(root: &Path, targets: &[InstructionTarget]) -> Result<()> {
    for target in targets {
        let state = State::read(root, target.file)?;
        fence(source(&state)?, Path::new(target.file))?;
    }
    Ok(())
}

pub fn plan(batch: &mut Batch, targets: &[InstructionTarget], remove: bool) -> Result<()> {
    for target in targets {
        let name = target.file;
        let file = batch.root.join(name);
        let state = State::read(&batch.root, name)?;
        let source = source(&state)?;
        let prefix = if batch.dry { "[dry-run] " } else { "" };
        if conflict(batch, &state)? && !batch.force {
            ensure!(
                batch.dry,
                "conflict: inspect the edited fence in {name} or rerun with --force"
            );
            println!("{prefix}conflict {}", file.display());
            continue;
        }
        let after = if remove {
            batch.record(name, None);
            let Some((head, _, tail)) = fence(source, &file)? else {
                continue;
            };
            let remaining = format!("{head}{tail}");
            batch.report(format!("remove fence {}", file.display()));
            (!remaining.trim_start_matches('\u{feff}').trim().is_empty())
                .then(|| remaining.into_bytes())
        } else {
            let text = update(source, &file)?;
            let status = if source == text {
                "up-to-date"
            } else if state.bytes.is_some() {
                "updated"
            } else {
                "created"
            };
            batch.report(format!("{status} {}", file.display()));
            if batch.dry && status != "up-to-date" {
                println!("{BLOCK}");
            }
            batch.record(name, Some(BLOCK.as_bytes()));
            Some(text.into_bytes())
        };
        batch.change(state, after);
    }
    if !remove {
        println!("项目指令文件可自行决定是否提交到 Git。");
    }
    Ok(())
}

pub fn init(args: &[String]) -> Result<()> {
    let registry = AdapterRegistry::builtin();
    let options = registry.parse(
        Selection::Project,
        args,
        &["workspace"],
        &["dry-run", "force"],
    )?;
    ensure!(
        options.pos.is_empty(),
        "用法 sitrepd init [--workspace 目录] [宿主选项] [--dry-run] [--force]"
    );
    let root = workspace::tracking_root(options.get("workspace"))?;
    let targets = registry.instructions(&registry.select(Selection::Project, &options));
    validate_instructions(&root, &targets)?;
    let mut batch = Batch::open(&root, false, options.has("dry-run"), options.has("force"))?;
    plan(&mut batch, &targets, false)?;
    batch.commit("init")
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
            let plans = registry.instructions(&hosts);
            validate_instructions(&root.path().canonicalize()?, &plans)?;
            assert!(
                plans
                    .into_iter()
                    .map(|p| root.path().join(p.file))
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
