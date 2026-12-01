//! The gateway pipeline, ported from `legacy/pipeline.ts`.
//!
//! Every step returns labelled pieces of text; the shadow compares them
//! byte for byte with the legacy service's pieces.

pub mod output;
pub mod prompt;
pub mod settings;
pub mod usage;
pub mod validate;
pub mod wire;

use serde::Serialize;
use serde_json::Value;

/// One labelled piece of a step's output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Piece {
    pub label: String,
    pub text: String,
}

impl Piece {
    pub fn new(label: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            text: text.into(),
        }
    }
}

/// A step's output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Step {
    pub step: &'static str,
    pub pieces: Vec<Piece>,
}

/// The steps that run before the model call.
pub fn pre(raw: &[u8]) -> Vec<Step> {
    let body: Value = match serde_json::from_slice(raw) {
        Ok(body) => body,
        Err(_) => return vec![verdict(validate::error("body: invalid JSON"))],
    };
    if let Err(problem) = validate::validate(&body) {
        return vec![verdict(validate::error(&problem))];
    }
    let prompt = prompt::build(&body);
    vec![
        verdict("ok".to_string()),
        Step {
            step: "resolve_settings",
            pieces: vec![Piece::new("settings", wire::to_string(&settings::resolve(&body)))],
        },
        Step {
            step: "build_prompt",
            pieces: vec![
                Piece::new("system", wire::to_string(&prompt.system)),
                Piece::new("tools", wire::to_string(&prompt.tools)),
                Piece::new("messages", wire::to_string(&prompt.messages)),
            ],
        },
    ]
}

/// The steps that run on the model's reply.
pub fn post(raw: &[u8]) -> Result<Vec<Step>, serde_json::Error> {
    let response: Value = serde_json::from_slice(raw)?;
    Ok(vec![
        Step {
            step: "process_output",
            pieces: output::pieces(&response),
        },
        Step {
            step: "count_usage",
            pieces: usage::pieces(&response),
        },
    ])
}

fn verdict(text: String) -> Step {
    Step {
        step: "validate",
        pieces: vec![Piece::new("verdict", text)],
    }
}
