//! JSON text the way the legacy service writes it (`JSON.stringify`).

use std::io;

use serde::Serialize;
use serde_json::Value;
use serde_json::ser::{CompactFormatter, Formatter, Serializer};

/// Compact JSON as `JSON.stringify` writes it: integral floats without a
/// fraction (`1.0` becomes `1`), and object keys in JavaScript property
/// order (integer-like keys first in ascending numeric order, then the other
/// keys in insertion order).
pub fn to_string<T: Serialize + ?Sized>(value: &T) -> String {
    let value = serde_json::to_value(value).expect("serializing a value to memory cannot fail");
    let mut out = Vec::new();
    write_value(&mut out, &value).expect("writing to memory cannot fail");
    String::from_utf8(out).expect("serde_json writes UTF-8")
}

/// `to_string`, then every character outside printable ASCII (0x20-0x7E)
/// that is not already escaped becomes a lowercase `\uXXXX` escape (astral
/// characters as a UTF-16 surrogate pair), like the legacy `asciiJson`,
/// which replaces code units U+007F..U+FFFF in `JSON.stringify` output.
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

/// A key JavaScript treats as an array index: the canonical decimal form of
/// an integer in 0..2^32-1.
fn array_index(key: &str) -> Option<u32> {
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
