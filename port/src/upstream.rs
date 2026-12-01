//! The body the gateway sends to the model (the `upstream` step of the
//! legacy service).

use serde::Serialize;
use serde_json::Value;

use crate::prompt::{Message, Prompt, TextBlock, ToolDef};
use crate::settings::{Settings, Thinking, ToolChoice};

/// The upstream body. The gateway always streams from the model, whatever
/// the customer asked for.
#[derive(Debug, Serialize)]
pub struct Upstream<'a> {
    model: &'a str,
    max_tokens: f64,
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    system: &'a [TextBlock<'a>],
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    tools: &'a [ToolDef<'a>],
    messages: &'a [Message<'a>],
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<&'a Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking: Option<&'a Thinking>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop_sequences: Option<&'a Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_choice: Option<&'a ToolChoice<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    service_tier: Option<&'a Value>,
    stream: bool,
}

/// The upstream body of a request with these settings and this prompt.
pub fn body<'a>(settings: &'a Settings<'a>, prompt: &'a Prompt<'a>) -> Upstream<'a> {
    Upstream {
        model: settings.model,
        max_tokens: settings.max_tokens,
        system: &prompt.system,
        tools: &prompt.tools,
        messages: &prompt.messages,
        temperature: settings.temperature.as_ref(),
        thinking: settings.thinking.as_ref(),
        stop_sequences: settings.stop_sequences,
        tool_choice: settings.tool_choice.as_ref(),
        service_tier: settings.service_tier,
        stream: true,
    }
}
