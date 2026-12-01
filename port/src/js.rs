//! JavaScript semantics the legacy service relies on beyond JSON: its
//! whitespace, its `+` operator and its conversion of values to strings.

use std::ops::RangeInclusive;

use serde_json::Value;

/// What `\s` matches in a JavaScript regular expression and what
/// `String.prototype.trim` removes (WhiteSpace and LineTerminator). Unlike
/// Unicode's White_Space it holds U+FEFF and not U+0085.
pub const SPACE: [RangeInclusive<char>; 10] = [
    '\t'..='\r',
    ' '..=' ',
    '\u{A0}'..='\u{A0}',
    '\u{1680}'..='\u{1680}',
    '\u{2000}'..='\u{200A}',
    '\u{2028}'..='\u{2029}',
    '\u{202F}'..='\u{202F}',
    '\u{205F}'..='\u{205F}',
    '\u{3000}'..='\u{3000}',
    '\u{FEFF}'..='\u{FEFF}',
];

/// Whether `c` is in [`SPACE`].
pub fn is_space(c: char) -> bool {
    SPACE.iter().any(|range| range.contains(&c))
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// A value as JavaScript holds it: JSON, `undefined`, or a number JSON
/// cannot hold (NaN or an infinity).
#[derive(Debug, Clone, PartialEq)]
pub enum Js {
    Undefined,
    Json(Value),
    NonFinite(f64),
}

impl Js {
    /// A property read: `undefined` when the property is missing.
    pub fn read(value: Option<&Value>) -> Self {
        value.map_or(Self::Undefined, |value| Self::Json(value.clone()))
    }

    /// A number.
    pub fn number(n: f64) -> Self {
        if n.is_finite() {
            Self::Json(Value::from(n))
        } else {
            Self::NonFinite(n)
        }
    }

    /// What `JSON.stringify` writes for the value: nothing for `undefined`
    /// (a property holding it is left out), null for NaN and the infinities.
    pub fn to_json(&self) -> Option<Value> {
        match self {
            Self::Undefined => None,
            Self::Json(value) => Some(value.clone()),
            Self::NonFinite(_) => Some(Value::Null),
        }
    }
}

/// `a + b`: numeric addition, unless either side becomes a string
/// (strings, objects and arrays do), then concatenation.
pub fn add(a: &Js, b: &Js) -> Js {
    match (numeric(a), numeric(b)) {
        (Some(a), Some(b)) => Js::number(a + b),
        _ => Js::Json(Value::String(to_string(a) + &to_string(b))),
    }
}

/// The number `+` adds for a value whose primitive is not a string.
fn numeric(value: &Js) -> Option<f64> {
    match value {
        Js::Undefined => Some(f64::NAN),
        Js::NonFinite(n) => Some(*n),
        Js::Json(Value::Null) => Some(0.0),
        Js::Json(Value::Bool(b)) => Some(f64::from(u8::from(*b))),
        Js::Json(Value::Number(n)) => Some(number(n)),
        Js::Json(Value::String(_) | Value::Array(_) | Value::Object(_)) => None,
    }
}

/// `String(value)`, as template literals and property keys convert values.
pub fn to_string(value: &Js) -> String {
    match value {
        Js::Undefined => "undefined".to_owned(),
        Js::NonFinite(n) => number_to_string(*n),
        Js::Json(value) => json_to_string(value),
    }
}

fn json_to_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_to_string(number(n)),
        Value::String(s) => s.clone(),
        // Array.prototype.join: null elements become empty strings.
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    json_to_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

/// A JSON number as the double JavaScript holds: the nearest double to its
/// text, or an infinity beyond the largest.
pub fn number(n: &serde_json::Number) -> f64 {
    n.as_str().parse().expect("a JSON number is a float literal")
}

/// `Number.prototype.toString()`.
pub fn number_to_string(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}
