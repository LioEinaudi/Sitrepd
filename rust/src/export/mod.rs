//! Shared, explicit selection and publication for the CLI and in-process consumers.
mod context;
mod envelope;
mod invoke;
mod output;
mod render;
pub(crate) mod selection;
mod source;

pub(crate) use crate::adapter::visualize::VisualFormat;
use crate::adapter::{
    AdapterRegistry,
    visualize::{INSTRUCTION, InputProtocol, OutputProtocol, VisualizerStatus},
};
use crate::args::Args;
use crate::security::terminal::terminal;
pub(crate) use invoke::{Cancellation, ProgressSink};
use output::Destination;
pub(crate) use output::OutputOptions;
use render::Document;
pub(crate) use render::ExportFormat;
use selection::{Included, NodeRole, SelectionRequest, StageSegment};
use serde::Serialize;
use source::Guard;
#[cfg(test)]
pub(crate) use source::fixture;
pub(crate) use source::{TaskSnapshot, TaskTarget, load_task};
use std::sync::Arc;
use std::{ffi::OsString, path::PathBuf, time::Duration};

#[derive(Debug, thiserror::Error)]
pub(crate) enum ExportError {
    #[error("EXPORT_INVALID_SELECTION")]
    InvalidSelection,
    #[error("AMBIGUOUS_STAGE: use --segment with one of {0:?}")]
    AmbiguousStage(Vec<usize>),
    #[error("EXPORT_TOO_LARGE")]
    TooLarge,
    #[error(
        "EXPORT_EXPLICIT_SELECTION_REQUIRED: context would include the entire task. Select all intended nodes explicitly or use --no-context."
    )]
    WholeTaskRequiresSelection,
    #[error("EXPORT_INVALID_SNAPSHOT")]
    InvalidSnapshot,
    #[error("TASK_REQUIRED")]
    TaskRequired,
    #[error("EXPORT_SERVICE_UNAVAILABLE")]
    ServiceUnavailable,
    #[error("EXPORT_PRIVACY_BLOCKED")]
    PrivacyBlocked,
    #[error("EXPORT_STALE_PLAN")]
    StalePlan,
    #[error("EXPORT_INVALID_OUTPUT")]
    InvalidOutput,
    #[error("EXPORT_OUTPUT_CONFLICT")]
    OutputConflict,
    #[error("EXPORT_WRITE_FAILED")]
    WriteFailed,
    #[error("EXPORT_INVALID_PROMPT")]
    InvalidPrompt,
    #[error("AGENT_UNAVAILABLE")]
    AgentUnavailable,
    #[error("AGENT_ISOLATION_UNSUPPORTED")]
    IsolationUnsupported,
    #[error("AGENT_SPAWN_FAILED")]
    SpawnFailed,
    #[error("AGENT_TIMEOUT")]
    Timeout,
    #[error("AGENT_CANCELLED")]
    Cancelled,
    #[error("AGENT_OUTPUT_LIMIT")]
    OutputLimit,
    #[error("AGENT_INVALID_RESPONSE")]
    InvalidResponse,
    #[error("AGENT_EXIT_FAILED")]
    ExitFailed,
    #[error("AGENT_INVALID_OPTIONS")]
    AgentOptions,
}

/// Contains no raw IDs, endpoints or unrestricted terminal text.
#[derive(Clone, Debug, Serialize)]
pub struct NodeSummary {
    pub seq: u64,
    pub segment: usize,
    pub restricted: bool,
    pub text: Option<String>,
    pub kind: Option<String>,
    pub result: Option<String>,
    pub outcome: Option<String>,
    pub subagent: Option<String>,
    pub parent_seq: Option<u64>,
    pub ref_seq: Option<u64>,
    pub closure_seq: Option<u64>,
}

pub struct NodeDetail {
    pub summary: NodeSummary,
    pub stage: Option<String>,
    pub actor: Option<String>,
    pub detail: Option<String>,
    pub evidence: Option<String>,
    pub files: Vec<String>,
    pub next: Option<String>,
}

pub struct SelectionPlan {
    guard: Arc<Guard>,
    items: Vec<Included>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Estimate {
    pub bytes: usize,
    pub utf16_units: usize,
    pub approx_tokens: usize,
}

impl Estimate {
    fn new(encoded: &str) -> Self {
        let bytes = encoded.len();
        Self {
            bytes,
            utf16_units: encoded.encode_utf16().count(),
            approx_tokens: bytes.div_ceil(4),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Preview {
    pub version: u64,
    pub selected: Vec<u64>,
    pub context: Vec<u64>,
    pub selected_count: usize,
    pub context_count: usize,
    pub reasons: std::collections::BTreeMap<u64, Vec<&'static str>>,
    pub privacy: &'static str,
    pub format: &'static str,
    pub estimate: Estimate,
    pub output: &'static str,
    pub invocation: Option<InvocationPreview>,
}

#[derive(Clone, Debug, Serialize)]
pub struct InvocationPreview {
    #[serde(flatten)]
    pub readiness: VisualizerStatus,
    pub argv: Vec<String>,
    pub instruction: &'static str,
    pub stdin: String,
    pub input_protocol: InputProtocol,
    pub output_protocol: OutputProtocol,
    pub timeout: u64,
    pub disclosure: &'static str,
}

pub struct VisualizeRequest {
    pub agent: String,
    pub format: VisualFormat,
    pub command: Option<PathBuf>,
    pub prompt: Option<String>,
    pub timeout: u64,
}

pub struct PreparedVisualization {
    guard: Arc<Guard>,
    document: Document,
    preview: Preview,
    program: invoke::Program,
    args: Vec<OsString>,
    format: VisualFormat,
}

impl TaskSnapshot {
    pub fn prepare_visualization(
        &self,
        plan: &SelectionPlan,
        request: VisualizeRequest,
    ) -> Result<PreparedVisualization, ExportError> {
        let document = self.project(plan)?;
        let driver = AdapterRegistry::builtin()
            .visualizers()
            .find(|v| v.capability().name == request.agent)
            .ok_or(ExportError::AgentUnavailable)?;
        if !(1..=600).contains(&request.timeout)
            || driver.capability().custom_program != request.command.is_some()
        {
            return Err(ExportError::AgentOptions);
        }
        let spec = driver
            .invocation(request.format)
            .map_err(|_| ExportError::IsolationUnsupported)?;
        let stdin = envelope::encode(
            &document,
            request.format,
            spec.stdin,
            request.prompt.as_deref(),
        )?;
        let program =
            invoke::Program::resolve(&spec, request.command.as_deref(), self.guard.data_dir())?;
        let argv = std::iter::once(program.path.as_os_str())
            .chain(spec.args.iter().map(OsString::as_os_str))
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        let mut preview = self.preview(plan, request.format.extension(), &stdin);
        if matches!(spec.stdin, InputProtocol::SystemPrompt) {
            preview.estimate = Estimate::new(&format!("{INSTRUCTION}{stdin}"));
        }
        preview.invocation = Some(InvocationPreview {
            readiness: program.status,
            argv,
            instruction: INSTRUCTION,
            stdin,
            input_protocol: spec.stdin,
            output_protocol: spec.stdout,
            timeout: request.timeout,
            disclosure: "The external host may send graph structure and your preference to its provider.",
        });
        Ok(PreparedVisualization {
            guard: self.guard.clone(),
            document,
            preview,
            program,
            args: spec.args,
            format: request.format,
        })
    }
}

pub type VisualizeError = ExportError;

impl PreparedVisualization {
    pub async fn run(
        self,
        output: OutputOptions,
        cancel: Cancellation,
        progress: ProgressSink,
    ) -> Result<Artifact, VisualizeError> {
        let format = self.format.extension();
        let destination = Destination::check(&output, format, self.guard.data_dir())?;
        let response = self.invoke(cancel.clone(), progress.clone()).await?;
        let _ = progress.try_send("validating");
        let view = envelope::validate(&response, self.document.nodes.iter().map(|n| n.info.seq))?;
        let encoded = self.document.visualize(view, self.format)?;
        destination
            .verify_and_publish(encoded.as_bytes(), self.guard.verify(), cancel)
            .await?;
        let _ = progress.try_send("published");
        Ok(Artifact {
            bytes: encoded.len(),
            format,
        })
    }

    pub fn preview(&self) -> Preview {
        self.preview.clone()
    }

    pub fn preview_for(&self, output: Option<&OutputOptions>) -> Result<Preview, ExportError> {
        self.preview().check_output(output, &self.guard)
    }

    async fn invoke(
        &self,
        cancel: Cancellation,
        progress: ProgressSink,
    ) -> Result<Vec<u8>, ExportError> {
        let invocation = self.preview.invocation.as_ref().unwrap();
        let image = self.program.verify(self.guard.data_dir())?;
        self.guard.verify().await?;
        invoke::execute(
            &image,
            &self.args,
            &invocation.stdin,
            Duration::from_secs(invocation.timeout),
            cancel,
            progress,
            &[
                self.guard.workspace.clone(),
                self.guard.data_dir().to_owned(),
            ],
        )
        .await
    }
}

#[derive(Serialize)]
pub struct Artifact {
    pub bytes: usize,
    pub format: &'static str,
}

pub struct PreparedExport {
    guard: Arc<Guard>,
    preview: Preview,
    encoded: String,
}

impl TaskSnapshot {
    // Lazily materialized for interactive consumers only. The CLI need not
    // copy or screen the prose of unrelated nodes for a small selection.
    pub fn nodes(&self) -> &[NodeSummary] {
        self.summaries.get_or_init(|| {
            let visible: Vec<_> = self
                .index
                .events
                .iter()
                .map(|e| self.policy.permits(e))
                .collect();
            self.index
                .events
                .iter()
                .enumerate()
                .map(|(i, event)| {
                    let restricted = !visible[i];
                    let links = &self.index.links[i];
                    let sequence = |pos: Option<usize>| {
                        pos.filter(|&n| !restricted && visible[n])
                            .map(|n| n as u64 + 1)
                    };
                    let text = |key| {
                        render::field(event, key)
                            .filter(|_| !restricted)
                            .and_then(|v| v.as_str())
                            .map(terminal)
                    };
                    NodeSummary {
                        seq: i as u64 + 1,
                        segment: self.index.ordinals[i],
                        restricted,
                        text: text("text"),
                        kind: (!restricted).then(|| event["type"].as_str().unwrap().to_owned()),
                        outcome: text("outcome"),
                        result: text("result"),
                        subagent: text("subagent"),
                        parent_seq: sequence(links.parent),
                        ref_seq: sequence(links.target),
                        closure_seq: sequence(links.closure),
                    }
                })
                .collect()
        })
    }

    pub fn segments(&self) -> &[StageSegment] {
        self.segments.get_or_init(|| {
            self.index
                .segments
                .iter()
                .cloned()
                .map(|mut s| {
                    let i = s.sequences[0] as usize - 1;
                    s.name = if self.nodes()[i].restricted {
                        "[restricted]".into()
                    } else if self.index.events[i].get("subtopic").is_none()
                        && self.index.events[i].get("session").is_some()
                    {
                        format!("Segment {}", s.ordinal)
                    } else {
                        terminal(&s.name)
                    };
                    s
                })
                .collect()
        })
    }

    pub fn detail(&self, seq: u64) -> Result<NodeDetail, ExportError> {
        let i = self.index.position(seq)?;
        // The policy and events are frozen together. Reuse the same decision
        // as the summary so a restricted node has no searchable fields.
        let summary = &self.nodes()[i];
        let event = (!summary.restricted).then(|| &self.index.events[i]);
        let field = |key| event.and_then(|e| render::field(e, key));
        let text = |key| field(key).and_then(|v| v.as_str()).map(terminal);
        Ok(NodeDetail {
            summary: summary.clone(),
            stage: event.map(|_| self.segments()[summary.segment - 1].name.clone()),
            actor: text("actor"),
            detail: text("detail"),
            evidence: text("evidence"),
            files: field("files")
                .and_then(|v| v.as_array())
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str())
                .map(terminal)
                .collect(),
            next: text("next"),
        })
    }

    pub fn select(&self, request: &SelectionRequest) -> Result<SelectionPlan, ExportError> {
        Ok(SelectionPlan {
            guard: self.guard.clone(),
            items: self.index.select(request)?,
        })
    }

    fn project(&self, plan: &SelectionPlan) -> Result<Document, ExportError> {
        if !Arc::ptr_eq(&self.guard, &plan.guard) {
            return Err(ExportError::StalePlan);
        }
        Document::project(&self.index, &plan.items, &self.policy)
    }

    fn preview(&self, plan: &SelectionPlan, format: &'static str, encoded: &str) -> Preview {
        let sequences = |role| {
            plan.items
                .iter()
                .filter(|i| i.role == role)
                .map(|i| i.seq)
                .collect::<Vec<_>>()
        };
        let selected = sequences(NodeRole::Selected);
        let context = sequences(NodeRole::Context);
        Preview {
            version: self.index.events.len() as u64,
            selected_count: selected.len(),
            context_count: context.len(),
            selected,
            context,
            reasons: plan
                .items
                .iter()
                .filter(|i| i.role == NodeRole::Context)
                .map(|i| (i.seq, i.reasons.clone()))
                .collect(),
            privacy: "strict",
            format,
            estimate: Estimate::new(encoded),
            output: "omitted",
            invocation: None,
        }
    }

    pub fn prepare_export(
        &self,
        plan: &SelectionPlan,
        format: ExportFormat,
    ) -> Result<PreparedExport, ExportError> {
        let encoded = self.project(plan)?.local(format)?;
        Ok(PreparedExport {
            guard: self.guard.clone(),
            preview: self.preview(plan, format.extension(), &encoded),
            encoded,
        })
    }
}

impl PreparedExport {
    pub fn preview(&self) -> Preview {
        self.preview.clone()
    }

    pub fn preview_for(&self, output: Option<&OutputOptions>) -> Result<Preview, ExportError> {
        self.preview().check_output(output, &self.guard)
    }

    pub async fn write(self, output: OutputOptions) -> Result<Artifact, ExportError> {
        let (_sender, cancel) = tokio::sync::watch::channel(false);
        self.write_cancellable(output, cancel).await
    }

    pub async fn write_cancellable(
        self,
        output: OutputOptions,
        cancel: Cancellation,
    ) -> Result<Artifact, ExportError> {
        let format = self.preview.format;
        let destination = Destination::check(&output, format, self.guard.data_dir())?;
        destination
            .verify_and_publish(self.encoded.as_bytes(), self.guard.verify(), cancel)
            .await?;
        Ok(Artifact {
            bytes: self.encoded.len(),
            format,
        })
    }
}

impl Preview {
    fn check_output(
        mut self,
        output: Option<&OutputOptions>,
        guard: &Guard,
    ) -> Result<Self, ExportError> {
        if let Some(opts) = output {
            Destination::check(opts, self.format, guard.data_dir())?;
            self.output = "validated";
        }
        Ok(self)
    }
}

fn options(command: &str, args: &[String]) -> Result<Args, ExportError> {
    let mut values = vec!["task", "workspace", "port", "data-dir", "format", "out"];
    if command == "visualize" {
        values.extend(["agent", "command", "prompt", "timeout"]);
    }
    let opts = Args::parse_repeatable(
        args,
        &values,
        &["with-context", "no-context", "preview", "dry-run", "force"],
        selection::REPEATABLE,
    )
    .map_err(|_| ExportError::InvalidSelection)?;
    if !opts.pos.is_empty() || (opts.has("preview") && opts.has("dry-run")) {
        return Err(ExportError::InvalidSelection);
    }
    Ok(opts)
}

impl VisualizeRequest {
    fn parse(opts: &Args) -> Result<Self, ExportError> {
        let format = match opts.get("format") {
            Some("html") => VisualFormat::Html,
            Some("md") => VisualFormat::Md,
            _ => return Err(ExportError::AgentOptions),
        };
        Ok(Self {
            agent: opts.get("agent").ok_or(ExportError::AgentOptions)?.into(),
            command: opts.get("command").map(PathBuf::from),
            prompt: opts.get("prompt").map(str::to_owned),
            timeout: opts
                .get("timeout")
                .unwrap_or("180")
                .parse()
                .map_err(|_| ExportError::AgentOptions)?,
            format,
        })
    }
}

async fn visualize(
    prepared: PreparedVisualization,
    output: OutputOptions,
) -> Result<Artifact, ExportError> {
    let (cancel, token) = tokio::sync::watch::channel(false);
    let (progress, _events) = tokio::sync::mpsc::channel(4);
    let signal = tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = cancel.send(true);
    });
    let result = prepared.run(output, token, progress).await;
    signal.abort();
    result
}

pub async fn run(command: &str, args: &[String]) -> Result<(), ExportError> {
    let opts = options(command, args)?;
    let selection = SelectionRequest::parse(&opts)?;
    let preview = opts.has("preview") || opts.has("dry-run");
    let output = opts.get("out").map(|path| OutputOptions {
        path: path.into(),
        force: opts.has("force"),
    });
    if !preview && output.is_none() {
        return Err(ExportError::InvalidOutput);
    }
    let snapshot = load_task(TaskTarget {
        task: opts.get("task").map(str::to_owned),
        workspace: opts.get("workspace").map(str::to_owned),
        port: opts.get("port").map(str::to_owned),
        data_dir: opts.get("data-dir").map(str::to_owned),
    })
    .await?;
    let plan = snapshot.select(&selection)?;
    if command == "visualize" {
        let prepared = snapshot.prepare_visualization(&plan, VisualizeRequest::parse(&opts)?)?;
        if preview {
            println!(
                "{}",
                serde_json::json!(prepared.preview_for(output.as_ref())?)
            );
        } else {
            println!(
                "{}",
                serde_json::json!(visualize(prepared, output.unwrap()).await?)
            );
        }
        return Ok(());
    }
    let format = match opts.get("format").unwrap_or("json") {
        "json" => ExportFormat::Json,
        "md" => ExportFormat::Md,
        _ => return Err(ExportError::InvalidOutput),
    };
    let prepared = snapshot.prepare_export(&plan, format)?;
    if preview {
        println!(
            "{}",
            serde_json::json!(prepared.preview_for(output.as_ref())?)
        );
    } else {
        println!(
            "{}",
            serde_json::json!(prepared.write(output.unwrap()).await?)
        );
    }
    Ok(())
}
