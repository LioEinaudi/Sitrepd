//! Reuse the screened decision graph for both kinds of historical unit.
use super::{
    Query,
    projection::safe_prose,
    rank::{self, Unit},
};
use crate::{
    decision_reviews::Targets,
    reminders::{field, signals::normalize},
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// Ordered, whole-event screened receipts with a permitted start at index 0.
pub(crate) struct Task {
    pub events: Vec<Value>,
    pub gap: bool,
    pub last_withheld: u64,
    pub file_signals: bool,
}

pub(crate) struct Candidates {
    tasks: Vec<Targets>,
    units: Vec<Unit>,
    review: HashSet<String>,
}

struct Source<'a> {
    task: usize,
    graph: &'a Targets,
    query: &'a Query,
    file_signals: bool,
}

fn names_project(text: &str, project: &str) -> bool {
    if project.is_empty() {
        return true;
    }
    let text = normalize(text);
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    text.match_indices(project).any(|(i, _)| {
        !text[..i].chars().next_back().is_some_and(word)
            && !text[i + project.len()..].chars().next().is_some_and(word)
    })
}

impl Source<'_> {
    fn score(&self, prose: &[&str], events: &[&Value]) -> Option<usize> {
        let project = normalize(field(self.graph.receipt(0), "project"));
        if prose
            .iter()
            .any(|s| !safe_prose(s) || names_project(s, &project))
        {
            return None;
        }
        self.query.signals.score(prose, events, self.file_signals)
    }

    fn decision(&self, index: usize) -> Option<Unit> {
        let acceptance = self.graph.acceptance(index)?;
        let event = self.graph.receipt(index);
        let conclusion = field(event, "text");
        Some(Unit {
            task: self.task,
            receipt: index,
            decision: Some(index),
            score: self.score(&[conclusion], &[event])?,
            item: json!({
                "kind":"decision", "conclusion":conclusion,
                "acceptance":acceptance, "review":"no_flag_in_window"
            }),
        })
    }

    fn resolution(&self, problem: usize, resolved: usize) -> Option<Unit> {
        let graph = self.graph;
        graph.chain(problem)?;
        let issue = graph.receipt(problem);
        let fix = graph.receipt(resolved);
        let mut prose = vec![
            field(issue, "text"),
            field(fix, "text"),
            field(fix, "evidence"),
        ];
        let mut events = vec![issue, fix];
        let mut approach = None;
        let mut decision = None;
        // The closure reference proves the problem. A placement edge alone
        // cannot make an unrelated method the solution to that problem.
        let path = graph.chain(resolved)?;
        if !path.is_empty() && !path.contains(&problem) {
            return None;
        }
        for &parent in path {
            if parent == problem {
                break;
            }
            let e = graph.receipt(parent);
            let kind = field(e, "type");
            if !matches!(kind, "method" | "decision" | "progress") {
                return None;
            }
            // Review the nearest decision on the winning route even if
            // the projected approach is a method implementing that choice.
            if kind == "decision" && decision.is_none() {
                graph.acceptance(parent)?;
                decision = Some(parent);
            }
            if approach.is_none() && kind != "progress" {
                let text = field(e, "text");
                approach = Some(json!({"kind":kind,"text":text}));
                events.push(e);
                prose.push(text);
            }
        }
        let score = self.score(&prose, &events)?;
        let mut item = json!({
            "kind":"resolution", "problem":prose[0], "resolution":prose[1], "evidence":prose[2]
        });
        if let Some(approach) = approach {
            item["approach"] = approach;
        }
        Some(Unit {
            task: self.task,
            receipt: resolved,
            decision,
            item,
            score,
        })
    }
}

impl Candidates {
    pub(crate) fn new(input: Vec<Task>, query: &Query) -> Self {
        let mut tasks = Vec::new();
        let mut units = Vec::new();
        let mut review = HashSet::new();
        for task in input {
            let graph = Targets::screened(task.events, task.gap, task.last_withheld);
            let source = Source {
                task: tasks.len(),
                graph: &graph,
                query,
                file_signals: task.file_signals,
            };
            let first = units.len();
            if query.kind != "decision" {
                units.extend(
                    graph
                        .closures()
                        .filter_map(|(p, r)| source.resolution(p, r)),
                );
            }
            if query.kind != "resolution" {
                units.extend(graph.choices().filter_map(|d| source.decision(d)));
            }
            if units[first..].iter().any(|u| u.decision.is_some()) {
                review.insert(field(graph.receipt(0), "project").to_owned());
            }
            // Even without a match, a loaded task can flag another choice.
            tasks.push(graph);
        }
        Self {
            tasks,
            units,
            review,
        }
    }

    pub(crate) fn needs(&self, start: &Value) -> bool {
        self.review.contains(field(start, "project"))
    }

    pub(crate) fn truncated(&mut self, project: &str) {
        self.review.remove(project);
    }

    pub(crate) fn evaluate(mut self, siblings: Vec<Task>, query: &Query) -> Vec<Value> {
        let sources: Vec<_> = siblings
            .into_iter()
            .map(|t| Targets::screened(t.events, t.gap, t.last_withheld))
            .collect();
        let mut checked = HashMap::new();
        self.units.retain(|u| {
            let Some(decision) = u.decision else {
                return true;
            };
            *checked.entry((u.task, decision)).or_insert_with(|| {
                let task = &self.tasks[u.task];
                self.review.contains(field(task.receipt(0), "project"))
                    && task.unflagged(decision, self.tasks.iter().chain(&sources))
            })
        });
        rank::select(self.units, &self.tasks, query.limit)
    }
}
