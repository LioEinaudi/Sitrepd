//! Find connected components before filtering, so a rejected child cannot
//! leave a finish or an incomplete ancestor on the other side.
use super::{
    format::{History, Record, Tree},
    policy::Policy,
};
use crate::{
    protocol,
    security::{auth::hex, privacy::valid_project},
};
use chrono::DateTime;
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};

#[derive(Default)]
pub(super) struct Plan {
    pub groups: Vec<Vec<String>>,
    pub conflicts: usize,
    pub policy_blocked: usize,
    pub skipped: usize,
    pub pending_export: usize,
    pub pending_import: usize,
}

pub(super) fn rows<'a>(history: &'a History, id: &str) -> &'a [Record] {
    history.get(id).map_or(&[], Vec::as_slice)
}

fn combined<'a>(id: &str, local: &'a History, remote: &'a Tree) -> Option<&'a [Record]> {
    let a = rows(local, id);
    let b = rows(&remote.tasks, id);
    if remote.forks.contains(id)
        || (a.is_empty() && b.is_empty())
        || !a.iter().zip(b).all(|(a, b)| a == b)
    {
        return None;
    }
    Some(if a.len() >= b.len() { a } else { b })
}

type Edges = BTreeSet<(String, String)>;

fn components(local: &History, remote: &Tree) -> Vec<Vec<String>> {
    let mut edges: Edges = remote.edges.clone();
    let mut graph: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for (id, events) in local.iter().chain(&remote.tasks) {
        graph.entry(id.clone()).or_default();
        if let Some(parent) = events
            .first()
            .and_then(|r| r.canonical_payload["parent_task"].as_str())
        {
            edges.insert((parent.to_owned(), id.clone()));
        }
    }
    for (parent, child) in edges {
        graph
            .entry(parent.clone())
            .or_default()
            .insert(child.clone());
        graph.entry(child).or_default().insert(parent);
    }
    let mut groups = Vec::new();
    while let Some((first, neighbors)) = graph.pop_first() {
        let mut group = vec![first];
        let mut queue = VecDeque::from_iter(neighbors);
        while let Some(id) = queue.pop_front() {
            if let Some(next) = graph.remove(&id) {
                queue.extend(next);
                group.push(id);
            }
        }
        groups.push(group);
    }
    groups
}

fn project(task: &[Record]) -> Option<&str> {
    task[0].canonical_payload["project"].as_str()
}

fn reserved(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix).is_some_and(|s| hex(s, 32))
}

type Tasks<'a> = BTreeMap<&'a str, &'a [Record]>;

fn topology<'a>(
    group: &'a [String],
    local: &'a History,
    remote: &'a Tree,
) -> Option<(Vec<String>, Tasks<'a>)> {
    // Compare the shared prefix once, even for parents with many children.
    let tasks = group
        .iter()
        .map(|id| Some((id.as_str(), combined(id, local, remote)?)))
        .collect::<Option<Tasks>>()?;
    let mut children: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut indegree = BTreeMap::new();
    let mut rollovers = BTreeSet::new();
    let mut finishes = BTreeSet::new();
    let mut bytes = 0;
    let mut count = 0;
    for id in group {
        let task = tasks[id.as_str()];
        let start = &task[0];
        let first = &start.canonical_payload;
        let parent = first["parent_task"].as_str();
        indegree.insert(id.as_str(), usize::from(parent.is_some()));
        if let Some(parent) = parent {
            let source = *tasks.get(parent)?;
            if project(source)
                .zip(project(task))
                .is_some_and(|(a, b)| a != b)
            {
                return None;
            }
            children.entry(parent).or_default().push(id);
            if reserved(&start.event_id, "ro-st-") {
                let finish = source.last()?;
                let end = &finish.canonical_payload;
                if !reserved(id, "ro-")
                    || !reserved(&finish.event_id, "ro-fin-")
                    || finish.received_at != start.received_at
                    || end["actor"] != first["actor"]
                    || end["result"] != "done"
                    || end["type"] != "finish"
                    || finish.seq < 2
                    || end.get("subagent").is_some()
                    || first.get("subagent").is_some()
                    || !project(task).is_some_and(valid_project)
                    || project(task) != project(source)
                    || !rollovers.insert(parent)
                {
                    return None;
                }
            }
        } else if reserved(&start.event_id, "ro-st-") {
            return None;
        }
        let mut ids = HashSet::new();
        for (i, row) in task.iter().enumerate() {
            let p = &row.canonical_payload;
            count += 1;
            bytes += row.line().len();
            if count > 65536
                || bytes > 128 * 1024 * 1024
                || row.seq != i as u64 + 1
                || (i == 0) != (p["type"] == "start")
                || p["parent_id"].as_str().is_some_and(|id| !ids.contains(id))
                || !ids.insert(row.event_id.as_str())
            {
                return None;
            }
            if protocol::reserved_event_id(&row.event_id) {
                if reserved(&row.event_id, "ro-fin-") && i + 1 == task.len() {
                    finishes.insert(id.as_str());
                } else if i != 0 || !reserved(&row.event_id, "ro-st-") {
                    return None;
                }
            }
        }
    }
    if finishes != rollovers {
        return None;
    }
    let mut ready = indegree
        .iter()
        .filter(|(_, n)| **n == 0)
        .map(|(&id, _)| id)
        .collect::<VecDeque<_>>();
    let mut order = Vec::new();
    while let Some(id) = ready.pop_front() {
        order.push(id.to_owned());
        for &child in children.get(id).into_iter().flatten() {
            let n = indegree.get_mut(child)?;
            *n -= 1;
            if *n == 0 {
                ready.push_back(child);
            }
        }
    }
    (order.len() == group.len()).then_some((order, tasks))
}

impl Plan {
    pub fn build(local: &History, remote: &Tree, policy: &Policy, projects: &[String]) -> Self {
        let mut result = Self::default();
        'component: for component in components(local, remote) {
            let Some((order, tasks)) = topology(&component, local, remote) else {
                result.conflicts += 1;
                continue;
            };
            let mut latest = i64::MIN;
            let mut names = BTreeSet::new();
            let (mut imports, mut exports) = (0, 0);
            for id in &order {
                let task = tasks[id.as_str()];
                let name = project(task);
                names.insert(name);
                if !projects.is_empty() && !projects.iter().any(|p| Some(p.as_str()) == name) {
                    result.skipped += 1;
                    continue 'component;
                }
                for row in task {
                    if !policy.permits(name, &row.canonical_payload) {
                        result.policy_blocked += 1;
                        continue 'component;
                    }
                    latest = latest.max(
                        DateTime::parse_from_rfc3339(&row.received_at)
                            .unwrap()
                            .timestamp_millis(),
                    );
                }
                imports += task.len() - rows(local, id).len();
                exports += task.len() - rows(&remote.tasks, id).len();
            }
            if names.into_iter().any(|p| policy.expired(p, latest)) {
                result.skipped += 1;
                continue;
            }
            result.pending_import += imports;
            result.pending_export += exports;
            result.groups.push(order);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        security::{auth, privacy::Registry},
        sync::format::fixture,
    };
    use serde_json::json;
    #[test]
    fn graph_includes_divergent_parents_and_rejects_cycles_and_millisecond_forks() {
        let mut a = fixture("x", 1);
        a.canonical_payload["parent_task"] = "z".into();
        let mut local = History::from([
            ("x".into(), vec![a.clone()]),
            ("z".into(), vec![fixture("z", 1)]),
        ]);
        let mut tree = Tree::default();
        let group = components(&local, &tree).pop().unwrap();
        assert_eq!(topology(&group, &local, &tree).unwrap().0, ["z", "x"]);
        a.received_at = "2026-10-01T00:00:00.124Z".into();
        tree.tasks.insert("x".into(), vec![a]);
        assert!(topology(&group, &local, &tree).is_none());
        tree.tasks.clear();
        local.get_mut("z").unwrap()[0].canonical_payload["parent_task"] = "x".into();
        assert!(topology(&group, &local, &tree).is_none());
        local.remove("z");
        assert!(topology(&group, &local, &tree).is_none());
    }

    #[test]
    fn active_child_preserves_expired_ancestor() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("data");
        auth::prepare_dir(&dir)?;
        Registry::load(&dir, None)?
            .apply(json!({"project":"p","privacy":{"policy":"standard","retention_days":1}}))?;
        let policy = Policy::read(&dir, "standard")?;
        let mut local = History::new();
        for id in ["ancestor", "child", "expired"] {
            let mut r = fixture(id, 1);
            r.canonical_payload["project"] = "p".into();
            r.received_at = "2001-01-01T00:00:00.000Z".into();
            if id == "child" {
                r.canonical_payload["parent_task"] = "ancestor".into();
                r.received_at = "2099-01-01T00:00:00.000Z".into();
            }
            local.insert(id.into(), vec![r]);
        }
        let plan = Plan::build(&local, &Tree::default(), &policy, &[]);
        assert_eq!((plan.pending_export, plan.skipped), (2, 1));
        Ok(())
    }
}
