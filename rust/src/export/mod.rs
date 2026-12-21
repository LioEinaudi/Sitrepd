//! Shared, explicit selection and publication for the CLI and in-process consumers.
mod context;
mod render;
mod selection;
mod source;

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
}
