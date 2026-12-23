use crate::{
    decision_reviews::Targets,
    reminders::{
        field,
        signals::{normalize, relative, specific_stem, tokens},
    },
};
use serde_json::Value;
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
};

pub(crate) struct Signals {
    terms: HashSet<String>,
    paths: HashSet<String>,
}

fn points<'a>(words: impl Iterator<Item = &'a String>) -> usize {
    let (mut latin, mut cjk) = (0, 0);
    for word in words {
        if word.is_ascii() {
            latin += 1;
        } else {
            cjk += 1;
        }
    }
    3 * latin.min(3) + 2 * cjk.min(4)
}

impl Signals {
    pub(crate) fn new(query: &str, files: &[String]) -> Self {
        Self {
            terms: tokens(query),
            paths: files.iter().filter_map(|f| relative(f)).collect(),
        }
    }

    pub(crate) fn viable(&self) -> bool {
        points(self.terms.iter()) >= 6
    }

    fn bonus(&self, events: &[&Value]) -> usize {
        let paths: HashSet<_> = events
            .iter()
            .filter_map(|e| e["files"].as_array())
            .flatten()
            .filter_map(|f| relative(f.as_str()?))
            .collect();
        match self.paths.intersection(&paths).count() {
            0 => {
                let stems = || self.paths.iter().filter_map(|f| specific_stem(f));
                if paths
                    .iter()
                    .filter_map(|f| specific_stem(f))
                    .any(|s| stems().any(|f| f == s))
                {
                    3
                } else {
                    0
                }
            }
            1 => 6,
            _ => 8,
        }
    }

    pub(super) fn score(
        &self,
        prose: &[&str],
        events: &[&Value],
        file_signals: bool,
    ) -> Option<usize> {
        let mut terms = tokens(prose[0]);
        let primary = !terms.is_disjoint(&self.terms);
        for text in &prose[1..] {
            terms.extend(tokens(text));
        }
        let text = points(self.terms.intersection(&terms));
        if text < 6 {
            return None;
        }
        let bonus = if file_signals && !self.paths.is_empty() {
            self.bonus(events)
        } else {
            0
        };
        Some(text + bonus + 2 * usize::from(primary) + usize::from(prose.len() > 1))
    }
}

pub(super) struct Unit {
    pub task: usize,
    pub receipt: usize,
    pub decisions: Vec<usize>,
    pub item: Value,
    pub score: usize,
}

impl Unit {
    fn signature(&self) -> [String; 4] {
        let item = &self.item;
        if item["kind"] == "decision" {
            [
                normalize(field(item, "conclusion")),
                String::new(),
                String::new(),
                String::new(),
            ]
        } else {
            [
                normalize(field(item, "problem")),
                normalize(field(&item["approach"], "text")),
                normalize(field(item, "resolution")),
                normalize(field(item, "evidence")),
            ]
        }
    }
}

pub(super) fn select(mut units: Vec<Unit>, tasks: &[Targets], limit: usize) -> Vec<Value> {
    let covered: HashSet<_> = units
        .iter()
        .filter(|u| u.item["approach"]["kind"] == "decision")
        .filter_map(|u| Some((u.task, *u.decisions.first()?)))
        .collect();
    units.retain(|u| !covered.contains(&(u.task, u.receipt)));
    units.sort_by_key(|u| {
        let e = tasks[u.task].receipt(u.receipt);
        (
            Reverse(u.score),
            Reverse(field(e, "received_at")),
            Reverse(e["_order"].as_u64()),
            u.task,
            Reverse(u.receipt),
        )
    });

    let mut tasks_used = HashMap::new();
    let mut projects_used = HashMap::new();
    let mut signatures = HashSet::new();
    let mut items = Vec::new();
    for unit in units {
        let start = tasks[unit.task].receipt(0);
        let per_task = tasks_used.entry(unit.task).or_insert(0);
        let per_project = projects_used.entry(field(start, "project")).or_insert(0);
        if *per_task >= 2 || *per_project >= 3 || !signatures.insert(unit.signature()) {
            continue;
        }
        *per_task += 1;
        *per_project += 1;
        items.push(unit.item);
        if items.len() == limit {
            break;
        }
    }
    items
}
