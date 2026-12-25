//! All remote I/O lives in this explicit CLI. The daemon only serves local history.
pub(crate) mod config;
pub(crate) mod format;
mod git;
mod plan;
pub(crate) mod policy;

use self::{
    config::{Component, Config, Intent, Locations, RESET, State, UNCERTAIN, Vault},
    format::{Files, History, Tree},
    git::Git,
    plan::{Plan, rows},
    policy::Policy,
};
use crate::{
    args::Args,
    outbox, project,
    protocol::AppError,
    security::auth,
    store::sync::{Index, Source},
    workspace,
};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use std::{fs, path::PathBuf};

const OPTIONS: &str = "INVALID_OPTIONS";
const INVALID: &str = "VAULT_INVALID";
const CHANGED: &str = "SYNC_SNAPSHOT_CHANGED";
const OUTBOX: &str = "OUTBOX_PENDING";
const PUSH: &str = "REMOTE_PUSH_FAILED";
const LEASE: &str = "LEASE_RACE";
const UNSAFE: &str = "UNSAFE_PATH";

#[derive(Default, Serialize)]
struct Report {
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'static str>,
    ok: bool,
    configured: bool,
    dry_run: bool,
    branch: Option<String>,
    project_count: usize,
    active_generation: Option<String>,
    last_verified_commit: Option<String>,
    outbox_pending: usize,
    pending_export: usize,
    pending_import: usize,
    conflicts: usize,
    policy_blocked: usize,
    skipped: usize,
    rolled_back: usize,
    imported: usize,
    exported: usize,
    local_committed: bool,
    push_pending: bool,
}

impl Report {
    fn config(&mut self, cfg: &Config) {
        self.configured = true;
        self.branch = Some(cfg.branch.clone());
        self.project_count = cfg.projects.len();
        self.active_generation = cfg.active_generation.clone();
        self.last_verified_commit = cfg.last_verified_commit.clone();
    }
    fn plan(&mut self, plan: &Plan) {
        self.pending_export = plan.pending_export;
        self.pending_import = plan.pending_import;
        self.conflicts = self.conflicts.max(plan.conflicts);
        self.policy_blocked = self.policy_blocked.max(plan.policy_blocked);
        self.skipped = self.skipped.max(plan.skipped);
    }
}

fn error_code(err: &anyhow::Error) -> &'static str {
    let msg = err.to_string();
    let allowed = [
        OPTIONS,
        INVALID,
        RESET,
        UNCERTAIN,
        OUTBOX,
        PUSH,
        LEASE,
        UNSAFE,
        CHANGED,
        "GIT_UNAVAILABLE",
        "GIT_VERSION_UNSUPPORTED",
        "REMOTE_URL_MISMATCH",
        "REMOTE_FETCH_FAILED",
        "VAULT_BUDGET_EXCEEDED",
        "REMOTE_HISTORY_CHANGED",
        "GIT_FAILED",
        "GIT_TIMEOUT",
        "SYNC_BUSY",
        "SYNC_ENDPOINT_UNVERIFIED",
        "STORE_BUSY",
        "UNSUPPORTED_DATABASE",
        "NOT_CONFIGURED",
        "VAULT_ALREADY_BOUND",
        "ALREADY_CONFIGURED",
        "INVALID_REMOTE",
        "SYNC_ROLLED_BACK",
        "POLICY_CHANGED",
        "UNAUTHORIZED",
        "FORBIDDEN",
        "PRIVACY_BLOCKED",
        "SECRET_DETECTED",
        "INVALID_SYNC",
        "SYNC_CHECKPOINT_FAILED",
    ];
    // A contextual boundary (e.g. a rejected vault record) takes precedence
    // over lower-level parser or store diagnostics.
    let lookup = |code: &str| allowed.into_iter().find(|&safe| safe == code);
    lookup(&msg)
        .or_else(|| err.downcast_ref::<AppError>().and_then(|e| lookup(&e.code)))
        .unwrap_or("SYNC_FAILED")
}

pub(super) async fn run(argv: &[String]) -> Result<()> {
    if argv.first().is_some_and(|s| s.starts_with("--internal-")) {
        return git::helper(argv).map_err(|_| anyhow::anyhow!("SYNC_HELPER_DENIED"));
    }
    let json = argv.iter().any(|s| s == "--json");
    let mut report = Report::default();
    let result = execute(argv, &mut report).await;
    if let Err(e) = result {
        let code = error_code(&e);
        if json {
            report.error = Some(code);
            report.branch = None;
            report.last_verified_commit = None;
            report.active_generation = None;
            bail!("{}", serde_json::to_string(&report)?)
        }
        bail!(
            "{code} local_committed={} push_pending={} outbox_pending={}",
            report.local_committed,
            report.push_pending,
            report.outbox_pending
        )
    }
    if result? {
        report.ok = true;
        if json {
            println!("{}", serde_json::to_string(&report)?);
        } else {
            println!(
                "configured={} generation={} outbox_pending={} pending_import={} pending_export={} imported={} exported={} conflicts={} policy_blocked={} skipped={} rolled_back={}",
                report.configured,
                report.active_generation.as_deref().unwrap_or("-"),
                report.outbox_pending,
                report.pending_import,
                report.pending_export,
                report.imported,
                report.exported,
                report.conflicts,
                report.policy_blocked,
                report.skipped,
                report.rolled_back
            );
        }
    }
    Ok(())
}

fn parse(argv: &[String]) -> Result<Args> {
    let argv = argv
        .iter()
        .map(|s| {
            if s == "-h" {
                "--help".into()
            } else {
                s.clone()
            }
        })
        .collect::<Vec<_>>();
    let opts = Args::parse_repeatable(
        &argv,
        &["vault", "remote", "branch", "port", "data-dir", "workspace"],
        &[
            "restore",
            "adopt-database",
            "flush",
            "dry-run",
            "non-interactive",
            "json",
            "help",
        ],
        &["project"],
    )
    .context(OPTIONS)?;
    ensure!(opts.pos.len() <= 1, OPTIONS);
    let cmd = opts.pos.first().map(String::as_str);
    ensure!(
        matches!(cmd, Some("init" | "status" | "pull" | "push" | "run"))
            || cmd.is_none() && opts.has("help"),
        OPTIONS
    );
    ensure!(!opts.has("restore") || cmd == Some("pull"), OPTIONS);
    ensure!(!opts.has("adopt-database") || cmd == Some("push"), OPTIONS);
    ensure!(
        !opts.has("flush") || matches!(cmd, Some("push" | "run")),
        OPTIONS
    );
    if cmd != Some("init") {
        ensure!(
            ["vault", "remote", "branch", "project"]
                .iter()
                .all(|s| !opts.has(s)),
            OPTIONS
        );
    }
    Ok(opts)
}

async fn execute(argv: &[String], report: &mut Report) -> Result<bool> {
    let opts = parse(argv)?;
    if opts.has("help") {
        let usage = crate::USAGE
            .split_once("sitrepd sync init")
            .unwrap()
            .1
            .split_once("sitrepd flush")
            .unwrap()
            .0;
        print!("sitrepd sync init{usage}");
        return Ok(false);
    }
    report.dry_run = opts.has("dry-run");
    let cmd = opts.pos[0].as_str();
    let quiet = opts.has("non-interactive") || opts.has("json");
    for flag in ["workspace", "data-dir"] {
        if let Some(path) = opts.get(flag) {
            config::checked_path(path.as_ref()).context(UNSAFE)?;
        }
    }
    let root = workspace::tracking_root(opts.get("workspace")).context(UNSAFE)?;
    let project = project::read(&root).context(UNSAFE)?;
    let ep = project::endpoint(&opts, project.as_ref(), None).context(OPTIONS)?;
    let dir = &ep.data_dir;
    config::checked_path(dir).context(UNSAFE)?;
    if cmd == "init" {
        let cfg = Config {
            owner_id: format!("{:032x}", rand::random::<u128>()),
            vault_dir: config::checked_path(opts.get("vault").context(OPTIONS)?.as_ref())
                .context(UNSAFE)?,
            remote_url: opts.get("remote").context(OPTIONS)?.to_owned(),
            branch: opts.get("branch").unwrap_or("main").to_owned(),
            projects: opts.all("project").map(str::to_owned).collect(),
            ..Default::default()
        };
        cfg.validate()?;
        ensure!(config::load(dir)?.is_none(), "ALREADY_CONFIGURED");
        let check_paths = |mode| {
            Vault::paths(dir, &cfg, &root, mode).map_err(|error| {
                if error_code(&error) == "VAULT_ALREADY_BOUND" {
                    error
                } else {
                    error.context(UNSAFE)
                }
            })
        };
        check_paths(Locations::Preview)?;
        let tmp = tempfile::tempdir()?;
        let check = Git::new(tmp.path(), &cfg.remote_url, &cfg.branch, quiet).await?;
        check.check_remote().await?;
        if !report.dry_run {
            check_paths(Locations::Create)?;
            Vault::lock(dir, &cfg, true)?;
            report.config(&cfg);
        }
        return Ok(true);
    }
    let Some(cfg) = config::load(dir)? else {
        ensure!(cmd == "status", "NOT_CONFIGURED");
        if dir.exists() {
            report.outbox_pending = outbox::pending(dir)?;
        }
        return Ok(true);
    };
    cfg.validate()?;
    report.config(&cfg);
    Vault::paths(dir, &cfg, &root, Locations::Local).context(UNSAFE)?;
    let vault = Vault::lock(dir, &cfg, false)?;
    report.outbox_pending = outbox::pending(dir)?;
    if matches!(cmd, "push" | "run") && report.outbox_pending > 0 {
        ensure!(opts.has("flush") && !report.dry_run, OUTBOX);
        outbox::sync_flush(&ep, &root).await.context(OUTBOX)?;
        report.outbox_pending = outbox::pending(dir)?;
        ensure!(report.outbox_pending == 0, OUTBOX);
    }
    let explicit = opts.has("restore") || opts.has("adopt-database");
    let residual = vault.intent()?;
    let existing = workspace::entry(&dir.join("sitrepd.sqlite"))
        .context(UNSAFE)?
        .map(|_| outbox::database_id(dir).context(UNSAFE))
        .transpose()?;
    if !explicit {
        // A restore may be interrupted after replacing a purged database.
        // Its intent binds the current transaction to the replacement.
        if let Some(db) = residual
            .as_ref()
            .map(|i| &i.database_id)
            .or(cfg.last_database_id.as_ref())
        {
            ensure!(Some(db) == existing.as_ref(), RESET);
        }
    }
    vault.clean()?;
    if cmd == "status" && existing.is_none() && cfg.active_generation.is_none() {
        return Ok(true);
    }
    let source =
        if report.dry_run && existing.is_none() && !dir.join("sitrepd.sqlite").try_exists()? {
            Source::empty()
        } else {
            Source::open(&ep).await?
        };
    let mut session = Session {
        cfg,
        root,
        vault,
        quiet,
        source,
        report,
        explicit,
    };
    let run = session.drive(cmd, residual).await;
    if run.is_ok() {
        session.report.config(&session.cfg);
    }
    let cleanup = session.vault.clean();
    run?;
    cleanup?;
    Ok(true)
}

struct Snapshot {
    index: Index,
    local: History,
    policy: Policy,
}

impl Snapshot {
    async fn capture(source: &mut Source, vault: &Vault) -> Result<Self> {
        vault.verify()?;
        let index = source.index().await?;
        let policy = Policy::read(&vault.data, &index.floor)?;
        let mut local = History::new();
        for (id, task) in &index.tasks {
            let mut events = Vec::new();
            while (events.len() as u64) < task.target_version {
                let slice = source.slice(&index, id, events.len() as u64).await?;
                ensure!(!slice.is_empty() && slice.len() <= 64, CHANGED);
                for row in slice {
                    ensure!(
                        row.task_id == *id
                            && row.seq == events.len() as u64 + 1
                            && row.seq <= task.target_version,
                        CHANGED
                    );
                    events.push(row);
                }
            }
            let first = &events.first().context(RESET)?.canonical_payload;
            ensure!(
                first["project"].as_str() == task.project.as_deref()
                    && first["parent_task"].as_str() == task.parent_task.as_deref(),
                RESET
            );
            local.insert(id.clone(), events);
        }
        let snapshot = Self {
            index,
            local,
            policy,
        };
        snapshot.verify(source, vault).await?;
        Ok(snapshot)
    }

    async fn verify(&self, source: &mut Source, vault: &Vault) -> Result<()> {
        vault.verify()?;
        let now = source.index().await?;
        ensure!(
            self.index.instance == now.instance
                && self.index.database_id == now.database_id
                && self.index.policy_revision == now.policy_revision
                && self.index.floor == now.floor
                && self
                    .index
                    .tasks
                    .iter()
                    .all(|(id, original)| now
                        .tasks
                        .get(id)
                        .is_some_and(|t| t.target_version >= original.target_version
                            && t.project == original.project
                            && t.parent_task == original.parent_task)),
            CHANGED
        );
        Ok(())
    }
}

struct Session<'a> {
    cfg: Config,
    root: PathBuf,
    vault: Vault,
    quiet: bool,
    source: Source,
    report: &'a mut Report,
    explicit: bool,
}

impl Session<'_> {
    async fn git(&self, generation: &str) -> Result<Git> {
        let path = self.vault.path(generation)?;
        auth::verify_dir(&path)?;
        Git::new(&path, &self.cfg.remote_url, &self.cfg.branch, self.quiet).await
    }

    async fn verified(&self, generation: &str, commit: &str, digest: &str) -> Result<Tree> {
        let git = self.git(generation).await?;
        let tree = Tree::decode(git.read(commit).await?).context(INVALID)?;
        ensure!(tree.digest() == digest, INVALID);
        Ok(tree)
    }

    async fn active(&self) -> Result<Tree> {
        if let (Some(g), Some(c), Some(d)) = (
            &self.cfg.active_generation,
            &self.cfg.last_verified_commit,
            &self.cfg.manifest_digest,
        ) {
            self.verified(g, c, d).await
        } else {
            Ok(Tree::default())
        }
    }

    async fn recover(&mut self, mut intent: Intent, snapshot: &Snapshot) -> Result<Option<Intent>> {
        let tree = self
            .verified(
                &intent.target_gen,
                &intent.target_commit,
                &intent.manifest_digest,
            )
            .await?;
        match intent.resolve(&snapshot.index.database_id, &snapshot.local, &tree) {
            Ok(forks) => {
                self.report.conflicts = forks;
                if self.report.dry_run {
                    if let Some(next) = intent.project(&self.cfg, &tree)? {
                        self.cfg = next;
                    } else {
                        return Ok(intent.previous.map(|p| *p));
                    }
                } else if !intent.finish(&self.vault, &mut self.cfg, &tree)? {
                    return Ok(intent.previous.map(|p| *p));
                }
            }
            Err(e) if self.explicit && matches!(error_code(&e), RESET | UNCERTAIN) => {
                // Keep the journal pinned until a fully audited replacement is ready.
                // A later pull must descend from this target too.
                self.cfg.active_generation = Some(intent.target_gen);
                self.cfg.last_verified_commit = Some(intent.target_commit);
                self.cfg.manifest_digest = Some(intent.manifest_digest);
            }
            Err(e) => return Err(e),
        }
        Ok(None)
    }

    async fn drive(&mut self, cmd: &str, mut intent: Option<Intent>) -> Result<()> {
        let mut snapshot = Snapshot::capture(&mut self.source, &self.vault).await?;
        while let Some(pending) = intent {
            intent = self.recover(pending, &snapshot).await?;
        }
        ensure!(
            self.explicit || !self.cfg.reset(&snapshot.index.database_id, &snapshot.local),
            RESET
        );
        if cmd == "status" {
            let tree = self.active().await?;
            self.report.plan(&Plan::build(
                &snapshot.local,
                &tree,
                &snapshot.policy,
                &self.cfg.projects,
            ));
            return Ok(());
        }
        for attempt in 0..=1 {
            if matches!(cmd, "pull" | "run") {
                self.transfer(&snapshot, false, attempt).await?;
                if cmd == "pull" || self.report.dry_run {
                    return Ok(());
                }
                self.report.push_pending = self.report.local_committed;
            }
            let result = async {
                if cmd == "run" {
                    snapshot = Snapshot::capture(&mut self.source, &self.vault).await?;
                    ensure!(
                        !self.cfg.reset(&snapshot.index.database_id, &snapshot.local),
                        RESET
                    );
                }
                self.transfer(&snapshot, true, attempt).await
            }
            .await;
            match result {
                Err(e) if cmd == "run" && attempt == 0 && error_code(&e) == LEASE => {
                    self.vault.clean()?;
                    snapshot = Snapshot::capture(&mut self.source, &self.vault).await?;
                    ensure!(
                        !self.cfg.reset(&snapshot.index.database_id, &snapshot.local),
                        RESET
                    );
                    continue;
                }
                Err(e)
                    if self.report.push_pending
                        && matches!(
                            error_code(&e),
                            LEASE | PUSH | "REMOTE_FETCH_FAILED" | "GIT_TIMEOUT" | "GIT_FAILED"
                        ) =>
                {
                    bail!(PUSH)
                }
                other => return other,
            }
        }
        bail!(LEASE)
    }

    async fn transfer(&mut self, snap: &Snapshot, push: bool, attempt: usize) -> Result<()> {
        Vault::paths(&self.vault.data, &self.cfg, &self.root, Locations::Transfer)?;
        if push {
            self.outbox()?;
        }
        let candidate = self.vault.candidate()?;
        let git = self.git(&candidate).await?;
        git.init().await?;
        let parent = git.fetch(self.cfg.last_verified_commit.as_deref()).await?;
        let equal = parent.is_some() && parent == self.cfg.last_verified_commit;
        let reuse = equal && !push;
        let mut target = if reuse {
            self.vault.clean()?;
            self.active().await?
        } else if let Some(oid) = &parent {
            let tree = Tree::decode(git.read(oid).await?).context(INVALID)?;
            if equal {
                ensure!(Some(tree.digest()) == self.cfg.manifest_digest, INVALID);
            }
            tree
        } else {
            Tree::default()
        };
        let plan = Plan::build(&snap.local, &target, &snap.policy, &self.cfg.projects);
        self.report.plan(&plan);
        snap.verify(&mut self.source, &self.vault).await?;
        if self.report.dry_run {
            return Ok(());
        }
        if push && plan.pending_export == 0 {
            self.report.push_pending = false;
        }
        if push && plan.pending_export > 0 {
            let mut additions = Files::new();
            if parent.is_none() {
                additions.insert("manifest.json".into(), format::MANIFEST.to_vec());
            }
            for id in plan.groups.iter().flatten() {
                let local = rows(&snap.local, id);
                let skip = rows(&target.tasks, id).len();
                if skip < local.len() {
                    format::split(&local[skip..], &mut additions)?;
                }
            }
            ensure!(
                additions.keys().all(|p| !target.segments.contains_key(p)),
                INVALID
            );
            snap.verify(&mut self.source, &self.vault).await?;
            let oid = git.commit(parent.as_deref(), &additions).await?;
            target.extend(&additions);
            pause(&self.vault, "BeforePush", attempt)?;
            self.outbox()?;
            snap.verify(&mut self.source, &self.vault).await?;
            git.push(parent.as_deref()).await?;
            // A later local checkpoint failure must not suggest republishing.
            self.report.push_pending = false;
            self.report.exported += plan.pending_export;
            self.report.pending_export = 0;
            pause(&self.vault, "AfterPush", attempt)?;
            self.anchor(snap, &plan, Some((&candidate, &oid, &target)))?;
        } else if !push && plan.pending_import > 0 {
            let generation = if reuse {
                self.cfg.active_generation.clone().context(INVALID)?
            } else {
                candidate
            };
            self.import(snap, &plan, &target, generation, parent.context(INVALID)?)
                .await?;
        } else if let Some(oid) = parent {
            let generation = if equal {
                self.cfg.active_generation.as_deref().context(INVALID)?
            } else {
                &candidate
            }
            .to_owned();
            self.anchor(snap, &plan, Some((&generation, &oid, &target)))?;
        } else if self.explicit {
            self.anchor(snap, &plan, None)?;
        }
        self.vault.clean()
    }

    fn outbox(&mut self) -> Result<()> {
        self.report.outbox_pending = outbox::pending(&self.vault.data)?;
        ensure!(self.report.outbox_pending == 0, OUTBOX);
        Ok(())
    }

    fn anchor(
        &mut self,
        snap: &Snapshot,
        plan: &Plan,
        target: Option<(&str, &str, &Tree)>,
    ) -> Result<()> {
        let mut next = self.cfg.clone();
        if self.explicit {
            next.reanchor(&snap.index.database_id);
        }
        if let Some((generation, oid, tree)) = target {
            next.active_generation = Some(generation.to_owned());
            next.last_verified_commit = Some(oid.to_owned());
            next.manifest_digest = Some(tree.digest());
        }
        next.last_database_id = Some(snap.index.database_id.clone());
        for id in plan.groups.iter().flatten() {
            next.track(id, rows(&snap.local, id));
        }
        if self.explicit || serde_json::to_vec(&next)? != serde_json::to_vec(&self.cfg)? {
            self.vault
                .checkpoint(&next)
                .context("SYNC_CHECKPOINT_FAILED")?;
            self.cfg = next;
        }
        if self.explicit {
            self.vault.clear_intent()?;
        }
        Ok(())
    }

    async fn import(
        &mut self,
        snap: &Snapshot,
        plan: &Plan,
        target: &Tree,
        generation: String,
        commit: String,
    ) -> Result<()> {
        let mut intent = Intent {
            database_id: snap.index.database_id.clone(),
            target_gen: generation,
            target_commit: commit,
            manifest_digest: target.digest(),
            components: Vec::new(),
            reanchor: self.explicit,
            previous: self.vault.intent()?.map(|mut prior| {
                prior.previous = None;
                Box::new(prior)
            }),
        };
        let mut pending = Vec::new();
        for group in &plan.groups {
            let component = Component::new(group, &snap.local, target);
            if !component.target_watermarks.is_empty() {
                intent.components.push(component);
                pending.push(group);
            }
        }
        self.vault.save_intent(&intent)?;
        for (i, group) in pending.into_iter().enumerate() {
            let mut records = Vec::new();
            let c = &intent.components[i];
            for id in group {
                if c.target_watermarks.contains_key(id) {
                    records.extend(target.tasks[id][c.pre_watermarks[id] as usize..].iter());
                }
            }
            intent.components[i].state = State::Attempting;
            self.vault.save_intent(&intent)?;
            pause(&self.vault, "Attempting", i)?;
            let result = if rollback(i) {
                Err(crate::store::sync::changed())
            } else {
                self.source
                    .import(&snap.index, &intent.components[i].pre_watermarks, &records)
                    .await
            };
            match result {
                Ok(()) => {
                    intent.components[i].state = State::Committed;
                    self.report.local_committed = true;
                    self.report.imported += records.len();
                    self.report.pending_import -= records.len();
                }
                Err(err) if err.code == UNCERTAIN => bail!(UNCERTAIN),
                Err(_) => {
                    intent.components[i].state = State::RolledBack;
                    self.report.rolled_back += 1;
                }
            }
            self.vault.save_intent(&intent)?;
            if intent.components[i].state == State::Committed {
                pause(&self.vault, "Committed", i)?;
            }
        }
        ensure!(
            intent.finish(&self.vault, &mut self.cfg, target)?,
            "SYNC_ROLLED_BACK"
        );
        Ok(())
    }
}

fn rollback(index: usize) -> bool {
    cfg!(debug_assertions)
        && std::env::var("SITREPD_TEST_LOCAL_REMOTE").as_deref() == Ok("1")
        && std::env::var("SITREPD_TEST_SYNC_ROLLBACK")
            .is_ok_and(|s| s == "all" || s == index.to_string())
}

fn pause(vault: &Vault, phase: &str, index: usize) -> Result<()> {
    if cfg!(debug_assertions)
        && std::env::var("SITREPD_TEST_LOCAL_REMOTE").as_deref() == Ok("1")
        && std::env::var("SITREPD_TEST_SYNC_PAUSE").is_ok_and(|s| s == format!("{phase}:{index}"))
    {
        let marker = vault.data.join("sync.paused");
        auth::write_private(&marker, phase.as_bytes())?;
        let resume = vault.data.join("sync.continue");
        for _ in 0..3000 {
            if resume.exists() {
                fs::remove_file(resume)?;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        fs::remove_file(marker)?;
        vault.verify()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn errors_never_quote_input() {
        let bad = "--secret=CANARY";
        for args in [["push", bad], ["pull", "--flush"], ["status", "--restore"]] {
            let err = parse(&args.map(str::to_owned)).unwrap_err();
            assert_eq!(error_code(&err), OPTIONS);
        }
        assert_eq!(error_code(&anyhow::anyhow!(bad)), "SYNC_FAILED");
    }
}
