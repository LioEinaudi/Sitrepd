//! Only explicitly selected events can initiate forward discovery. Supporting
//! events participate in the backward walk, never in sibling expansion.
use super::ExportError;
use super::selection::{ContextMode, Included, Index, MAX_NODES, NodeRole};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

const MAX_CONTEXT: usize = 32;

pub(super) fn expand(
    index: &Index,
    selected: &BTreeSet<usize>,
    mode: ContextMode,
) -> Result<Vec<Included>, ExportError> {
    let mut nodes: BTreeMap<_, Vec<&'static str>> =
        selected.iter().map(|&pos| (pos, Vec::new())).collect();
    if mode == ContextMode::Related {
        let mut pending = VecDeque::from_iter(selected.iter().copied());
        let mut add = |pos, reason, queue: &mut VecDeque<usize>| {
            if selected.contains(&pos) {
                return Ok(());
            }
            let reasons = nodes.entry(pos).or_default();
            if reasons.is_empty() {
                queue.push_back(pos);
            }
            if !reasons.contains(&reason) {
                reasons.push(reason);
            }
            if nodes.len() > MAX_NODES || nodes.len() - selected.len() > MAX_CONTEXT {
                return Err(ExportError::TooLarge);
            }
            Ok(())
        };
        for &pos in selected {
            if let Some(closure) = index.links[pos].closure {
                add(closure, "closure", &mut pending)?;
            }
        }
        for &pos in selected {
            if matches!(
                index.events[pos]["type"].as_str(),
                Some("method" | "decision")
            ) {
                for &child in &index.links[pos].children {
                    match index.events[child]["type"].as_str() {
                        Some("progress") => add(child, "result", &mut pending)?,
                        Some("resolve") => add(child, "resolution", &mut pending)?,
                        _ => {}
                    }
                }
            }
        }
        while let Some(pos) = pending.pop_front() {
            let links = &index.links[pos];
            if let Some(target) = links.target {
                add(target, "ref", &mut pending)?;
            }
            if let Some(parent) = links.parent {
                add(parent, "ancestor", &mut pending)?;
            }
        }
        add(0, "goal", &mut pending)?;
        // Explicit consent for the entire history is required independently
        // of size, even on a two-node task. An explicit full stage is fine.
        if selected.len() < nodes.len() && nodes.len() == index.events.len() {
            return Err(ExportError::WholeTaskRequiresSelection);
        }
    }
    Ok(nodes
        .into_iter()
        .map(|(pos, reasons)| Included {
            seq: pos as u64 + 1,
            role: if selected.contains(&pos) {
                NodeRole::Selected
            } else {
                NodeRole::Context
            },
            reasons,
            segment: index.ordinals[pos],
        })
        .collect())
}
