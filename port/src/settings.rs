//! Settings resolution (`resolveSettings` in the legacy service).

use serde::Serialize;
use serde_json::Value;

use crate::validate::integer;

#[derive(Debug, Serialize)]
pub struct Settings<'a> {
    pub model: &'a str,
    pub max_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<Thinking>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_sequences: Option<&'a Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<ToolChoice<'a>>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Thinking {
    Enabled { budget_tokens: u64 },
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
pub fn resolve(body: &Value) -> Settings<'_> {
    let thinking_enabled = body.get("thinking").and_then(|t| t.get("type")).and_then(Value::as_str) == Some("enabled");
    let thinking = body.get("thinking").map(|t| {
        match integer(t.get("budget_tokens")).filter(|_| t.get("type").and_then(Value::as_str) == Some("enabled")) {
            Some(budget) => Thinking::Enabled {
                budget_tokens: budget as u64,
            },
            None => Thinking::Disabled,
        }
    });
    Settings {
        model: body["model"].as_str().unwrap_or_default(),
        max_tokens: integer(body.get("max_tokens")).unwrap_or_default() as u64,
        // Legacy overrides any client temperature with 1 when thinking is enabled.
        temperature: body.get("temperature").map(|t| {
            if thinking_enabled {
                Value::from(1)
            } else {
                t.clone()
            }
        }),
        thinking,
        stop_sequences: body.get("stop_sequences"),
        tool_choice: body.get("tool_choice").map(|choice| {
            let kind = choice["type"].as_str().unwrap_or_default();
            ToolChoice {
                kind,
                name: if kind == "tool" { choice.get("name") } else { None },
            }
        }),
    }
}
