use super::{array, clean, string};
use serde_json::Value;

// Report text is untrusted. Preserve the data in JSON, escape it for the
// terminal and pasted Markdown without changing the command arguments.
fn plain(text: &str) -> String {
    let mut escaped = String::new();
    for c in clean(text).chars() {
        if "\\`<>[]".contains(c) {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}
fn field(item: &Value, key: &str) -> String {
    plain(string(item, key))
}

fn byline(item: &Value) -> String {
    format!(
        "#{} `{}` by {}",
        item["seq"],
        field(item, "event_id"),
        field(item, "actor")
    )
}

fn step(item: &Value) -> String {
    format!("{} {} → ", byline(item), field(item, "text"))
}

fn line(item: &Value) -> String {
    let mut out = String::new();
    if let Some(target) = item.get("reference") {
        out.push_str(&step(target));
    }
    out.push_str(&byline(item));
    if let Some(agent) = item["subagent"].as_str() {
        out.push_str(&format!(" 【{}】", plain(agent)));
    }
    out.push(' ');
    out.push_str(&field(item, "text"));
    if let Some(detail) = item["detail"].as_str() {
        out.push_str(&format!(" · {}", plain(detail)));
    }
    if let Some(evidence) = item["evidence"].as_str() {
        out.push_str(&format!(" · 依据 {}", plain(evidence)));
    }
    let files: Vec<_> = array(&item["files"])
        .iter()
        .filter_map(Value::as_str)
        .map(plain)
        .collect();
    if !files.is_empty() {
        out.push_str(&format!(" · 文件 {}", files.join("、")));
    }
    out
}

fn action(lines: &mut Vec<String>, brief: &Value) {
    let follow = &brief["follow_up_hint"];
    let waiting = brief["status"] == "waiting";
    let ended = brief["ended"] == true;
    let (message, content) = if !follow.is_null() {
        (
            "**绑定任务已结案。** 有新工作时创建关联任务，续报时使用返回的新任务 ID。",
            Some("新目标"),
        )
    } else if ended {
        ("这是已结案任务的历史查询，可查看完整阶段记录。", None)
    } else if waiting {
        (
            "等待原会话的真实答复，收到后再由主 Agent 记录答复。",
            Some("用户的真实答复"),
        )
    } else {
        (
            "有实际进展时，记录本阶段的成果和验证结果。",
            Some("阶段进展"),
        )
    };
    lines.push(String::new());
    lines.push(message.into());
    if let Some(text) = content {
        lines.push(format!(
            "运行后依次输入自己的身份、{text}和下一步，每项一行。"
        ));
    }
    let command = follow["command"]
        .as_str()
        .or_else(|| brief["handoff_command"].as_str())
        .unwrap_or_else(|| string(brief, "full_command"));
    lines.push(format!("\n```sh\n{command}\n```\n"));
    if let Some(untrack) = follow["untrack_command"].as_str() {
        lines.push(format!("若要停止追踪，运行 `{untrack}`。\n"));
    }
}

fn template(lines: &mut Vec<String>, brief: &Value) {
    let follow = &brief["follow_up_hint"];
    let id = string(brief, "task_id");
    if let Some(hint) = brief["service_hint"].as_str() {
        lines.push(format!("\n> {hint}"));
    }
    if let Some(command) = follow["command"].as_str() {
        lines.push("\n> [!IMPORTANT]\n> **工作区绑定任务已结案。** 有新工作时，请在同一工作区和服务上续单。".into());
        lines.push("> 替换占位符后执行。start 会生成新 ID，续报时使用新任务的 `--task` 或更新 `SITREPD_TASK`。".into());
        lines.push(format!(">\n> ```sh\n> {command}\n> ```\n>"));
        lines.push(format!(
            "> 若不再需要持续追踪，请运行 `{}`。\n",
            string(follow, "untrack_command")
        ));
    } else if let Some(command) = brief["handoff_command"].as_str() {
        lines.push(format!("\n> **跨 Agent 接力** · 每次上报固定 `--task={id}` 或设置 `SITREPD_TASK={id}`，用 `--actor` 标明自己的身份。"));
        lines.push(
            if brief["status"] == "waiting" {
                "> 等待原会话的真实答复，再用 `answer --ref` 记录后继续。"
            } else {
                "> 阶段性提交用 `progress` 记录验证结果和下一步，保留任务供后续迭代。"
            }
            .into(),
        );
        lines.push(format!(">\n> ```sh\n> {command}\n> ```\n"));
    }
}

fn omitted(lines: &mut Vec<String>, brief: &Value, key: &str, kind: &str) {
    if let Some(n @ 1..) = brief[key].as_u64() {
        lines.push(format!(
            "（已省略较早 {n} 条{kind}，需要完整记录请运行 `{}`）",
            string(brief, "full_command")
        ));
    }
}

fn compact_history(lines: &mut Vec<String>, brief: &Value) {
    lines.push("\n## 各阶段概览（Stage Rollup）".into());
    for stage in array(&brief["stage_summary"]) {
        let latest = field(stage, "latest");
        let conclusion = if latest.is_empty() {
            "暂无采纳结论".into()
        } else {
            format!("最近 {latest}")
        };
        lines.push(format!(
            "- {} · {} 条进展 · 闭环 {} 处问题 · {conclusion}",
            field(stage, "subtopic"),
            stage["progress_count"],
            stage["resolved_count"]
        ));
    }
    lines.push("\n## 最近进展详情（Recent Milestones）".into());
    for item in array(&brief["recent"]) {
        lines.push(format!("- {} · {}", field(item, "subtopic"), line(item)));
    }
    if array(&brief["recent"]).is_empty() {
        lines.push("暂无".into());
    }
    omitted(lines, brief, "omitted_adopted", "进展");
}

pub fn markdown(brief: &Value) -> String {
    let mut lines = Vec::new();
    if let Some(notice) = brief["notice"].as_str() {
        lines.push(format!("> {notice}\n"));
    }
    lines.push(format!(
        "# 交接简报 · {} · {}",
        string(brief, "task_id"),
        string(brief, "status")
    ));
    let compact = brief["mode"] == "compact";
    if compact {
        action(&mut lines, brief);
    } else {
        template(&mut lines, brief);
    }
    for (key, name) in [("project", "项目"), ("parent_task", "父任务")] {
        if let Some(value) = brief[key].as_str() {
            lines.push(format!("- {name} · {}", plain(value)));
        }
    }
    let state = if brief["ended"] == true {
        "已结束，不再提交"
    } else {
        "下一次提交使用"
    };
    lines.push(format!(
        "- version={} · {state} base_version={}",
        brief["version"], brief["base_version"]
    ));
    lines.push(format!("- 目标 · {}", field(brief, "goal")));
    lines.push(format!(
        "- 当前阶段 · {} · 主干汇报者 {} · 最后汇报 {} · [执行画布]({})",
        field(brief, "subtopic"),
        field(brief, "actor"),
        field(brief, "updated_at"),
        string(brief, "url")
    ));
    if compact {
        compact_history(&mut lines, brief);
    } else {
        lines.push("\n## 阶段进展与已采纳结论（Adopted）".into());
        for group in array(&brief["adopted"]) {
            lines.push(format!("### {}", field(group, "subtopic")));
            for event in array(&group["events"]) {
                lines.push(format!("- {}", line(event)));
            }
        }
        if array(&brief["adopted"]).is_empty() {
            lines.push("暂无".into());
        }
    }
    lines.push("\n## ⚠️ 已试错排除的死胡同（Dropped Dead-Ends）".into());
    let dropped = array(&brief["dropped"]);
    lines.push(
        if dropped.is_empty() {
            "无"
        } else {
            "切勿重复尝试已被证伪的路线。"
        }
        .into(),
    );
    for item in dropped {
        let context: String = array(&item["context"]).iter().map(step).collect();
        lines.push(format!(
            "- {} · {context}{}",
            field(item, "subtopic"),
            line(item)
        ));
    }
    omitted(&mut lines, brief, "omitted_dropped", "失败路线");
    lines.push("\n## 🔴 未解决问题（Open Problems）".into());
    let open = array(&brief["open_problems"]);
    if open.is_empty() {
        lines.push("无".into());
    }
    for item in open {
        let id = field(item, "event_id");
        lines.push(format!("- {} · --parent {id} / --ref {id}", line(item)));
    }
    let ask = &brief["pending_ask"];
    if !ask.is_null() {
        lines.push(format!(
            "\n## 待答问题\n- {} · --ref {}",
            line(ask),
            field(ask, "event_id")
        ));
    }
    let branches = array(&brief["active_subagents"]);
    if !branches.is_empty() {
        lines.push("\n## 🤖 进行中的子代理分支（Active Sub-Agents）".into());
        for item in branches {
            let detail = item["detail"]
                .as_str()
                .map(|s| format!(" · {}", plain(s)))
                .unwrap_or_default();
            lines.push(format!(
                "- {} 【{}】 {}{detail} · 下一步 {}",
                byline(item),
                field(item, "subagent"),
                field(item, "text"),
                field(item, "next")
            ));
        }
    }
    lines.push("\n## ▶ 当前下一步（Next）".into());
    lines.push(
        brief["next"]
            .as_str()
            .map(plain)
            .unwrap_or_else(|| "任务已结束".into()),
    );
    lines.join("\n")
}
