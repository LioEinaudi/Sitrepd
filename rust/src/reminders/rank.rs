use super::{
    Context, Inputs, field,
    signals::{Paths, normalize, tokens},
};
use serde_json::Value;
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
};

struct Signals {
    terms: HashSet<String>,
    paths: Paths,
    stage: Option<String>,
}

impl From<Context> for Signals {
    fn from(context: Context) -> Self {
        let mut paths = Paths::default();
        for path in &context.files {
            paths.add(path);
        }
        Self {
            terms: context.fields.iter().flat_map(|s| tokens(s)).collect(),
            paths,
            stage: context
                .stage
                .filter(|s| !tokens(s).is_empty())
                .map(|s| normalize(&s)),
        }
    }
}

struct Match {
    score: usize,
    exact: usize,
    by: Vec<&'static str>,
}

fn compare(query: &Signals, candidate: &Signals, goal: &HashSet<String>) -> Option<Match> {
    let (path, exact) = query.paths.overlap(&candidate.paths);
    let (mut latin, mut cjk) = (0usize, 0usize);
    for word in query.terms.intersection(&candidate.terms) {
        if word.is_ascii() {
            latin += 1;
        } else {
            cjk += 1;
        }
    }
    let text = 3 * latin.min(3) + 2 * cjk.min(4);
    let stage = query.stage.is_some() && query.stage == candidate.stage;
    let goal = query
        .terms
        .intersection(goal)
        .any(|s| !candidate.terms.contains(s));
    let score = path + text + usize::from(stage) + usize::from(goal);
    if score < 6 || !(path >= 6 || latin + cjk >= 2 || (path == 3 && text >= 3)) {
        return None;
    }
    let mut by = vec![];
    match path {
        6 | 8 => by.push("file"),
        3 => by.push("stem"),
        1 => by.push("directory"),
        _ => (),
    }
    if text > 0 {
        by.push("terms");
    }
    if stage {
        by.push("stage");
    }
    if goal {
        by.push("goal");
    }
    Some(Match { score, exact, by })
}

pub(crate) fn rank(inputs: Inputs) -> Vec<Value> {
    let queries = inputs
        .contexts
        .into_iter()
        .map(Signals::from)
        .collect::<Vec<_>>();
    let mut matches = vec![];
    for route in &inputs.routes {
        let candidate = Signals::from(route.context());
        let goal = tokens(field(&route.start, "text"));
        if let Some(best) = queries
            .iter()
            .filter_map(|q| compare(q, &candidate, &goal))
            .max_by_key(|m| (m.score, m.exact))
        {
            let d = &route.dropped;
            let key = (
                Reverse(best.score),
                Reverse(best.exact),
                Reverse(field(d, "received_at")),
                route.source(),
                Reverse(d["seq"].as_u64()),
                field(d, "event_id"),
            );
            matches.push((key, route, best.by));
        }
    }
    matches.sort_unstable_by_key(|m| m.0);
    let mut identities = HashSet::new();
    let mut signatures = HashSet::new();
    let mut counts = HashMap::new();
    let mut items = vec![];
    for (_, route, by) in matches {
        if !identities.insert(route.identity()) || !signatures.insert(route.signature()) {
            continue;
        }
        let count = counts.entry(route.source()).or_insert(0);
        if *count < 2 {
            items.push(route.project(by));
            *count += 1;
            if items.len() == 3 {
                break;
            }
        }
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn threshold_compares_each_context_independently() {
        let query = |text: &str, path: &str| {
            Signals::from(Context {
                fields: vec![text.into()],
                stage: Some("Network".into()),
                files: vec![path.into()],
            })
        };
        let candidate = query("缓存穿透 retryQueue pagination", "src/db/pager.rs");
        let check =
            |text: &str, path: &str| compare(&query(text, path), &candidate, &tokens("metrics"));
        assert_eq!(check("修复缓存穿透测试", "").unwrap().score, 7);
        assert_eq!(check("retry_queue", "").unwrap().score, 7);
        assert_eq!(check("", "src/db/pager.rs").unwrap().by, ["file", "stage"]);
        assert!(check("pagination", "src/db/other.rs").is_none());
        assert!(check("pagination metrics", "src/db/other.rs").is_none());
        assert!(check("pagination", "lib/pager.js").is_some());
        assert!(check("fix rust 代码问题", "").is_none());
    }
}
