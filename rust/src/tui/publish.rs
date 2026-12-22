//! Selection intent and a safe preview are display state. Only the background
//! worker retains the prepared artifact and its exact destination.
use super::input::Input;
use crate::{
    adapter::{AdapterRegistry, visualize::VisualizerStatus},
    export::{
        self, ExportError, ExportFormat, OutputOptions, Preview, TaskSnapshot, VisualFormat,
        VisualizeRequest,
        selection::{ContextMode, SelectionRequest, Selector},
    },
    security::terminal::{TerminalText, control},
};
use crossterm::event::KeyCode::*;
use std::{collections::BTreeSet, sync::Arc};

const MAX_FIELD_BYTES: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
pub enum Intent {
    Close,
    Edit,
    Confirm,
    Stay,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Field {
    Output,
    Preference,
    Program,
}

#[derive(Clone)]
pub struct Form {
    visual: bool,
    drivers: Vec<(&'static str, bool)>,
    agent: usize,
    related: bool,
    markdown: bool,
    output: String,
    preference: String,
    program: String,
    field: Option<Field>,
    rejected: bool,
    preview: Option<(bool, Vec<String>)>,
    pub scroll: u16,
}

impl Form {
    pub fn new(visual: bool) -> Self {
        Self {
            visual,
            drivers: AdapterRegistry::builtin()
                .visualizers()
                .map(|v| {
                    let cap = v.capability();
                    (cap.name, cap.custom_program)
                })
                .collect(),
            agent: 0,
            related: false,
            markdown: false,
            output: if visual {
                "sitrepd-view.html"
            } else {
                "sitrepd-export.json"
            }
            .into(),
            preference: String::new(),
            program: String::new(),
            field: None,
            rejected: false,
            preview: None,
            scroll: 0,
        }
    }

    fn extension(&self) -> &'static str {
        if self.markdown {
            "md"
        } else if self.visual {
            "html"
        } else {
            "json"
        }
    }

    pub fn editing(&self) -> bool {
        self.field.is_some()
    }

    pub fn ready(&self) -> bool {
        matches!(self.preview, Some((true, _))) && !self.editing()
    }

    pub fn input(&mut self, input: Input) -> Intent {
        if let Some(field) = self.field {
            let value = match field {
                Field::Output => &mut self.output,
                Field::Preference => &mut self.preference,
                Field::Program => &mut self.program,
            };
            match input {
                Input::Key(Esc | Enter) => {
                    self.field = None;
                    return Intent::Stay;
                }
                Input::Key(Backspace) => {
                    value.pop();
                    self.rejected = false;
                }
                Input::Key(Delete) => {
                    value.clear();
                    self.rejected = false;
                }
                Input::Key(Char(c)) => {
                    self.rejected = value.len() + c.len_utf8() > MAX_FIELD_BYTES || control(c);
                    if !self.rejected {
                        value.push(c);
                    }
                }
                Input::Paste(text) => {
                    self.rejected =
                        value.len() + text.len() > MAX_FIELD_BYTES || text.chars().any(control);
                    if !self.rejected {
                        value.push_str(&text);
                    }
                }
                _ => return Intent::Stay,
            }
        } else {
            match input {
                Input::Key(Esc) => return Intent::Close,
                Input::Key(Enter) if self.ready() => return Intent::Confirm,
                Input::Key(Char('c')) => self.related = !self.related,
                Input::Key(Char('f')) => {
                    let old = self.extension();
                    self.markdown = !self.markdown;
                    if self.output.ends_with(&format!(".{old}")) {
                        self.output.truncate(self.output.len() - old.len());
                        self.output.push_str(self.extension());
                    }
                }
                Input::Key(Char('a')) if self.visual => {
                    self.agent = (self.agent + 1) % self.drivers.len()
                }
                Input::Key(Char('o')) => self.field = Some(Field::Output),
                Input::Key(Char('p')) if self.visual => self.field = Some(Field::Preference),
                Input::Key(Char('g')) if self.visual && self.drivers[self.agent].1 => {
                    self.field = Some(Field::Program)
                }
                Input::Key(key) => {
                    let change = match key {
                        Up | Char('k') => -1,
                        Down | Char('j') => 1,
                        PageUp => -5,
                        PageDown => 5,
                        _ => return Intent::Stay,
                    };
                    self.scroll = self.scroll.saturating_add_signed(change);
                    return Intent::Stay;
                }
                _ => return Intent::Stay,
            }
        }
        self.scroll = 0;
        self.preview = None;
        Intent::Edit
    }

    pub fn show(&mut self, result: Result<Preview, ExportError>) {
        self.preview = Some(match result {
            Ok(preview) => self.describe(preview),
            Err(e) => (false, vec![TerminalText::new(&e.to_string()).to_string()]),
        });
    }

    fn describe(&self, preview: Preview) -> (bool, Vec<String>) {
        let mut lines = Vec::new();
        let mut ready =
            preview.output == "validated" && self.visual == preview.invocation.is_some();
        if let Some(invocation) = preview.invocation {
            let status = match invocation.readiness {
                VisualizerStatus::Ready => "Ready".to_owned(),
                VisualizerStatus::PreviewOnly(reason) => format!("Preview only · {reason}"),
                VisualizerStatus::Unavailable(reason) => format!("Unavailable · {reason}"),
            };
            ready &= invocation.readiness == VisualizerStatus::Ready;
            lines.push(format!("{status} · {}s timeout", invocation.timeout));
            // Never render the agent command, input frame or historical prose.
            lines.push("Graph: sequence, type, role, segment, outcome, result, evidence flag and included parent/ref links".into());
        }
        let size = preview.estimate;
        lines.push(format!(
            "v{} · {} privacy · {} {} · {} bytes (~{} tokens)",
            preview.version,
            preview.privacy,
            preview.format,
            preview.output,
            size.bytes,
            size.approx_tokens
        ));
        for (label, ids) in [("Selected", preview.selected), ("Context", preview.context)] {
            let list = ids
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            lines.push(format!("{label} ({}): {list}", ids.len()));
        }
        for (id, reasons) in preview.reasons {
            lines.push(format!("  #{id} · {}", reasons.join(", ")));
        }
        (ready, lines)
    }

    pub fn lines(&self) -> Vec<String> {
        let mut lines = Vec::new();
        if self.visual {
            lines.push(
                "External host may send graph structure and your preference to its provider."
                    .into(),
            );
        }
        let action = if self.editing() {
            "Delete clear · Enter/Esc end edit"
        } else if self.ready() && self.visual {
            "Enter send to agent · Esc cancel"
        } else if self.ready() {
            "Enter write · Esc cancel"
        } else {
            "Esc cancel"
        };
        lines.push(format!("{action} · ↑↓ scroll"));
        if self.rejected {
            lines.push("Input rejected · edit the field using plain text up to 4096 bytes".into());
        }
        let context = if self.related {
            "--with-context"
        } else {
            "selected only"
        };
        lines.push(format!("[f] {}   [c] {context}", self.extension()));
        let mut row = |field, label: &str, value: TerminalText| {
            let cursor = if self.field == Some(field) { "▏" } else { "" };
            lines.push(format!("{label} {value}{cursor}"));
        };
        row(
            Field::Output,
            "[o] File",
            TerminalText::resource(&self.output),
        );
        if self.visual {
            let (name, custom) = self.drivers[self.agent];
            if custom {
                row(
                    Field::Program,
                    "[g] Absolute executable",
                    TerminalText::resource(&self.program),
                );
            }
            row(
                Field::Preference,
                "[p] Preference",
                TerminalText::new(&self.preference),
            );
            lines.push(format!("[a] Agent {name}"));
        }
        if let Some((_, preview)) = &self.preview {
            lines.extend_from_slice(preview);
        } else {
            lines.push("Preparing preview…".into());
        }
        lines
    }
}

enum Job {
    Local(export::PreparedExport),
    Agent(export::PreparedVisualization),
}

pub struct Prepared {
    job: Job,
    output: OutputOptions,
}

pub fn prepare(
    form: Form,
    snapshot: Arc<TaskSnapshot>,
    selected: BTreeSet<u64>,
) -> Result<(Box<Prepared>, Preview), ExportError> {
    // Do not prepare a plan for a destination or executable the user cannot
    // inspect. Never truncate a paste into a different valid path.
    if form.rejected
        || form.output.len() > MAX_FIELD_BYTES
        || TerminalText::resource(&form.output).as_str() != form.output
        || (form.visual
            && form.drivers[form.agent].1
            && TerminalText::resource(&form.program).as_str() != form.program)
    {
        return Err(ExportError::InvalidOutput);
    }
    let plan = snapshot.select(&SelectionRequest {
        selectors: selected.into_iter().map(Selector::Seq).collect(),
        context: if form.related {
            ContextMode::Related
        } else {
            ContextMode::SelectedOnly
        },
    })?;
    let output = OutputOptions {
        path: form.output.into(),
        force: false,
    };
    let (job, preview) = if form.visual {
        let (name, custom) = form.drivers[form.agent];
        let prepared = snapshot.prepare_visualization(
            &plan,
            VisualizeRequest {
                agent: name.into(),
                format: if form.markdown {
                    VisualFormat::Md
                } else {
                    VisualFormat::Html
                },
                command: custom.then(|| form.program.into()),
                prompt: (!form.preference.is_empty()).then_some(form.preference),
                timeout: 180,
            },
        )?;
        let preview = prepared.preview_for(Some(&output))?;
        (Job::Agent(prepared), preview)
    } else {
        let format = if form.markdown {
            ExportFormat::Md
        } else {
            ExportFormat::Json
        };
        let prepared = snapshot.prepare_export(&plan, format)?;
        let preview = prepared.preview_for(Some(&output))?;
        (Job::Local(prepared), preview)
    };
    Ok((Box::new(Prepared { job, output }), preview))
}

impl Prepared {
    pub async fn run(
        self: Box<Self>,
        cancel: export::Cancellation,
        progress: export::ProgressSink,
    ) -> Result<export::Artifact, ExportError> {
        if *cancel.borrow() || cancel.has_changed().is_err() {
            return Err(ExportError::Cancelled);
        }
        match self.job {
            Job::Local(prepared) => prepared.write_cancellable(self.output, cancel).await,
            Job::Agent(prepared) => prepared.run(self.output, cancel, progress).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::{Terminal, backend::TestBackend, widgets::Paragraph};

    fn frame(form: &Form) -> String {
        let mut term = Terminal::new(TestBackend::new(120, 40)).unwrap();
        term.draw(|f| f.render_widget(Paragraph::new(form.lines().join("\n")), f.area()))
            .unwrap();
        let mut text = String::new();
        for cell in term.backend().buffer().content() {
            assert!(!cell.symbol().chars().any(control));
            text.push_str(cell.symbol());
        }
        assert!(!text.contains("CANARY"));
        text
    }

    fn destination(form: &mut Form, path: &std::path::Path) {
        form.input(Input::Key(Char('o')));
        form.input(Input::Key(Delete));
        assert_eq!(
            form.input(Input::Paste(path.to_str().unwrap().into())),
            Intent::Edit
        );
        assert_eq!(form.input(Input::Key(Enter)), Intent::Stay);
        assert!(!form.editing() && !form.ready());
    }

    #[test]
    fn local_preview_binds_selected_nodes_context_format_and_validated_destination() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("report.json");
        let snapshot = Arc::new(export::fixture(
            include_str!("../../../demo/project-en.ndjson"),
            "docs-move",
        ));
        let mut form = Form::new(false);
        destination(&mut form, &path);
        let selected = BTreeSet::from([7, 10]);
        let preview = || {
            prepare(form.clone(), snapshot.clone(), selected.clone())
                .unwrap()
                .1
        };
        let json = preview();
        assert_eq!(json.format, "json");
        assert_eq!(json.selected, [7, 10]);
        assert!(json.context.is_empty());
        let bytes = json.estimate.bytes;
        form.show(Ok(json));
        assert!(frame(&form).contains(&format!("json validated · {bytes} bytes")));
        assert_eq!(form.input(Input::Key(Enter)), Intent::Confirm);
        for key in ['f', 'c'] {
            assert_eq!(form.input(Input::Key(Char(key))), Intent::Edit);
            assert_eq!(form.input(Input::Key(Enter)), Intent::Stay);
            assert!(frame(&form).contains("Preparing preview"));
        }
        let (_, md) = prepare(form.clone(), snapshot, selected).unwrap();
        assert_eq!(md.format, "md");
        assert!(!md.context.is_empty());
        form.show(Ok(md));
        let text = frame(&form);
        assert!(
            text.contains("report.md") && text.contains("--with-context") && text.contains("#3")
        );
        assert!(temp.path().read_dir().unwrap().next().is_none());
        form.show(Err(ExportError::StalePlan));
        assert!(frame(&form).contains("EXPORT_STALE_PLAN"));
        assert!(!form.ready());
    }

    #[test]
    fn rejected_and_hidden_paths_cannot_be_confirmed() {
        let snapshot = Arc::new(export::fixture(
            include_str!("../../../demo/method.ndjson"),
            "method-latency",
        ));
        for value in [
            "path\x1b]52;CANARY\x07",
            "token=CANARY.json",
            &"a".repeat(MAX_FIELD_BYTES + 1),
        ] {
            let mut form = Form::new(false);
            form.input(Input::Key(Char('o')));
            form.input(Input::Key(Delete));
            form.input(Input::Paste(value.to_owned()));
            form.input(Input::Key(Enter));
            assert!(matches!(
                prepare(form.clone(), snapshot.clone(), BTreeSet::from([2])),
                Err(ExportError::InvalidOutput)
            ));
            let text = frame(&form);
            assert!(text.contains("rejected") || text.contains("[restricted]"));
            assert_eq!(form.input(Input::Key(Enter)), Intent::Stay);
        }
    }

    #[tokio::test]
    async fn visualization_previews_are_inert_and_respect_readiness_and_cancellation() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("view.html");
        let snapshot = Arc::new(export::fixture(
            include_str!("../../../demo/method.ndjson"),
            "method-latency",
        ));
        let mut form = Form::new(true);
        destination(&mut form, &path);
        let count = AdapterRegistry::builtin().visualizers().count();
        assert_eq!(form.drivers.len(), count);
        for _ in 0..count {
            if form.drivers[form.agent].0 == "codex" {
                break;
            }
            form.input(Input::Key(Char('a')));
        }
        form.input(Input::Key(Char('p')));
        form.input(Input::Key(Char('q')));
        assert_eq!(form.preference, "q");
        form.input(Input::Key(Delete));
        form.input(Input::Paste("token=CANARY".into()));
        assert!(frame(&form).contains("[restricted]"));
        assert!(matches!(
            prepare(form.clone(), snapshot.clone(), BTreeSet::from([3, 4])),
            Err(ExportError::PrivacyBlocked)
        ));
        assert!(!path.exists());
        form.input(Input::Key(Delete));
        form.input(Input::Paste("Compare timings".into()));
        assert_eq!(form.input(Input::Key(Esc)), Intent::Stay);
        let (prepared, preview) = prepare(form.clone(), snapshot, BTreeSet::from([3, 4])).unwrap();
        assert_eq!(preview.format, "html");
        let invocation = preview.invocation.as_ref().unwrap();
        assert!(invocation.stdin.contains("Compare timings"));
        form.show(Ok(preview));
        let text = frame(&form);
        assert!(
            text.contains("Preview only") && text.contains("codex") && text.contains("provider")
        );
        assert!(!text.contains("BEGIN_SITREPD") && !text.contains("Order history"));
        assert_eq!(form.input(Input::Key(Enter)), Intent::Stay);
        assert_eq!(form.input(Input::Key(Esc)), Intent::Close);
        let (_sender, cancel) = tokio::sync::watch::channel(true);
        let (progress, mut events) = tokio::sync::mpsc::channel(8);
        assert!(matches!(
            prepared.run(cancel, progress).await,
            Err(ExportError::Cancelled)
        ));
        assert!(events.try_recv().is_err() && !path.exists());
    }
}
