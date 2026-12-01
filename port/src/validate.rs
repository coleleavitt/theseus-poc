//! Request validation (`validate` in the legacy service).

use serde_json::{Map, Value, json};

use crate::js;

const TOOL_CHOICE_TYPES: [&str; 4] = ["auto", "any", "none", "tool"];

/// The error body for `message`.
pub fn error(message: &str) -> String {
    crate::wire::to_string(&json!({
        "type": "error",
        "error": { "type": "invalid_request_error", "message": message },
    }))
}

/// An integral number (`Number.isInteger`).
pub(crate) fn integer(value: Option<&Value>) -> Option<f64> {
    let number = js::number(value?.as_number()?);
    (number.is_finite() && number.fract() == 0.0).then_some(number)
}

fn tool_name_ok(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn text_block(value: &Value) -> bool {
    value.get("type").and_then(Value::as_str) == Some("text") && value.get("text").is_some_and(Value::is_string)
}

/// The suffix of the error message for a malformed content block.
fn block_problem(block: &Value) -> Option<&'static str> {
    let Some(kind) = block.get("type").and_then(Value::as_str) else {
        return Some(": expected a block with a type");
    };
    match kind {
        "text" => (!block.get("text").is_some_and(Value::is_string)).then_some(".text: expected a string"),
        "tool_use" => {
            if !block.get("id").is_some_and(Value::is_string) || !block.get("name").is_some_and(Value::is_string) {
                Some(": tool_use needs an id and a name")
            } else if !block.get("input").is_some_and(Value::is_object) {
                Some(".input: expected an object")
            } else {
                None
            }
        }
        "tool_result" => {
            if !block.get("tool_use_id").is_some_and(Value::is_string) {
                return Some(".tool_use_id: expected a string");
            }
            match block.get("content") {
                None | Some(Value::String(_)) => None,
                Some(Value::Array(items)) if items.iter().all(text_block) => None,
                Some(_) => Some(".content: expected a string or a list of text blocks"),
            }
        }
        _ => None,
    }
}

fn validate_messages(body: &Map<String, Value>) -> Result<(), String> {
    let messages = match body.get("messages") {
        Some(Value::Array(messages)) if !messages.is_empty() => messages,
        _ => return Err("messages: at least one message is required".into()),
    };
    for (i, message) in messages.iter().enumerate() {
        if !message.is_object() {
            return Err(format!("messages.{i}: expected an object"));
        }
        let role = message.get("role").and_then(Value::as_str);
        if role != Some("user") && role != Some("assistant") {
            return Err(format!("messages.{i}.role: expected 'user' or 'assistant'"));
        }
        match message.get("content") {
            Some(Value::String(_)) => {}
            Some(Value::Array(blocks)) => {
                for (j, block) in blocks.iter().enumerate() {
                    if let Some(problem) = block_problem(block) {
                        return Err(format!("messages.{i}.content.{j}{problem}"));
                    }
                }
            }
            _ => return Err(format!("messages.{i}.content: expected a string or a list of blocks")),
        }
    }
    if messages[0].get("role").and_then(Value::as_str) != Some("user") {
        return Err("messages: first message must use the user role".into());
    }
    Ok(())
}

/// `Err(message)` for the first problem, in the legacy service's order.
pub fn validate(body: &Value) -> Result<(), String> {
    let Some(body) = body.as_object() else {
        return Err("body: expected an object".into());
    };
    if !body.get("model").and_then(Value::as_str).is_some_and(|m| !m.is_empty()) {
        return Err("model: field required".into());
    }
    let max_tokens = integer(body.get("max_tokens")).filter(|n| *n >= 1.0);
    let Some(max_tokens) = max_tokens else {
        return Err("max_tokens: expected an integer >= 1".into());
    };
    validate_messages(body)?;
    if let Some(system) = body.get("system") {
        let ok = match system {
            Value::String(_) => true,
            Value::Array(blocks) => blocks.iter().all(text_block),
            _ => false,
        };
        if !ok {
            return Err("system: expected a string or a list of text blocks".into());
        }
    }
    if let Some(tools) = body.get("tools") {
        let Some(tools) = tools.as_array() else {
            return Err("tools: expected a list".into());
        };
        for (i, tool) in tools.iter().enumerate() {
            if !tool.get("name").and_then(Value::as_str).is_some_and(tool_name_ok) {
                return Err(format!("tools.{i}.name: must match ^[a-zA-Z0-9_-]{{1,64}}$"));
            }
            let schema = tool.get("input_schema");
            if !schema.is_some_and(Value::is_object)
                || schema.and_then(|s| s.get("type")).and_then(Value::as_str) != Some("object")
            {
                return Err(format!("tools.{i}.input_schema: expected a JSON schema of type object"));
            }
        }
    }
    if let Some(temperature) = body.get("temperature")
        && !temperature
            .as_number()
            .map(js::number)
            .is_some_and(|t| (0.0..=1.0).contains(&t))
    {
        return Err("temperature: expected a number between 0 and 1".into());
    }
    if let Some(thinking) = body.get("thinking") {
        let kind = thinking.get("type").and_then(Value::as_str);
        if !thinking.is_object() || (kind != Some("enabled") && kind != Some("disabled")) {
            return Err("thinking.type: expected 'enabled' or 'disabled'".into());
        }
        if kind == Some("enabled") {
            let Some(budget) = integer(thinking.get("budget_tokens")).filter(|b| *b >= 1024.0) else {
                return Err("thinking.budget_tokens: expected an integer >= 1024".into());
            };
            if budget >= max_tokens {
                return Err("thinking.budget_tokens: must be less than max_tokens".into());
            }
        }
    }
    if let Some(stops) = body.get("stop_sequences") {
        let ok = stops
            .as_array()
            .is_some_and(|stops| stops.iter().all(|s| s.as_str().is_some_and(|s| !s.is_empty())));
        if !ok {
            return Err("stop_sequences: expected a list of non-empty strings".into());
        }
    }
    if body.get("stream").is_some_and(|stream| !stream.is_boolean()) {
        return Err("stream: expected a boolean".into());
    }
    if body
        .get("service_tier")
        .is_some_and(|tier| tier.as_str() != Some("auto") && tier.as_str() != Some("standard_only"))
    {
        return Err("service_tier: expected 'auto' or 'standard_only'".into());
    }
    if let Some(choice) = body.get("tool_choice") {
        let kind = choice.get("type").and_then(Value::as_str);
        if !choice.is_object() || !kind.is_some_and(|k| TOOL_CHOICE_TYPES.contains(&k)) {
            return Err("tool_choice.type: expected 'auto', 'any', 'none' or 'tool'".into());
        }
        if kind == Some("tool") {
            let wanted = choice.get("name");
            let known = body
                .get("tools")
                .and_then(Value::as_array)
                .is_some_and(|tools| tools.iter().any(|t| t.get("name") == wanted && wanted.is_some()));
            if !known {
                return Err("tool_choice.name: no tool with this name".into());
            }
        }
    }
    Ok(())
}
