//! Settings resolution (`resolveSettings` in the legacy service).

use serde::Serialize;
use serde_json::Value;

use crate::config::Config;
use crate::js;
use crate::validate::integer;

#[derive(Debug, Serialize)]
pub struct Settings<'a> {
    pub model: &'a str,
    pub max_tokens: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<Thinking>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_sequences: Option<&'a Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<ToolChoice<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<&'a Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Thinking {
    Enabled { budget_tokens: f64 },
    Disabled,
}

#[derive(Debug, Serialize)]
pub struct ToolChoice<'a> {
    #[serde(rename = "type")]
    pub kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<&'a Value>,
}

/// The settings of a validated request.
pub fn resolve<'a>(body: &'a Value, config: &Config) -> Settings<'a> {
    let model = body["model"].as_str().unwrap_or_default();
    let max_tokens = integer(body.get("max_tokens")).unwrap_or_default();
    // Clients may ask for more output than the model allows; the legacy
    // service lowers it to the model's limit rather than reject the request.
    let max_tokens = match config.model(model).and_then(|m| m.max_output_tokens) {
        // Math.min converts the limit with ToNumber: null is 0, "64000" is
        // 64000, and anything NaN makes the result NaN (written as null).
        Some(limit) => js::min(max_tokens, js::to_number(limit)),
        None => max_tokens,
    };
    let thinking_enabled = body.get("thinking").and_then(|t| t.get("type")).and_then(Value::as_str) == Some("enabled");
    let thinking = body
        .get("thinking")
        .map(|t| match integer(t.get("budget_tokens")).filter(|_| thinking_enabled) {
            Some(budget_tokens) => Thinking::Enabled { budget_tokens },
            None => Thinking::Disabled,
        });
    Settings {
        model,
        max_tokens,
        // The model only accepts temperature 1 with extended thinking; the
        // legacy service overrides any sent temperature rather than reject.
        temperature: body
            .get("temperature")
            .map(|t| if thinking_enabled { Value::from(1) } else { t.clone() }),
        thinking,
        stop_sequences: body.get("stop_sequences"),
        tool_choice: body.get("tool_choice").map(|choice| {
            let kind = choice["type"].as_str().unwrap_or_default();
            ToolChoice {
                kind,
                name: if kind == "tool" { choice.get("name") } else { None },
            }
        }),
        service_tier: body.get("service_tier"),
        stream: body.get("stream").and_then(Value::as_bool),
    }
}
