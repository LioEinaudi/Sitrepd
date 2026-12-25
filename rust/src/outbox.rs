//! Bounded recovery of explicitly submitted semantic reports. There is no
//! worker. Only a writer or explicit flush can reconcile a pending delivery.
mod replay;
mod storage;
use crate::{
    args::Args,
    client::Client,
    commands,
    config::Endpoint,
    doctor::DeliveryCounts,
    project,
    protocol::{AppError, parse_event, valid_id},
    security::{
        auth,
        config_guard::{directories, hash},
        privacy::Registry,
    },
    workspace,
};
use anyhow::{Context, Result, ensure};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
pub(crate) use storage::prepare_rollover;
use storage::{Full, Queue};

const TTL: i64 = 24 * 60 * 60 * 1000;
// A small wall-clock correction must not discard an accepted write.
// Keep the original timestamp and defer delivery until the clock catches up.
const MAX_CLOCK_SKEW: i64 = 5 * 60 * 1000;
fn now() -> i64 {
    Utc::now().timestamp_millis()
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
enum Block {
    DestinationChanged,
    TaskNotFound,
    TaskEnded,
    EventIdConflict,
    VersionConflict,
    InvalidParentId,
    InvalidRef,
    PrivacyBlocked,
    Unauthorized,
    Rejected,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    v: u8,
    created_ms: i64,
    order: u64,
    port: u16,
    workspace: String,
    database: String,
    // For creation we keep just task_id, event_id and a canonical digest.
    // No start body is available for automatic replay.
    event: Value,
    anchor: String,
    automatic: bool,
    blocked: Option<Block>,
}

pub(crate) fn eligible(e: &Value) -> bool {
    matches!(
        e["type"].as_str(),
        Some("progress" | "method" | "decision" | "problem" | "resolve")
    ) && e.get("session").is_none()
}
fn anchor(state: &Value) -> String {
    hash(
        json!([
            state["started_at"],
            state["goal"],
            state["project"],
            state["subtopic"]
        ])
        .to_string()
        .as_bytes(),
    )
}
fn workspace_id(root: &Path) -> Result<String> {
    directories(root)?;
    ensure!(root.is_dir());
    let path = root.to_str().context("invalid root")?;
    Ok(if cfg!(windows) {
        hash(path.to_lowercase().as_bytes())
    } else {
        hash(path.as_bytes())
    })
}

impl Entry {
    fn verification(&self) -> bool {
        self.event["type"] == "start"
    }
    fn validate(&self) -> Result<()> {
        ensure!(self.v == 1 && self.port > 0 && self.created_ms > 0 && self.order > 0);
        ensure!(
            [&self.workspace, &self.database, &self.anchor]
                .iter()
                .all(|s| auth::hex(s, 64))
        );
        if self.verification() {
            ensure!(
                !self.automatic
                    && self.event.as_object().is_some_and(|m| m.len() == 3)
                    && ["task_id", "event_id"]
                        .iter()
                        .all(|k| self.event[*k].as_str().is_some_and(valid_id))
            );
        } else {
            ensure!(eligible(&self.event) && parse_event(&self.event)? == self.event);
        }
        Ok(())
    }
    fn expired(&self, time: i64) -> bool {
        time.checked_sub(self.created_ms)
            .is_none_or(|age| !(-MAX_CLOCK_SKEW..TTL).contains(&age))
    }
    fn same_id(&self, other: &Self) -> bool {
        self.workspace == other.workspace
            && self.port == other.port
            && self.event["task_id"] == other.event["task_id"]
            && self.event["event_id"] == other.event["event_id"]
    }
    fn scoped(&self, scope: &str, ep: &Endpoint) -> bool {
        self.port == ep.port && self.workspace == scope
    }
}

// This identity survives a restart, but not replacement by a copied database.
// Use metadata only. Never open SQLite or release any SQLite byte-range lock.
pub(crate) fn database_id(dir: &Path) -> Result<String> {
    let file = dir.join("sitrepd.sqlite");
    let meta = workspace::entry(&file)?.context("missing database")?;
    ensure!(meta.is_file());
    let (volume, id, links) = workspace::file_identity(&file, &meta)?;
    ensure!(links == 1);
    Ok(hash(
        format!("{volume}:{id}:{:?}", meta.created().ok()).as_bytes(),
    ))
}

fn rollover_barrier(
    queue: Result<Option<Queue>>,
    db: &str,
    task: &str,
) -> Result<Option<Queue>, AppError> {
    let queue = queue.map_err(|_| pending_delivery())?;
    if queue.as_ref().is_some_and(|q| {
        q.interrupted
            || q.records
                .iter()
                .any(|r| &r.entry.database[..32] == db && r.entry.event["task_id"] == task)
    }) {
        return Err(pending_delivery());
    }
    Ok(queue)
}

pub(crate) async fn check_rollover(dir: &Path, db: &str, task: &str) -> Result<(), AppError> {
    rollover_barrier(Queue::lock_preflight(dir).await, db, task).map(drop)
}

/// Only the service's own queue is visible. Retain the shared lock across
/// commit, never waiting on a flush that may itself need the store mutex.
pub(crate) fn inspect_rollover_barrier(
    dir: &Path,
    db: &str,
    task: &str,
) -> Result<(Option<std::fs::File>, Option<Queue>), AppError> {
    let init = Queue::guard_absence(dir).map_err(|_| pending_delivery())?;
    let queue = rollover_barrier(Queue::inspect(dir), db, task)?;
    Ok((init, queue))
}

fn screen(
    root: &Path,
    ep: &Endpoint,
    health: &Value,
    event: &Value,
    project: Option<&str>,
) -> Result<()> {
    directories(&ep.data_dir)?;
    ensure!(&database_id(&ep.data_dir)?[..32] == health["database_id"]);
    let config = project::read(root)?;
    if let Some(cfg) = &config {
        ensure!(cfg.enabled && cfg.matches(ep));
    }
    Registry::evaluate(
        &ep.data_dir,
        health,
        event,
        project,
        config.as_ref().and_then(|c| c.privacy.as_ref()),
    )
}

pub(crate) struct Delivery<'a> {
    pub root: &'a Path,
    pub health: &'a Value,
    pub state: &'a Value,
    pub automatic: bool,
}

impl Delivery<'_> {
    async fn save(&self, ep: &Endpoint, event: &Value) -> Result<()> {
        let scope = workspace_id(self.root)?;
        // Hash the same canonical field order used to compare committed history.
        let canonical = parse_event(event)?;
        let event = &canonical;
        let start = event["type"] == "start";
        let state = if start { event } else { self.state };
        ensure!(
            start
                || (eligible(event)
                    && state["task_id"] == event["task_id"]
                    && state["started_at"].is_string()
                    && event["base_version"]
                        .as_u64()
                        .is_some_and(|n| n <= state["version"].as_u64().unwrap_or_default()))
        );
        screen(self.root, ep, self.health, event, state["project"].as_str())?;
        let entry = Entry {
            v: 1,
            created_ms: now(),
            order: 0,
            port: ep.port,
            workspace: scope,
            database: database_id(&ep.data_dir)?,
            event: if start {
                json!({"type":"start","task_id":event["task_id"],"event_id":event["event_id"]})
            } else {
                event.clone()
            },
            anchor: if start {
                hash(event.to_string().as_bytes())
            } else {
                anchor(state)
            },
            automatic: self.automatic,
            blocked: None,
        };
        let mut queue = Queue::lock(&ep.data_dir, true)
            .await?
            .context("missing outbox")?;
        screen(self.root, ep, self.health, event, state["project"].as_str())?;
        queue.insert(entry)
    }

    pub async fn enqueue(&self, ep: &Endpoint, event: &Value) -> (bool, &'static str) {
        if !eligible(event) && event["type"] != "start" {
            return (false, "MANUAL_RECONCILIATION");
        }
        match self.save(ep, event).await {
            Ok(()) => (true, ""),
            Err(e) if e.is::<Full>() => (false, "OUTBOX_FULL"),
            Err(_) => (false, "OUTBOX_UNAVAILABLE"),
        }
    }
}

pub(crate) fn inspect(root: &Path, ep: &Endpoint) -> Option<DeliveryCounts> {
    let scope = workspace_id(root).ok()?;
    let mut counts = DeliveryCounts::default();
    let time = now();
    if let Some(queue) = Queue::inspect(&ep.data_dir).ok()? {
        for record in queue.records {
            let e = record.entry;
            if !e.scoped(&scope, ep) {
                continue;
            }
            if e.expired(time) {
                counts.expired += 1
            } else if e.blocked.is_some() {
                counts.blocked += 1
            } else if e.verification() {
                counts.verification += 1
            } else {
                counts.pending += 1
            }
        }
    }
    Some(counts)
}

/// Sync exports a database, not just the current workspace. Include pending
/// verifications, blocked deliveries and interrupted publications in the gate.
pub(crate) fn pending(data: &Path) -> Result<usize> {
    Ok(Queue::inspect(data)?.map_or(0, |q| q.records.len() + usize::from(q.interrupted)))
}

pub(crate) async fn sync_flush(ep: &Endpoint, root: &Path) -> Result<()> {
    if let Some(config) = project::read(root)? {
        ensure!(config.enabled && config.matches(ep));
    }
    let client = Client::new(ep.clone(), false);
    let health = client.require_online().await?;
    let instance = health["instance"].as_str().context("missing instance")?;
    drain(&client.for_instance(instance), root, &health, None).await?;
    ensure!(pending(&ep.data_dir)? == 0, "OUTBOX_PENDING");
    Ok(())
}

async fn clear_entries(data: &Path, dry: bool) -> Result<Option<Queue>> {
    let mut queue = if dry {
        Queue::inspect(data)?
    } else {
        Queue::lock(data, false).await?
    };
    if let Some(q) = &mut queue {
        q.purge(dry)?;
    }
    Ok(queue)
}

pub(crate) async fn purge(
    data: &Path,
    dry: bool,
    delete_history: impl AsyncFnOnce() -> Result<()>,
) -> Result<()> {
    const UNSAFE: &str = "Unsafe or busy outbox";
    // Keep an existing guard through database deletion. In-flight writers
    // must prove database identity again after taking the same guard.
    let queue = clear_entries(data, dry).await.context(UNSAFE)?;
    delete_history().await?;
    // Without an initial guard a writer could have published its first
    // report just before unlink. After unlink no new writer can pass screen.
    if !dry && queue.is_none() {
        clear_entries(data, false).await.context(UNSAFE)?;
    }
    Ok(())
}

// A branch can continue during a main wait. A main answer must also be
// able to resolve that wait. Neither exemption bypasses an explicit edge.
fn depends(next: &Value, previous: &Value) -> bool {
    if next["task_id"] != previous["task_id"] {
        return false;
    }
    ["parent_id", "ref", "event_id"]
        .iter()
        .any(|k| next[*k] == previous["event_id"])
        || previous["type"] == "start"
        || (next["type"] == "finish" && next["result"] == "done")
        || (next["type"] != "answer" && next["subagent"] == previous["subagent"])
}

#[derive(Default, Serialize)]
struct Summary {
    confirmed: usize,
    expired: usize,
    blocked: usize,
    pending: usize,
    reasons: Vec<Value>,
    #[serde(skip)]
    manual: Option<ManualRetry>,
}

// A caller may explicitly resubmit the exact blocked fact after restoring
// access. Keep the guard until receipt, so neither purge nor a second writer
// can change the record between the policy check and acknowledgement.
pub(crate) struct ManualRetry {
    queue: Queue,
    index: usize,
}

fn pending_delivery() -> AppError {
    AppError::new(
        409,
        "PENDING_DELIVERY",
        "请先用 sitrepd flush 和任务历史核对未确认的简报。",
    )
}

// Only an explicit start/begin invocation can submit a creation. Never
// reconstruct it from a verification record or from a task binding.
pub(crate) async fn report_start(
    client: &Client,
    root: &Path,
    health: &Value,
    event: &Value,
) -> Result<Value, AppError> {
    let ep = &client.endpoint;
    let Some(mut queue) = Queue::lock(&ep.data_dir, false)
        .await
        .map_err(|_| pending_delivery())?
    else {
        return client.report(event).await;
    };
    let scope = workspace_id(root).map_err(|_| pending_delivery())?;
    let matching = queue.records.iter().position(|r| {
        r.entry.verification()
            && r.entry.scoped(&scope, ep)
            && r.entry.event["task_id"] == event["task_id"]
    });
    if let Some(index) = matching {
        let entry = &queue.records[index].entry;
        let time = now();
        if entry.expired(time) {
            queue.remove(index).map_err(|_| pending_delivery())?;
        } else {
            if time < entry.created_ms
                || entry.event["event_id"] != event["event_id"]
                || entry.anchor != hash(parse_event(event)?.to_string().as_bytes())
                || database_id(&ep.data_dir).ok().as_ref() != Some(&entry.database)
                || screen(root, ep, health, event, event["project"].as_str()).is_err()
            {
                return Err(pending_delivery());
            }
            let receipt = client.report(event).await?;
            // A cleanup failure must not turn a validated receipt into a
            // failed creation. A later flush can verify the same digest.
            let _ = queue.remove(index);
            return Ok(receipt);
        }
    }
    drop(queue);
    client.report(event).await
}

impl ManualRetry {
    pub(crate) async fn send(
        mut self,
        client: &Client,
        root: &Path,
        health: &Value,
        state: &Value,
        event: &Value,
    ) -> Result<Value> {
        let entry = &self.queue.records[self.index].entry;
        let ep = &client.endpoint;
        // Compare after CLI/MCP defaults have been applied. No automatic
        // version adjustment or replay of an outbox body is possible here.
        if *event != entry.event
            || state["task_id"] != event["task_id"]
            || state["version"] != event["base_version"]
            || anchor(state) != entry.anchor
            || database_id(&ep.data_dir).ok().as_ref() != Some(&entry.database)
            || screen(root, ep, health, event, state["project"].as_str()).is_err()
        {
            return Err(pending_delivery().into());
        }
        let remaining = replay::remaining(entry, now()).map_err(|_| pending_delivery())?;
        match tokio::time::timeout(remaining, client.report(event)).await {
            Ok(Ok(receipt)) => {
                // If cleanup fails, explicit flush can confirm the receipt
                // from authenticated history. Never resend a confirmed fact.
                let _ = self.queue.remove(self.index);
                Ok(receipt)
            }
            Ok(Err(err)) if err.code != "DELIVERY_UNCONFIRMED" => Err(err.into()),
            ambiguous => {
                // The unchanged original remains blocked with its initial TTL.
                Err(commands::Unconfirmed {
                    queued: ambiguous.is_ok() && !entry.expired(now()),
                    reason: "",
                    verified_task: state["task_id"].as_str().map(str::to_owned),
                    task_id: event["task_id"].as_str().unwrap().into(),
                    event_id: event["event_id"].as_str().unwrap().into(),
                    base_version: event["base_version"].as_u64().unwrap(),
                }
                .into())
            }
        }
    }
}

async fn drain(
    client: &Client,
    root: &Path,
    health: &Value,
    next: Option<&Value>,
) -> Result<Summary> {
    use replay::ResultState::*;
    let ep = &client.endpoint;
    let mut result = Summary::default();
    let Some(mut queue) = Queue::lock(&ep.data_dir, false).await? else {
        return Ok(result);
    };
    let scope = workspace_id(root)?;
    let mut i = 0;
    let mut attempted = false;
    while i < queue.records.len() {
        let e = &queue.records[i].entry;
        if !e.scoped(&scope, ep) || next.is_some_and(|n| !depends(n, &e.event)) {
            i += 1;
            continue;
        }
        let outcome = if let Err(state) = replay::remaining(e, now()) {
            state
        } else if let Some(block) = e.blocked
            && let Some(request) = next
        {
            if matches!(block, Block::PrivacyBlocked | Block::Unauthorized)
                && result.pending + result.blocked == 0
                && eligible(request)
                && request["event_id"] == e.event["event_id"]
                && request["base_version"] == e.event["base_version"]
            {
                result.manual = Some(ManualRetry { queue, index: i });
                return Ok(result);
            }
            Blocked(block)
        } else if (next.is_some() && attempted)
            || queue.records[..i]
                .iter()
                .any(|p| p.entry.scoped(&scope, ep) && depends(&e.event, &p.entry.event))
        {
            Pending("PREDECESSOR")
        } else {
            attempted = true;
            replay::recover(&mut queue, i, client, root, health).await?
        };
        match outcome {
            Confirmed => {
                result.confirmed += 1;
                queue.remove(i)?;
                continue;
            }
            Expired => {
                result.expired += 1;
                queue.remove(i)?;
                continue;
            }
            Pending(reason) => {
                result.pending += 1;
                result.reasons.push(json!(reason));
            }
            Blocked(reason) => {
                result.blocked += 1;
                result.reasons.push(json!(reason));
                if queue.records[i].entry.blocked.is_none() {
                    let mut changed = queue.records[i].entry.clone();
                    changed.blocked = Some(reason);
                    queue.replace(i, changed)?;
                }
            }
        }
        i += 1;
    }
    Ok(result)
}

pub(crate) async fn before_write(
    client: &Client,
    root: &Path,
    health: &Value,
    next: &Value,
) -> Result<Option<ManualRetry>, AppError> {
    match drain(client, root, health, Some(next)).await {
        Ok(s) if s.blocked + s.pending == 0 => Ok(s.manual),
        _ => Err(pending_delivery()),
    }
}

pub(crate) async fn run(args: &[String]) -> Result<()> {
    let mut args = args.to_owned();
    commands::decode_options(&mut args)?;
    let opts = Args::parse(&args, &["workspace", "port", "data-dir"], &["json"])?;
    ensure!(opts.pos.is_empty(), "Unexpected positional argument");
    let root = workspace::tracking_root(opts.get("workspace")).context("Invalid workspace")?;
    let config = project::read(&root).context("Invalid workspace configuration")?;
    let pointer = workspace::pointer(&root).context("Invalid workspace binding")?;
    let ep = project::endpoint(&opts, config.as_ref(), pointer.as_ref())?;
    if let Some(cfg) = config {
        ensure!(cfg.enabled, "DISABLED");
        ensure!(cfg.matches(&ep), "ENDPOINT_MISMATCH");
    }
    let client = Client::new(ep, false);
    let health = client.require_online().await?;
    let result = drain(&client, &root, &health, None)
        .await
        .context("OUTBOX_UNAVAILABLE")?;
    if opts.has("json") {
        println!("{}", json!(result));
    } else {
        println!(
            "Confirmed {} · expired {} · blocked {} · pending {}",
            result.confirmed, result.expired, result.blocked, result.pending
        );
        if !result.reasons.is_empty() {
            println!(
                "Check task history before retrying. {}",
                json!(result.reasons)
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fresh_commit_guards_first_queue_creation() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().canonicalize()?.join("data");
        auth::prepare_dir(&dir)?;
        prepare_rollover(&dir)?;
        let db = "a".repeat(32);
        let guard = inspect_rollover_barrier(&dir, &db, "source")?;
        let mut writer = std::pin::pin!(Queue::lock(&dir, true));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), &mut writer)
                .await
                .is_err()
        );
        assert!(Queue::inspect(&dir)?.is_none());
        drop(guard);
        let writer = writer.await?;
        assert!(writer.is_some());
        assert!(matches!(
            inspect_rollover_barrier(&dir, &db, "source"),
            Err(err) if err.code == "PENDING_DELIVERY"
        ));
        drop(writer);
        inspect_rollover_barrier(&dir, &db, "source")?;
        Ok(())
    }

    #[tokio::test]
    async fn creation_digest_uses_canonical_order_without_storing_the_body() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let dir = root.join("data");
        auth::prepare_dir(&dir)?;
        std::fs::write(dir.join("sitrepd.sqlite"), [])?;
        let health = json!({"database_id":&database_id(&dir)?[..32],"privacy":Registry::load(&dir,None)?.metadata()});
        let ep = Endpoint {
            data_dir: dir,
            port: u16::MAX,
        };
        let event = json!({"type":"start","text":"Check","next":"Compare","actor":"lead","v":1,"task_id":"order","event_id":"first","base_version":0});
        let canonical = parse_event(&event)?.to_string();
        assert_ne!(event.to_string(), canonical);
        Delivery {
            root: &root,
            health: &health,
            state: &Value::Null,
            automatic: false,
        }
        .save(&ep, &event)
        .await?;
        let queue = Queue::inspect(&ep.data_dir)?.unwrap();
        let entry = &queue.records[0].entry;
        assert_eq!(entry.anchor, hash(canonical.as_bytes()));
        assert_eq!(
            entry.event,
            json!({"type":"start","task_id":"order","event_id":"first"})
        );
        drop(queue);
        let path = std::fs::read_dir(ep.data_dir.join("outbox"))?
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension().is_some_and(|s| s == "json"))
            .unwrap();
        let record = std::fs::read_to_string(&path)?;
        let ambiguous = record.replace(
            r#""task_id":"order""#,
            r#""task_id":"other","task_id":"order""#,
        );
        assert_ne!(ambiguous, record);
        auth::write_private(&path, ambiguous.as_bytes())?;
        assert!(Queue::inspect(&ep.data_dir).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn purge_collects_first_publication_during_unlink() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let dir = root.join("data");
        auth::prepare_dir(&dir)?;
        let db = dir.join("sitrepd.sqlite");
        std::fs::write(&db, [])?;
        let health = json!({"database_id":&database_id(&dir)?[..32],"privacy":Registry::load(&dir,None)?.metadata()});
        let ep = Endpoint {
            data_dir: dir.clone(),
            port: u16::MAX,
        };
        let state = json!({"task_id":"test","version":1,"started_at":"2026-01-01T00:00:00Z","goal":"Check"});
        let delivery = Delivery {
            root: &root,
            health: &health,
            state: &state,
            automatic: true,
        };
        let event = parse_event(
            &json!({"v":1,"type":"progress","task_id":"test","event_id":"sample","actor":"test","text":"Checked","next":"Confirm","base_version":1}),
        )?;
        purge(&dir, false, async || {
            assert!(!dir.join("outbox").exists());
            delivery.save(&ep, &event).await?;
            assert_eq!(inspect(&root, &ep).unwrap().pending, 1);
            std::fs::remove_file(&db)?;
            Ok(())
        })
        .await?;
        assert!(delivery.save(&ep, &event).await.is_err());
        assert_eq!(inspect(&root, &ep).unwrap().pending, 0);
        Ok(())
    }
    #[test]
    fn semantic_facts_only() {
        for kind in ["method", "progress", "problem", "resolve", "decision"] {
            assert!(eligible(&json!({"type":kind})));
            assert!(!eligible(&json!({"type":kind,"session":"native"})));
        }
        for kind in ["ask", "answer", "finish", "start", "unknown"] {
            assert!(!eligible(&json!({"type":kind})));
        }
    }
    #[test]
    fn predecessors_respect_explicit_edges_and_main_control() {
        let p = json!({"task_id":"t","event_id":"p","type":"progress"});
        for n in [
            json!({"type":"method"}),
            json!({"type":"finish","result":"done"}),
            json!({"subagent":"other","parent_id":"p"}),
        ] {
            let mut n = n;
            n["task_id"] = "t".into();
            assert!(depends(&n, &p));
        }
        assert!(!depends(
            &json!({"task_id":"t","type":"answer","ref":"q"}),
            &p
        ));
        assert!(!depends(
            &json!({"task_id":"t","type":"progress","subagent":"qa"}),
            &p
        ));
    }
}
