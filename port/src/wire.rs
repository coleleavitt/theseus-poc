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
    // JSON.parse accepts lone surrogate escapes (`"\ud800"`), which serde_json
    // rejects; every string is rewritten into the port's encoding first (see
    // [`surrogates`]), so the parsed strings come out encoded.
    let text = encode_strings(text);
    let mut de = serde_json::Deserializer::from_slice(&text);
    de.disable_recursion_limit();
    let value = Value::deserialize(&mut de)?;
    de.end()?;
    // Objects keep the key order of the text, as JSON.parse does; a repeated
    // key keeps its first position and takes the last value.
    Ok(value)
}

/// The four hex digits at `at`, as a code unit.
fn hex4(text: &[u8], at: usize) -> Option<u16> {
    let digits = text.get(at..at + 4)?;
    if !digits.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u16::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()
}

/// The `\uXXXX` escape at `at` (pointing at the backslash), as a code unit.
fn unit_escape(text: &[u8], at: usize) -> Option<u16> {
    if text.get(at) == Some(&b'\\') && text.get(at + 1) == Some(&b'u') {
        hex4(text, at + 2)
    } else {
        None
    }
}

/// JSON text with, inside every string literal, each lone surrogate escape
/// and each [`surrogates::MARK`] (raw or as an escaped pair) written as raw
/// text in the port's encoding. Everything else is copied unchanged, so text
/// that is not valid JSON or UTF-8 still fails to parse.
fn encode_strings(text: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    let mark = surrogates::MARK.to_string();
    if !text.windows(2).any(|w| w == b"\\u") && !text.windows(4).any(|w| w == mark.as_bytes()) {
        return std::borrow::Cow::Borrowed(text);
    }
    let mut out = Vec::with_capacity(text.len() + 8);
    let mut in_string = false;
    let mut i = 0;
    while i < text.len() {
        let b = text[i];
        if !in_string {
            if b == b'"' {
                in_string = true;
            }
            out.push(b);
            i += 1;
            continue;
        }
        match b {
            b'"' => {
                in_string = false;
                out.push(b);
                i += 1;
            }
            b'\\' => match unit_escape(text, i) {
                Some(unit) if (0xD800..0xDC00).contains(&unit) => {
                    match unit_escape(text, i + 6).filter(|low| (0xDC00..0xE000).contains(low)) {
                        Some(low) => {
                            let c = 0x10000 + ((u32::from(unit) - 0xD800) << 10) + (u32::from(low) - 0xDC00);
                            if c == u32::from(surrogates::MARK) {
                                out.extend_from_slice(mark.repeat(2).as_bytes());
                            } else {
                                out.extend_from_slice(&text[i..i + 12]);
                            }
                            i += 12;
                        }
                        None => {
                            out.extend_from_slice(surrogates::unit_string(unit).as_bytes());
                            i += 6;
                        }
                    }
                }
                Some(unit) if (0xDC00..0xE000).contains(&unit) => {
                    out.extend_from_slice(surrogates::unit_string(unit).as_bytes());
                    i += 6;
                }
                Some(_) => {
                    out.extend_from_slice(&text[i..i + 6]);
                    i += 6;
                }
                None => {
                    // Any other escape: copy the backslash and the byte after it.
                    let end = (i + 2).min(text.len());
                    out.extend_from_slice(&text[i..end]);
                    i = end;
                }
            },
            _ if text[i..].starts_with(mark.as_bytes()) => {
                out.extend_from_slice(mark.repeat(2).as_bytes());
                i += mark.len();
            }
            _ => {
                out.push(b);
                i += 1;
            }
        }
    }
    std::borrow::Cow::Owned(out)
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
