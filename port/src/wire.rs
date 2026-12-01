//! JSON text the way the legacy service writes it (`JSON.stringify`).

use std::io;

use serde::Serialize;
use serde_json::ser::{CompactFormatter, Formatter, Serializer};

/// Compact JSON, with integral floats written without a fraction (`1.0`
/// becomes `1`), as JavaScript numbers print.
pub fn to_string<T: Serialize + ?Sized>(value: &T) -> String {
    write_with(value, JsFormatter)
}

/// `to_string`, then every UTF-16 code unit from 0x7F to 0xFFFF written as a
/// lowercase `\uXXXX` escape (astral characters as a surrogate pair), as the
/// legacy `asciiJson` does for tool inputs.
pub fn to_ascii_string<T: Serialize + ?Sized>(value: &T) -> String {
    let json = to_string(value);
    let mut out = String::with_capacity(json.len());
    for c in json.chars() {
        if (c as u32) < 0x7f {
            out.push(c);
        } else {
            let mut units = [0u16; 2];
            for unit in c.encode_utf16(&mut units) {
                out.push_str(&format!("\\u{:04x}", unit));
            }
        }
    }
    out
}

pub(crate) fn write_with<T: Serialize + ?Sized, F: Formatter>(value: &T, formatter: F) -> String {
    let mut out = Vec::new();
    let mut serializer = Serializer::with_formatter(&mut out, formatter);
    value
        .serialize(&mut serializer)
        .expect("serializing a value to memory cannot fail");
    String::from_utf8(out).expect("serde_json writes UTF-8")
}

/// Parses JSON and orders every object's keys the way a JavaScript object
/// enumerates them after `JSON.parse`: array-index keys (canonical integers
/// below 2^32 - 1) first in ascending numeric order, then all other keys in
/// insertion order (a duplicate key keeps its first position, last value wins).
pub fn parse(raw: &[u8]) -> Result<serde_json::Value, serde_json::Error> {
    let mut value = serde_json::from_slice(raw)?;
    js_key_order(&mut value);
    Ok(value)
}

fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u64>().ok().filter(|&n| n < u32::MAX as u64).map(|n| n as u32)
}

pub fn js_key_order(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Array(items) => items.iter_mut().for_each(js_key_order),
        serde_json::Value::Object(map) => {
            let entries = std::mem::take(map);
            let (mut indexed, named): (Vec<_>, Vec<_>) =
                entries.into_iter().partition(|(k, _)| array_index(k).is_some());
            indexed.sort_by_key(|(k, _)| array_index(k));
            for (k, mut v) in indexed.into_iter().chain(named) {
                js_key_order(&mut v);
                map.insert(k, v);
            }
        }
        _ => {}
    }
}

/// The compact formatter, except for integral floats.
pub(crate) struct JsFormatter;

impl Formatter for JsFormatter {
    fn write_f64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        write_js_f64(writer, value)
    }
}

pub(crate) fn write_js_f64<W: ?Sized + io::Write>(writer: &mut W, value: f64) -> io::Result<()> {
    if value.fract() == 0.0 && value.abs() < 1e21 {
        write!(writer, "{value:.0}")
    } else {
        CompactFormatter.write_f64(writer, value)
    }
}
