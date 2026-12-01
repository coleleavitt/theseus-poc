//! The model's reply as it came off the network (`parseStream` and
//! `parseEvent` in the legacy service).

use serde_json::Value;

use crate::{js, surrogates, wire};

/// One server-sent event.
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    pub kind: String,
    pub data: Value,
}

/// The events of the stream: the model sends one event per network chunk.
/// A chunk that does not parse as an event is skipped.
pub fn parse(chunks: &[&[u8]]) -> serde_json::Result<Vec<Event>> {
    let mut events = Vec::new();
    for chunk in chunks {
        let text = String::from_utf8_lossy(chunk);
        let block = text.strip_prefix('\u{FEFF}').unwrap_or(&text).trim_end_matches('\n');
        if let Ok(event) = parse_event(block) {
            events.extend(event);
        }
    }
    Ok(events)
}

/// One event: its `event:` line (trimmed; `message` when there is none) and
/// its `data:` lines (one optional space after the colon dropped, joined with
/// newlines). A block without data is no event.
fn parse_event(block: &str) -> serde_json::Result<Option<Event>> {
    let mut kind = "message";
    let mut data = Vec::new();
    for line in block.split('\n') {
        if let Some(value) = line.strip_prefix("event:") {
            kind = js::trim(value);
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push(value.strip_prefix(' ').unwrap_or(value));
        }
    }
    if data.is_empty() {
        return Ok(None);
    }
    Ok(Some(Event {
        kind: surrogates::encode(kind).into_owned(),
        data: wire::parse(data.join("\n").as_bytes())?,
    }))
}
