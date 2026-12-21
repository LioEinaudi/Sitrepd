//! Open the private database only inside the server's serialized Store operation.
//! The v1 database is never attached, migrated or written by the link path.
use crate::{
    adapter::NativeSessionContext,
    protocol::AppError,
    security::{auth, config_guard},
    store::{CommittedEvent, Store},
    workspace,
};
use anyhow::ensure;
use chrono::{SecondsFormat, Utc};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    fs::OpenOptions,
    path::{Path, PathBuf},
};

const SCHEMA: &str = "
    CREATE TABLE session_links (
        session_ref TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK(seq > 0),
        received_at TEXT NOT NULL,
        host TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        turn_id TEXT,
        subagent TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(task_id, event_id)
    ) STRICT;
    PRAGMA user_version = 1;";

// Reject hardlinks before opening the file as well as on the handle.
// On Unix, closing another fd for the main DB can release its process locks.
fn private_file(path: &Path) -> anyhow::Result<bool> {
    let Some(meta) = workspace::entry(path)? else {
        return Ok(false);
    };
    ensure!(workspace::single_file(path, &meta)? && auth::open_regular(path)?.is_some());
    Ok(true)
}

// Creating the DB with private permissions also gives SQLite's journals
// the correct mode. Validate every file before SQLite can recover it.
fn private_path(dir: &Path, create: bool) -> anyhow::Result<Option<PathBuf>> {
    config_guard::directories(dir)?;
    auth::verify_dir(dir)?;
    #[cfg(target_os = "macos")]
    let dir = &dir.canonicalize()?; // Resolve the OS /var and /tmp aliases for NOFOLLOW.
    let path = dir.join(auth::SESSION_FILES[0]);
    let exists = private_file(&path)?;
    for name in &auth::SESSION_FILES[1..] {
        // Never replay an orphaned journal against a new database.
        ensure!(!private_file(&dir.join(name))? || exists);
    }
    if !exists {
        if !create {
            return Ok(None);
        }
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.create_new(true).write(true).open(&path)?;
        ensure!(private_file(&path)?);
    }
    Ok(Some(path))
}

fn open(dir: &Path, write: bool) -> Result<Option<Connection>, AppError> {
    let Some(path) = private_path(dir, write).map_err(|_| AppError::internal())? else {
        return Ok(None);
    };
    let access = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        // SQLite can rebuild the WAL index in our writable private directory
        // while the database connection itself stays read-only.
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let db = Connection::open_with_flags(path, access | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    match db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? {
        0 if !write => return Ok(None),
        0 | 1 => {}
        _ => {
            return Err(AppError::new(
                500,
                "UNSUPPORTED_DATABASE",
                "不支持此会话库版本",
            ));
        }
    }
    if write {
        let mode: String = db.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
        if mode != "wal" {
            return Err(AppError::internal());
        }
        db.execute_batch("PRAGMA synchronous = FULL")?;
    }
    Ok(Some(db))
}

#[derive(Serialize)]
pub(super) struct Location {
    pub session_ref: String,
    pub task_id: String,
    pub event_id: String,
    pub seq: i64,
    pub received_at: String,
    #[serde(flatten)]
    pub native: NativeSessionContext,
    pub subagent: Option<String>,
}

const SELECT: &str = "SELECT session_ref, task_id, event_id, seq, received_at,
    host, native_session_id, turn_id, subagent FROM session_links";

impl Location {
    fn decode(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            session_ref: row.get(0)?,
            task_id: row.get(1)?,
            event_id: row.get(2)?,
            seq: row.get(3)?,
            received_at: row.get(4)?,
            native: NativeSessionContext {
                host: row.get(5)?,
                native_session_id: row.get(6)?,
                turn_id: row.get(7)?,
            },
            subagent: row.get(8)?,
        })
    }

    fn verify(&self, current: Option<&CommittedEvent>) -> Result<(), AppError> {
        if current.is_some_and(|row| {
            row.seq == self.seq
                && row.received_at == self.received_at
                && row.subagent == self.subagent
        }) {
            Ok(())
        } else {
            Err(AppError::new(
                409,
                "SESSION_EVENT_MISMATCH",
                "会话关联与当前事件记录不匹配",
            ))
        }
    }
}

pub(super) fn link(
    dir: &Path,
    store: &Store,
    task: &str,
    event: &str,
    native: &NativeSessionContext,
) -> Result<Value, AppError> {
    let committed = store
        .committed_event(task, event)?
        .ok_or_else(|| AppError::new(404, "SESSION_EVENT_NOT_FOUND", "未找到已提交事件"))?;
    let mut db = open(dir, true)?.ok_or_else(AppError::internal)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if tx.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == 0 {
        tx.execute_batch(SCHEMA)?;
    }
    let existing = tx
        .query_row(
            &format!("{SELECT} WHERE task_id = ? AND event_id = ?"),
            [task, event],
            Location::decode,
        )
        .optional()?;
    if let Some(previous) = existing {
        previous.verify(Some(&committed))?;
        if &previous.native != native {
            return Err(AppError::new(
                409,
                "SESSION_LINK_CONFLICT",
                "该事件已关联其他会话或轮次",
            ));
        }
        return Ok(json!({"session_ref": previous.session_ref, "duplicate": true}));
    }
    let reference = format!("sref_{:032x}", rand::random::<u128>());
    let created = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    tx.execute(
        "INSERT INTO session_links (session_ref, task_id, event_id, seq, received_at,
         host, native_session_id, turn_id, subagent, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            reference,
            task,
            event,
            committed.seq,
            committed.received_at,
            native.host,
            native.native_session_id,
            native.turn_id,
            committed.subagent,
            created
        ],
    )?;
    tx.commit()?;
    Ok(json!({"session_ref": reference, "duplicate": false}))
}

pub(super) fn find(
    dir: &Path,
    store: &Store,
    task: Option<&str>,
    event: Option<&str>,
    reference: Option<&str>,
) -> Result<Vec<Location>, AppError> {
    let args = [task, event.or(reference)];
    let (filter, values) = match (task, event, reference) {
        (_, None, Some(_)) => (
            "session_ref = ?2 AND (?1 IS NULL OR task_id = ?1)",
            &args[..],
        ),
        (Some(_), Some(_), None) => ("task_id = ?1 AND event_id = ?2", &args[..]),
        (Some(_), None, None) => ("task_id = ?1 ORDER BY seq", &args[..1]),
        _ => return Err(AppError::new(400, "INVALID_QUERY", "无效的会话查询")),
    };
    let Some(db) = open(dir, false)? else {
        return Ok(Vec::new());
    };
    let mut stmt = db.prepare(&format!("{SELECT} WHERE {filter}"))?;
    stmt.query_map(rusqlite::params_from_iter(values), Location::decode)?
        .map(|row| {
            let location = row?;
            let current = store.committed_event(&location.task_id, &location.event_id)?;
            location.verify(current.as_ref())?;
            Ok(location)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn links_are_lazy_durable_and_bound_to_the_original_commit() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = &tmp.path().join("data");
        auth::prepare_dir(dir)?;
        let main = dir.join("sitrepd.sqlite");
        let mut store = Store::open(&main, true)?;
        let native = NativeSessionContext {
            host: "generic".into(),
            native_session_id: "example-id".into(),
            turn_id: None,
        };
        let post = |store: &Store| link(dir, store, "t", "e", &native);
        let list = |store: &Store| find(dir, store, Some("t"), None, None);
        assert_eq!(post(&store).unwrap_err().code, "SESSION_EVENT_NOT_FOUND");
        for event in [None, Some("e")] {
            assert!(matches!(
                find(dir, &store, None, event, None),
                Err(e) if e.code == "INVALID_QUERY"
            ));
        }
        assert!(list(&store)?.is_empty());
        assert!(
            auth::SESSION_FILES
                .iter()
                .all(|name| !dir.join(name).exists())
        );
        store.report(
            &json!({"type":"start", "v":1, "task_id":"t", "event_id":"e",
            "actor":"test", "base_version":0, "text":"start", "next":"verify"}),
        )?;
        let ack = post(&store)?;
        assert_eq!(ack["duplicate"], false);
        assert_eq!(
            post(&store)?,
            json!({"session_ref":ack["session_ref"], "duplicate":true})
        );
        assert_eq!(list(&store)?[0].native, native);
        {
            let db = open(dir, true)?.unwrap();
            for (pragma, value) in [("user_version", 1), ("synchronous", 2)] {
                assert_eq!(
                    db.pragma_query_value(None, pragma, |r| r.get::<_, i64>(0))?,
                    value
                );
            }
            assert_eq!(
                db.pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))?,
                "wal"
            );
        }
        // Emulate an offline restore that reused both identifiers and sequence.
        drop(store);
        Connection::open(&main)?.execute("UPDATE events SET received_at = 'different'", [])?;
        let restored = Store::open(&main, true)?;
        assert!(matches!(list(&restored), Err(e) if e.code == "SESSION_EVENT_MISMATCH"));
        assert_eq!(post(&restored).unwrap_err().code, "SESSION_EVENT_MISMATCH");
        Ok(())
    }

    #[test]
    fn first_read_only_lookup_recovers_uncheckpointed_wal_without_shm() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("data");
        let restored = tmp.path().join("restored");
        auth::prepare_dir(&dir)?;
        auth::prepare_dir(&restored)?;
        let mut store = Store::open(&dir.join("sitrepd.sqlite"), true)?;
        store.report(
            &json!({"type":"start", "v":1, "task_id":"t", "event_id":"e",
            "actor":"test", "base_version":0, "text":"start", "next":"verify"}),
        )?;
        let native = NativeSessionContext {
            host: "generic".into(),
            native_session_id: "example-id".into(),
            turn_id: None,
        };
        link(&dir, &store, "t", "e", &native)?;

        // Snapshot the committed frames before the writer checkpoints on close.
        let writer = open(&dir, true)?.unwrap();
        writer.execute_batch(
            "PRAGMA wal_autocheckpoint = 0; UPDATE session_links SET turn_id = 'in-wal';",
        )?;
        for name in ["session-links.sqlite", "session-links.sqlite-wal"] {
            auth::write_private(&restored.join(name), &fs::read(dir.join(name))?)?;
        }
        drop(writer);
        assert!(fs::metadata(restored.join("session-links.sqlite-wal"))?.len() > 32);
        assert!(!restored.join("session-links.sqlite-shm").exists());
        let links = find(&restored, &store, Some("t"), Some("e"), None)?;
        assert_eq!(links[0].native.turn_id.as_deref(), Some("in-wal"));
        Ok(())
    }

    #[test]
    fn redirected_database_and_journals_are_rejected_before_sqlite_opens() -> anyhow::Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = &tmp.path().join("data");
        auth::prepare_dir(dir)?;
        let target = dir.join("unrelated");
        auth::write_private(&target, b"untouched")?;
        for name in auth::SESSION_FILES {
            let path = dir.join(name);
            fs::hard_link(&target, &path)?;
            assert!(private_path(dir, true).is_err());
            assert!(private_path(dir, false).is_err());
            fs::remove_file(&path)?;
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&target, &path)?;
                assert!(private_path(dir, true).is_err());
                fs::remove_file(&path)?;
            }
            private_path(dir, true)?;
        }
        assert_eq!(fs::read(target)?, b"untouched");
        Ok(())
    }
}
