//! JSON text the way the legacy service reads it (`JSON.parse`) and writes
//! it (`JSON.stringify`).

use std::io;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::ser::{Formatter, Serializer};

use crate::{js, surrogates};

/// `JSON.parse` of UTF-8 text: no limit on nesting depth, numbers as
/// doubles (an integer beyond 2^53 rounds, `1e400` is Infinity).
pub fn parse(text: &[u8]) -> serde_json::Result<Value> {
    let mut de = serde_json::Deserializer::from_slice(text);
    de.disable_recursion_limit();
    let value = Value::deserialize(&mut de)?;
    de.end()?;
    Ok(canonical(value))
}

/// Objects with their keys sorted, so that equal JSON always prints the same.
fn canonical(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(String, Value)> = map.into_iter().map(|(k, v)| (k, canonical(v))).collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            Value::Object(entries.into_iter().collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(canonical).collect()),
        other => other,
    }
}

/// Compact JSON as `JSON.stringify` writes it (encoded, see
/// [`surrogates`]): numbers as JavaScript writes doubles (`1.0` becomes `1`,
/// `-0` becomes `0`, `1e21` becomes `1e+21`, Infinity becomes null), lone
/// surrogates as `\udxxx` escapes, and object keys in JavaScript property
/// order (integer-like keys first in ascending numeric order, then the other
/// keys in insertion order).
pub fn to_string<T: Serialize + ?Sized>(value: &T) -> String {
    let value = serde_json::to_value(value).expect("serializing a value to memory cannot fail");
    let mut out = Vec::new();
    write_value(&mut out, &value).expect("writing to memory cannot fail");
    String::from_utf8(out).expect("serde_json writes UTF-8")
}

/// `to_string`, then every UTF-16 code unit from U+007F up as a lowercase
/// `\uXXXX` escape, like the legacy `asciiJson`.
pub fn to_ascii_string<T: Serialize + ?Sized>(value: &T) -> String {
    let json = to_string(value);
    let mut out = String::with_capacity(json.len());
    for unit in surrogates::units(&json) {
        if unit < 0x7f {
            out.push(char::from(unit as u8));
        } else {
            out.push_str(&format!("\\u{unit:04x}"));
        }
    }
    out
}

/// A key JavaScript treats as an array index: the canonical decimal form of
/// an integer in 0..2^32-1.
pub(crate) fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|&n| n != u32::MAX)
}

fn write_value(out: &mut Vec<u8>, value: &Value) -> io::Result<()> {
    match value {
        Value::Array(items) => {
            out.push(b'[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_value(out, item)?;
            }
            out.push(b']');
        }
        Value::Object(map) => {
            let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
            let mut named: Vec<(&String, &Value)> = Vec::new();
            for (k, v) in map {
                match array_index(k) {
                    Some(n) => indexed.push((n, k, v)),
                    None => named.push((k, v)),
                }
            }
            indexed.sort_by_key(|&(n, _, _)| n);
            out.push(b'{');
            let entries = indexed.into_iter().map(|(_, k, v)| (k, v)).chain(named);
            for (i, (k, v)) in entries.enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                let mut ser = Serializer::with_formatter(&mut *out, JsFormatter);
                k.serialize(&mut ser).map_err(io::Error::other)?;
                out.push(b':');
                write_value(out, v)?;
            }
            out.push(b'}');
        }
        scalar => {
            let mut ser = Serializer::with_formatter(&mut *out, JsFormatter);
            scalar.serialize(&mut ser).map_err(io::Error::other)?;
        }
    }
    Ok(())
}

/// The compact formatter, except for numbers and lone surrogates.
struct JsFormatter;

impl Formatter for JsFormatter {
    fn write_number_str<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: &str) -> io::Result<()> {
        let n: f64 = value.parse().map_err(io::Error::other)?;
        let text = if n.is_finite() {
            js::number_to_string(n)
        } else {
            "null".to_owned()
        };
        writer.write_all(text.as_bytes())
    }

    fn write_string_fragment<W: ?Sized + io::Write>(&mut self, writer: &mut W, fragment: &str) -> io::Result<()> {
        writer.write_all(surrogates::escape_lone(fragment).as_bytes())
    }
}
