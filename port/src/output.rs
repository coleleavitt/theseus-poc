//! The customer's response (`post` / `outputBlock` in the legacy service).

use serde::Serialize;
use serde_json::Value;

use crate::Piece;
use crate::wire;

#[derive(Debug, Serialize)]
struct Envelope<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<&'a Value>,
    #[serde(rename = "type")]
    kind: &'static str,
    role: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<&'a Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop_reason: Option<&'a Value>,
    stop_sequence: &'a Value,
}

fn block_piece(block: &Value) -> Piece {
    let kind = block.get("type").and_then(Value::as_str).unwrap_or_default();
    let label = format!("content[{kind}]");
    let text = match kind {
        "text" => format!(r#"{{"type":"text","text":{}}}"#, wire::to_string(&block["text"])),
        "thinking" => format!(
            r#"{{"type":"thinking","thinking":{},"signature":{}}}"#,
            wire::to_string(&block["thinking"]),
            wire::to_string(&block["signature"]),
        ),
        "redacted_thinking" => format!(
            r#"{{"type":"redacted_thinking","data":{}}}"#,
            wire::to_string(&block["data"])
        ),
        "tool_use" => format!(
            r#"{{"type":"tool_use","id":{},"name":{},"input":{}}}"#,
            wire::to_string(&block["id"]),
            wire::to_string(&block["name"]),
            wire::to_ascii_string(&block["input"]),
        ),
        _ => wire::to_string(block),
    };
    Piece::new(label, text)
}

/// The envelope, then one piece per content block.
pub fn pieces(response: &Value) -> Vec<Piece> {
    let envelope = Envelope {
        id: response.get("id"),
        kind: "message",
        role: "assistant",
        model: response.get("model"),
        stop_reason: response.get("stop_reason"),
        stop_sequence: response.get("stop_sequence").unwrap_or(&Value::Null),
    };
    let mut pieces = vec![Piece::new("envelope", wire::to_string(&envelope))];
    if let Some(content) = response.get("content").and_then(Value::as_array) {
        pieces.extend(content.iter().map(block_piece));
    }
    pieces
}
