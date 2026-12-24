//! v1 wire validation and task transitions. Stored event JSON is an identity key.
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value, json};

pub const MAX_BYTES: usize = 16_384;
pub const MAX_SAFE: u64 = (1 << 53) - 1;
pub(crate) const DEFAULT_STAGE: &str = "默认阶段";

pub(crate) fn stage_name(event: &Value) -> Option<&str> {
    event["subtopic"]
        .as_str()
        .or_else(|| event["session"].as_str())
}

#[derive(Clone, Debug, thiserror::Error)]
#[error("{status} {code} · {message}")]
pub struct AppError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub version: Option<u64>,
}

impl AppError {
    pub fn new(status: u16, code: &str, message: &str) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            version: None,
        }
    }

    pub(crate) fn internal() -> Self {
        Self::new(500, "INTERNAL_ERROR", "服务处理失败，请稍后重试")
    }
}

pub fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && !matches!(id, "." | "..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

pub fn valid_text(text: &str, limit: usize) -> bool {
    // ECMAScript \s includes BOM and excludes NEXT LINE (unlike Rust).
    text.encode_utf16().count() <= limit
        && text
            .chars()
            .any(|c| c == '\u{85}' || (!c.is_whitespace() && c != '\u{feff}'))
}

pub fn safe_integer(value: &Value) -> Option<u64> {
    // JSON.parse treats 1.0, 1e0 and 1 as the same number, and -0 as 0.
    let n = value.as_f64()?;
    (n.fract() == 0. && (0.0..=MAX_SAFE as f64).contains(&n)).then_some(n as u64)
}

pub(crate) fn assert_main_control(input: &Value) -> Result<(), AppError> {
    if matches!(input["type"].as_str(), Some("finish" | "ask" | "answer"))
        && input.get("subagent").is_some()
    {
        return Err(AppError::new(
            403,
            "SUBAGENT_FORBIDDEN",
            "子 Agent 不能直接结束主任务或变更主任务待答状态，请提交分支进展并由主 Agent 汇总",
        ));
    }
    Ok(())
}

fn invalid(field: &str) -> AppError {
    let message = if field.is_empty() {
        "事件格式错误或包含不允许的字段".to_owned()
    } else {
        format!("请检查字段 {field} 的类型、长度或取值")
    };
    AppError::new(400, "INVALID_EVENT", &message)
}

pub fn parse_event(input: &Value) -> Result<Value, AppError> {
    parse_payload(input).map(|(event, _)| event)
}

pub(crate) fn parse_payload(input: &Value) -> Result<(Value, String), AppError> {
    if input["event_id"].as_str().is_some_and(reserved_event_id) {
        return Err(invalid("event_id"));
    }
    assert_main_control(input)?;
    canonical_payload(input)
}

pub(crate) fn reserved_event_id(id: &str) -> bool {
    id.starts_with("ro-fin-") || id.starts_with("ro-st-")
}

pub(crate) fn valid_rollover_request(id: &str) -> bool {
    valid_id(id) && !crate::security::unsafe_diagnostic(id)
}

/// A changed session must hit the original task and finish slots, but
/// must never be able to recover links using the original start slot.
pub(crate) fn rollover_ids(
    source: &str,
    request: &str,
    claim: Option<&str>,
) -> (String, String, String) {
    use crate::security::config_guard::hash;
    let key = format!("{}:{source}\0{request}", source.len());
    let id = |prefix: &str, domain: &str, suffix: &str| {
        let input = format!("sitrepd:rollover:{domain}:v1\0{key}{suffix}");
        format!("{prefix}{}", &hash(input.as_bytes())[..32])
    };
    let suffix = claim.map(|s| format!("\0{s}")).unwrap_or_default();
    (
        id("ro-", "task", ""),
        id("ro-fin-", "finish", ""),
        id("ro-st-", "start", &suffix),
    )
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Rollover {
    pub v: u64,
    pub request_id: String,
    pub task_id: String,
    pub base_version: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_database_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_claim: Option<String>,
    pub actor: String,
    pub summary: String,
    pub evidence: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_parent_id: Option<String>,
    pub goal: String,
    pub next: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtopic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

impl Rollover {
    pub(crate) fn parse(input: &Value) -> Result<Self, AppError> {
        fn has_subagent(value: &Value) -> bool {
            match value {
                Value::Object(m) => m.contains_key("subagent") || m.values().any(has_subagent),
                Value::Array(a) => a.iter().any(has_subagent),
                _ => false,
            }
        }
        if has_subagent(input) {
            return Err(AppError::new(
                403,
                "SUBAGENT_FORBIDDEN",
                "子 Agent 不能切换主任务",
            ));
        }
        if input
            .as_object()
            .is_some_and(|m| m.values().any(Value::is_null))
        {
            return Err(invalid(""));
        }
        let request: Self = serde_json::from_value(input.clone()).map_err(|_| invalid(""))?;
        if request.v != 1 {
            return Err(invalid("v"));
        }
        if !valid_rollover_request(&request.request_id) {
            return Err(invalid("request_id"));
        }
        if !(1..MAX_SAFE).contains(&request.base_version) {
            return Err(invalid("base_version"));
        }
        for field in ["expected_database_id", "session_claim"] {
            if input[field]
                .as_str()
                .is_some_and(|v| !crate::security::auth::hex(v, 32))
            {
                return Err(invalid(field));
            }
        }
        // Check caller-supplied v1 fields before a client touches the workspace.
        // The store revalidates both canonical payloads with inherited fields.
        let (finish, mut start) = request.events(None, None);
        // The raw HTTP project is an assertion about the source. Compare
        // it only after the store checks both projects' current policies.
        start.as_object_mut().unwrap().shift_remove("project");
        canonical_payload(&finish)?;
        canonical_payload(&start)?;
        Ok(request)
    }

    pub(crate) fn events(&self, project: Option<&str>, phase: Option<&str>) -> (Value, Value) {
        let (new, finish_id, start_id) = rollover_ids(
            &self.task_id,
            &self.request_id,
            self.session_claim.as_deref(),
        );
        let mut finish = json!({
            "v":1, "task_id":self.task_id, "event_id":finish_id, "actor":self.actor,
            "base_version":self.base_version, "type":"finish", "result":"done",
            "text":self.summary, "evidence":self.evidence, "detail":self.finish_detail,
            "files":self.finish_files, "parent_id":self.finish_parent_id,
            "subtopic":phase.filter(|s| valid_text(s, 64))
        });
        let mut start = json!({
            "v":1, "task_id":new, "event_id":start_id, "actor":self.actor,
            "base_version":0, "type":"start", "parent_task":self.task_id,
            "project":self.project.as_deref().or(project), "text":self.goal,
            "next":self.next, "detail":self.detail, "files":self.files, "subtopic":self.subtopic
        });
        for event in [&mut finish, &mut start] {
            event.as_object_mut().unwrap().retain(|_, v| !v.is_null());
        }
        (finish, start)
    }
}

/// Pre-v0.2.0 receipts could label main controls with a subagent. Validate
/// their full payload without turning a historical receipt into a write.
pub(crate) fn validate_stored_event(event: &Value) -> Result<(), AppError> {
    let mut payload = event.clone();
    let fields = payload.as_object_mut().ok_or_else(|| invalid(""))?;
    fields.shift_remove("seq");
    fields.shift_remove("received_at");
    canonical_payload(&payload).map(drop)
}

/// Every permitted field appears once, in the exact v1 Zod schema order.
/// Original SQLite payloads are compared byte for byte, including escapes.
pub(crate) fn canonical_payload(input: &Value) -> Result<(Value, String), AppError> {
    let input = input.as_object().ok_or_else(|| invalid(""))?;
    if input.get("v").is_some_and(|v| safe_integer(v) != Some(1)) {
        return Err(AppError::new(400, "UNSUPPORTED_VERSION", "仅支持协议 v=1"));
    }
    let common = [
        "v",
        "task_id",
        "event_id",
        "actor",
        "session",
        "subtopic",
        "base_version",
        "text",
        "detail",
        "files",
    ];
    let fields: &[&str] = match input.get("type").and_then(Value::as_str) {
        Some("start") => &["next", "type", "project", "parent_task"],
        Some("progress" | "problem" | "decision" | "method") => {
            &["parent_id", "subagent", "next", "outcome", "type"]
        }
        Some("resolve") => &[
            "parent_id",
            "subagent",
            "next",
            "outcome",
            "type",
            "ref",
            "evidence",
        ],
        Some("ask") => &["parent_id", "subagent", "next", "type"],
        Some("answer") => &["parent_id", "subagent", "next", "type", "ref"],
        Some("finish") => &["parent_id", "subagent", "type", "result", "evidence"],
        _ => return Err(invalid("type")),
    };

    let mut event = Map::with_capacity(input.len());
    for &name in common.iter().chain(fields) {
        let Some(value) = input.get(name) else {
            if matches!(
                name,
                "session"
                    | "subtopic"
                    | "detail"
                    | "files"
                    | "project"
                    | "parent_task"
                    | "parent_id"
                    | "subagent"
                    | "outcome"
            ) || (name == "evidence" && input["type"] == "finish")
            {
                continue;
            }
            return Err(invalid(name));
        };
        let s = value.as_str();
        let valid = match name {
            "v" | "base_version" => {
                let n = safe_integer(value).ok_or_else(|| invalid(name))?;
                event.insert(name.into(), n.into());
                continue;
            }
            "task_id" | "event_id" | "session" | "parent_id" | "ref" | "parent_task" => {
                s.is_some_and(valid_id)
            }
            "actor" | "subtopic" | "project" | "subagent" => s.is_some_and(|t| valid_text(t, 64)),
            "text" | "next" | "evidence" => s.is_some_and(|t| valid_text(t, 1000)),
            "detail" => s.is_some_and(|t| valid_text(t, 4000)),
            "files" => value.as_array().is_some_and(|files| {
                files.len() <= 20
                    && files
                        .iter()
                        .all(|f| f.as_str().is_some_and(|t| valid_text(t, 256)))
            }),
            "outcome" => matches!(s, Some("adopted" | "dropped")),
            "result" => matches!(s, Some("done" | "failed" | "cancelled")),
            "type" => true,
            _ => unreachable!("field missing from v1 schema"),
        };
        if !valid {
            return Err(invalid(name));
        }
        event.insert(name.into(), value.clone());
    }
    if event.len() != input.len() {
        return Err(invalid(""));
    }
    if event.get("result").is_some_and(|r| r == "done") && !event.contains_key("evidence") {
        return Err(invalid("evidence"));
    }
    let event = Value::Object(event);
    let payload = event.to_string();
    if payload.len() > MAX_BYTES {
        return Err(AppError::new(
            413,
            "PAYLOAD_TOO_LARGE",
            "单条简报不能超过 16 KiB",
        ));
    }
    Ok((event, payload))
}

// An absent key needs reconstruction. Explicit null means an established,
// unnamed phase, so replaying the branch history would change its meaning.
fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct ProblemCounts {
    pub open: usize,
    pub closed: u64,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct Snapshot {
    pub task_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_task: Option<String>,
    pub version: u64,
    pub goal: String,
    pub actor: String,
    #[serde(default, deserialize_with = "present")]
    pub subtopic: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub subagent_states: Map<String, Value>,
    pub status: String,
    pub next: Option<String>,
    pub started_at: String,
    pub updated_at: String,
    pub open_problems: Vec<Value>,
    pub pending_ask: Option<Value>,
    pub last_event: Value,
    #[serde(default, deserialize_with = "present")]
    pub last_stage: Option<Option<String>>,
    pub stage_count: Option<u64>,
    pub problem_counts: Option<ProblemCounts>,
}

pub(crate) fn branch_state(event: &Value) -> Value {
    let mut result = Map::new();
    for key in ["event_id", "seq", "actor", "text", "next"] {
        result.insert(key.into(), event[key].clone());
    }
    if let Some(outcome) = event.get("outcome") {
        result.insert("outcome".into(), outcome.clone());
    } else if event["type"] == "resolve" {
        result.insert("outcome".into(), "adopted".into());
    }
    result.insert("updated_at".into(), event["received_at"].clone());
    Value::Object(result)
}

impl Snapshot {
    /// Canvas stage boundaries follow attachments, independently of who
    /// updates the main plan. A -> B -> A is three stages on the trunk.
    pub(crate) fn tally(&mut self, event: &Value) {
        let attached = event.get("parent_id").is_some()
            || event.get("ref").is_some()
            || event.get("subagent").is_some();
        if !attached || self.last_stage.is_none() {
            let stage = stage_name(event);
            // Missing means no frame yet. JSON null is an existing unnamed frame.
            if self.last_stage.as_ref().is_none_or(|last| {
                last.as_deref().unwrap_or(DEFAULT_STAGE) != stage.unwrap_or(DEFAULT_STAGE)
            }) {
                *self.stage_count.get_or_insert(0) += 1;
                self.last_stage = Some(stage.map(str::to_owned));
            }
        }
        let counts = self.problem_counts.get_or_insert_with(Default::default);
        counts.open = self.open_problems.len();
        counts.closed += u64::from(event["type"] == "resolve");
    }

    pub(crate) fn summary(&self) -> Value {
        let mut result = json!({
            "task_id": self.task_id, "goal": self.goal, "actor": self.actor, "version": self.version,
            "status": self.status, "updated_at": self.updated_at, "started_at": self.started_at,
        });
        if let Some(project) = &self.project {
            result["project"] = json!(project);
        }
        if let Some(parent) = &self.parent_task {
            result["parent_task"] = json!(parent);
        }
        result["next"] = json!(self.next);
        result["stage_count"] = json!(self.stage_count);
        if let Some(counts) = &self.problem_counts {
            result["open_problems"] = json!(counts.open);
            result["closed_problems"] = json!(counts.closed);
        }
        if self.status == "done"
            && self.last_event["type"] == "finish"
            && let Some(proof) = self.last_event["evidence"].as_str()
        {
            result["evidence"] = if proof.chars().count() > 120 {
                Value::String(proof.chars().take(119).chain(['…']).collect())
            } else {
                Value::from(proof)
            };
        }
        result
    }
}

/// Called only for new event IDs after version and parent checks.
pub(crate) fn advance(previous: Option<Snapshot>, event: Value) -> Result<Snapshot, AppError> {
    assert_main_control(&event)?;
    let kind = event["type"].as_str().ok_or_else(|| invalid("type"))?;
    let field = |key: &str| event[key].as_str().map(str::to_owned);
    // The v1 parser only permits subagent on branch events.
    let subagent = field("subagent");
    let mut state = match previous {
        None if kind == "start" => Snapshot {
            task_id: field("task_id").unwrap_or_default(),
            project: field("project"),
            parent_task: field("parent_task"),
            goal: field("text").unwrap_or_default(),
            started_at: field("received_at").unwrap_or_default(),
            ..Default::default()
        },
        None => {
            return Err(AppError::new(
                404,
                "TASK_NOT_FOUND",
                "请先使用 start 创建任务",
            ));
        }
        Some(s) if !matches!(s.status.as_str(), "running" | "waiting") => {
            return Err(AppError::new(409, "TASK_ENDED", "已结束的任务不能追加简报"));
        }
        Some(_) if kind == "start" => {
            return Err(AppError::new(
                409,
                "TASK_EXISTS",
                "任务已创建，请使用新的 task_id 或同步已有任务",
            ));
        }
        Some(s)
            if s.status == "waiting"
                && subagent.is_none()
                && kind != "answer"
                && (kind != "finish" || event["result"] == "done") =>
        {
            return Err(AppError::new(
                409,
                "WAITING_FOR_ANSWER",
                "待答期间只可答复、失败或取消",
            ));
        }
        Some(s) => s,
    };

    match kind {
        "answer" if state.pending_ask.as_ref().map(|ask| &ask["event_id"]) != event.get("ref") => {
            return Err(AppError::new(
                409,
                "INVALID_REF",
                "ref 必须指向当前待答的 ask",
            ));
        }
        "problem" => state.open_problems.push(event.clone()),
        "resolve" => {
            let count = state.open_problems.len();
            state
                .open_problems
                .retain(|p| p["event_id"] != event["ref"]);
            if state.open_problems.len() == count {
                return Err(AppError::new(
                    409,
                    "INVALID_REF",
                    "ref 必须指向本任务尚未解决的 problem",
                ));
            }
        }
        "finish" if event["result"] == "done" && !state.open_problems.is_empty() => {
            return Err(AppError::new(
                409,
                "OPEN_PROBLEMS",
                "尚有未解决的问题，不能标为完成",
            ));
        }
        _ => {}
    }
    if let Some(agent) = subagent {
        state.subagent_states.insert(agent, branch_state(&event));
    } else {
        // A branch can change the shared problem list, never the pending question.
        state.status = match kind {
            "finish" => field("result").unwrap_or_default(),
            "ask" => "waiting".into(),
            _ => "running".into(),
        };
        state.pending_ask = (kind == "ask").then(|| event.clone());
        state.actor = field("actor").unwrap_or_default();
        state.next = field("next");
        // Handoffs remember the last named main phase even if an unnamed
        // report opens a default frame on the canvas.
        if let Some(phase) = stage_name(&event) {
            state.subtopic = Some(Some(phase.to_owned()));
        } else {
            state.subtopic.get_or_insert(None);
        }
    }
    state.version = event["seq"].as_u64().ok_or_else(AppError::internal)?;
    state.updated_at = field("received_at").unwrap_or_default();
    state.tally(&event);
    state.last_event = event;
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start() -> Value {
        json!({"type":"start", "event_id":"e1", "task_id":"t", "actor":"codex",
            "next":"检查", "text":"迁移", "v":1.0, "base_version":-0.0})
    }

    #[test]
    fn canonical_v1_wire_bytes() {
        let (_, payload) = parse_payload(&start()).unwrap();
        assert_eq!(payload.len(), 117);
        assert_eq!(
            payload,
            r#"{"v":1,"task_id":"t","event_id":"e1","actor":"codex","base_version":0,"text":"迁移","next":"检查","type":"start"}"#
        );
        let event = json!({"type":"resolve","ref":"problem","evidence":"\u{1}\n","next":"n",
            "outcome":"adopted","subagent":"__proto__","parent_id":"-id","files":[],
            "detail":" 😀 ","text":"x","subtopic":"A","session":"s","actor":"a",
            "v":1,"base_version":MAX_SAFE,"task_id":"t","event_id":"e"});
        let (_, encoded) = parse_payload(&event).unwrap();
        assert_eq!(
            encoded,
            r#"{"v":1,"task_id":"t","event_id":"e","actor":"a","session":"s","subtopic":"A","base_version":9007199254740991,"text":"x","detail":" 😀 ","files":[],"parent_id":"-id","subagent":"__proto__","next":"n","outcome":"adopted","type":"resolve","ref":"problem","evidence":"\u0001\n"}"#
        );
    }

    #[test]
    fn method_has_exact_branch_fields_and_wire_order() {
        let event = json!({"type":"method","outcome":"adopted","next":"measure",
            "subagent":"worker","parent_id":"p","files":["a.sql"],"detail":"🧭",
            "text":"batch","base_version":2,"subtopic":"A","session":"s",
            "actor":"a","event_id":"m","task_id":"t","v":1});
        assert_eq!(
            parse_payload(&event).unwrap().1,
            r#"{"v":1,"task_id":"t","event_id":"m","actor":"a","session":"s","subtopic":"A","base_version":2,"text":"batch","detail":"🧭","files":["a.sql"],"parent_id":"p","subagent":"worker","next":"measure","outcome":"adopted","type":"method"}"#
        );
        for field in ["ref", "evidence", "result", "project", "parent_task"] {
            let mut invalid = event.clone();
            invalid[field] = "done".into();
            assert_eq!(parse_event(&invalid).unwrap_err().code, "INVALID_EVENT");
        }
        for field in ["text", "next"] {
            let mut missing = event.clone();
            missing.as_object_mut().unwrap().shift_remove(field);
            assert_eq!(parse_event(&missing).unwrap_err().code, "INVALID_EVENT");
        }
    }

    #[test]
    fn code_units_whitespace_and_size() {
        let mut event = start();
        event["actor"] = "🧭".repeat(32).into();
        event["detail"] = "字".repeat(4000).into();
        event["text"] = "\u{85}".into();
        assert!(parse_event(&event).is_ok());
        event["files"] = json!(vec!["字".repeat(256); 20]);
        assert_eq!(parse_event(&event).unwrap_err().code, "PAYLOAD_TOO_LARGE");
        for (field, value) in [
            ("actor", json!("🧭".repeat(33))),
            ("project", json!("\t\u{feff} ")),
            ("files", json!([" "])),
            ("files", json!(vec!["x"; 21])),
            ("files", json!(["x".repeat(257)])),
            ("detail", json!("a".repeat(4001))),
            ("text", json!("😀".repeat(501))),
            ("session", Value::Null),
            ("event_id", json!("..")),
            ("task_id", json!("t\n")),
            ("task_id", json!("/")),
            ("parent_task", json!("a".repeat(129))),
            ("base_version", json!(MAX_SAFE + 1)),
            ("base_version", json!(0.5)),
            ("base_version", json!("-1")),
            ("subagent", json!("branch")),
            ("__proto__", json!({})),
        ] {
            let mut event = start();
            event[field] = value;
            assert_eq!(
                parse_event(&event).unwrap_err().code,
                "INVALID_EVENT",
                "{field}"
            );
        }
    }

    #[test]
    fn branch_control_is_forbidden_even_before_validation() {
        let mut first = start();
        first["seq"] = json!(1);
        first["received_at"] = json!("2026-01-01T00:00:00.000Z");
        let state = advance(None, first).unwrap();
        for kind in ["ask", "answer", "finish"] {
            let stored = json!({
                "type":kind, "subagent":"worker", "v":1, "task_id":"t", "base_version":1,
                "event_id":"e2", "seq":2, "actor":"worker", "text":"branch",
                "received_at":"2026-01-01T00:00:01.000Z"
            });
            let Err(error) = advance(Some(state.clone()), stored) else {
                panic!("accepted {kind} from a subagent")
            };
            assert_eq!(error.status, 403);
            assert_eq!(error.code, "SUBAGENT_FORBIDDEN");
            assert_eq!(
                error.message,
                "子 Agent 不能直接结束主任务或变更主任务待答状态，请提交分支进展并由主 Agent 汇总"
            );
            for name in [json!("agent"), json!(""), Value::Null] {
                let event = json!({"v":2, "type":kind, "subagent":name});
                assert_eq!(parse_event(&event).unwrap_err().code, "SUBAGENT_FORBIDDEN");
                assert!(matches!(
                    advance(None, event),
                    Err(AppError { status: 403, .. })
                ));
            }
        }
        assert_eq!(
            parse_event(&json!({"v":null})).unwrap_err().code,
            "UNSUPPORTED_VERSION"
        );
    }
}
