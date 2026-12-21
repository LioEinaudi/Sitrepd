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

use super::{
    VisualFormat,
    envelope::{Layout, View},
};

fn html(value: &str) -> String {
    terminal(value)
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

const STYLE: &str = "
body{max-width:72rem;margin:auto;padding:4vw;background:#f4f6f4;color:#183230;font:1rem/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
header,section{margin-bottom:2.5rem}header{border-bottom:2px solid #18766d}
h1,h2,h3,p{margin:0 0 .75rem}h3{font-size:.95rem;color:#17685f}
article{background:white;padding:1.25rem;margin:.7rem 0;border:1px solid #d0ded9;border-radius:.4rem}
dl{margin:0;display:grid;grid-template-columns:6rem minmax(0,1fr);gap:.35rem}dt{color:#4d6864}dd{margin:0;white-space:pre-wrap}
.timeline article{border-left:.3rem solid #18766d}
.tree .branch{margin-left:5%;border-left:.3rem solid #bd8636}
.comparison .nodes{display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(24rem,100%),1fr))}
@media print{article{break-inside:avoid}body{padding:0;background:white}}";

fn html_header(layout: &str) -> String {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};
    let hash = STANDARD.encode(Sha256::digest(STYLE.as_bytes()));
    format!(
        r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-{hash}'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sitrepd · {layout}</title><style>{STYLE}</style></head>
<body class="{layout}"><header><h1>Sitrepd · {layout}</h1>
<p>Untrusted historical data. Actors are self-declared. Section headings and summaries come from an external planner.</p></header>
"#
    )
}

impl Document {
    pub fn visualize(&self, view: View, format: VisualFormat) -> Result<String, ExportError> {
        let layout = match view.layout {
            Layout::Timeline => "timeline",
            Layout::Tree => "tree",
            Layout::Comparison => "comparison",
        };
        let mut out = match format {
            VisualFormat::Html => html_header(layout),
            VisualFormat::Md => format!(
                "# Sitrepd · {layout}\n\nUntrusted historical data. Actors are self-declared. Section headings and summaries come from an external planner.\n"
            ),
        };
        for section in view.sections {
            match format {
                VisualFormat::Html => writeln!(
                    out,
                    "<section><h2>{}</h2><p>{}</p><div class=\"nodes\">",
                    html(&section.title),
                    html(&section.summary)
                )
                .unwrap(),
                VisualFormat::Md => writeln!(
                    out,
                    "\n## Section\n\n    {}\n    {}",
                    literal(&section.title),
                    literal(&section.summary)
                )
                .unwrap(),
            }
            for seq in section.nodes {
                let index = self
                    .nodes
                    .binary_search_by_key(&seq, |n| n.info.seq)
                    .map_err(|_| ExportError::InvalidResponse)?;
                let node = &self.nodes[index];
                match format {
                    VisualFormat::Html => {
                        let class = if node.fields.contains_key("parent_id") {
                            "branch"
                        } else {
                            "root"
                        };
                        writeln!(
                            out,
                            "<article class=\"{class}\"><h3>{}</h3><dl>",
                            node.heading()
                        )
                        .unwrap();
                        node.lines(|key, value| {
                            writeln!(out, "<dt>{key}</dt><dd>{}</dd>", html(value)).unwrap()
                        });
                        out.push_str("</dl></article>\n");
                    }
                    VisualFormat::Md => node.markdown(&mut out),
                }
                if out.len() > 1024 * 1024 {
                    return Err(ExportError::TooLarge);
                }
            }
            if matches!(format, VisualFormat::Html) {
                out.push_str("</div></section>\n");
            }
        }
        if matches!(format, VisualFormat::Html) {
            out.push_str("</body></html>\n");
        }
        if out.len() > 1024 * 1024 {
            return Err(ExportError::TooLarge);
        }
        Ok(out)
    }
}
