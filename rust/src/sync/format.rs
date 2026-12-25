//! A segment is immutable. Comparison and recovery use events, never blob boundaries.
use crate::{
    protocol,
    security::{auth::hex, config_guard::hash},
};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, SecondsFormat};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const MANIFEST: &[u8] = b"{\"format\":\"sitrepd-sync-v1\",\"schema_version\":1}\n";
const MAX_LINE: usize = 20 * 1024;
const MAX_SEGMENT: usize = 4 * 1024 * 1024;
const MAX_LINES: usize = 2048;

pub(super) type Files = BTreeMap<String, Vec<u8>>;
pub(super) type History = BTreeMap<String, Vec<Record>>;

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Record {
    pub v: u64,
    pub task_id: String,
    pub seq: u64,
    pub event_id: String,
    pub received_at: String,
    pub canonical_payload: Value,
}

fn shallow(bytes: &[u8]) -> bool {
    let (mut string, mut escape, mut depth) = (false, false, 0u32);
    for &b in bytes {
        if string {
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                string = false;
            }
        } else {
            match b {
                b'"' => string = true,
                b'{' | b'[' if depth < 4 => depth += 1,
                b'}' | b']' if depth > 0 => depth -= 1,
                b'{' | b'[' | b'}' | b']' => return false,
                _ => (),
            }
        }
    }
    !string && depth == 0 && std::str::from_utf8(bytes).is_ok()
}

impl Record {
    pub(crate) fn validate(&self) -> Result<()> {
        let p = &self.canonical_payload;
        ensure!(
            self.v == 1
                && p["v"] == self.v
                && p["task_id"] == self.task_id
                && p["event_id"] == self.event_id
                && (1..=protocol::MAX_SAFE).contains(&self.seq)
                && p["base_version"] == self.seq - 1
        );
        ensure!(
            self.received_at.len() == 24
                && self.received_at.ends_with('Z')
                && DateTime::parse_from_rfc3339(&self.received_at)?
                    .to_rfc3339_opts(SecondsFormat::Millis, true)
                    == self.received_at
        );
        protocol::validate_stored_event(p)?;
        let (_, canonical) = protocol::canonical_payload(p)?;
        ensure!(
            serde_json::to_vec(p)? == canonical.as_bytes()
                && canonical.len() <= protocol::MAX_BYTES
        );
        Ok(())
    }

    pub(crate) fn event(&self) -> Value {
        let mut event = self.canonical_payload.clone();
        event["seq"] = self.seq.into();
        event["received_at"] = self.received_at.clone().into();
        event
    }

    pub(crate) fn line(&self) -> Vec<u8> {
        let mut line = serde_json::to_vec(self).expect("serializable v1 record");
        line.push(b'\n');
        line
    }

    pub(crate) fn parse(line: &[u8]) -> Result<Self> {
        ensure!(line.len() < MAX_LINE && !line.contains(&b'\r') && shallow(line));
        let r: Self = serde_json::from_slice(line)?;
        r.validate()?;
        ensure!(serde_json::to_vec(&r)? == line);
        Ok(r)
    }
}

fn parts(path: &str) -> Option<(&str, u64, u64, &str)> {
    let mut parts = path.strip_prefix("v1/tasks/")?.split('/');
    let (bucket, key, name) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || !hex(key, 64) || bucket != &key[..2] {
        return None;
    }
    let mut name = name.strip_suffix(".ndjson")?.split('-');
    let number = |s: &str| {
        (s.len() == 10 && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse::<u64>().ok())
            .flatten()
    };
    let (start, end, sha) = (number(name.next()?)?, number(name.next()?)?, name.next()?);
    (name.next().is_none()
        && hex(sha, 16)
        && start >= 1
        && start <= end
        && end <= protocol::MAX_SAFE
        && end - start < MAX_LINES as u64)
        .then_some((key, start, end, sha))
}

pub(super) fn valid_path(path: &str) -> bool {
    path == "manifest.json" || parts(path).is_some()
}

fn segment(path: &str, bytes: &[u8]) -> Result<Vec<Record>> {
    let (key, start, end, sha) = parts(path).context("VAULT_INVALID")?;
    ensure!(
        bytes.len() <= MAX_SEGMENT
            && bytes.last() == Some(&b'\n')
            && !bytes.contains(&b'\r')
            && &hash(bytes)[..16] == sha
    );
    let mut rows = Vec::with_capacity((end - start + 1) as usize);
    for line in bytes[..bytes.len() - 1].split(|&b| b == b'\n') {
        let seq = start + rows.len() as u64;
        ensure!(seq <= end);
        let row = Record::parse(line)?;
        ensure!(row.seq == seq && hash(row.task_id.as_bytes()) == key);
        rows.push(row);
    }
    ensure!(rows.len() as u64 == end - start + 1);
    Ok(rows)
}

pub(super) fn split(rows: &[Record], files: &mut Files) -> Result<()> {
    let Some(first) = rows.first() else {
        return Ok(());
    };
    let key = hash(first.task_id.as_bytes());
    let mut start = first.seq;
    let mut bytes = Vec::new();
    let mut save = |start: u64, end: u64, bytes: Vec<u8>| -> Result<()> {
        let name = format!(
            "v1/tasks/{}/{key}/{start:010}-{end:010}-{}.ndjson",
            &key[..2],
            &hash(&bytes)[..16]
        );
        ensure!(
            valid_path(&name) && files.insert(name, bytes).is_none(),
            "VAULT_INVALID"
        );
        Ok(())
    };
    for (i, row) in rows.iter().enumerate() {
        row.validate()?;
        ensure!(row.task_id == first.task_id && row.seq == first.seq + i as u64);
        let line = row.line();
        ensure!(line.len() <= MAX_LINE);
        if bytes.len() + line.len() > MAX_SEGMENT || row.seq - start == MAX_LINES as u64 {
            save(start, row.seq - 1, std::mem::take(&mut bytes))?;
            start = row.seq;
        }
        bytes.extend(line);
    }
    save(start, first.seq + rows.len() as u64 - 1, bytes)
}

pub(super) fn prefix(rows: &[Record]) -> String {
    let mut digest = Sha256::new();
    for r in rows {
        // Each tuple has a canonical encoding and an unambiguous boundary.
        digest.update(
            serde_json::to_vec(&(r.seq, &r.event_id, &r.received_at, &r.canonical_payload))
                .unwrap(),
        );
        digest.update(b"\n");
    }
    format!("{:x}", digest.finalize())
}

#[derive(Default)]
pub(super) struct Tree {
    pub tasks: History,
    pub forks: BTreeSet<String>,
    pub edges: BTreeSet<(String, String)>,
    pub segments: BTreeMap<String, String>,
}

impl Tree {
    pub fn digest(&self) -> String {
        hash(&serde_json::to_vec(&self.segments).unwrap())
    }

    pub fn extend(&mut self, files: &Files) {
        for (path, data) in files {
            self.segments.insert(path.clone(), hash(data));
        }
    }

    pub fn decode(files: Files) -> Result<Self> {
        ensure!(files.get("manifest.json").map(Vec::as_slice) == Some(MANIFEST));
        let mut tree = Self::default();
        tree.extend(&files);
        for (path, raw) in files {
            if path == "manifest.json" {
                continue;
            }
            for r in segment(&path, &raw)? {
                if let Some(parent) = r.canonical_payload["parent_task"].as_str() {
                    tree.edges.insert((parent.to_owned(), r.task_id.clone()));
                }
                tree.tasks.entry(r.task_id.clone()).or_default().push(r);
            }
        }
        for (id, rows) in &mut tree.tasks {
            rows.sort_by_key(|e| e.seq);
            rows.dedup_by(|a, b| {
                if a.seq != b.seq {
                    return false;
                }
                if a != b {
                    tree.forks.insert(id.clone());
                }
                true
            });
            if rows.iter().enumerate().any(|(i, r)| r.seq != i as u64 + 1) {
                tree.forks.insert(id.clone());
            }
        }
        Ok(tree)
    }
}

#[cfg(test)]
pub(super) fn fixture(id: &str, seq: u64) -> Record {
    let p = serde_json::json!({"v":1,"task_id":id,"event_id":format!("e{seq}"),"actor":"agent",
        "base_version":seq-1,"text":"work","next":"check","type":if seq==1 {"start"}else{"progress"}});
    Record {
        v: 1,
        task_id: id.into(),
        seq,
        event_id: format!("e{seq}"),
        received_at: "2026-10-01T00:00:00.123Z".into(),
        canonical_payload: p,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_bytes_and_depth() {
        assert!(shallow(br#"[[[["\"\\[[[["]]]]"#));
        assert!(!shallow(b"[[[[[]]]]]"));
        assert!(!shallow(&[0xff]));
        let r = fixture("NUL", 1);
        let raw = String::from_utf8(r.line()).unwrap();
        let line = raw.trim_end();
        assert_eq!(Record::parse(line.as_bytes()).unwrap(), r);
        for bad in [
            line.replacen("\"v\":1", "\"v\":1,\"v\":1", 1),
            line.replace("\"actor\"", "\"text\":\"old\",\"actor\""),
            line.replace("123Z", "12Z"),
            line.replace(":1,", ":1.0,"),
            format!(" {line}"),
            line.replace("\"NUL\"", "\"CON\"").replacen("CON", "NUL", 1),
        ] {
            assert!(Record::parse(bad.as_bytes()).is_err());
        }
    }

    #[test]
    fn range_and_digest_bind_every_byte() -> Result<()> {
        let rows = [fixture("t", 1), fixture("t", 2)];
        let mut files = Files::new();
        split(&rows, &mut files)?;
        let (path, mut bytes) = files.pop_first().unwrap();
        assert_eq!(segment(&path, &bytes)?, rows);
        let key = hash(b"t");
        for bad in [
            path.replace("0000000001", "0000000002"),
            path.replace("0000000002", "0000000003"),
            path.replace(&key, &hash(b"z")),
            path.replace(&path[9..11], "XX"),
            path.replace(&hash(&bytes)[..16], "0000000000000000"),
        ] {
            assert!(segment(&bad, &bytes).is_err());
        }
        bytes[5] ^= 1;
        assert!(segment(&path, &bytes).is_err());
        Ok(())
    }

    #[test]
    fn full_payload_round_trip_and_event_aligned_splits() -> Result<()> {
        let mut records = Vec::new();
        for i in 1..=257 {
            let mut row = fixture("t", i);
            let p = &mut row.canonical_payload;
            p["detail"] = "字".repeat(4000).into();
            p["files"] = serde_json::json!(vec!["q".repeat(250); 16]);
            p["text"] = "".into();
            *p = protocol::canonical_payload(&{
                let mut t = p.clone();
                t["text"] = "z".into();
                t
            })?
            .0;
            let len = p.to_string().len();
            p["text"] = "z".repeat(protocol::MAX_BYTES + 1 - len).into();
            assert_eq!(p.to_string().len(), protocol::MAX_BYTES);
            let line = row.line();
            assert!(line.len() < 32768);
            assert_eq!(Record::parse(&line[..line.len() - 1])?, row);
            records.push(row);
        }
        let mut files = Files::new();
        split(&records, &mut files)?;
        assert_eq!(files.len(), 2);
        let small = (1..=2049).map(|s| fixture("z", s)).collect::<Vec<_>>();
        files.clear();
        split(&small, &mut files)?;
        assert_eq!(files.len(), 2);
        split(&small[..50], &mut files)?;
        files.insert("manifest.json".into(), MANIFEST.to_vec());
        let tree = Tree::decode(files)?;
        assert!(tree.forks.is_empty());
        assert_eq!(tree.tasks["z"], small);
        Ok(())
    }
}
