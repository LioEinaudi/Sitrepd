//! The sole outbound projection. No string copied from an open-ended
//! historical field may enter this frame, even as a label or identifier.
use super::{
    ExportError,
    render::{self, Document},
};
use crate::{
    adapter::visualize::{INSTRUCTION, InputProtocol, VisualFormat},
    security::privacy,
};
use serde_json::json;
use std::collections::HashMap;

fn preference(input: &str) -> Result<String, ExportError> {
    if input.chars().count() > 500 {
        return Err(ExportError::TooLarge);
    }
    let focus: String = input.chars().filter(|&c| !render::control(c)).collect();
    if privacy::restricted_text(&focus) || privacy::restricted_text(input) {
        return Err(ExportError::PrivacyBlocked);
    }
    if focus.trim().is_empty() || focus.contains("SITREPD_UNTRUSTED_DATA_V1") {
        return Err(ExportError::InvalidPrompt);
    }
    Ok(focus)
}

pub(super) fn encode(
    document: &Document,
    format: VisualFormat,
    protocol: InputProtocol,
    prompt: Option<&str>,
) -> Result<String, ExportError> {
    let ids: HashMap<_, _> = document
        .nodes
        .iter()
        .map(|n| (n.event_id.as_str(), n.info.seq))
        .collect();
    let mut nodes = Vec::with_capacity(ids.len());
    for node in &document.nodes {
        // The v1 wire validator closed type, outcome and result before indexing.
        let mut fact = json!({
            "seq": node.info.seq, "type": node.kind, "role": node.info.role, "segment": node.info.segment,
            "has_evidence": node.fields.contains_key("evidence"),
        });
        for name in ["outcome", "result"] {
            if let Some(value) = node.fields.get(name) {
                fact[name] = value.clone();
            }
        }
        for (key, relation) in [("parent_id", "parent_seq"), ("ref", "ref_seq")] {
            if let Some(id) = node.fields.get(key).and_then(|v| v.as_str()) {
                fact[relation] = ids[id].into();
            }
        }
        nodes.push(fact);
    }
    let mut payload = json!({
        "schema":"sitrepd.visualization-input.v1", "trust":"untrusted_historical_data",
        "format":format, "nodes":nodes,
        "response": {
            "schema":"sitrepd.view.v1", "layouts":["timeline","tree","comparison"],
            "sections":[{"title":"text","nodes":["seq"],"summary":"text"}],
            "max_sections":32, "max_title":120, "max_summary":500, "cover_each_node_once":true
        }
    });
    if let Some(prompt) = prompt {
        payload["preference"] = preference(prompt)?.into();
    }
    let body = payload.to_string();
    let frame = format!(
        "BEGIN_SITREPD_UNTRUSTED_DATA_V1 {}\n{body}\nEND_SITREPD_UNTRUSTED_DATA_V1\n",
        body.len()
    );
    let input = match protocol {
        InputProtocol::SystemPrompt => frame,
        InputProtocol::Prefixed => format!("{INSTRUCTION}\n{frame}"),
        InputProtocol::StreamJson => {
            let message =
                json!({"event":"user","message":{"content":format!("{INSTRUCTION}\n{frame}")}});
            format!("{message}\n")
        }
    };
    let extra = if matches!(protocol, InputProtocol::SystemPrompt) {
        INSTRUCTION.len()
    } else {
        0
    };
    if input.len() + extra > 64 * 1024 {
        return Err(ExportError::TooLarge);
    }
    Ok(input)
}
