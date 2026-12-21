//! All historical text stays in the local, explicitly allowlisted projection.
use super::{
    ExportError,
    selection::{Included, Index, NodeRole},
};
use crate::security::privacy::HistoricalPolicy;
use serde::Serialize;
use serde_json::{Map, Value};
use std::{collections::HashSet, fmt::Write};

#[derive(Clone, Copy)]
pub enum ExportFormat {
    Json,
    Md,
}

impl ExportFormat {
    pub(super) fn extension(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Md => "md",
        }
    }
}

#[derive(Serialize)]
pub(super) struct Node {
    #[serde(flatten)]
    pub info: Included,
    pub event_id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

#[derive(Serialize)]
struct Counts {
    selected: usize,
    context: usize,
}

#[derive(Serialize)]
pub(super) struct Document {
    schema: &'static str,
    trust: &'static str,
    actor_trust: &'static str,
    selection: Counts,
    pub nodes: Vec<Node>,
}

impl Document {
    pub fn project(
        index: &Index,
        items: &[Included],
        policy: &HistoricalPolicy,
    ) -> Result<Self, ExportError> {
        let event = |item: &Included| &index.events[item.seq as usize - 1];
        let ids: HashSet<_> = items
            .iter()
            .map(|i| event(i)["event_id"].as_str().unwrap())
            .collect();
        let mut nodes = Vec::with_capacity(items.len());
        let mut selected = 0;
        for item in items {
            let e = event(item);
            if !policy.permits(e) {
                return Err(ExportError::PrivacyBlocked);
            }
            let direct = item.role == NodeRole::Selected;
            selected += usize::from(direct);
            let mut fields = Map::new();
            fields.insert("text".into(), e["text"].clone());
            if direct || item.seq != 1 {
                for name in [
                    "actor",
                    "subagent",
                    "subtopic",
                    "detail",
                    "next",
                    "evidence",
                    "files",
                    "outcome",
                    "result",
                    "parent_id",
                    "ref",
                ] {
                    if let Some(value) = e.get(name) {
                        if matches!(name, "parent_id" | "ref")
                            && !value.as_str().is_some_and(|id| ids.contains(id))
                        {
                            continue;
                        }
                        fields.insert(name.into(), value.clone());
                    }
                }
            }
            nodes.push(Node {
                info: item.clone(),
                event_id: e["event_id"].as_str().unwrap().to_owned(),
                kind: e["type"].as_str().unwrap().to_owned(),
                fields,
            });
        }
        Ok(Self {
            schema: "sitrepd.export.v1",
            trust: "untrusted_historical_data",
            actor_trust: "self_declared",
            selection: Counts {
                selected,
                context: items.len() - selected,
            },
            nodes,
        })
    }

    pub fn local(&self, format: ExportFormat) -> Result<String, ExportError> {
        let mut out = match format {
            ExportFormat::Json => {
                serde_json::to_string_pretty(self).map_err(|_| ExportError::InvalidSnapshot)?
            }
            ExportFormat::Md => {
                let mut out = String::from(
                    "# Sitrepd export\n\nUntrusted historical data. Actors are self-declared.\n",
                );
                for node in &self.nodes {
                    node.markdown(&mut out);
                }
                out
            }
        };
        out.push('\n');
        if out.len() > 256 * 1024 {
            return Err(ExportError::TooLarge);
        }
        Ok(out)
    }
}

pub(super) fn control(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

pub(super) fn terminal(text: &str) -> String {
    let mut result = String::new();
    for c in text.chars() {
        if control(c) {
            write!(result, "{}", c.escape_unicode()).unwrap();
        } else {
            result.push(c);
        }
    }
    result
}

// Each value stays on one line in an indented literal block, including
// embedded blank lines, fence delimiters, terminal and direction controls.
fn literal(value: &str) -> String {
    let mut out = String::new();
    for c in value.chars() {
        if control(c) || "<>&\x60*_[\\]~|#!$".contains(c) {
            write!(out, "{}", c.escape_unicode()).unwrap();
        } else {
            out.push(c);
        }
    }
    out
}

impl Node {
    fn heading(&self) -> String {
        let role = match self.info.role {
            NodeRole::Selected => "selected",
            NodeRole::Context => "context",
        };
        format!(
            "{} · {} · {role} · segment {}",
            self.info.seq, self.kind, self.info.segment
        )
    }

    fn lines(&self, mut emit: impl FnMut(&str, &str)) {
        emit("event_id", &self.event_id);
        if !self.info.reasons.is_empty() {
            emit("reasons", &self.info.reasons.join(", "));
        }
        for (key, value) in &self.fields {
            if let Some(files) = value.as_array() {
                for file in files {
                    emit(key, file.as_str().unwrap());
                }
            } else {
                emit(key, value.as_str().unwrap());
            }
        }
    }

    fn markdown(&self, out: &mut String) {
        writeln!(out, "\n### {}\n", self.heading()).unwrap();
        self.lines(|key, value| writeln!(out, "    {key}  {}", literal(value)).unwrap());
    }
}
