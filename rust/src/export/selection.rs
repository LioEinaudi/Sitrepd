//! Receipt order is the sole event order. Positions are zero-based internally,
//! while both sequence numbers and segment ordinals are one-based in the API.
use super::{ExportError, context};
use crate::{args::Args, protocol};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};

use ExportError::{InvalidSelection, InvalidSnapshot, TooLarge};

pub(super) const MAX_NODES: usize = 256;
pub(super) const REPEATABLE: &[&str] = &["nodes", "subtree", "stage", "subtopic", "segment"];

#[derive(Debug, Clone)]
pub enum NodeKey {
    Seq(u64),
    EventId(String),
}

#[derive(Debug, Clone)]
pub enum Selector {
    Seq(u64),
    Range { first: u64, last: u64 },
    EventId(String),
    Stage(String),
    Segment(usize),
    Subtree(NodeKey),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextMode {
    SelectedOnly,
    Related,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeRole {
    Selected,
    Context,
}

#[derive(Debug, Clone)]
pub struct SelectionRequest {
    pub selectors: Vec<Selector>,
    pub context: ContextMode,
}

#[derive(Debug, Clone)]
pub struct StageSegment {
    pub ordinal: usize,
    pub name: String,
    pub sequences: Vec<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct Included {
    pub seq: u64,
    pub role: NodeRole,
    pub reasons: Vec<&'static str>,
    pub segment: usize,
}

fn number(s: &str) -> Result<u64, ExportError> {
    if s.starts_with('0') || !s.bytes().all(|c| c.is_ascii_digit()) {
        return Err(InvalidSelection);
    }
    s.parse().map_err(|_| InvalidSelection)
}

fn key(s: &str) -> Result<NodeKey, ExportError> {
    if let Some(id) = s.strip_prefix('@') {
        if !protocol::valid_id(id) {
            return Err(InvalidSelection);
        }
        Ok(NodeKey::EventId(id.to_owned()))
    } else {
        Ok(NodeKey::Seq(number(s)?))
    }
}

fn item(s: &str) -> Result<Selector, ExportError> {
    if !s.starts_with('@')
        && let Some((first, last)) = s.split_once('-')
    {
        let (first, last) = (number(first)?, number(last)?);
        if first > last {
            return Err(InvalidSelection);
        }
        return Ok(Selector::Range { first, last });
    }
    Ok(match key(s)? {
        NodeKey::Seq(n) => Selector::Seq(n),
        NodeKey::EventId(id) => Selector::EventId(id),
    })
}

impl SelectionRequest {
    pub fn parse(args: &Args) -> Result<Self, ExportError> {
        let mut selectors = Vec::new();
        for value in args.all("nodes") {
            for part in value.split(',') {
                selectors.push(item(part)?);
            }
        }
        for value in args.all("subtree") {
            selectors.push(Selector::Subtree(key(value)?));
        }
        for name in args.all("stage").chain(args.all("subtopic")) {
            // Legacy session labels may be longer than modern subtopics.
            if !protocol::valid_text(name, 128) {
                return Err(InvalidSelection);
            }
            selectors.push(Selector::Stage(name.to_owned()));
        }
        for ordinal in args.all("segment") {
            selectors.push(Selector::Segment(
                usize::try_from(number(ordinal)?).map_err(|_| InvalidSelection)?,
            ));
        }
        if selectors.is_empty() || (args.has("with-context") && args.has("no-context")) {
            return Err(InvalidSelection);
        }
        let context = if args.has("with-context") {
            ContextMode::Related
        } else {
            ContextMode::SelectedOnly
        };
        Ok(Self { selectors, context })
    }
}

#[derive(Default)]
pub(super) struct Links {
    pub parent: Option<usize>,
    pub target: Option<usize>,
    pub children: Vec<usize>,
    pub closure: Option<usize>,
}

pub(super) struct Index {
    pub events: Vec<Value>,
    pub segments: Vec<StageSegment>,
    pub ordinals: Vec<usize>,
    pub links: Vec<Links>,
    ids: HashMap<String, usize>,
}

impl Index {
    pub fn new(task: &str, events: Vec<Value>) -> Result<Self, ExportError> {
        if events.is_empty() {
            return Err(InvalidSnapshot);
        }
        let mut ids = HashMap::with_capacity(events.len());
        let mut links: Vec<Links> = Vec::with_capacity(events.len());
        let mut segments: Vec<StageSegment> = Vec::new();
        let mut ordinals = Vec::with_capacity(events.len());
        for (pos, event) in events.iter().enumerate() {
            let seq = pos as u64 + 1;
            if event["task_id"] != task
                || event["seq"] != seq
                || event["base_version"] != seq - 1
                || (pos == 0) != (event["type"] == "start")
                || (pos == 0 && event.get("subagent").is_some())
            {
                return Err(InvalidSnapshot);
            }
            protocol::validate_stored_event(event).map_err(|_| InvalidSnapshot)?;
            let id = event["event_id"].as_str().ok_or(InvalidSnapshot)?;
            let lookup = |field: &str| {
                event[field]
                    .as_str()
                    .map(|id| ids.get(id).copied().ok_or(InvalidSnapshot))
                    .transpose()
            };
            let parent: Option<usize> = lookup("parent_id")?;
            let target: Option<usize> = lookup("ref")?;
            if let Some(p) = parent {
                links[p].children.push(pos);
            }
            if let Some(t) = target {
                let required = if event["type"] == "answer" {
                    "ask"
                } else {
                    "problem"
                };
                if events[t]["type"] != required || links[t].closure.replace(pos).is_some() {
                    return Err(InvalidSnapshot);
                }
            }
            if ids.insert(id.to_owned(), pos).is_some() {
                return Err(InvalidSnapshot);
            }
            links.push(Links {
                parent,
                target,
                ..Links::default()
            });

            // Keep the active spine independent of late attached reports.
            let ordinal = if let Some(p) = parent.or(target) {
                ordinals[p]
            } else {
                let name = protocol::stage_name(event).unwrap_or(protocol::DEFAULT_STAGE);
                if event.get("subagent").is_none() && segments.last().is_none_or(|s| s.name != name)
                {
                    segments.push(StageSegment {
                        ordinal: segments.len() + 1,
                        name: name.to_owned(),
                        sequences: Vec::new(),
                    });
                }
                segments.len()
            };
            segments[ordinal - 1].sequences.push(seq);
            ordinals.push(ordinal);
        }
        Ok(Self {
            events,
            segments,
            ordinals,
            links,
            ids,
        })
    }

    pub(super) fn position(&self, seq: u64) -> Result<usize, ExportError> {
        if !(1..=self.events.len() as u64).contains(&seq) {
            return Err(InvalidSelection);
        }
        Ok((seq - 1) as usize)
    }

    fn by_id(&self, id: &str) -> Result<usize, ExportError> {
        self.ids.get(id).copied().ok_or(InvalidSelection)
    }

    fn by_stage(&self, name: &str) -> Result<usize, ExportError> {
        let matches: Vec<_> = self
            .segments
            .iter()
            .filter(|s| s.name == name)
            .map(|s| s.ordinal)
            .collect();
        match matches.as_slice() {
            [] => Err(InvalidSelection),
            [ordinal] => Ok(*ordinal),
            _ => Err(ExportError::AmbiguousStage(matches)),
        }
    }

    pub fn select(&self, request: &SelectionRequest) -> Result<Vec<Included>, ExportError> {
        let mut positions = BTreeSet::new();
        let mut add = |pos| {
            positions.insert(pos);
            if positions.len() > MAX_NODES {
                return Err(TooLarge);
            }
            Ok(())
        };
        for selector in &request.selectors {
            match selector {
                Selector::Seq(seq) => add(self.position(*seq)?)?,
                Selector::EventId(id) => add(self.by_id(id)?)?,
                Selector::Range { first, last } => {
                    if first > last {
                        return Err(InvalidSelection);
                    }
                    for pos in self.position(*first)?..=self.position(*last)? {
                        add(pos)?;
                    }
                }
                Selector::Subtree(root) => {
                    let root = match root {
                        NodeKey::Seq(n) => self.position(*n)?,
                        NodeKey::EventId(id) => self.by_id(id)?,
                    };
                    let mut pending = vec![root];
                    while let Some(pos) = pending.pop() {
                        add(pos)?;
                        let children = &self.links[pos].children;
                        if children.len() + pending.len() >= MAX_NODES {
                            return Err(TooLarge);
                        }
                        pending.extend(children);
                    }
                }
                Selector::Stage(_) | Selector::Segment(_) => {
                    let ordinal = match selector {
                        Selector::Stage(name) => self.by_stage(name)?,
                        Selector::Segment(n) => *n,
                        _ => unreachable!(),
                    };
                    let segment = ordinal
                        .checked_sub(1)
                        .and_then(|i| self.segments.get(i))
                        .ok_or(InvalidSelection)?;
                    for seq in &segment.sequences {
                        add((*seq - 1) as usize)?;
                    }
                }
            }
        }
        if positions.is_empty() {
            return Err(InvalidSelection);
        }
        context::expand(self, &positions, request.context)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture(data: &str, task: &str) -> Vec<Value> {
        data.lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|event| event["task_id"] == task)
            .enumerate()
            .map(|(pos, mut event)| {
                event["seq"] = (pos + 1).into();
                event
            })
            .collect()
    }

    fn demo() -> Vec<Value> {
        fixture(include_str!("../../../demo/project-en.ndjson"), "docs-move")
    }

    fn select(index: &Index, args: &[&str]) -> Result<Vec<Included>, ExportError> {
        let args = args.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let parsed =
            Args::parse_repeatable(&args, &[], &["with-context", "no-context"], REPEATABLE)
                .unwrap();
        index.select(&SelectionRequest::parse(&parsed)?)
    }

    fn sequences(nodes: &[Included], role: NodeRole) -> Vec<u64> {
        nodes
            .iter()
            .filter(|n| n.role == role)
            .map(|n| n.seq)
            .collect()
    }

    #[test]
    fn demo_union_and_bounded_related_context() {
        let index = Index::new("docs-move", demo()).unwrap();
        let result = select(
            &index,
            &[
                "--nodes",
                "7,10",
                "--nodes=@e10,11-12",
                "--subtree",
                "@e11",
                "--subtree=12",
                "--with-context",
            ],
        )
        .unwrap();
        assert_eq!(sequences(&result, NodeRole::Selected), [7, 10, 11, 12]);
        assert_eq!(sequences(&result, NodeRole::Context), [1, 3, 6, 8, 9]);
        assert!(result.windows(2).all(|pair| pair[0].seq < pair[1].seq));
        assert_eq!(result[1].reasons, ["ref", "ancestor"]);
        assert!(result.last().unwrap().reasons.is_empty());
    }

    #[test]
    fn consecutive_spine_and_independent_parent_and_closure_edges() {
        let mut events = fixture(
            include_str!("../../../tests/fixtures/legacy.ndjson"),
            "docs-legacy",
        );
        events[0]["session"] = "A".into();
        events[1]["subtopic"] = "B".into();
        events[2]["parent_id"] = "e01".into();
        events[3]["subtopic"] = "B".into();
        events[3]["type"] = "method".into();
        events[4]["parent_id"] = "e04".into();
        events[5]["subtopic"] = "A".into();
        let index = Index::new("docs-legacy", events).unwrap();
        assert_eq!(index.ordinals, [1, 2, 1, 2, 2, 3, 3, 4]);
        assert!(
            matches!(select(&index, &["--stage=A"]), Err(ExportError::AmbiguousStage(n)) if n == [1,3])
        );
        let selected = select(
            &index,
            &["--segment=1", "--segment=3", "--subtopic=B", "--stage=B"],
        )
        .unwrap();
        assert_eq!(
            sequences(&selected, NodeRole::Selected),
            [1, 2, 3, 4, 5, 6, 7]
        );
        let branch = select(&index, &["--subtree=1"]).unwrap();
        assert_eq!(sequences(&branch, NodeRole::Selected), [1, 3]);
        let problem = select(&index, &["--nodes=3", "--with-context"]).unwrap();
        assert_eq!(sequences(&problem, NodeRole::Context), [1, 4, 5]);
        let method = select(&index, &["--nodes=4", "--with-context"]).unwrap();
        assert_eq!(sequences(&method, NodeRole::Context), [1, 3, 5]);
        let ask = select(&index, &["--nodes=6", "--with-context"]).unwrap();
        assert_eq!(sequences(&ask, NodeRole::Context), [1, 7]);
    }

    #[test]
    fn grammar_and_missing_references_fail_closed() {
        let mut events = demo();
        events[0]["event_id"] = "42".into();
        events[1]["event_id"] = "3-6".into();
        let index = Index::new("docs-move", events).unwrap();
        let ids = select(&index, &["--nodes=@3-6,@42"]).unwrap();
        assert_eq!(sequences(&ids, NodeRole::Selected), [1, 2]);
        for bad in [
            "--nodes=",
            "--nodes=0",
            "--nodes=02",
            "--nodes=+1",
            "--nodes=1,",
            "--nodes=1, 2",
            "--nodes=1-2-3",
            "--nodes=1-0",
            "--nodes=@",
            "--nodes=@..",
            "--nodes=2-1",
            "--nodes=1-18446744073709551615",
            "--nodes=18446744073709551616",
            "--nodes=16",
            "--nodes=@missing",
            "--subtree=1-3",
            "--subtree=@unknown",
            "--stage=preparation",
            "--stage=",
            "--segment=0",
            "--segment=4",
        ] {
            assert!(
                matches!(select(&index, &[bad]), Err(InvalidSelection)),
                "{bad}"
            );
        }
        assert!(matches!(select(&index, &[]), Err(InvalidSelection)));
        assert!(matches!(
            select(&index, &["--nodes=1", "--with-context", "--no-context"]),
            Err(InvalidSelection)
        ));
    }

    #[test]
    fn invalid_snapshots_are_rejected_before_selection() {
        let mut legacy = fixture(
            include_str!("../../../tests/fixtures/legacy.ndjson"),
            "docs-legacy",
        );
        legacy[5]["subagent"] = "historical".into();
        for (field, value) in [
            ("subagent", json!("😀".repeat(33))),
            ("subagent", Value::Null),
            ("next", json!(" ")),
            ("outcome", json!("adopted")),
            ("detail", json!("\u{1}".repeat(3000))),
        ] {
            let mut events = legacy.clone();
            events[5][field] = value;
            assert!(matches!(
                Index::new("docs-legacy", events),
                Err(InvalidSnapshot)
            ));
        }
        for (pos, field, value) in [
            (0, "subagent", json!("invalid-branch")),
            (1, "event_id", json!("e01")),
            (2, "task_id", json!("other")),
            (2, "seq", json!(4)),
            (2, "type", json!("other")),
            (4, "parent_id", json!("e05")),
            (4, "parent_id", json!("e06")),
            (6, "ref", json!("e04")),
            (6, "ref", json!("missing")),
        ] {
            let mut events = demo();
            events[pos][field] = value;
            assert!(matches!(
                Index::new("docs-move", events),
                Err(InvalidSnapshot)
            ));
        }
    }

    #[test]
    fn both_budgets_and_implicit_whole_task_are_hard_limits() {
        let events = (1..=257).map(|n| {
            let mut event = json!({
                "v":1, "task_id":"t", "event_id":n.to_string(), "seq":n, "base_version":n-1,
                "actor":"a", "text":"x", "next":"n", "type":if n == 1 { "start" } else { "progress" }
            });
            if n > 1 { event["parent_id"] = (n-1).to_string().into(); }
            event
        }).collect();
        let index = Index::new("t", events).unwrap();
        assert_eq!(
            select(&index, &["--nodes=33", "--with-context"])
                .unwrap()
                .len(),
            33
        );
        assert!(matches!(
            select(&index, &["--nodes=34", "--with-context"]),
            Err(TooLarge)
        ));
        assert_eq!(select(&index, &["--nodes=1-256"]).unwrap().len(), 256);
        assert!(matches!(select(&index, &["--subtree=1"]), Err(TooLarge)));
        let index = Index::new("docs-move", demo()).unwrap();
        assert!(matches!(
            select(&index, &["--nodes=2-15", "--with-context"]),
            Err(ExportError::WholeTaskRequiresSelection)
        ));
        assert_eq!(
            select(&index, &["--nodes=1-15", "--with-context"])
                .unwrap()
                .len(),
            15
        );
    }

    #[test]
    fn small_tasks_require_consent_for_full_history_but_allow_a_full_stage() {
        let mut events = demo();
        events.truncate(3);
        events[1]["type"] = "method".into();
        events[2]["type"] = "progress".into();
        events[2]["subtopic"] = events[0]["subtopic"].clone();
        events[2]["parent_id"] = "e02".into();
        let index = Index::new("docs-move", events).unwrap();
        assert!(matches!(
            select(&index, &["--nodes=3", "--with-context"]),
            Err(ExportError::WholeTaskRequiresSelection)
        ));
        let all = select(&index, &["--stage=Preparation", "--with-context"]).unwrap();
        assert_eq!(sequences(&all, NodeRole::Selected), [1, 2, 3]);
    }
}
