//! Shared, explicit selection and publication for the CLI and in-process consumers.
mod context;
mod output;
mod render;
pub(crate) mod selection;
mod source;

use crate::args::Args;
use output::Destination;
pub(crate) use output::OutputOptions;
use render::Document;
pub(crate) use render::ExportFormat;
use selection::{Included, NodeRole, SelectionRequest, StageSegment};
use serde::Serialize;
use source::Guard;
pub(crate) use source::{TaskSnapshot, TaskTarget, load_task};
use std::sync::Arc;

#[derive(Debug, thiserror::Error)]
pub(crate) enum ExportError {
    #[error("EXPORT_INVALID_SELECTION")]
    InvalidSelection,
    #[error("AMBIGUOUS_STAGE: use --segment with one of {0:?}")]
    AmbiguousStage(Vec<usize>),
    #[error("EXPORT_TOO_LARGE")]
    TooLarge,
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
}

/// Contains no raw IDs, endpoints or unrestricted terminal text.
#[derive(Debug, Serialize)]
pub struct NodeSummary {
    pub seq: u64,
    pub segment: usize,
    pub restricted: bool,
    pub text: Option<String>,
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
    pub invocation: Option<()>,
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
    #[allow(dead_code)]
    pub fn nodes(&self) -> &[NodeSummary] {
        self.summaries.get_or_init(|| {
            self.index
                .events
                .iter()
                .enumerate()
                .map(|(i, event)| {
                    let restricted = !self.policy.permits(event);
                    NodeSummary {
                        seq: i as u64 + 1,
                        segment: self.index.ordinals[i],
                        restricted,
                        text: (!restricted)
                            .then(|| render::terminal(event["text"].as_str().unwrap())),
                    }
                })
                .collect()
        })
    }

    #[allow(dead_code)]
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
                        render::terminal(&s.name)
                    };
                    s
                })
                .collect()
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
        let format = self.preview.format;
        let destination = Destination::check(&output, format, self.guard.data_dir())?;
        self.guard.verify().await?;
        destination.publish(self.encoded.as_bytes())?;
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
    let _ = command;
    let values = ["task", "workspace", "port", "data-dir", "format", "out"];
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
