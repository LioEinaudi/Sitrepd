mod rank;
mod routes;
pub(crate) mod signals;

use crate::protocol::stage_name;
pub(crate) use rank::rank;
pub(crate) use routes::{Route, trace};
use serde_json::Value;

#[derive(Default)]
pub(crate) struct Inputs {
    pub contexts: Vec<Context>,
    pub routes: Vec<Route>,
}

#[derive(Default)]
pub(crate) struct Context {
    pub fields: Vec<String>,
    pub stage: Option<String>,
    pub files: Vec<String>,
}

impl Context {
    pub fn event(event: &Value) -> Self {
        let mut out = Self {
            stage: stage_name(event).map(str::to_owned),
            ..Self::default()
        };
        out.extend(event);
        out
    }

    fn extend(&mut self, event: &Value) {
        for k in ["text", "detail"] {
            if let Some(text) = event[k].as_str() {
                self.fields.push(text.to_owned());
            }
        }
        self.files.extend(
            event["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned),
        );
    }
}

pub(crate) fn field<'a>(e: &'a Value, k: &str) -> &'a str {
    e[k].as_str().unwrap_or_default()
}
