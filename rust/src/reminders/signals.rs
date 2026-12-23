use crate::security::privacy::unsafe_file;
use std::collections::{HashMap, HashSet};

const EN: &[&str] = &[
    "test", "tests", "testing", "fix", "fixes", "fixed", "fixing", "rust", "code", "file", "files",
    "task", "project", "issue", "problem", "method", "decision", "progress", "check", "verify",
    "update", "default", "stage", "run", "use", "using", "the", "and", "for", "with", "from",
    "this", "that",
];
const ZH: &[&str] = &[
    "测试",
    "修复",
    "问题",
    "方案",
    "检查",
    "验证",
    "项目",
    "任务",
    "文件",
    "更新",
    "处理",
    "执行",
    "继续",
    "进行",
    "失败",
    "完成",
    "代码",
    "使用",
    "工作",
    "进度",
    "相关",
    "尝试",
    "功能",
    "当前",
    "默认阶段",
];

pub(crate) fn normalize(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn latin(run: &[char], tokens: &mut HashSet<String>) {
    let mut start = 0;
    for i in 1..=run.len() {
        if i == run.len()
            || (run[i].is_ascii_uppercase()
                && (!run[i - 1].is_ascii_uppercase()
                    || run.get(i + 1).is_some_and(char::is_ascii_lowercase)))
        {
            if (3..=32).contains(&(i - start)) && run[start].is_ascii_alphabetic() {
                let token = run[start..i]
                    .iter()
                    .collect::<String>()
                    .to_ascii_lowercase();
                if !EN.contains(&token.as_str()) {
                    tokens.insert(token);
                    if tokens.len() == 64 {
                        break;
                    }
                }
            }
            start = i;
        }
    }
}

fn cjk(c: char) -> bool {
    matches!(c, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' |
        '\u{ac00}'..='\u{d7af}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{323af}')
}

pub(crate) fn tokens(field: &str) -> HashSet<String> {
    let mut text: String = field
        .chars()
        .map(|c| match c {
            '\u{ff01}'..='\u{ff5e}' => char::from_u32(c as u32 - 0xfee0).unwrap(),
            _ => c,
        })
        .collect();
    for noise in ZH {
        if text.contains(noise) {
            text = text.replace(noise, " ");
        }
    }
    let mut set = HashSet::new();
    let mut run = Vec::new();
    let mut prev = None;
    for c in text.chars().chain([' ']) {
        if c.is_ascii_alphanumeric() {
            run.push(c);
        } else if !run.is_empty() {
            latin(&run, &mut set);
            run.clear();
        }
        if set.len() == 64 {
            break;
        }
        if cjk(c) {
            if let Some(last) = prev {
                set.insert(format!("{last}{c}"));
            }
            prev = Some(c);
        } else {
            prev = None;
        }
        if set.len() == 64 {
            break;
        }
    }
    set
}

pub(crate) fn relative(path: &str) -> Option<String> {
    if unsafe_file(path)
        || path.contains(':')
        || path.chars().any(crate::security::terminal::control)
    {
        return None;
    }
    let mut parts = vec![];
    for part in path.trim().split(['/', '\\']) {
        match part {
            "" | "." => (),
            ".." => {
                parts.pop()?;
            }
            _ if part.starts_with('~') => return None,
            _ => parts.push(part),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

pub(crate) fn specific_stem(path: &str) -> Option<&str> {
    let name = path.rsplit('/').next()?;
    let stem = name.rsplit_once('.').map_or(name, |(s, _)| s);
    (!matches!(
        stem.to_ascii_lowercase().as_str(),
        "" | "main"
            | "index"
            | "lib"
            | "mod"
            | "app"
            | "test"
            | "tests"
            | "common"
            | "utils"
            | "readme"
            | "cargo"
            | "package"
    ))
    .then_some(stem)
}

pub(crate) fn exact_file(raw: &str) -> Option<String> {
    match raw.trim().rsplit(['/', '\\']).next()? {
        "" | "." | ".." => None,
        _ => relative(raw).filter(|path| specific_stem(path).is_some()),
    }
}

#[derive(Default)]
pub(super) struct Paths {
    exact: HashSet<String>,
    stems: HashMap<String, HashSet<String>>,
    parents: HashSet<String>,
    generic: HashSet<String>,
}

impl Paths {
    pub fn add(&mut self, raw: &str) {
        let Some(path) = relative(raw) else {
            return;
        };
        let parent = path.rsplit_once('/').map_or("", |(s, _)| s);
        if !matches!(parent, "" | "src" | "rust" | "web" | "tests") {
            self.parents.insert(parent.into());
        }
        if let Some(stem) = specific_stem(&path) {
            self.stems
                .entry(stem.into())
                .or_default()
                .insert(parent.into());
            self.exact.insert(path);
        } else {
            self.generic.insert(path);
        }
    }

    pub fn overlap(&self, other: &Self) -> (usize, usize) {
        let exact = self.exact.intersection(&other.exact).count();
        let points = if exact > 1 {
            8
        } else if exact == 1 {
            6
        } else if self.stems.iter().any(|(stem, dirs)| {
            other
                .stems
                .get(stem)
                .is_some_and(|other_dirs| dirs.len() > 1 || dirs != other_dirs)
        }) {
            3
        } else {
            usize::from(
                !self.parents.is_disjoint(&other.parents)
                    || !self.generic.is_disjoint(&other.generic),
            )
        };
        (points, exact)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifiers_noise_and_distinct_token_limits() {
        let mixed = tokens("retryQueue retry_queue HTTPServer ｐ９５Latency 测试缓存穿透修复测试");
        assert_eq!(
            mixed,
            HashSet::from(
                [
                    "retry", "queue", "http", "server", "p95", "latency", "缓存", "存穿", "穿透"
                ]
                .map(String::from)
            )
        );
        assert!(tokens("测试方案 fix Rust tests 124 问题 进度").is_empty());
        assert_eq!(tokens("甲乙测试丙丁").len(), 2);
        assert_eq!(
            tokens(&(0..90).map(|n| format!("code{n} ")).collect::<String>()).len(),
            64
        );
    }

    #[test]
    fn lexical_paths_never_escape_or_credit_generic_stems() {
        for bad in [
            "~/a",
            "../b",
            r"C:\src\a",
            r"\\host\public",
            "/a",
            "file:x",
            "src/.env/a",
            "src/../../a",
            "src/admin.token",
        ] {
            assert_eq!(relative(bad), None);
        }
        let mut a = Paths::default();
        let mut b = Paths::default();
        a.add("src/main.rs");
        b.add("src/other.rs");
        assert_eq!(a.overlap(&b), (0, 0));
        b.add("src/main.rs");
        assert_eq!(a.overlap(&b), (1, 0));
        a.add(r".\rust\tmp\..\src\retry.rs");
        b.add("rust/src/retry.ts");
        assert_eq!(a.overlap(&b), (1, 0));
        b.add("lib/retry.js");
        assert_eq!(a.overlap(&b), (3, 0));
        b.add("rust/src/retry.rs");
        assert_eq!(a.overlap(&b), (6, 1));
        a.add("src/other.rs");
        assert_eq!(a.overlap(&b), (8, 2));
    }
}
