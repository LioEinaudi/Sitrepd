//! Read-only comparisons between bounded, policy-screened report windows.
mod eligibility;
mod evidence;
#[cfg(test)]
mod tests;

use crate::reminders::field;
use eligibility::{DecisionBaseline, Node, graph};
use serde_json::Value;

/// Canonical server receipts sort lexically. A tie requires proof from both
/// entries in the same commit-order snapshot.
pub(crate) fn later(a: &Value, b: &Value) -> bool {
    let (Some(at), Some(before)) = (a["received_at"].as_str(), b["received_at"].as_str()) else {
        return false;
    };
    at > before
        || (at == before
            && a["_order"]
                .as_u64()
                .zip(b["_order"].as_u64())
                .is_some_and(|(i, j)| i > j))
}

pub(crate) struct Targets {
    task: Vec<Node>,
    decisions: Vec<DecisionBaseline>,
}

impl Targets {
    pub(crate) fn new(events: Vec<Value>, gap: bool) -> Self {
        let task = graph(events, gap);
        let decisions = eligibility::select(&task);
        Self { task, decisions }
    }

    pub(crate) fn acceptances(&self) -> Vec<&Value> {
        self.decisions
            .iter()
            .map(|d| &self.task[d.accepted].event)
            .collect()
    }

    pub(crate) fn evaluate(self, sources: Vec<Vec<Value>>) -> Vec<Value> {
        let sources: Vec<_> = sources
            .into_iter()
            .filter(|rows| !rows.is_empty())
            .map(|rows| graph(rows, false))
            .collect();
        let mut items = vec![];
        for d in self.decisions {
            let mut best = evidence::find(&self.task, &d, &self.task, false);
            for source in &sources {
                if later(&source[0].event, &self.task[d.accepted].event)
                    && let Some(candidate) = evidence::find(&self.task, &d, source, true)
                {
                    candidate.consider(&mut best);
                }
            }
            if let Some(best) = best {
                items.push(best.item(self.task[d.decision].seq()));
            }
        }
        items
    }
}
