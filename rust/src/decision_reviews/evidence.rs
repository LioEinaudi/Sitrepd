use super::{DecisionBaseline, Node, field, later};
use crate::{
    protocol::stage_name,
    reminders::signals::{exact_file, normalize, tokens},
    resume::polling_title,
};
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::LazyLock};

static REPLACE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)\b(replace[ds]?|supersede[ds]?|switch(ed|es)?|revert(ed|s)?|",
        r"abandon(ed|s)?|retire[ds]?|instead\s+of)\b|已?替换|取代|改用|切换|回退|废弃|撤销|弃用",
    ))
    .unwrap()
});
static MODIFY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)\b(fix(ed|es|ing)?|chang(e[ds]?|ing)|modif(y|ied|ies|ying)|updat(e[ds]?|ing)|",
        r"rewrit(es?|ten|ing)|rewrote|remov(e[ds]?|ing)|migrat(e[ds]?|ing)|add(ed|s|ing)?|",
        r"adjust(ed|s|ing)?|refactor(ed|s|ing)?)\b|修改|重写|删除|迁移|调整|重构|更改|新增|添加|修复|更新",
    )).unwrap()
});
static TENTATIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)[?？]|\b(if|maybe|might|would|could|should|consider|propose|plan to|will)\b",
        r"|考虑|计划|是否|如果|可能|建议|暂缓",
    ))
    .unwrap()
});
static NEGATED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)(?:\b(no|not|never|without|avoid)\b|n['’]t\b)(?:\s+\w+){0,3}\s*$",
        r"|(?:不|无需|未|没有|避免|禁止|拒绝)(?:再|要|会|能|需要|允许|打算|准备|进行)?\s*$",
    ))
    .unwrap()
});
static CHECK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)\b(pass(ed|ing)?|green|verified|verify|verification|reviewed|audited|read.only|",
        r"tested|testing|checked|checking|lint(ed|ing)?|clippy|fmt|cargo test|npm test)\b",
        r"|\b(ci|tests?|checks?|review|build)\s*(only|ok|done|complete[d]?|successful|succeeded|clean)?[.!]?$",
        r"|验证|审核|审查|检查|通过|复测|只读|全绿|(?:测试|构建|编译)(?:完成|成功)?$",
    )).unwrap()
});

fn denied(text: &str, action: &Regex) -> bool {
    action
        .find(text)
        .is_some_and(|m| NEGATED.is_match(&text[..m.start()]))
}

fn verification_or_poll_only(title: &str) -> bool {
    TENTATIVE.is_match(title)
        || denied(title, &MODIFY)
        || denied(title, &REPLACE)
        || ((polling_title(title) || CHECK.is_match(title))
            && !MODIFY.is_match(title)
            && !REPLACE.is_match(title))
}

pub(super) struct Signals {
    title: String,
    terms: HashSet<String>,
    pub files: HashSet<String>,
    pub stage: Option<String>,
    replacement: bool,
    affirmative: bool,
    file_change: bool,
}

impl Signals {
    pub fn new(event: &Value) -> Self {
        let text = field(event, "text");
        let detail = field(event, "detail");
        let kind = field(event, "type");
        let title = normalize(text);
        let terms = tokens(&MODIFY.replace_all(&REPLACE.replace_all(text, " "), " "));
        let affirmative =
            kind == "decision" && !TENTATIVE.is_match(text) && !denied(text, &REPLACE);
        Self {
            title,
            terms,
            files: event["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| exact_file(p.as_str()?))
                .collect(),
            stage: stage_name(event)
                .map(normalize)
                .filter(|s| !tokens(s).is_empty()),
            replacement: affirmative
                && (REPLACE.is_match(text)
                    || (REPLACE.is_match(detail)
                        && !TENTATIVE.is_match(detail)
                        && !denied(detail, &REPLACE))),
            affirmative,
            file_change: matches!(kind, "progress" | "resolve") && !verification_or_poll_only(text),
        }
    }

    fn same_topic(&self, other: &Self) -> bool {
        let (mut latin, mut cjk) = (0, 0);
        for word in self.terms.intersection(&other.terms) {
            if word.is_ascii() {
                latin += 1;
            } else {
                cjk += 1;
            }
        }
        (latin >= 2 || cjk >= 3 || (latin >= 1 && cjk >= 2))
            && 2 * (latin + cjk) >= self.terms.len().max(other.terms.len())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Reason {
    FileChange,
    LaterProblem,
    Replacement,
}

pub(super) struct Candidate<'a> {
    node: &'a Node,
    project: bool,
    reason: Reason,
    link: bool,
    exact: usize,
    stage: bool,
    topic: bool,
}

impl<'a> Candidate<'a> {
    fn outranks(&self, old: &Self) -> bool {
        let strength = |c: &Self| (c.reason, c.link, c.exact);
        if strength(self) != strength(old) {
            return strength(self) > strength(old);
        }
        let (a, b) = (&self.node.event, &old.node.event);
        if a["task_id"] == b["task_id"] {
            return self.node.seq() > old.node.seq();
        }
        later(a, b)
            || (!later(b, a)
                && (!self.project, self.topic, self.stage) > (!old.project, old.topic, old.stage))
    }

    pub fn consider(self, best: &mut Option<Self>) {
        if best.as_ref().is_none_or(|old| self.outranks(old)) {
            *best = Some(self);
        }
    }

    pub fn item(self, seq: u64) -> Value {
        let reason = match self.reason {
            Reason::Replacement => "replacement_report",
            Reason::LaterProblem => "later_problem",
            Reason::FileChange => "file_change",
        };
        let by: Vec<_> = [
            (self.link, "link"),
            (self.exact > 0, "file"),
            (self.stage, "stage"),
            (self.topic, "topic"),
        ]
        .into_iter()
        .filter_map(|(matched, label)| matched.then_some(label))
        .collect();
        if self.project {
            json!({"seq":seq, "reason":reason, "scope":"project", "matched_by":by})
        } else {
            json!({"seq":seq, "reason":reason, "scope":"task", "evidence_seq":self.node.seq(), "matched_by":by})
        }
    }
}

pub(super) fn find<'a>(
    task: &[Node],
    baseline: &DecisionBaseline,
    source: &'a [Node],
    project: bool,
) -> Option<Candidate<'a>> {
    let mut best = None;
    let d = &task[baseline.decision];
    let accepted = &task[baseline.accepted];
    let paths = d.files(task);
    let problem = d
        .ancestors
        .iter()
        .copied()
        .find(|&p| task[p].kind() == "problem");
    let mut implemented = None;
    let start = if project { 1 } else { baseline.accepted };
    for (i, e) in source.iter().enumerate().skip(start) {
        if !project && e.early != d.early {
            break;
        }
        if !project && d.confirmation == Some(i) && e.phase > 0 {
            implemented.get_or_insert(e.phase);
        }
        if (!project && i == baseline.accepted)
            || (project && !later(&e.event, &accepted.event))
            || e.event["outcome"] == "dropped"
            || (e.accepted.is_none() && e.kind() != "problem")
        {
            continue;
        }

        let later_stage = project || (d.phase > 0 && e.phase > d.phase);
        if e.kind() == "decision" && !(e.signals.replacement || later_stage)
            || (!project && e.phase == 0 && matches!(e.kind(), "progress" | "resolve"))
        {
            continue;
        }
        let parent = if project {
            None
        } else {
            e.ancestors.first().copied()
        };
        let direct = parent == Some(baseline.decision);
        let descendant = !project && e.ancestors.contains(&baseline.decision);
        let files = e.files(source);
        let exact = paths.intersection(files).count();
        let focused = exact > 0 && paths.len() <= 5 && files.len() <= 5;
        let stage = d.signals.stage.is_some() && d.signals.stage == e.signals.stage;
        let topic = d.signals.same_topic(&e.signals);
        let conflict = exact == 0 && !paths.is_empty() && !files.is_empty();
        let related = focused || (exact > 0 && topic) || (stage && topic && !conflict);
        let (reason, link) = match e.kind() {
            "decision" if d.signals.title != e.signals.title && e.complete => {
                let explicit = e.signals.replacement
                    && ((!descendant && related) || (direct && (exact > 0 || topic)));
                let independent =
                    !descendant && later_stage && focused && topic && e.signals.affirmative;
                if !explicit && !independent {
                    continue;
                }
                (Reason::Replacement, direct)
            }
            "problem" if !e.early && e.closed.is_none() => {
                let linked = direct
                    || parent.is_some_and(|p| {
                        d.confirmation.is_some_and(|c| c == p && c < i)
                            || (Some(p) == problem && task[p].closed.is_some_and(|c| c < i))
                    });
                // Identical bulk attachments on every report are often a
                // batch manifest. Require topic corroboration for that case.
                let manifest = exact > 5
                    && paths == files
                    && !topic
                    && task.first().is_some_and(|start| {
                        start.kind() == "start" && &start.signals.files == paths
                    });
                if !(linked || related) || manifest {
                    continue;
                }
                (Reason::LaterProblem, linked)
            }
            "progress" | "resolve" if exact > 0 && e.complete => {
                if !project && stage && e.kind() == "progress" {
                    implemented.get_or_insert(e.phase);
                }
                if descendant
                    || (!project && problem.is_some_and(|p| task[p].closed == Some(i)))
                    || !(focused || topic)
                    || !e.signals.file_change
                    || !(project || implemented.is_some_and(|phase| phase > 0 && e.phase > phase))
                {
                    continue;
                }
                (Reason::FileChange, false)
            }
            _ => continue,
        };
        Candidate {
            node: e,
            project,
            reason,
            link,
            exact,
            stage,
            topic,
        }
        .consider(&mut best);
    }
    best
}
