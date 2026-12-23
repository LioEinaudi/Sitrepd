//! Native, explicit searches over screened historical text.
pub(crate) mod commands;
pub(crate) mod extraction;
mod projection;
pub(crate) mod rank;
#[cfg(test)]
mod tests;

use crate::{
    protocol::{AppError, valid_text},
    security::{privacy, terminal},
};
pub(crate) use projection::{response, valid_recall_response};
use serde::Deserialize;
use serde_json::Value;

pub(crate) fn invalid_query() -> AppError {
    AppError::new(400, "INVALID_QUERY", "Invalid recall query.")
}

pub(crate) use privacy::decode_object as decode;

pub(crate) struct Query {
    pub kind: String,
    pub limit: usize,
    pub caller_project: Option<String>,
    pub signals: rank::Signals,
}

impl Query {
    pub(crate) fn parse(value: &Value) -> Result<Self, AppError> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Input {
            query: String,
            kind: Option<String>,
            limit: Option<usize>,
            #[serde(default)]
            files: Vec<String>,
            caller_project: Option<String>,
        }
        if !value
            .as_object()
            .is_some_and(|m| m.values().all(|v| !v.is_null()))
        {
            return Err(invalid_query());
        }
        let Input {
            query,
            kind,
            limit,
            files,
            caller_project,
        } = serde_json::from_value(value.clone()).map_err(|_| invalid_query())?;
        let limit = limit.unwrap_or(3);
        let kind = kind.unwrap_or_else(|| "all".into());
        if std::iter::once(&query)
            .chain(&files)
            .chain(&caller_project)
            .any(|s| privacy::restricted_resource(s))
        {
            return Err(AppError::new(
                400,
                "SECRET_DETECTED",
                "Recall input contains restricted material.",
            ));
        }
        let valid = |s: &str| valid_text(s, 256) && !s.chars().any(terminal::control);
        if !valid(&query)
            || !matches!(kind.as_str(), "all" | "resolution" | "decision")
            || !(1..=5).contains(&limit)
            || files.len() > 4
            || files.iter().any(|s| !valid(s) || privacy::unsafe_file(s))
            || caller_project
                .as_deref()
                .is_some_and(|p| !privacy::valid_project(p) || !valid(p))
        {
            return Err(invalid_query());
        }
        Ok(Self {
            kind,
            limit,
            caller_project,
            signals: rank::Signals::new(&query, &files),
        })
    }
}
