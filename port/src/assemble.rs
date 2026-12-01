//! The message the events describe (`assemble` in the legacy service), for
//! customers who did not stream and for usage counting. JavaScript object
//! semantics decide the result: a block is a spread copy of its start event's
//! block, and assigning a property keeps its position or appends it.

use indexmap::IndexMap;
use serde_json::{Map, Value};

use crate::js::{self, Js};
use crate::sse::Event;
use crate::{surrogates, wire};

/// The assembled message: the fields the gateway reads from it.
#[derive(Debug, Default)]
pub struct Message {
    pub id: Option<Value>,
    pub model: Option<Value>,
    pub stop_reason: Option<Value>,
    pub stop_sequence: Option<Value>,
    /// `stop_details` as the model's message_start sent it, kept raw.
    pub stop_details: Option<Value>,
    /// The usage object's properties; a usage that is not an object has none
    /// the gateway reads.
    pub usage: Map<String, Value>,
    /// The content array; `None` is a hole, an index no block started at.
    pub content: Vec<Option<Block>>,
}

/// A content block: its properties in insertion order, and the
/// `input_json_delta` text received since it started, as JSON text.
#[derive(Debug, Clone)]
pub struct Block {
    props: IndexMap<String, Js>,
    partial_json: String,
}

impl Block {
    /// `{ ...value }`.
    fn spread(value: Option<&Value>) -> Self {
        let props = match value {
            Some(Value::Object(map)) => map.iter().map(|(k, v)| (k.clone(), Js::Json(v.clone()))).collect(),
            Some(Value::Array(items)) => items
                .iter()
                .enumerate()
                .map(|(i, v)| (i.to_string(), Js::Json(v.clone())))
                .collect(),
            // One property per UTF-16 code unit.
            Some(Value::String(s)) => surrogates::units(s)
                .enumerate()
                .map(|(i, unit)| (i.to_string(), Js::Json(Value::String(surrogates::unit_string(unit)))))
                .collect(),
            _ => IndexMap::new(),
        };
        Self {
            props,
            partial_json: String::new(),
        }
    }

    /// `block[key]`.
    pub fn get(&self, key: &str) -> Js {
        self.props.get(key).cloned().unwrap_or(Js::Undefined)
    }

    /// `block[key] = value`.
    fn set(&mut self, key: &str, value: Js) {
        self.props.insert(key.to_owned(), value);
    }

    /// `block[key] += value`.
    fn append(&mut self, key: &str, value: Option<&Value>) {
        let sum = js::add(&self.get(key), &Js::read(value));
        self.set(key, sum);
    }

    /// The block as `JSON.stringify` sees it.
    pub fn to_json(&self) -> Value {
        Value::Object(
            self.props
                .iter()
                .filter_map(|(k, v)| Some((k.clone(), v.to_json()?)))
                .collect(),
        )
    }
}

/// The properties of an object value; other values have none.
fn properties(value: Option<&Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    }
}

/// The content index an event names (`data.index` as a property key), if it
/// is an array index; any other key names a property no output reads.
fn content_index(data: &Value) -> Option<usize> {
    wire::array_index(&js::to_string(&Js::read(data.get("index")))).map(|i| i as usize)
}

/// Assembles the message. An event the legacy service throws on (a delta for
/// a block that never started, say) is skipped; only a tool input that is not
/// JSON is an error.
pub fn assemble(events: &[Event]) -> serde_json::Result<Message> {
    let mut message = Message::default();
    for Event { kind, data } in events {
        match kind.as_str() {
            "message_start" => {
                let start = data.get("message").filter(|m| m.is_object());
                let field = |key: &str| start.and_then(|m| m.get(key)).cloned();
                message = Message {
                    id: field("id"),
                    model: field("model"),
                    stop_reason: field("stop_reason"),
                    stop_sequence: field("stop_sequence"),
                    stop_details: field("stop_details"),
                    usage: properties(start.and_then(|m| m.get("usage"))),
                    content: Vec::new(),
                };
            }
            "content_block_start" => {
                if let Some(index) = content_index(data) {
                    if message.content.len() <= index {
                        message.content.resize(index + 1, None);
                    }
                    message.content[index] = Some(Block::spread(data.get("content_block")));
                }
            }
            "content_block_delta" => {
                let block = content_index(data).and_then(|i| message.content.get_mut(i)?.as_mut());
                let (Some(block), Some(delta)) = (block, data.get("delta")) else {
                    continue;
                };
                match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => block.append("text", delta.get("text")),
                    Some("thinking_delta") => block.append("thinking", delta.get("thinking")),
                    Some("signature_delta") => block.set("signature", Js::read(delta.get("signature"))),
                    Some("input_json_delta") => {
                        let fragment = js::to_string(&Js::read(delta.get("partial_json")));
                        block.partial_json += &surrogates::decode(&fragment);
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                let block = content_index(data).and_then(|i| message.content.get_mut(i)?.as_mut());
                if let Some(block) = block.filter(|block| !block.partial_json.is_empty()) {
                    let input = wire::parse(block.partial_json.as_bytes())?;
                    block.set("input", Js::Json(input));
                }
            }
            "message_delta" => {
                let delta = data.get("delta");
                message.stop_reason = delta.and_then(|d| d.get("stop_reason")).cloned();
                message.stop_sequence = Some(
                    delta
                        .and_then(|d| d.get("stop_sequence"))
                        .cloned()
                        .unwrap_or(Value::Null),
                );
                message.usage.extend(properties(data.get("usage")));
            }
            _ => {}
        }
    }
    Ok(message)
}
