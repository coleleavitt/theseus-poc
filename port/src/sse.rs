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

/// The events of the stream: events end at a blank line, wherever the chunk
/// boundaries fall. A streaming `TextDecoder` over the chunks yields the same
/// text as decoding their concatenation (dropping one leading byte order
/// mark, replacing invalid UTF-8), and splitting the whole text at each
/// `\n\n` gives the same blocks as draining after every chunk. What is left
/// after the last blank line is an event unless it is all whitespace. Data
/// that is not JSON is an error, as the legacy service throws.
pub fn parse(chunks: &[&[u8]]) -> serde_json::Result<Vec<Event>> {
    let bytes = chunks.concat();
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    let text = String::from_utf8_lossy(bytes);
    let mut events = Vec::new();
    let mut rest: &str = &text;
    while let Some(end) = rest.find("\n\n") {
        events.extend(parse_event(&rest[..end])?);
        rest = &rest[end + 2..];
    }
    if !js::trim(rest).is_empty() {
        events.extend(parse_event(rest)?);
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
