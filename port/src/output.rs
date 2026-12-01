//! The customer's response (`post` / `outputBlock` in the legacy service).

use serde::Serialize;
use serde_json::{Map, Value};

use crate::Piece;
use crate::assemble::{Block, Message};
use crate::js::{self, Js};
use crate::sse::Event;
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
    stop_details: &'a Value,
}

/// `JSON.stringify` of an object literal: a property holding `undefined` is
/// left out.
fn object<const N: usize>(props: [(&str, Js); N]) -> String {
    let map: Map<String, Value> = props
        .into_iter()
        .filter_map(|(key, value)| Some((key.to_owned(), value.to_json()?)))
        .collect();
    wire::to_string(&map)
}

/// `JSON.stringify(value)` spliced into a template literal: `undefined`
/// when the value is.
fn spliced(value: &Js) -> String {
    value
        .to_json()
        .map_or_else(|| "undefined".to_owned(), |value| wire::to_string(&value))
}

fn block_piece(block: &Block) -> Piece {
    let kind = block.get("type");
    let text = |s: &str| Js::Json(Value::from(s));
    match &kind {
        Js::Json(Value::String(s)) if s == "text" => Piece::new(
            "content[text]",
            object([("type", text("text")), ("text", block.get("text"))]),
        ),
        Js::Json(Value::String(s)) if s == "thinking" => Piece::new(
            "content[thinking]",
            object([
                ("type", text("thinking")),
                ("thinking", block.get("thinking")),
                ("signature", block.get("signature")),
            ]),
        ),
        Js::Json(Value::String(s)) if s == "redacted_thinking" => Piece::new(
            "content[redacted_thinking]",
            object([("type", text("redacted_thinking")), ("data", block.get("data"))]),
        ),
        Js::Json(Value::String(s)) if s == "tool_use" => Piece::new(
            "content[tool_use]",
            format!(
                r#"{{"type":"tool_use","id":{},"name":{},"input":{}}}"#,
                spliced(&block.get("id")),
                spliced(&block.get("name")),
                wire::to_ascii_string(&block.get("input").to_json()),
            ),
        ),
        _ => Piece::new(
            format!("content[{}]", js::to_string(&kind)),
            wire::to_string(&block.to_json()),
        ),
    }
}

/// The envelope, then one piece per content block; a hole in the content
/// array is a piece the legacy service leaves `undefined`.
pub fn message(message: &Message) -> Vec<Option<Piece>> {
    let envelope = Envelope {
        id: message.id.as_ref(),
        kind: "message",
        role: "assistant",
        model: message.model.as_ref(),
        stop_reason: message.stop_reason.as_ref(),
        stop_sequence: message.stop_sequence.as_ref().unwrap_or(&Value::Null),
        stop_details: message.stop_details.as_ref().unwrap_or(&Value::Null),
    };
    let mut pieces = vec![Some(Piece::new("envelope", wire::to_string(&envelope)))];
    pieces.extend(message.content.iter().map(|block| block.as_ref().map(block_piece)));
    pieces
}

/// For streaming customers: every event but pings, re-serialized.
pub fn events(events: &[Event]) -> Vec<Piece> {
    events
        .iter()
        .filter(|event| event.kind != "ping")
        .map(|event| {
            Piece::new(
                format!("event[{}]", event.kind),
                format!("event: {}\ndata: {}\n\n", event.kind, wire::to_string(&event.data)),
            )
        })
        .collect()
}

/// For other customers when the stream reported an error: its data.
pub fn error(data: &Value) -> Piece {
    Piece::new("error", wire::to_string(data))
}
