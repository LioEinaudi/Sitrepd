//! Shared, explicit selection and publication for the CLI and in-process consumers.
mod context;
mod selection;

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
}
