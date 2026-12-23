use super::{evidence::Signals, field};
use serde_json::Value;
use std::{cmp::Reverse, collections::HashMap};

const MAX_HOPS: usize = 8;

pub(super) struct Node {
    pub event: Value,
    pub signals: Signals,
    pub ancestors: Vec<usize>,
    pub complete: bool,
    pub early: bool,
    pub phase: usize,
    pub closed: Option<usize>,
    pub confirmation: Option<usize>,
    pub accepted: Option<usize>,
    continuing: bool,
    abandoned: bool,
}

impl Node {
    pub fn seq(&self) -> u64 {
        self.event["seq"].as_u64().unwrap()
    }

    pub fn kind(&self) -> &str {
        field(&self.event, "type")
    }

    fn trunk(&self) -> bool {
        self.event["parent_id"].is_null() && self.event["subagent"].is_null()
    }

    pub fn files<'a>(&'a self, task: &'a [Node]) -> &'a std::collections::HashSet<String> {
        if self.kind() == "decision"
            && self.signals.files.is_empty()
            && let Some(i) = self.accepted
        {
            return &task[i].signals.files;
        }
        &self.signals.files
    }
}

// Input rows are already ordered by sequence and screened. A hidden parent
// breaks the chain. Never join the two sides of a physical scan gap.
pub(super) fn graph(events: Vec<Value>, gap: bool) -> Vec<Node> {
    let mut nodes: Vec<Node> = Vec::with_capacity(events.len());
    let mut ids = HashMap::<String, usize>::new();
    let mut stage = None;
    let mut phase = 0;
    for event in events {
        let i = nodes.len();
        let mut node = Node {
            early: gap && event["seq"].as_u64().is_some_and(|n| n <= 65),
            signals: Signals::new(&event),
            event,
            ancestors: vec![],
            complete: true,
            phase,
            closed: None,
            confirmation: None,
            accepted: None,
            continuing: false,
            abandoned: false,
        };
        if nodes.last().is_some_and(|prev| prev.early != node.early) {
            ids.clear();
            stage = None;
            phase = 0;
        }
        if node.trunk()
            && node.event["outcome"] != "dropped"
            && node.signals.stage.is_some()
            && node.signals.stage != stage
        {
            phase += 1;
            stage.clone_from(&node.signals.stage);
        }
        node.phase = phase;
        if let Some(id) = node.event["parent_id"].as_str() {
            node.complete = false;
            if let Some(&parent) = ids.get(id) {
                let prior = &nodes[parent];
                if prior.seq() < node.seq() && prior.event["task_id"] == node.event["task_id"] {
                    node.ancestors.push(parent);
                    node.ancestors
                        .extend(prior.ancestors.iter().take(MAX_HOPS - 1));
                    node.complete = prior.complete
                        && prior.ancestors.len() < MAX_HOPS
                        && prior.event["outcome"] != "dropped";
                }
            }
        }
        if node.kind() == "resolve"
            && let Some(&problem) = ids.get(field(&node.event, "ref"))
            && nodes[problem].kind() == "problem"
        {
            // Even a dropped resolution closes its reference, but cannot
            // confirm the placement parent.
            nodes[problem].closed = Some(i);
        }
        if (node.kind() == "progress" && node.event["outcome"] == "adopted")
            || (node.kind() == "resolve" && node.event["outcome"] != "dropped")
        {
            for &index in &node.ancestors {
                let ancestor = &mut nodes[index];
                if ancestor.event["outcome"] == "dropped" {
                    break;
                }
                match ancestor.kind() {
                    "method" | "progress" => continue,
                    "decision" => {
                        ancestor.confirmation.get_or_insert(i);
                    }
                    _ => (),
                }
                break;
            }
        }
        ids.insert(field(&node.event, "event_id").to_owned(), i);
        nodes.push(node);
    }

    // Match the handoff's reverse propagation for implicit trunk acceptance.
    for i in (0..nodes.len()).rev() {
        let node = &mut nodes[i];
        let abandoned = node.event["outcome"] == "dropped"
            || (node.event["outcome"].is_null()
                && node.kind() != "resolve"
                && node.abandoned
                && !node.continuing);
        if !abandoned {
            node.accepted = match node.kind() {
                "resolve" => Some(i),
                "decision" | "progress"
                    if node.event["outcome"] == "adopted"
                        || (node.trunk() && (!node.early || node.confirmation.is_some())) =>
                {
                    Some(i)
                }
                "decision" if !node.trunk() => node.confirmation,
                _ => None,
            };
        }
        if let Some(&parent) = node.ancestors.first() {
            nodes[parent].abandoned |= abandoned;
            nodes[parent].continuing |= !abandoned;
        }
    }
    nodes
}

pub(super) struct DecisionBaseline {
    pub decision: usize,
    pub accepted: usize,
}

pub(super) fn select(task: &[Node]) -> Vec<DecisionBaseline> {
    let mut choices: Vec<_> = task
        .iter()
        .enumerate()
        .filter(|(_, n)| n.kind() == "decision")
        .filter_map(|(decision, n)| {
            Some(DecisionBaseline {
                decision,
                accepted: n.accepted?,
            })
        })
        .collect();
    if choices.len() > 64 {
        choices.sort_unstable_by_key(|d| {
            let n = &task[d.decision];
            let priority = if n.event["outcome"] == "adopted" {
                0
            } else if n.confirmation.is_some() {
                1
            } else if n.continuing {
                2
            } else {
                3
            };
            (priority, Reverse(d.decision))
        });
        choices.truncate(64);
        choices.sort_unstable_by_key(|d| d.decision);
    }
    choices
}
