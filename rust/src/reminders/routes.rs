use super::{Context, field, signals::normalize};
use crate::{protocol::stage_name, security::request_task_id};
use serde_json::{Value, json};
use std::sync::Arc;

type Event = Arc<Value>;

pub(crate) struct Route {
    pub(super) start: Event,
    pub(super) dropped: Event,
    problem: Option<Event>,
    approach: Option<Event>,
}

// Follow explicit links only. The lookup provides policy-screened parents,
// including links between the three reports shown to the reader.
pub(crate) fn trace<E>(
    start: Event,
    dropped: Event,
    mut lookup: impl FnMut(&str) -> Result<Option<Event>, E>,
) -> Result<Option<Route>, E> {
    let mut node = dropped.clone();
    let mut route = Route {
        start,
        dropped,
        problem: None,
        approach: None,
    };
    let direct = matches!(field(&node, "type"), "method" | "decision");
    for _ in 0..8 {
        let Some(id) = node["parent_id"].as_str() else {
            return Ok(Some(route));
        };
        let Some(parent) = lookup(id)? else {
            return Ok(None);
        };
        if parent["event_id"] != id
            || parent["seq"].as_u64() >= node["seq"].as_u64()
            || !parent["seq"].is_u64()
        {
            return Ok(None);
        }
        if parent["type"] == "problem" {
            route.problem = Some(parent);
            return Ok(Some(route));
        }
        if !direct
            && route.approach.is_none()
            && matches!(field(&parent, "type"), "method" | "decision")
        {
            route.approach = Some(parent.clone());
        }
        node = parent;
    }
    Ok(node.get("parent_id").is_none().then_some(route))
}

fn preview(event: &Value, key: &str, limit: usize) -> String {
    let mut chars = field(event, key).chars();
    let mut text: String = chars.by_ref().take(limit).collect();
    if chars.next().is_some() {
        text.push('…');
    }
    text
}

impl Route {
    pub(super) fn source(&self) -> &str {
        field(&self.start, "task_id")
    }

    pub(super) fn context(&self) -> Context {
        let mut context = Context::event(&self.dropped);
        for e in self.approach.iter().chain(&self.problem) {
            context.extend(e);
            if context.stage.is_none() {
                context.stage = stage_name(e).map(str::to_owned);
            }
        }
        context
    }

    pub(super) fn identity(&self) -> (&str, &str, &str) {
        (
            self.source(),
            self.problem.as_ref().map_or("", |e| field(e, "event_id")),
            field(self.approach.as_ref().unwrap_or(&self.dropped), "event_id"),
        )
    }

    pub(super) fn signature(&self) -> [String; 3] {
        [
            self.problem.as_ref(),
            self.approach.as_ref(),
            Some(&self.dropped),
        ]
        .map(|event| {
            event
                .map(|e| normalize(field(e, "text")))
                .unwrap_or_default()
        })
    }

    pub(super) fn project(&self, by: Vec<&str>) -> Value {
        let mut item = json!({});
        if !request_task_id(self.source()) {
            item["source_task_id"] = self.source().into();
        }
        item["source_started_at"] = self.start["received_at"].clone();
        if let Some(p) = &self.problem {
            item["problem"] = json!({"seq":p["seq"],"text":preview(p,"text",240)});
        }
        if let Some(a) = &self.approach {
            item["approach"] =
                json!({"seq":a["seq"],"type":a["type"],"text":preview(a,"text",240)});
        }
        let d = &self.dropped;
        item["dropped"] = json!({"seq":d["seq"],"event_id":d["event_id"],"type":d["type"],"text":preview(d,"text",240)});
        if d["detail"].is_string() {
            item["dropped"]["detail"] = preview(d, "detail", 400).into();
        }
        item["matched_by"] = json!(by);
        item
    }
}
