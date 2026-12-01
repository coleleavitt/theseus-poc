//! The gateway pipeline, ported from `legacy/pipeline.ts`.
//!
//! Every step returns labelled pieces of text; the shadow compares them
//! byte for byte with the legacy service's pieces.

pub mod assemble;
pub mod config;
pub mod js;
pub mod output;
pub mod prompt;
pub mod screen;
pub mod settings;
pub mod sse;
pub mod surrogates;
pub mod tokenize;
pub mod upstream;
pub mod usage;
pub mod validate;
pub mod wire;

use serde::Serialize;

pub use config::Config;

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

/// A step's output. A `None` piece is one the legacy service leaves
/// `undefined` (a hole in the reply's content array); it is written as null.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Step {
    pub step: &'static str,
    pub pieces: Vec<Option<Piece>>,
}

impl Step {
    fn new(step: &'static str, pieces: impl IntoIterator<Item = Piece>) -> Self {
        Self {
            step,
            pieces: pieces.into_iter().map(Some).collect(),
        }
    }

    /// The first piece labelled `label`.
    pub fn piece(&self, label: &str) -> Option<&Piece> {
        self.pieces.iter().flatten().find(|piece| piece.label == label)
    }
}

/// The steps before the model call. The last step, `upstream`, is the body
/// sent to the model; a request that stops earlier was rejected.
pub fn pre(raw: &[u8], config: &Config) -> Vec<Step> {
    // The legacy service's TextDecoder drops a leading byte order mark.
    let raw = raw.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(raw);
    let body = match wire::parse(raw) {
        Ok(body) => body,
        Err(_) => return vec![verdict("validate", Some("body: invalid JSON".to_owned()))],
    };
    if let Err(problem) = validate::validate(&body) {
        return vec![verdict("validate", Some(problem))];
    }
    let settings = settings::resolve(&body, config);
    let prompt = prompt::build(&body);
    let system = wire::to_string(&prompt.system);
    let tools = wire::to_string(&prompt.tools);
    let messages = wire::to_string(&prompt.messages);
    let estimate = tokenize::Estimate::new(&system, &tools, &messages);
    let mut steps = vec![
        verdict("validate", None),
        Step::new("resolve_settings", [Piece::new("settings", wire::to_string(&settings))]),
        Step::new(
            "build_prompt",
            [
                Piece::new("system", system),
                Piece::new("tools", tools),
                Piece::new("messages", messages),
            ],
        ),
    ];

    let too_long = estimate.problem(config.model(settings.model).and_then(|m| m.context_window));
    let stop = too_long.is_some();
    steps.push(Step::new(
        "tokenize",
        [
            Piece::new("estimate", wire::to_string(&estimate)),
            verdict_piece(too_long),
        ],
    ));
    if stop {
        return steps;
    }

    let screened = screen::screen(&body);
    let blocked = screened.problem();
    let stop = blocked.is_some();
    steps.push(Step::new(
        "screen",
        [Piece::new("result", wire::to_string(&screened)), verdict_piece(blocked)],
    ));
    if stop {
        return steps;
    }

    let upstream = upstream::body(&settings, &prompt);
    steps.push(Step::new("upstream", [Piece::new("body", wire::to_string(&upstream))]));
    steps
}

/// The steps on the model's reply: `chunks` is the SSE stream in the chunks
/// it arrived in, `stream` whether the customer asked for a stream. An error
/// is a `data:` line or a tool input that is not JSON, where the legacy
/// service throws.
pub fn post(chunks: &[&[u8]], stream: bool) -> serde_json::Result<Vec<Step>> {
    let events = sse::parse(chunks)?;
    let message = assemble::assemble(&events)?;
    let output = if stream {
        output::events(&events).into_iter().map(Some).collect()
    } else if let Some(failure) = events.iter().find(|event| event.kind == "error") {
        vec![Some(output::error(&failure.data))]
    } else {
        output::message(&message)
    };
    Ok(vec![
        Step {
            step: "process_output",
            pieces: output,
        },
        Step::new("count_usage", usage::pieces(&message.usage)),
    ])
}

fn verdict_piece(problem: Option<String>) -> Piece {
    Piece::new(
        "verdict",
        problem.map_or_else(|| "ok".to_owned(), |problem| validate::error(&problem)),
    )
}

fn verdict(step: &'static str, problem: Option<String>) -> Step {
    Step::new(step, [verdict_piece(problem)])
}
