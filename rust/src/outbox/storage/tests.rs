use super::*;
use crate::protocol::{MAX_BYTES as EVENT_BYTES, parse_event};
use serde_json::json;

fn fixture() -> Result<(tempfile::TempDir, PathBuf)> {
    let home = tempfile::tempdir()?;
    let data = home.path().canonicalize()?.join("data");
    auth::prepare_dir(&data)?;
    Ok((home, data))
}

fn report(id: usize) -> Entry {
    // Metadata only. These tests never open a network connection.
    Entry {
        v: 1,
        created_ms: now(),
        order: 0,
        port: u16::MAX,
        workspace: "a".repeat(64),
        database: "b".repeat(64),
        anchor: "c".repeat(64),
        automatic: true,
        blocked: None,
        event: json!({"v":1, "task_id":"work", "event_id":format!("e{id}"), "actor":"agent",
            "base_version":1, "text":"Checked", "next":"Verify", "type":"progress"}),
    }
}

#[tokio::test]
async fn interrupted_publication_is_never_replayed_and_only_writers_collect_it() -> Result<()> {
    let (_home, data) = fixture()?;
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    queue.insert(report(1))?;
    let dir = queue.dir.clone();
    let leftover = || -> Result<PathBuf> {
        let mut file = tempfile::Builder::new()
            .prefix(".pending-")
            .rand_bytes(16)
            .tempfile_in(&dir)?;
        std::io::Write::write_all(&mut file, b"{")?;
        Ok(file.keep()?.1)
    };
    let stage = leftover()?;
    drop(queue);
    assert_eq!(Queue::inspect(&data)?.unwrap().records.len(), 1);
    super::super::purge(&data, true, async || Ok(())).await?;
    assert!(stage.exists());
    let mut queue = Queue::lock(&data, false).await?.unwrap();
    assert!(!stage.exists());
    queue.insert(report(2))?;
    assert_eq!(queue.records.len(), 2);
    let stage = leftover()?;
    drop(queue);
    let alias = data.join("alias");
    fs::hard_link(&stage, &alias)?;
    assert!(Queue::lock(&data, false).await.is_err());
    assert!(stage.exists());
    fs::remove_file(alias)?;
    let unknown = dir.join(".pending-other");
    fs::write(&unknown, [])?;
    assert!(Queue::lock(&data, false).await.is_err());
    assert!(unknown.exists() && stage.exists());
    fs::remove_file(unknown)?;
    super::super::purge(&data, false, async || Ok(())).await?;
    assert!(!stage.exists());
    assert!(Queue::inspect(&data)?.unwrap().records.is_empty());
    Ok(())
}

#[tokio::test]
async fn clock_rollback_keeps_the_original_deadline_and_defers_dispatch() -> Result<()> {
    use crate::{client::Client, config::Endpoint, outbox};
    let (home, data) = fixture()?;
    let root = home.path().canonicalize()?;
    let mut first = report(1);
    first.workspace = outbox::workspace_id(&root)?;
    first.created_ms += 60_000;
    let created = first.created_ms;
    assert!(!first.expired(created - 1));
    assert!(!first.expired(created - 60_000));
    assert!(!first.expired(created - 300_000));
    assert!(first.expired(created - 300_001));
    assert!(!first.expired(created + 86_399_999));
    assert!(first.expired(created + 86_400_000));
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    queue.insert(first)?;
    queue.insert(report(2))?;
    assert_eq!(queue.records.len(), 2);
    drop(queue);
    // No network or database is needed while the clock trails creation.
    let client = Client::new(
        Endpoint {
            port: u16::MAX,
            data_dir: data.clone(),
        },
        false,
    );
    let result = outbox::drain(&client, &root, &json!({}), None).await?;
    assert_eq!(result.reasons, [json!("CLOCK_SKEW")]);
    let queue = Queue::inspect(&data)?.unwrap();
    assert_eq!(queue.records[0].entry.created_ms, created);
    Ok(())
}

#[tokio::test]
async fn delivery_order_survives_replacement_and_a_fully_drained_queue() -> Result<()> {
    let (_home, data) = fixture()?;
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    let first = report(1);
    let created = first.created_ms;
    assert!(!first.expired(created + 86_400_000 - 1));
    assert!(first.expired(created + 86_400_000));
    queue.insert(first)?;
    let mut duplicate = report(1);
    duplicate.created_ms = created + 1;
    queue.insert(duplicate.clone())?;
    duplicate.event["text"] = "Changed".into();
    assert!(queue.insert(duplicate).is_err());
    assert_eq!(queue.records.len(), 1);
    assert_eq!(queue.records[0].entry.created_ms, created);

    queue.insert(report(2))?;
    let last = queue.records[1].entry.order;
    let mut updated = queue.records[0].entry.clone();
    updated.event["base_version"] = 2.into();
    queue.replace(0, updated)?;
    queue.purge(true)?;
    drop(queue);
    let mut queue = Queue::lock(&data, false).await?.unwrap();
    assert_eq!(queue.records.len(), 2);
    let first = &queue.records[0].entry;
    assert_eq!(first.event["base_version"], 2);
    assert_eq!(first.created_ms, created);
    assert!(first.order < last);
    assert_eq!(queue.records[1].entry.order, last);
    queue.purge(false)?;
    assert_eq!(queue.bytes, 0);
    drop(queue);
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    queue.insert(report(3))?;
    assert!(queue.records[0].entry.order > last);
    Ok(())
}

#[tokio::test]
async fn inspect_scopes_counts_without_collecting_expired_entries() -> Result<()> {
    use crate::{
        config::Endpoint,
        outbox::{self, Block},
    };
    let (home, data) = fixture()?;
    let root = home.path().canonicalize()?;
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    let ep = Endpoint {
        port: u16::MAX,
        data_dir: data.clone(),
    };
    let scope = outbox::workspace_id(&root)?;
    for id in 1..=6 {
        let mut item = report(id);
        item.workspace.clone_from(&scope);
        match id {
            1 => item.blocked = Some(Block::VersionConflict),
            2 => {
                item.automatic = false;
                item.event = json!({"type":"start", "task_id":"other", "event_id":"begin"});
            }
            3 => item.port -= 1,
            4 => item.workspace = "f".repeat(64),
            5 => (),
            6 => item.created_ms = 1,
            _ => unreachable!(),
        }
        queue.insert(item)?;
    }
    drop(queue);
    let counts = outbox::inspect(&root, &ep).unwrap();
    assert_eq!(
        (
            counts.blocked,
            counts.pending,
            counts.expired,
            counts.verification
        ),
        (1, 1, 1, 1)
    );
    let mut queue = Queue::lock(&data, false).await?.unwrap();
    assert_eq!(queue.records.len(), 6);
    queue.insert(report(7))?;
    assert_eq!(queue.records.len(), 6);
    assert!(
        !queue
            .records
            .iter()
            .any(|r| r.entry.event["event_id"] == "e6")
    );
    Ok(())
}

#[tokio::test]
async fn independent_unconfirmed_reports_fill_64_slots_and_preserve_every_retry() -> Result<()> {
    use crate::{
        config::Endpoint,
        outbox::{Delivery, database_id},
        security::privacy::Registry,
    };
    let (home, data) = fixture()?;
    let root = home.path().canonicalize()?;
    // Only the file identity is used for admission. No daemon is needed.
    fs::write(data.join("sitrepd.sqlite"), [])?;
    let health = json!({
        "database_id": &database_id(&data)?[..32],
        "privacy": Registry::load(&data, None)?.metadata(),
    });
    let ep = Endpoint {
        data_dir: data.clone(),
        port: u16::MAX,
    };
    let state = json!({"task_id":"work","version":1,"started_at":"2026-01-01T00:00:00Z"});
    let delivery = Delivery {
        root: &root,
        health: &health,
        state: &state,
        automatic: true,
    };
    let event = |id| {
        let mut event = report(id).event;
        event["subagent"] = format!("branch-{id}").into();
        event["parent_id"] = "dispatch".into();
        event
    };
    for id in 0..64 {
        assert_eq!(delivery.enqueue(&ep, &event(id)).await, (true, ""));
    }
    assert_eq!(
        delivery.enqueue(&ep, &event(64)).await,
        (false, "OUTBOX_FULL")
    );
    assert_eq!(delivery.enqueue(&ep, &event(0)).await, (true, ""));
    let saved = Queue::inspect(&data)?.unwrap();
    assert_eq!(saved.records.len(), 64);
    assert!(saved.bytes < MAX_BYTES / 2);
    for (id, record) in saved.records.iter().enumerate() {
        assert_eq!(record.entry.order, (id + 1) as u64);
        assert_eq!(record.entry.event, event(id));
    }
    Ok(())
}

#[tokio::test]
async fn a_saturated_queue_reuses_only_expired_slots_before_the_next_flush() -> Result<()> {
    let (_home, data) = fixture()?;
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    for id in 0..64 {
        queue.insert(report(id))?;
    }
    assert!(queue.insert(report(64)).unwrap_err().is::<Full>());
    for index in [0, 31, 63] {
        let mut expired = queue.records[index].entry.clone();
        expired.created_ms -= 86_400_000;
        queue.replace(index, expired)?;
    }
    drop(queue);
    let mut queue = Queue::lock(&data, false).await?.unwrap();
    for id in 64..67 {
        queue.insert(report(id))?;
    }
    assert!(queue.insert(report(67)).unwrap_err().is::<Full>());
    let retained = (0..67).filter(|id| !matches!(id, 0 | 31 | 63));
    assert_eq!(queue.records.len(), 64);
    for (record, id) in queue.records.iter().zip(retained) {
        assert_eq!(record.entry.event, report(id).event);
        assert_eq!(record.entry.order, (id + 1) as u64);
    }
    Ok(())
}

#[tokio::test]
async fn serialized_byte_limit_refuses_a_new_entry_before_the_count_limit() -> Result<()> {
    exhaust_bytes(&[]).await
}

#[tokio::test]
async fn detailed_reports_with_20_files_exhaust_bytes_before_the_count_limit() -> Result<()> {
    let files: Vec<_> = (0..20)
        .map(|i| format!("docs/{i}/{}report.md", "section-".repeat(23)))
        .collect();
    exhaust_bytes(&files).await
}

async fn exhaust_bytes(files: &[String]) -> Result<()> {
    let (_home, data) = fixture()?;
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    assert_eq!(MAX_BYTES, 1024 * 1024);
    for id in 0..MAX_ENTRIES {
        let mut item = report(id);
        if files.is_empty() {
            item.event["text"] = "测".repeat(1000).into();
        } else {
            item.event["files"] = json!(files);
        }
        item.event["detail"] = "试".repeat(4000).into();
        item.event["next"] = "".into();
        let room = EVENT_BYTES - item.event.to_string().len();
        item.event["next"] = ("验".repeat(room / 3) + &"x".repeat(room % 3)).into();
        item.event = parse_event(&item.event)?;
        assert_eq!(item.event.to_string().len(), EVENT_BYTES);
        let bytes = queue.bytes;
        if let Err(err) = queue.insert(item) {
            assert!(err.is::<Full>());
            assert!(bytes <= MAX_BYTES && bytes + MAX_RECORD > MAX_BYTES);
            assert_eq!(queue.bytes, bytes);
            drop(queue);
            let saved = Queue::inspect(&data)?.unwrap();
            assert_eq!(saved.bytes, bytes);
            assert_eq!(saved.records.len(), id);
            for (n, record) in saved.records.iter().enumerate() {
                assert_eq!(record.entry.event["event_id"], format!("e{n}"));
                if !files.is_empty() {
                    assert_eq!(record.entry.event["files"], json!(files));
                }
                assert_eq!(record.entry.event["detail"], "试".repeat(4000));
            }
            return Ok(());
        }
    }
    panic!("full-sized events should exhaust the byte budget before 64 entries");
}

#[tokio::test]
async fn a_full_queue_can_persist_rebases_and_blockers_for_every_entry() -> Result<()> {
    use crate::{outbox::Block, protocol::MAX_SAFE};
    let (_home, data) = fixture()?;
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    let target = MAX_BYTES / MAX_ENTRIES - REPLACEMENT_HEADROOM;
    for id in 1..=MAX_ENTRIES {
        let mut item = report(id);
        item.order = id as u64;
        item.event["text"] = "测".repeat(1000).into();
        item.event["detail"] = "试".repeat(4000).into();
        item.event["next"] = "".into();
        let room = target - serde_json::to_vec(&item)?.len();
        if id == MAX_ENTRIES {
            item.event["next"] = "x".repeat(room + 1).into();
            assert!(queue.insert(item.clone()).unwrap_err().is::<Full>());
        }
        item.event["next"] = "x".repeat(room).into();
        queue.insert(item)?;
    }
    assert_eq!(queue.bytes, MAX_ENTRIES * target);
    for i in 0..MAX_ENTRIES {
        let mut entry = queue.records[i].entry.clone();
        entry.event["base_version"] = MAX_SAFE.into();
        queue.replace(i, entry.clone())?;
        entry.blocked = Some(Block::DestinationChanged);
        queue.replace(i, entry)?;
    }
    drop(queue);
    let saved = Queue::inspect(&data)?.unwrap();
    assert!(saved.bytes <= MAX_BYTES);
    assert_eq!(saved.records.len(), MAX_ENTRIES);
    for record in saved.records {
        assert_eq!(record.entry.event["base_version"], MAX_SAFE);
        assert_eq!(record.entry.blocked, Some(Block::DestinationChanged));
    }
    Ok(())
}

#[tokio::test]
async fn reject_hardlinked_entries_and_preserve_the_other_name() -> Result<()> {
    let (home, data) = fixture()?;
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    queue.insert(report(1))?;
    let path = queue.records[0].path.clone();
    let alias = home.path().join("alias");
    let bytes = fs::read(&path)?;
    fs::hard_link(&path, &alias)?;
    assert!(queue.remove(0).is_err());
    drop(queue);
    assert!(Queue::inspect(&data).is_err());
    assert!(Queue::lock(&data, false).await.is_err());
    assert_eq!(fs::read(alias)?, bytes);
    assert_eq!(fs::read(path)?, bytes);
    Ok(())
}

#[tokio::test]
async fn inspection_never_initializes_storage_and_respects_the_writer_lock() -> Result<()> {
    let (_home, data) = fixture()?;
    let dir = data.join("outbox");
    let path = dir.join("guard");
    assert!(Queue::inspect(&data)?.is_none());
    assert!(Queue::lock(&data, false).await?.is_none());
    assert!(!dir.exists());
    config_guard::private_dir(&dir)?;
    assert!(Queue::inspect(&data).is_err());
    assert!(!path.exists());

    // A crash after mkdir but before the initial guard must not block
    // before_write, flush and purge, which all lock with create=false.
    let writer = Queue::lock(&data, false).await?.unwrap();
    assert!(writer.records.is_empty());
    let identity = workspace::handle_identity(&writer.guard)?;
    assert!(Queue::inspect(&data).is_err());
    assert!(workspace::try_guard(&path)?.is_none());
    drop(writer);

    let reader = Queue::inspect(&data)?.unwrap();
    assert!(Queue::inspect(&data)?.is_some());
    assert!(workspace::try_guard(&path)?.is_none());
    drop(reader);
    let writer = Queue::lock(&data, false).await?.unwrap();
    assert_eq!(workspace::handle_identity(&writer.guard)?, identity);
    Ok(())
}

#[tokio::test]
async fn concurrent_writers_recover_one_guard_after_interrupted_initialization() -> Result<()> {
    let (_home, data) = fixture()?;
    config_guard::private_dir(&data.join("outbox"))?;
    let acquire = async |create| -> Result<_> {
        let queue = Queue::lock(&data, create).await?.unwrap();
        tokio::task::yield_now().await;
        workspace::handle_identity(&queue.guard)
    };
    let (left, right) = tokio::try_join!(acquire(false), acquire(true))?;
    assert_eq!(left, right);
    Ok(())
}

#[tokio::test]
async fn missing_guard_beside_a_record_or_hidden_stage_is_never_recreated() -> Result<()> {
    let (_home, data) = fixture()?;
    let mut queue = Queue::lock(&data, true).await?.unwrap();
    queue.insert(report(1))?;
    let path = queue.records[0].path.clone();
    let guard = queue.dir.join("guard");
    let stage = queue.dir.join(".pending-0123456789abcdef");
    drop(queue);
    let original = fs::read(&path)?;
    fs::remove_file(&guard)?;
    for entry in [&path, &stage] {
        if entry == &stage {
            fs::rename(&path, &stage)?;
        }
        assert!(Queue::inspect(&data).is_err());
        for create in [false, true] {
            assert!(Queue::lock(&data, create).await.is_err());
            assert!(!guard.exists());
            assert_eq!(fs::read(entry)?, original);
        }
    }
    Ok(())
}

#[tokio::test]
async fn reject_repository_storage_and_hardlinked_guards() -> Result<()> {
    let (home, data) = fixture()?;
    let root = home.path().canonicalize()?;
    let private = root.join(".sitrepd");
    auth::prepare_dir(&private)?;
    assert!(Queue::lock(&private, true).await.is_err());
    assert!(!private.join("outbox").exists());

    drop(Queue::lock(&data, true).await?);
    let guard = data.join("outbox/guard");
    let alias = root.join("alias");
    fs::hard_link(&guard, &alias)?;
    assert!(Queue::lock(&data, true).await.is_err());
    assert!(Queue::inspect(&data).is_err());
    assert!(fs::read(&alias)?.is_empty());
    fs::remove_file(alias)?;

    fs::create_dir(root.join(".git"))?;
    assert!(Queue::lock(&data, true).await.is_err());
    assert!(Queue::inspect(&data).is_err());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn missing_guard_recovery_rejects_directory_substitution_and_unsafe_paths() -> Result<()> {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let (_home, data) = fixture()?;
    let dir = data.join("outbox");
    let other = data.join("other");
    config_guard::private_dir(&dir)?;
    let pinned = pin_dir(&dir)?;
    fs::rename(&dir, &other)?;
    config_guard::private_dir(&dir)?;
    assert!(write_guard(&dir, &pinned, &dir.join("guard")).is_err());
    // Simulate a swap between the final path check and exclusive creation.
    let guard = create_guard(&pinned, &dir.join("guard"))?;
    same_handle(&other.join("guard"), &guard)?;
    assert!(!dir.join("guard").try_exists()?);
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755))?;
    assert!(Queue::lock(&data, false).await.is_err());
    fs::remove_dir(&dir)?;
    let empty = data.join("empty");
    config_guard::private_dir(&empty)?;
    symlink(&empty, &dir)?;
    assert!(Queue::lock(&data, false).await.is_err());
    assert!(!empty.join("guard").try_exists()?);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn inspection_does_not_repair_insecure_modes_or_follow_symlinks() -> Result<()> {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let (home, data) = fixture()?;
    let root = home.path().canonicalize()?;
    drop(Queue::lock(&data, true).await?);
    let dir = data.join("outbox");
    let guard = dir.join("guard");
    for (path, mode) in [(&guard, 0o644), (&dir, 0o755), (&root, 0o777)] {
        let private = fs::metadata(path)?.permissions();
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
        assert!(Queue::inspect(&data).is_err());
        assert!(Queue::lock(&data, true).await.is_err());
        assert_eq!(fs::metadata(path)?.permissions().mode() & 0o777, mode);
        fs::set_permissions(path, private)?;
    }
    let original = root.join("old-guard");
    fs::rename(&guard, &original)?;
    symlink(&original, &guard)?;
    assert!(Queue::inspect(&data).is_err());
    assert!(Queue::lock(&data, true).await.is_err());
    assert!(fs::read(original)?.is_empty());
    Ok(())
}
