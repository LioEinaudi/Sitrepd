//! Read-only handoffs. Grouping is by the name on each report, while
//! recency is global and the current stage follows the main agent.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::LazyLock,
};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use regex::Regex;
use serde_json::{Map, Value, json};

use crate::{
    config::{Endpoint, same_dir},
    protocol::{DEFAULT_STAGE, stage_name, valid_id},
};

mod budget;
mod markdown;
pub(crate) use budget::{append_decision_reviews, append_project_dead_ends};
pub use markdown::markdown;

const RECENT: usize = 5;
const DEAD_ENDS: usize = 8;
const HIGHLIGHTS: usize = 8;
const METHOD_WINDOW: usize = 4;
pub(crate) const REPORTING_HINT: &str = "保留 `--task`、服务参数和自己的 `--actor`。每批改动、排障发现和独立测试结果各报一条 `progress`。每项有意义的取舍都报 `decision`，包括微决策。各 `method` 用 `--parent` 挂到同一 `problem` 或派发节点，子 `progress` 记实测，取舍明确时标 `adopted` 或 `dropped`。`resolve` 挂成功结果，`--ref` 指原问题，`--evidence` 写复测。`--subtopic` 分阶段，`--detail` 写依据，`--files` 列相对路径。分支带 `--subagent` 和 `--parent`。跳过读文件、搜索、列目录和 CI 轮询。需用户决策先报 `sitrepd ask`。";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Default,
    Compact(usize),
    Full,
}

impl Mode {
    pub fn parse(compact: bool, full: bool, recent: Option<&str>) -> Result<Self> {
        let limit = if let Some(text) = recent {
            text.parse::<usize>()
                .ok()
                .filter(|n| (1..=20).contains(n) && n.to_string() == text)
                .context("--recent 必须为 1–20 的正整数。")?
        } else {
            RECENT
        };
        if compact || recent.is_some() {
            ensure!(!full, "--full 与 --compact 或 --recent 互斥。");
            Ok(Self::Compact(limit))
        } else if full {
            Ok(Self::Full)
        } else {
            Ok(Self::Default)
        }
    }
}

fn string<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn stage(v: &Value) -> &str {
    stage_name(v).unwrap_or(DEFAULT_STAGE)
}

pub fn current_subtopic(task: &Value) -> Option<&str> {
    task["subtopic"].as_str().or_else(|| {
        // Old daemons may supply only last_event on incremental reads.
        std::iter::once(&task["last_event"])
            .chain(array(&task["events"]).iter().rev())
            .filter(|e| e["subagent"].is_null())
            .find_map(stage_name)
    })
}

fn shorten(text: &str, limit: usize) -> String {
    let mut chars = text.chars();
    if chars.nth(limit).is_some() {
        text.chars().take(limit - 1).chain(['…']).collect()
    } else {
        text.to_owned()
    }
}

// Preserve the existing JSON summary. Markdown screens all display fields separately.
fn summary_line(text: &str) -> String {
    text.replace(
        |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'),
        " ",
    )
}

fn conclusion(event: &Value) -> String {
    let text = string(event, "text");
    let text = if let Some(evidence) = event["evidence"].as_str() {
        format!("{} · 依据 {evidence}", shorten(text, 60))
    } else {
        text.to_owned()
    };
    shorten(&summary_line(&text), 120)
}

fn option(key: &str, value: &str) -> String {
    let sep = if value.starts_with('-') { "=" } else { " " };
    format!(" --{key}{sep}\"{value}\"")
}

fn safe_option(key: &str, value: &str, placeholder: &str, compact: bool) -> String {
    static SAFE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{L}\p{M}\p{N} ._:+/\\-]+$").unwrap());
    let path = matches!(key, "workspace" | "data-dir");
    let mut quoted = value.to_owned();
    if path && cfg!(windows) && quoted.ends_with('\\') {
        quoted.pop();
        quoted.push('/');
    }
    if SAFE.is_match(&quoted)
        && !quoted.ends_with('\\')
        && !quoted.contains("\\\\")
        && (path || !quoted.contains('\\'))
    {
        option(key, &quoted)
    } else if compact {
        format!(" --{key}-b64={}", URL_SAFE_NO_PAD.encode(value))
    } else {
        option(key, placeholder)
    }
}

pub(crate) fn workspace_option(root: &Path) -> String {
    safe_option("workspace", &root.to_string_lossy(), "", true)
}

/// Only pin the caller's declared identity, never a previous author's name
/// from the snapshot or from a shared workspace pointer.
fn pin_actor(brief: &mut Value, actor: &str) {
    let command = if brief["ended"] == true {
        brief.pointer_mut("/follow_up_hint/command")
    } else {
        brief.get_mut("handoff_command")
    };
    if let Some(Value::String(command)) = command {
        command.push_str(&safe_option("actor", actor, "", true));
        brief["prompt_actor"] = actor.into();
    }
}

pub(crate) fn location(endpoint: &Endpoint, workspace: Option<&Path>, compact: bool) -> String {
    let defaults = Endpoint::defaults();
    let mut options = String::new();
    if compact || endpoint.port != defaults.port {
        options.push_str(&format!(" --port {}", endpoint.port));
    }
    if compact || !same_dir(&endpoint.data_dir, &defaults.data_dir) {
        options.push_str(&safe_option(
            "data-dir",
            &endpoint.data_dir.to_string_lossy(),
            "<原数据目录>",
            compact,
        ));
    }
    if let Some(dir) = workspace
        && (compact || !same_dir(dir, Path::new(".")))
    {
        options.push_str(&safe_option(
            "workspace",
            &dir.to_string_lossy(),
            "<原工作区>",
            compact,
        ));
    }
    options
}

pub fn service_hint(endpoint: &Endpoint) -> Option<String> {
    let suffix = location(endpoint, None, false);
    (!suffix.is_empty())
        .then(|| format!("固定任务时请同时传入{suffix}，或设置 SITREPD_PORT / SITREPD_DATA_DIR。"))
}

fn follow_up(task: &Value, options: &str, compact: bool) -> Value {
    let mut command = if compact {
        "sitrepd start --prompt"
    } else {
        "sitrepd start \"<新目标>\""
    }
    .to_owned();
    if let Some(name) = task["project"].as_str() {
        command.push_str(&safe_option("project", name, "<原项目名>", compact));
    }
    command.push_str(&option("parent-task", string(task, "task_id")));
    if !compact {
        command.push_str(" --actor \"<your-agent>\" --next \"<第一步>\"");
    }
    command.push_str(options);
    json!({"parent_task":task["task_id"],"project":task["project"],"command":command,
        "untrack_command":format!("sitrepd untrack{options}")})
}

fn handoff(task: &Value, options: &str, compact: bool) -> Result<String> {
    let id = string(task, "task_id");
    let waiting = task["status"] == "waiting";
    let ask = task["pending_ask"]["event_id"]
        .as_str()
        .filter(|s| valid_id(s));
    ensure!(
        !compact || !waiting || ask.is_some(),
        "待答任务缺少有效的提问 ID。"
    );
    let mut action = match (waiting, compact) {
        (true, true) => "answer",
        (true, false) => "answer \"<真实答复>\"",
        (false, true) => "progress",
        (false, false) => "progress \"<阶段进展>\"",
    }
    .to_owned();
    if waiting {
        action.push_str(&option("ref", ask.unwrap_or("<提问 ID>")));
    }
    let suffix = if compact {
        "--prompt"
    } else {
        "--actor \"<your-agent>\" --next \"<下一步>\""
    };
    Ok(format!("sitrepd {action} --task={id} {suffix}{options}"))
}

fn copy_fields(target: &mut Value, source: &Value, fields: &[&str]) {
    for &key in fields {
        if let Some(value) = source.get(key) {
            target[key] = value.clone();
        }
    }
}

fn summary(event: &Value) -> Value {
    let mut entry = json!({});
    copy_fields(
        &mut entry,
        event,
        &["seq", "event_id", "type", "actor", "text"],
    );
    entry
}

fn compact_step(event: &Value) -> Value {
    let mut item = summary(event);
    item["text"] = shorten(string(event, "text"), 120).into();
    item
}

// Require an explicit poll field or waiting state before treating numbers
// in structured reports as counters. They may be independent measurements.
fn json_poll(text: &str) -> bool {
    static POLL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r#"(?i)"(?:poll|polling)"\s*:|"(?:status|state|ci|状态)"\s*:\s*"#,
            r#""(?:pending|running|queued|waiting|in[ _-]?progress|等待|排队|运行中|检查中|进行中)""#,
        )).unwrap()
    });
    POLL.is_match(text)
}

pub(crate) fn polling_title(text: &str) -> bool {
    if raw_json(text) {
        return json_poll(text);
    }
    static POLL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(wait(ing)?|poll(ing)?|pending|queued|in[ _-]?progress)\b",
            r"|\bci[\s:_-]+(is |still )?(running|status)\b",
            r"|等待|轮询|排队|运行中|检查中|进行中|ci\s*状态",
        ))
        .unwrap()
    });
    POLL.is_match(text)
}

fn raw_json(text: &str) -> bool {
    text.starts_with(['{', '[']) && serde_json::from_str::<serde::de::IgnoredAny>(text).is_ok()
}

// Ignore changing counters and punctuation only in polling titles. Two test
// counts or timings can be distinct results even with otherwise identical text.
fn same_update(a: &Value, b: &Value) -> bool {
    fn normalized(text: &str) -> impl Iterator<Item = char> {
        text.chars()
            .filter(|c| c.is_alphabetic() || matches!(c, '[' | ']' | '{' | '}'))
            .map(|c| c.to_ascii_lowercase())
    }
    if stage(a) != stage(b)
        || a["subagent"] != b["subagent"]
        || a["parent_id"] != b["parent_id"]
        || matches!((a["seq"].as_u64(), b["seq"].as_u64()), (Some(x), Some(y)) if x.checked_add(1) != Some(y))
    {
        return false;
    }
    let left = string(a, "text").trim();
    let right = string(b, "text").trim();
    if left == right {
        return (a["detail"] == b["detail"] && a["files"] == b["files"]) || polling_title(left);
    }
    polling_title(left) && polling_title(right) && normalized(left).eq(normalized(right))
}

// Return indices in retention order, newest first within each tier. The
// caller restores execution order after applying the overall budget.
fn recent_indices(milestones: &[&Value], limit: usize, pending_seq: Option<u64>) -> Vec<usize> {
    let mut operational = Vec::new();
    let mut signals = Vec::new();
    let mut adoptions = Vec::new();
    let mut ordinary = Vec::new();
    let mut noise = Vec::new();
    let dedup_boundary =
        |event: &Value| event["type"] != "progress" || event["outcome"].is_string();
    let runs =
        milestones.chunk_by(|a, b| !dedup_boundary(a) && !dedup_boundary(b) && same_update(a, b));
    let mut end = milestones.len();
    for run in runs.rev() {
        let i = end - 1;
        end -= run.len();
        let event = milestones[i];
        // Completed branches leave active_subagents. Prioritize these arrivals
        // and the terminal conclusion even when progress reports are dense.
        if event["type"] == "finish"
            || (event["subagent"].is_string()
                && pending_seq.is_some_and(|seq| event["seq"].as_u64() > Some(seq)))
        {
            operational.push(i);
            if operational.len() == limit {
                break;
            }
            continue;
        }
        // A full signal window can't rule out an earlier branch arrival.
        // Keep scanning for those without collecting more lower-ranked rows.
        if operational.len() + signals.len() >= limit {
            continue;
        }
        let text = string(event, "text").trim();
        let json = raw_json(text);
        // Details and files distinguish observations within recent history.
        // They never protect a poll run or promote a row into the core budget.
        // History excludes unadopted child progress before ranking. A
        // parent link alone cannot turn a poll into an accepted result.
        let adopted_result = event["parent_id"].is_string() && event["outcome"] == "adopted";
        if event["type"] != "progress"
            || adopted_result
            || (run.len() == 1
                && (event["detail"].is_string() || !array(&event["files"]).is_empty())
                && !(json && json_poll(text)))
        {
            signals.push(i);
            continue;
        }
        // A standalone adoption can simply acknowledge a previous report.
        // Keep it ahead of routine updates (even for JSON titles), but let
        // distinct changes and linked results retain their own slots first.
        let tier = if event["outcome"] == "adopted" {
            &mut adoptions
        } else if json {
            &mut noise
        } else {
            &mut ordinary
        };
        if tier.len() < limit {
            tier.push(i);
        }
        // Bare repeats remain a last-resort fallback, except for polls.
        if run.len() > 1 && !event["detail"].is_string() && !polling_title(text) {
            noise.extend((end..i).rev().take(limit - noise.len()));
        }
    }
    operational
        .into_iter()
        .chain(signals)
        .chain(adoptions)
        .chain(ordinary)
        .chain(noise)
        .take(limit)
        .collect()
}

// Both passes follow descending receipt order within a rank. Rank before
// applying the window, and keep this order until the budget is allocated.
fn highlights<'a>(
    entries: &[&'a Value],
    primary: impl Fn(&Value) -> bool + Copy,
) -> impl Iterator<Item = &'a Value> {
    let newest = entries.iter().rev().copied();
    newest
        .clone()
        .filter(move |e| primary(e))
        .chain(newest.filter(move |e| !primary(e)))
        .take(HIGHLIGHTS)
}

// Build an index once. Keep only references while deciding what to include,
// so compact mode does not clone detailed historical payloads.
struct IndexedEvent<'a> {
    event: &'a Value,
    problem: Option<&'a Value>,
    method: Option<&'a Value>,
}

struct History<'a> {
    events: &'a [Value],
    index: HashMap<&'a str, IndexedEvent<'a>>,
    accepted: HashSet<&'a str>,
    dropped: Vec<&'a Value>,
}

impl<'a> History<'a> {
    fn new(events: &'a [Value]) -> Self {
        let mut index = HashMap::<&str, IndexedEvent>::with_capacity(events.len());
        let mut abandoned = HashSet::new();
        let mut continuing = HashSet::new();
        // An unmarked decision with only dropped descendants is context for
        // those routes, not an implicitly accepted milestone.
        for e in events.iter().rev() {
            let Some(parent) = e["parent_id"].as_str() else {
                continue;
            };
            let id = string(e, "event_id");
            if e["outcome"] == "dropped"
                || (e["outcome"].is_null()
                    && e["type"] != "resolve"
                    && abandoned.contains(id)
                    && !continuing.contains(id))
            {
                abandoned.insert(parent);
            } else {
                continuing.insert(parent);
            }
        }
        let mut accepted = HashSet::new();
        let mut dropped = Vec::new();
        for e in events {
            let id = string(e, "event_id");
            // Carry the nearest technique along explicit edges in one pass.
            // A nested problem starts its own investigation.
            let parent = index
                .get(string(e, "parent_id"))
                .filter(|p| p.event["seq"].as_u64() < e["seq"].as_u64());
            let (problem, method) = match string(e, "type") {
                "problem" => (Some(e), None),
                "method" => (parent.and_then(|p| p.problem), Some(e)),
                _ => (
                    parent.and_then(|p| p.problem),
                    parent.and_then(|p| p.method),
                ),
            };
            index.insert(
                id,
                IndexedEvent {
                    event: e,
                    problem,
                    method,
                },
            );
            if e["outcome"] == "dropped" {
                dropped.push(e);
                continue;
            }
            match string(e, "type") {
                "start" | "problem" | "ask" => continue,
                "method" if e["outcome"] != "adopted" => continue,
                "decision" | "progress"
                    if e["outcome"] != "adopted"
                        && (!e["parent_id"].is_null()
                            || !e["subagent"].is_null()
                            || (abandoned.contains(id) && !continuing.contains(id))) =>
                {
                    continue;
                }
                _ => {
                    accepted.insert(id);
                }
            }
        }
        Self {
            events,
            index,
            accepted,
            dropped,
        }
    }

    fn lookup(&self, id: &str) -> Option<&'a Value> {
        self.index.get(id).map(|p| p.event)
    }

    fn method_context(&self, event: &Value) -> Option<Value> {
        let parent = self.index.get(string(event, "parent_id"))?;
        if parent.event["seq"].as_u64() >= event["seq"].as_u64() {
            return None;
        }
        let method = parent.method?;
        // A resolution already identifies its ref. Use the free slot for
        // the result, unless the method itself led directly to verification.
        let problem = parent.problem.filter(|p| p["event_id"] != event["ref"]);
        let result = (problem.is_none() && parent.event["event_id"] != method["event_id"])
            .then_some(parent.event);
        Some(
            problem
                .into_iter()
                .chain([method])
                .chain(result)
                .map(compact_step)
                .collect(),
        )
    }

    fn entry(&self, event: &Value, limit: Option<usize>) -> Value {
        let mut item = summary(event);
        if let Some(detail) = event["detail"].as_str() {
            item["detail"] = match limit {
                Some(n) => shorten(detail, n).into(),
                None => detail.into(),
            };
        }
        copy_fields(&mut item, event, &["files", "subagent", "evidence"]);
        if let Some(target) = self.lookup(string(event, "ref")) {
            item["ref"] = target["event_id"].clone();
            item["reference"] = summary(target);
        }
        if (matches!(string(event, "type"), "progress" | "resolve")
            || event["outcome"] == "dropped")
            && let Some(context) = self.method_context(event)
        {
            item["context"] = context;
        }
        item
    }

    fn milestone(&self, event: &Value, detail_limit: Option<usize>) -> Value {
        let mut item = self.entry(event, detail_limit);
        item["subtopic"] = stage(event).into();
        copy_fields(&mut item, event, &["outcome"]);
        item
    }

    fn dead_end(&self, event: &Value, compact: bool) -> Value {
        let mut route = Vec::new();
        let mut node = event;
        while let Some(parent) = self.lookup(string(node, "parent_id")) {
            if parent["seq"].as_u64() >= node["seq"].as_u64() || parent["type"] == "start" {
                break;
            }
            route.push(parent);
            if parent["type"] == "problem" {
                break;
            }
            node = parent;
        }
        route.reverse();
        let mut item = self.entry(event, compact.then_some(160));
        let mut seen = HashSet::new();
        // ref (the problem closed) may differ from parent_id (placement).
        let mut files: Vec<_> = self
            .lookup(string(&item, "ref"))
            .into_iter()
            .chain(route.iter().copied())
            .chain([event])
            .flat_map(|e| array(&e["files"]))
            .filter_map(Value::as_str)
            .filter(|file| seen.insert(*file))
            .collect();
        if compact && files.len() > 20 {
            seen.clear();
            files = array(&event["files"])
                .iter()
                .filter_map(Value::as_str)
                .chain(files)
                .filter(|file| seen.insert(*file))
                .take(20)
                .collect();
        }
        if !compact || item["context"].is_null() {
            let mut context: Vec<_> = route
                .iter()
                .enumerate()
                .filter(|(i, e)| {
                    e["event_id"] != item["ref"]
                        && (i + 1 == route.len()
                            || matches!(string(e, "type"), "decision" | "problem" | "method"))
                })
                .map(|(_, e)| *e)
                .collect();
            if compact {
                context.drain(..context.len().saturating_sub(2));
            }
            item["context"] = context
                .into_iter()
                .map(if compact { compact_step } else { summary })
                .collect();
        }
        item["subtopic"] = stage(event).into();
        item["files"] = json!(files);
        item
    }

    fn active(&self, task: &Value, compact: bool) -> Value {
        let Some(states) = task["subagent_states"].as_object() else {
            return json!([]);
        };
        let mut branches: Vec<_> = states.iter().collect();
        // JS Object.entries emits integer keys before insertion-ordered names.
        branches.sort_by_key(|(name, _)| {
            name.parse::<u32>()
                .ok()
                .filter(|n| n.to_string() == **name)
                .unwrap_or(u32::MAX)
        });
        branches
            .into_iter()
            .filter_map(|(name, state)| {
                let event = self.lookup(string(state, "event_id"));
                if !state["outcome"].is_null() || event.is_some_and(|e| e["type"] == "resolve") {
                    return None;
                }
                let mut branch = state.clone();
                branch["subagent"] = name.as_str().into();
                if compact && let Some(detail) = event.and_then(|e| e["detail"].as_str()) {
                    branch["detail"] = shorten(detail, 300).into();
                }
                Some(branch)
            })
            .collect()
    }

    fn detailed(&self, brief: &mut Value, full: bool) {
        let mut groups = Map::new();
        let accepted = || {
            self.events
                .iter()
                .filter(|e| self.accepted.contains(string(e, "event_id")))
        };
        let mut remaining = accepted().filter(|e| e["type"] != "answer").count();
        for e in accepted() {
            let mut item = self.entry(e, None);
            if !full && e["type"] != "answer" {
                if remaining > RECENT
                    && let Some(detail) = e["detail"].as_str()
                {
                    // Unlike compact windows, this limit excludes the ellipsis.
                    if let Some((end, _)) = detail.char_indices().nth(240) {
                        item["detail"] = format!("{}…", &detail[..end]).into();
                    }
                }
                remaining -= 1;
            }
            groups
                .entry(stage(e))
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .unwrap()
                .push(item);
        }
        if !full && self.events.len() > 30 {
            brief["notice"] =
                "事件较多，跨 Agent 接力推荐使用 `sitrepd resume --compact` 降低上下文占用。"
                    .into();
        }
        brief["adopted"] = groups
            .into_iter()
            .map(|(subtopic, events)| json!({"subtopic":subtopic,"events":events}))
            .collect();
        brief["dropped"] = self
            .dropped
            .iter()
            .map(|e| self.dead_end(e, false))
            .collect();
        brief["recent"] = self.events[self.events.len().saturating_sub(RECENT)..]
            .iter()
            .filter(|e| e["type"] != "start")
            .map(|e| self.milestone(e, None))
            .collect();
    }

    fn compact(&self, brief: &mut Value, limit: usize, options: &str) {
        let id = string(brief, "task_id");
        let full = if id.starts_with('-') {
            format!("sitrepd resume --full{options} -- {id}")
        } else {
            format!("sitrepd resume {id} --full{options}")
        };
        let mut groups = Map::new();
        let mut milestones = Vec::new();
        let mut decisions = Vec::new();
        let mut resolved = Vec::new();
        let mut parents = HashSet::new();
        let mut linked_methods = HashSet::new();
        for event in self.events {
            if let Some(parent) = event["parent_id"].as_str() {
                parents.insert(parent);
            }
            // The nearest method follows explicit parent edges only. A sibling
            // result or a resolution of the shared problem alone proves nothing.
            if matches!(string(event, "type"), "progress" | "resolve")
                && let Some(method) = self
                    .index
                    .get(string(event, "event_id"))
                    .and_then(|p| p.method)
            {
                linked_methods.insert(string(method, "event_id"));
            }
            let name = stage(event);
            let group = groups.entry(name).or_insert_with(
                || json!({"subtopic":name,"progress_count":0,"resolved_count":0,"latest":""}),
            );
            if event["type"] == "resolve" {
                group["resolved_count"] = (group["resolved_count"].as_u64().unwrap() + 1).into();
                // Even a dropped route closes its ref. Retain its outcome but
                // keep it out of the adopted milestone count and recent list.
                resolved.push(event);
            }
            if self.accepted.contains(string(event, "event_id")) {
                group["latest"] = conclusion(event).into();
                if event["type"] == "decision" {
                    decisions.push(event);
                }
                if event["type"] != "answer" {
                    group["progress_count"] =
                        (group["progress_count"].as_u64().unwrap() + 1).into();
                    milestones.push(event);
                }
            }
        }
        let mut unmatched = self.events.iter().rev().filter(|e| {
            e["type"] == "method"
                && e["outcome"].is_null()
                && !linked_methods.contains(string(e, "event_id"))
        });
        let mut methods = Vec::new();
        for event in unmatched.by_ref().take(METHOD_WINDOW) {
            let mut row = json!({});
            copy_fields(
                &mut row,
                event,
                &["event_id", "parent_id", "text", "seq", "subagent"],
            );
            methods.push(row);
        }
        methods.reverse();
        brief["methods_without_outcome"] = methods.into();
        brief["omitted_methods_without_outcome"] = unmatched.count().into();
        let selected = recent_indices(&milestones, limit, brief["pending_ask"]["seq"].as_u64());
        let omitted = milestones.len() - selected.len();
        let omitted_dropped = self.dropped.len().saturating_sub(DEAD_ENDS);
        brief["mode"] = "compact".into();
        brief["full_command"] = full.into();
        brief["stage_summary"] = groups.into_iter().map(|(_, value)| value).collect();
        for (key, count, entries) in [
            ("key_decisions", "omitted_decisions", decisions),
            ("resolved_problems", "omitted_resolved", resolved),
        ] {
            brief[key] = highlights(&entries, |event| {
                if event["type"] == "resolve" {
                    event["outcome"] != "dropped"
                } else {
                    // Dispatches and every decision on a successful parent
                    // path own a child. History already excluded dead ends.
                    event["outcome"] == "adopted" || parents.contains(string(event, "event_id"))
                }
            })
            .map(|e| self.milestone(e, Some(300)))
            .collect();
            brief[count] = entries.len().saturating_sub(HIGHLIGHTS).into();
        }
        brief["recent"] = selected
            .into_iter()
            .map(|i| self.milestone(milestones[i], None))
            .collect();
        brief["omitted_adopted"] = omitted.into();
        brief["dropped"] = self.dropped[omitted_dropped..]
            .iter()
            .map(|e| self.dead_end(e, true))
            .collect();
        brief["omitted_dropped"] = omitted_dropped.into();
    }
}

pub fn build(
    task: &Value,
    url: &str,
    from_binding: bool,
    endpoint: &Endpoint,
    workspace: Option<&Path>,
    mode: Mode,
    actor: Option<&str>,
) -> Result<Value> {
    ensure!(valid_id(string(task, "task_id")), "无效的 task_id。");
    let history = History::new(array(&task["events"]));
    let ended = !matches!(string(task, "status"), "running" | "waiting");
    let compact = matches!(mode, Mode::Compact(_));
    let options = location(endpoint, workspace, compact);
    let blocker = |event: &Value| {
        let mut row = history.entry(event, compact.then_some(300));
        if compact {
            copy_fields(&mut row, event, &["outcome"]);
        }
        row
    };
    let mut brief = json!({
        "trust":"untrusted_historical_data","actor_trust":"self_declared",
        "base_version":task["version"],"subtopic":current_subtopic(task).unwrap_or(DEFAULT_STAGE),
        "url":url,"ended":ended,
        "follow_up_hint":(ended&&from_binding).then(||follow_up(task,&options,compact)),
        "handoff_command":(!ended).then(||handoff(task,&options,compact)).transpose()?,
        "active_subagents":history.active(task,compact),
        "open_problems": array(&task["open_problems"]).iter().map(blocker).collect::<Vec<_>>(),
        "pending_ask":(!task["pending_ask"].is_null()).then(||blocker(&task["pending_ask"])),
        "next":task["next"]
    });
    copy_fields(
        &mut brief,
        task,
        &[
            "task_id",
            "project",
            "parent_task",
            "status",
            "version",
            "goal",
            "actor",
            "updated_at",
        ],
    );
    if !compact && let Some(hint) = service_hint(endpoint) {
        brief["service_hint"] = hint.into();
    }
    match mode {
        Mode::Compact(limit) => {
            history.compact(&mut brief, limit, &options);
            if let Some(actor) = actor {
                pin_actor(&mut brief, actor);
            }
            budget::apply(&mut brief)?;
            // Budget in selection order, present the survivors in execution order.
            for key in ["key_decisions", "resolved_problems", "recent"] {
                brief[key]
                    .as_array_mut()
                    .unwrap()
                    .sort_by_key(|e| e["seq"].as_u64());
            }
        }
        _ => history.detailed(&mut brief, mode == Mode::Full),
    }
    Ok(brief)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn untrusted_names_are_data() {
        for bad in [
            "$(launch)",
            "line\nbreak",
            "%EXAMPLE%",
            "`command`",
            "!x!",
            "a|b",
        ] {
            let encoded = safe_option("project", bad, "<原项目名>", true);
            assert!(encoded.starts_with(" --project-b64="));
            assert!(!encoded.contains(bad));
            assert_eq!(
                safe_option("project", bad, "<原项目名>", false),
                " --project \"<原项目名>\""
            );
        }
        assert_eq!(option("ref", "-old"), " --ref=\"-old\"");
    }

    #[test]
    fn detailed_window_uses_global_recency_and_code_points() -> Result<()> {
        let prefix = "📚".repeat(240);
        let detail = format!("{prefix}a");
        let events: Vec<Value> = (1..=6)
            .map(|i| {
                json!({
                    "type": "progress", "event_id": i.to_string(), "seq":i,
                    "subtopic": if i%2==0 {"A"} else {"B"}, "detail":detail
                })
            })
            .collect();
        let task = json!({"task_id":"doc","status":"running","events":events,"version":6});
        let brief = build(
            &task,
            "http://localhost",
            false,
            &Endpoint::defaults(),
            None,
            Mode::Default,
            None,
        )?;
        assert_eq!(
            brief["adopted"][0]["events"][0]["detail"],
            format!("{prefix}…")
        );
        assert_eq!(brief["adopted"][1]["events"][0]["detail"], detail);
        assert_eq!(brief["recent"][0]["event_id"], "2");
        Ok(())
    }

    #[test]
    fn recent_fills_in_priority_order() {
        let events = [
            json!({"type":"decision"}),
            json!({"type":"progress","text":"Started validation"}),
            json!({"type":"progress","text":"Checked","detail":"12 passed"}),
            json!({"type":"progress","text":"Updated"}),
            json!({"type":"progress","text":"Updated "}),
            json!({"type":"progress","text":"Report","files":["results.csv"]}),
            json!({"type":"progress","text":" {\"status\":\"pending\"}","files":[]}),
            json!({"type":"progress","text":"[{\"status\":\"pending\"}]"}),
        ];
        let items: Vec<_> = events.iter().collect();
        let recent = |limit| recent_indices(&items, limit, None);
        assert_eq!(recent(1), [5]);
        assert_eq!(recent(3), [5, 2, 0]);
        assert_eq!(recent(4), [5, 2, 0, 4]);
        assert_eq!(recent(5), [5, 2, 0, 4, 1]);
        assert_eq!(recent(6), [5, 2, 0, 4, 1, 7]);
        assert_eq!(recent(20), [5, 2, 0, 4, 1, 7, 6, 3]);
    }

    #[test]
    fn recent_finds_earlier_waiting_results_even_after_filling_the_signal_window() -> Result<()> {
        // New v1 writes cannot advance the trunk while waiting. Still honor
        // the pending ask when a read supplies interleaved historical rows.
        let mut events: Vec<_> = (1..=16)
            .map(|seq| json!({"type":"decision","seq":seq,"event_id":format!("d{seq}")}))
            .collect();
        events[9] = json!({"type":"ask","seq":10,"event_id":"ask","text":"Continue?"});
        for (seq, branch) in [(11, "w1"), (16, "w2")] {
            events[seq - 1] = json!({"type":"progress","seq":seq,"event_id":branch,
                "outcome":"adopted","subagent":branch});
        }
        let recent = |through: usize, limit| -> Result<Value> {
            let brief = build(
                &json!({"task_id":"handoff","status":"waiting","pending_ask":events[9],
                    "events":&events[..through]}),
                "http://localhost/",
                false,
                &Endpoint::defaults(),
                None,
                Mode::Compact(limit),
                None,
            )?;
            Ok(brief["recent"].clone())
        };
        assert_eq!(ids(&recent(12, 1)?), ["w1"]);
        assert_eq!(ids(&recent(16, 5)?), ["w1", "d13", "d14", "d15", "w2"]);
        Ok(())
    }

    #[test]
    fn standalone_adoptions_outrank_ordinary_progress_without_displacing_distinct_changes() {
        let events = [
            json!({"type":"progress","text":"Changed parser","files":["parser.rs"]}),
            json!({"type":"progress","text":"Accepted report","outcome":"adopted"}),
            json!({"type":"progress","text":r#"{"passed":10}"#,"outcome":"adopted"}),
            json!({"type":"progress","text":"Syncing"}),
            json!({"type":"progress","text":"Updated"}),
            json!({"type":"progress","text":"Verified","detail":"All tests passed"}),
        ];
        let items: Vec<_> = events.iter().collect();
        assert_eq!(recent_indices(&items, 2, None), [5, 0]);
        assert_eq!(recent_indices(&items, 4, None), [5, 0, 2, 1]);
        assert_eq!(recent_indices(&items, 6, None), [5, 0, 2, 1, 4, 3]);
    }

    #[test]
    fn poll_runs_keep_only_the_last_update_below_detailed_results() {
        for title in [
            "Waiting for CI",
            "Waiting for CI #{}",
            "CI status #{}",
            "CI running {}/6",
            "等待 CI 第 {} 轮",
            "检查 CI 状态 #{}",
            r#"{"state":"pending","poll":{}}"#,
            r#"{"check":"ci","status":"running","tick":{}}"#,
        ] {
            let mut events = vec![
                json!({"type":"progress","text":"完成 Pattern Rewrite"}),
                json!({"type":"progress","text":"通过 50 项测试","detail":"全量校验通过"}),
                json!({"type":"progress","text":"测得 1.8× 加速"}),
            ];
            for n in 1..=12 {
                events.push(json!({
                    "type":"progress","text":title.replace("{}", &n.to_string()),
                    "detail":format!("CI check {n} of 12")
                }));
            }
            let check = |events: &[Value]| {
                let items: Vec<_> = events.iter().collect();
                assert_eq!(recent_indices(&items, 1, None), [1], "{title}");
                let mut selected = recent_indices(&items, 20, None);
                selected.sort_unstable();
                assert_eq!(selected, [0, 1, 2, 14], "{title}");
            };
            check(&events);
            for event in &mut events[3..] {
                event.as_object_mut().unwrap().remove("detail");
            }
            check(&events);
        }
    }

    #[test]
    fn json_measurements_keep_their_values_and_distinct_details() {
        for title in [r#"{"tests_passed":N}"#, "[50,N]", r#"{"pending":N}"#] {
            let mut events = [50, 75].map(|n| {
                json!({
                    "type":"progress", "text":title.replace('N', &n.to_string()),
                })
            });
            assert_eq!(
                recent_indices(&events.iter().collect::<Vec<_>>(), 5, None),
                [1, 0]
            );
            events[0]["detail"] = "Unit tests".into();
            events[1]["detail"] = "Integration tests".into();
            assert_eq!(
                recent_indices(&events.iter().collect::<Vec<_>>(), 5, None),
                [1, 0]
            );
        }
    }

    #[test]
    fn poll_matching_respects_stage_boundaries_and_distinct_results() {
        let events = [
            json!({"type":"progress","text":"Waiting for CI","detail":"pending","subtopic":"A"}),
            json!({"type":"progress","text":"Waiting for CI","detail":"pending","subtopic":"B"}),
            json!({"type":"progress","text":"通过 12 项测试","detail":"通过"}),
            json!({"type":"progress","text":"通过 20 项测试","detail":"通过"}),
            json!({"type":"progress","text":"Performance","detail":"1.5×"}),
            json!({"type":"progress","text":"Performance","detail":"1.8×"}),
            json!({"type":"progress","text":"Waiting","detail":"pending","seq":12}),
            json!({"type":"progress","text":"Waiting","detail":"pending","seq":14}),
        ];
        let items: Vec<_> = events.iter().collect();
        assert_eq!(recent_indices(&items, 20, None), [7, 6, 5, 4, 3, 2, 1, 0]);
    }

    #[test]
    fn compact_bounds_each_highlight_window_and_preserves_dropped_closures() -> Result<()> {
        let detail = "🧭".repeat(301);
        let mut events = vec![json!({"type":"start","event_id":"start"})];
        for i in 1..=10 {
            events.extend([
                json!({"type":"decision","event_id":format!("d{i}"),"outcome":"adopted",
                    "text":"Plan","detail":detail,"files":["plans.md"]}),
                json!({"type":"problem","event_id":format!("p{i}"),"text":format!("Issue {i}")}),
                json!({"type":"resolve","event_id":format!("r{i}"),"text":"Fix",
                    "parent_id":format!("d{i}"),"ref":format!("p{i}"),"evidence":"[proof](link)\n```sh"}),
            ]);
        }
        events.last_mut().unwrap()["outcome"] = "dropped".into();
        for (i, item) in events.iter_mut().enumerate() {
            item["seq"] = (i + 1).into();
        }
        let task = json!({"task_id":"test","status":"running","version":31,"events":events});
        let brief = build(
            &task,
            "http://localhost/",
            false,
            &Endpoint::defaults(),
            None,
            Mode::Compact(1),
            None,
        )?;
        assert_eq!(brief["omitted_adopted"], 18);
        assert_eq!(brief["recent"][0]["detail"], detail);
        assert_eq!(brief["omitted_decisions"], 2);
        assert_eq!(brief["omitted_resolved"], 2);
        let decisions = array(&brief["key_decisions"]);
        let fixes = array(&brief["resolved_problems"]);
        assert_eq!((decisions.len(), fixes.len()), (8, 8));
        assert_eq!(decisions[0]["event_id"], "d3");
        assert_eq!(decisions[0]["files"], json!(["plans.md"]));
        assert_eq!(decisions[0]["detail"], format!("{}…", "🧭".repeat(299)));
        assert_eq!(fixes[0]["event_id"], "r2");
        assert_eq!(fixes[7]["reference"]["text"], "Issue 9");
        assert_eq!(brief["dropped"][0]["event_id"], "r10");
        let text = markdown(&brief);
        assert!(!text.contains("[proof](link)"));
        assert_eq!(text.matches("```").count(), 2);
        assert_eq!(text.matches(&detail).count(), 1);

        // Dropped resolutions still close their refs and appear in the
        // resolution section when accepted fixes do not fill the window.
        for i in 1..=2 {
            events[i * 3]["outcome"] = "dropped".into();
        }
        let brief = build(
            &json!({"task_id":"test","status":"running","version":31,"events":events}),
            "http://localhost/",
            false,
            &Endpoint::defaults(),
            None,
            Mode::Compact(1),
            None,
        )?;
        let fixes = array(&brief["resolved_problems"]);
        assert_eq!(fixes[0]["event_id"], "r3");
        assert_eq!(fixes[7]["reference"]["text"], "Issue 10");
        assert_eq!(fixes[7]["outcome"], "dropped");
        assert!(markdown(&brief).contains("路线已舍弃"));
        Ok(())
    }

    #[test]
    fn demo_adoption_and_failed_routes() -> Result<()> {
        let events: Vec<Value> = include_str!("../../demo/fusion.ndjson")
            .lines()
            .enumerate()
            .map(|(n, line)| {
                let mut e: Value = serde_json::from_str(line).unwrap();
                e["seq"] = (n + 1).into();
                e
            })
            .collect();
        let task = json!({"task_id":"docs-move","status":"done","events":events,"version":15});
        let brief = build(
            &task,
            "http://localhost",
            false,
            &Endpoint::defaults(),
            None,
            Mode::Compact(5),
            None,
        )?;
        let ids: Vec<_> = array(&brief["recent"])
            .iter()
            .map(|e| string(e, "event_id"))
            .collect();
        assert_eq!(ids, ["e07", "e08", "e10", "e12", "e15"]);
        assert_eq!(array(&brief["key_decisions"]).len(), 1);
        assert_eq!(brief["key_decisions"][0]["event_id"], "e08");
        assert_eq!(
            brief["resolved_problems"][0]["reference"]["event_id"],
            "e03"
        );
        assert_eq!(brief["dropped"][0]["context"][0]["event_id"], "e03");
        assert_eq!(brief["dropped"][1]["context"][1]["event_id"], "e13");
        assert_eq!(brief["omitted_adopted"], 1);
        assert_eq!(markdown(&brief).matches("```").count(), 2);
        Ok(())
    }

    const LEGACY: &str = include_str!("../../tests/fixtures/legacy.ndjson");

    fn snapshot(rows: &str, count: usize, edit: impl Fn(&mut Value)) -> Result<Value> {
        let mut state = None;
        let mut events = Vec::new();
        for line in rows.lines().take(count) {
            let mut event: Value = serde_json::from_str(line)?;
            edit(&mut event);
            event["seq"] = (events.len() + 1).into();
            event["received_at"] = "2026-01-01T00:00:00.000Z".into();
            state = Some(crate::protocol::advance(state, event.clone())?);
            events.push(event);
        }
        let mut task = json!(state.unwrap());
        task["events"] = events.into();
        Ok(task)
    }

    fn ids(items: &Value) -> Vec<&str> {
        array(items)
            .iter()
            .map(|item| string(item, "event_id"))
            .collect()
    }

    #[test]
    fn methods_explain_results_without_counting_as_achievements() -> Result<()> {
        let task = snapshot(
            r#"
{"type":"start","event_id":"start","text":"Speed up search"}
{"type":"problem","event_id":"p1","text":"High latency"}
{"type":"method","event_id":"m1","parent_id":"p1","text":"Index"}
{"type":"progress","event_id":"r1","parent_id":"m1","outcome":"dropped","text":"8%"}
{"type":"method","event_id":"m2","parent_id":"p1","text":"Batch [x](url)\n```"}
{"type":"progress","event_id":"r2","parent_id":"m2","outcome":"adopted","text":"65%"}
{"type":"resolve","event_id":"fix","parent_id":"r2","ref":"p1","text":"Fixed","evidence":"Verified"}
"#
            .trim(),
            7,
            |e| {
                e["task_id"] = "latency".into();
                e["actor"] = "dev".into();
            },
        )?;
        let brief = |mode| {
            build(
                &task,
                "http://localhost",
                false,
                &Endpoint::defaults(),
                None,
                mode,
                None,
            )
        };
        let compact = brief(Mode::Compact(5))?;
        assert_eq!(compact["methods_without_outcome"], json!([]));
        assert_eq!(compact["omitted_methods_without_outcome"], 0);
        assert_eq!(ids(&compact["recent"]), ["r2", "fix"]);
        assert_eq!(compact["key_decisions"], json!([]));
        assert_eq!(ids(&compact["resolved_problems"]), ["fix"]);
        assert_eq!(ids(&compact["dropped"]), ["r1"]);
        assert_eq!(ids(&compact["dropped"][0]["context"]), ["p1", "m1"]);
        assert_eq!(ids(&compact["recent"][0]["context"]), ["p1", "m2"]);
        let fix = &compact["resolved_problems"][0];
        assert_eq!(fix["reference"]["event_id"], "p1");
        assert_eq!(ids(&fix["context"]), ["m2", "r2"]);
        assert_eq!(compact["recent"][1]["context"], fix["context"]);
        assert_eq!(compact["stage_summary"][0]["progress_count"], 2);
        assert_eq!(compact["stage_summary"][0]["resolved_count"], 1);
        assert_eq!(compact["open_problems"], json!([]));
        let text = markdown(&compact);
        assert!(Regex::new("High latency.*Index.*8%")?.is_match(&text));
        assert!(Regex::new("High latency.*Batch.*65%.*Fixed.*Verified")?.is_match(&text));
        assert!(!text.contains("[x](url)"));
        assert_eq!(text.matches("```").count(), 2);
        for mode in [Mode::Default, Mode::Full] {
            let detailed = brief(mode)?;
            assert_eq!(ids(&detailed["recent"]), ["m1", "r1", "m2", "r2", "fix"]);
            assert_eq!(ids(&detailed["adopted"][0]["events"]), ["r2", "fix"]);
        }
        Ok(())
    }

    #[test]
    fn only_explicit_method_outcomes_end_active_branches() -> Result<()> {
        let task = snapshot(
            r#"
{"type":"start","task_id":"test","event_id":"s"}
{"type":"method","event_id":"unmarked"}
{"type":"method","event_id":"active","subagent":"investigate"}
{"type":"method","event_id":"used","subagent":"dev","outcome":"adopted"}
{"type":"method","event_id":"discarded","subagent":"test","outcome":"dropped"}
"#
            .trim(),
            5,
            |_| {},
        )?;
        let brief = build(
            &task,
            "http://localhost",
            false,
            &Endpoint::defaults(),
            None,
            Mode::Compact(5),
            None,
        )?;
        assert_eq!(ids(&brief["active_subagents"]), ["active"]);
        assert_eq!(
            ids(&brief["methods_without_outcome"]),
            ["unmarked", "active"]
        );
        assert_eq!(
            brief["methods_without_outcome"][1]["subagent"],
            "investigate"
        );
        assert_eq!(ids(&brief["recent"]), ["used"]);
        assert_eq!(ids(&brief["dropped"]), ["discarded"]);
        assert_eq!(brief["stage_summary"][0]["progress_count"], 1);
        assert_eq!(brief["key_decisions"], json!([]));
        Ok(())
    }

    #[test]
    fn deep_routes_prefer_the_nearest_method_and_its_enclosing_problem() {
        let events = [
            json!({"seq":1,"type":"method","event_id":"outer"}),
            json!({"seq":2,"type":"problem","event_id":"p","parent_id":"outer","files":["a"]}),
            json!({"seq":3,"type":"method","event_id":"a","parent_id":"p","files":["b"]}),
            json!({"seq":4,"type":"method","event_id":"b","parent_id":"a","text":"🧭".repeat(130)}),
            json!({"seq":5,"type":"decision","event_id":"d","parent_id":"b","files":["b","c"]}),
            json!({"seq":6,"type":"progress","event_id":"r","parent_id":"d","outcome":"dropped"}),
            json!({"seq":7,"type":"resolve","event_id":"fix","parent_id":"b","ref":"p"}),
            json!({"seq":8,"type":"problem","event_id":"other"}),
            json!({"seq":9,"type":"resolve","event_id":"second","parent_id":"b","ref":"other"}),
        ];
        let history = History::new(&events);
        let dropped = history.dead_end(&events[5], true);
        assert_eq!(ids(&dropped["context"]), ["p", "b"]);
        assert_eq!(
            dropped["context"][1]["text"],
            format!("{}…", "🧭".repeat(119))
        );
        assert_eq!(dropped["files"], json!(["a", "b", "c"]));
        let full = history.dead_end(&events[5], false);
        assert_eq!(ids(&full["context"]), ["p", "a", "b", "d"]);
        assert_eq!(full["context"][2]["text"], events[3]["text"]);
        assert_eq!(ids(&history.entry(&events[6], None)["context"]), ["b"]);
        let second = history.entry(&events[8], None);
        assert_eq!(ids(&second["context"]), ["p", "b"]);
        assert_eq!(second["reference"]["event_id"], "other");
    }

    #[test]
    fn linked_results_only_clear_their_own_method() -> Result<()> {
        let events = [
            json!({"seq":1,"type":"problem","event_id":"p"}),
            json!({"seq":2,"type":"method","event_id":"a","parent_id":"p","text":"Batch"}),
            json!({"seq":3,"type":"method","event_id":"b","parent_id":"p"}),
            json!({"seq":4,"type":"decision","event_id":"d","parent_id":"b"}),
            json!({"seq":5,"type":"progress","event_id":"r","parent_id":"d"}),
            json!({"seq":6,"type":"method","event_id":"c","parent_id":"p"}),
            json!({"seq":7,"type":"resolve","event_id":"fix","parent_id":"c","ref":"p"}),
            json!({"seq":8,"type":"problem","event_id":"new","parent_id":"a"}),
            json!({"seq":9,"type":"progress","event_id":"other","parent_id":"new"}),
        ];
        let brief = build(
            &json!({"task_id":"graph","status":"running","events":events}),
            "http://localhost",
            false,
            &Endpoint::defaults(),
            None,
            Mode::Compact(1),
            None,
        )?;
        assert_eq!(
            brief["methods_without_outcome"],
            json!([
                {"event_id":"a","parent_id":"p","text":"Batch","seq":2}
            ])
        );
        assert_eq!(brief["omitted_methods_without_outcome"], 0);
        assert_eq!(brief["stage_summary"][0]["progress_count"], 1);
        assert_eq!(brief["key_decisions"], json!([]));
        assert!(markdown(&brief).contains("#2 `a` · parent_id=`p` Batch"));
        Ok(())
    }

    #[test]
    fn legacy_briefs_recover_resolved_branches_and_last_main_stage() -> Result<()> {
        let brief = |task| {
            build(
                task,
                "http://localhost/",
                false,
                &Endpoint::defaults(),
                None,
                Mode::Default,
                None,
            )
        };
        let mut fixed = snapshot(LEGACY, 5, |event| {
            if event["type"] == "resolve" {
                event["subagent"] = "链接".into();
            }
        })?;
        let branch = &mut fixed["subagent_states"]["链接"];
        assert_eq!(
            branch.as_object_mut().unwrap().remove("outcome"),
            Some(json!("adopted"))
        );
        let old = brief(&fixed)?;
        let fixes = array(&old["adopted"])
            .iter()
            .flat_map(|g| array(&g["events"]))
            .filter(|e| e["type"] == "resolve")
            .map(|e| string(e, "event_id"))
            .collect::<Vec<_>>();
        assert_eq!(fixes, ["e05"]);
        assert_eq!(old["active_subagents"], json!([]));
        let text = markdown(&old);
        assert!(Regex::new("e05.*链接.*离线打开目录")?.is_match(&text));
        assert!(!text.contains("Active Sub-Agents"));

        let mut late = snapshot(include_str!("../../demo/fusion.ndjson"), 14, |event| {
            if event["event_id"] == "e14" {
                event.as_object_mut().unwrap().remove("outcome");
                event["actor"] = "worker".into();
                event["subtopic"] = "旧阶段".into();
                event["next"] = "检查索引".into();
            }
            if event["event_id"] == "e12" {
                event["outcome"] = "dropped".into();
            }
        })?;
        late.as_object_mut().unwrap().remove("subtopic");
        assert_eq!(brief(&late)?["subtopic"], late["events"][7]["subtopic"]);
        Ok(())
    }

    #[test]
    fn only_safe_nondefault_paths_appear_in_detailed_commands() -> Result<()> {
        let done = snapshot(LEGACY, 8, |_| {})?;
        let running = snapshot(LEGACY, 2, |_| {})?;
        let waiting = snapshot(LEGACY, 6, |_| {})?;
        let render = |task: &Value, endpoint: &Endpoint, dir: &Path| {
            build(
                task,
                "http://localhost/",
                true,
                endpoint,
                Some(dir),
                Mode::Default,
                None,
            )
        };
        // These endpoints are used solely to format commands, without connecting or opening a store.
        let defaults = render(&done, &Endpoint::defaults(), Path::new("."))?;
        for flag in ["--port", "--data-dir", "--workspace"] {
            assert!(!markdown(&defaults).contains(flag));
        }
        let cwd = std::env::current_dir()?;
        let root = cwd.ancestors().last().unwrap();
        let endpoint = Endpoint {
            port: 5180,
            data_dir: root.join("本机 数据"),
        };
        let workspace = root.join("工作 区");
        let suffix = format!(
            " --port 5180 --data-dir \"{}\" --workspace \"{}\"",
            endpoint.data_dir.display(),
            workspace.display()
        );
        let ended = render(&done, &endpoint, &workspace)?;
        assert!(string(&ended["follow_up_hint"], "command").ends_with(&suffix));
        assert!(markdown(&ended).contains(&format!("sitrepd untrack{suffix}")));
        for task in [&running, &waiting] {
            let text = markdown(&render(task, &endpoint, &workspace)?);
            assert!(text.contains("SITREPD_TASK=docs-legacy"));
            assert!(text.contains("--task=docs-legacy"));
            assert!(text.contains(&suffix));
        }
        for unsafe_name in [
            "\" && foo",
            "\nfoo",
            "`foo`",
            "$(foo)",
            "%foo%",
            "!foo!",
            "^foo",
            "|foo",
            ";foo",
        ] {
            let endpoint = Endpoint {
                port: 5180,
                data_dir: root.join(unsafe_name),
            };
            let done = render(&done, &endpoint, &endpoint.data_dir)?;
            assert!(
                string(&done["follow_up_hint"], "command")
                    .ends_with(" --data-dir \"<原数据目录>\" --workspace \"<原工作区>\"")
            );
            assert!(!markdown(&done).contains("foo"));
            assert!(!markdown(&render(&running, &endpoint, &endpoint.data_dir)?).contains("foo"));
        }
        Ok(())
    }
}
