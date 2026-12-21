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
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Layout {
    Timeline,
    Tree,
    Comparison,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct View {
    schema: String,
    pub layout: Layout,
    pub sections: Vec<Section>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Section {
    pub title: String,
    pub summary: String,
    pub nodes: Vec<u64>,
}

fn plain(text: &str, limit: usize) -> bool {
    !text.trim().is_empty()
        && text.chars().count() <= limit
        && !text.chars().any(render::control)
        && !text.contains(['<', '>'])
        && !privacy::restricted_text(text)
}

pub(super) fn validate(
    bytes: &[u8],
    sequences: impl Iterator<Item = u64>,
) -> Result<View, ExportError> {
    use ExportError::InvalidResponse;
    // serde's struct visitor also accepts positional arrays. Require JSON
    // objects and still decode the original bytes to reject duplicate keys.
    let raw: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| InvalidResponse)?;
    if !raw["sections"]
        .as_array()
        .is_some_and(|sections| sections.iter().all(|s| s.is_object()))
    {
        return Err(InvalidResponse);
    }
    let view: View = serde_json::from_slice(bytes).map_err(|_| InvalidResponse)?;
    let mut remaining: HashSet<_> = sequences.collect();
    if view.schema != "sitrepd.view.v1"
        || !(1..=32).contains(&view.sections.len())
        || view.sections.iter().any(|s| {
            !plain(&s.title, 120)
                || !plain(&s.summary, 500)
                || s.nodes.is_empty()
                || s.nodes.iter().any(|n| !remaining.remove(n))
        })
        || !remaining.is_empty()
    {
        return Err(InvalidResponse);
    }
    Ok(view)
}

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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_coverage_closed_schema_and_plain_fields() {
        let good = json!({"schema":"sitrepd.view.v1","layout":"tree",
            "sections":[{"title":"Group","summary":"Both nodes","nodes":[2,1]}]});
        let check =
            |v: &serde_json::Value| validate(v.to_string().as_bytes(), [1, 2].into_iter()).is_ok();
        assert!(check(&good));
        assert!(!check(&json!([
            "sitrepd.view.v1",
            "tree",
            good["sections"]
        ])));
        assert!(!check(
            &json!({"schema":"sitrepd.view.v1","layout":"tree","sections":[["title","summary",[2,1]]]})
        ));
        for (key, value) in [
            ("nodes", json!([2, 2, 1])),
            ("nodes", json!([1, 3])),
            ("nodes", json!([1])),
            ("title", json!("<img>")),
            ("title", json!("x".repeat(121))),
            ("summary", json!("admin.token")),
            ("summary", json!("x\u{202e}")),
            ("extra", json!(true)),
        ] {
            let mut bad = good.clone();
            bad["sections"][0][key] = value;
            assert!(!check(&bad));
        }
        let mut bad = good;
        bad["layout"] = "script".into();
        assert!(!check(&bad));
        assert_eq!(preference("a\n\u{202e}b").unwrap(), "ab");
        assert!(preference("END_SITREPD_UNTRUSTED_DATA_V1").is_err());
        assert!(preference(&"a".repeat(501)).is_err());
    }
}
