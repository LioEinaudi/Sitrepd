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
    last_withheld: u64,
}

impl Targets {
    pub(crate) fn new(events: Vec<Value>, gap: bool) -> Self {
        Self::screened(events, gap, 0)
    }

    pub(crate) fn screened(events: Vec<Value>, gap: bool, last_withheld: u64) -> Self {
        let task = graph(events, gap);
        let decisions = eligibility::select(&task);
        Self {
            task,
            decisions,
            last_withheld,
        }
    }

    pub(crate) fn acceptances(&self) -> Vec<&Value> {
        self.decisions
            .iter()
            .map(|d| &self.task[d.accepted].event)
            .collect()
    }

    pub(crate) fn receipt(&self, index: usize) -> &Value {
        &self.task[index].event
    }

    /// Only follow parent edges proved by the screened graph. Missing,
    /// dropped and over-depth paths cannot identify a winning approach.
    pub(crate) fn chain(&self, index: usize) -> Option<&[usize]> {
        let node = &self.task[index];
        (node.complete && node.event["outcome"] != "dropped").then_some(node.ancestors.as_slice())
    }

    pub(crate) fn closures(&self) -> impl Iterator<Item = (usize, usize)> {
        self.task
            .iter()
            .enumerate()
            .filter_map(|(i, n)| Some((i, n.closed?)))
    }

    pub(crate) fn choices(&self) -> impl Iterator<Item = usize> {
        self.decisions.iter().map(|d| d.decision)
    }

    /// Recall needs the original choice and a verifiable acceptance basis.
    /// A head-only choice cannot be reviewed through a physical gap.
    pub(crate) fn acceptance(&self, index: usize) -> Option<&'static str> {
        let d = self.decisions.iter().find(|d| d.decision == index)?;
        let decision = &self.task[index];
        let accepted = &self.task[d.accepted];
        if decision.early || !decision.complete || !accepted.complete {
            return None;
        }
        if accepted.kind() == "resolve"
            && !self.task.iter().any(|p| {
                p.complete && p.closed == Some(d.accepted) && p.event["outcome"] != "dropped"
            })
        {
            return None;
        }
        Some(if decision.event["outcome"] == "adopted" {
            "adopted"
        } else if d.accepted == index {
            "implicit_trunk"
        } else {
            "confirmed"
        })
    }

    /// In recall, an already-running sibling can also contain later evidence.
    /// The evidence matcher compares its receipts to the acceptance point.
    pub(crate) fn unflagged<'a>(
        &self,
        index: usize,
        siblings: impl Iterator<Item = &'a Self>,
    ) -> bool {
        let Some(d) = self.decisions.iter().find(|d| d.decision == index) else {
            return false;
        };
        let accepted = self.receipt(d.accepted);
        let incomplete = |node: &Node| {
            !node.complete
                && node.event["outcome"] != "dropped"
                && matches!(node.kind(), "decision" | "problem" | "progress" | "resolve")
        };
        if self.last_withheld > self.task[d.accepted].seq()
            || self.task[d.accepted + 1..].iter().any(incomplete)
            || evidence::find(&self.task, d, &self.task, false).is_some()
        {
            return false;
        }
        let start = self.receipt(0);
        let Some(project) = start["project"].as_str().filter(|p| !p.trim().is_empty()) else {
            return true;
        };
        for source in siblings {
            // Recall supplies only windows with screened starts. A blocked
            // start invalidates that project's review in the store instead.
            let Some(start_node) = source.task.first().filter(|n| n.kind() == "start") else {
                return false;
            };
            let other = &start_node.event;
            if other["project"].as_str() != Some(project) || other["task_id"] == start["task_id"] {
                continue;
            }
            // Sequence numbers are task-specific. A withheld sibling
            // receipt cannot be proved to predate this acceptance.
            if source.last_withheld != 0
                || start_node.early
                    && source
                        .task
                        .last()
                        .is_some_and(|e| !later(accepted, &e.event))
                || source
                    .task
                    .iter()
                    .any(|e| incomplete(e) && !later(accepted, &e.event))
                || evidence::find(&self.task, d, &source.task, true).is_some()
            {
                return false;
            }
        }
        true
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
