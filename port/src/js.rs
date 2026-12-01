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

/// `Number(value)` (ToNumber) of a JSON value: null is 0, booleans 0 or 1,
/// strings and arrays go through their string form, objects are NaN.
pub fn to_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => number(n),
        Value::String(s) => string_to_number(s),
        Value::Array(_) => string_to_number(&json_to_string(value)),
        Value::Object(_) => f64::NAN,
    }
}

/// ToNumber of a string (StringToNumber): trimmed, empty is 0, a decimal
/// literal, `Infinity` with an optional sign, or an unsigned `0x`/`0o`/`0b`
/// integer; anything else is NaN.
pub fn string_to_number(s: &str) -> f64 {
    let s = trim(s);
    if s.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = s.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return radix_integer(digits, radix);
        }
    }
    let (sign, unsigned) = match s.as_bytes()[0] {
        b'+' => (1.0, &s[1..]),
        b'-' => (-1.0, &s[1..]),
        _ => (1.0, s),
    };
    if unsigned == "Infinity" {
        return sign * f64::INFINITY;
    }
    if !decimal_literal(unsigned) {
        return f64::NAN;
    }
    sign * unsigned.parse::<f64>().unwrap_or(f64::NAN)
}

/// Whether `s` is an unsigned StrDecimalLiteral other than `Infinity`:
/// `digits [. digits?]` or `. digits`, then an optional exponent.
fn decimal_literal(s: &str) -> bool {
    let bytes = s.as_bytes();
    let digits = |from: usize| bytes[from..].iter().take_while(|b| b.is_ascii_digit()).count();
    let int = digits(0);
    let mut i = int;
    let mut frac = 0;
    if bytes.get(i) == Some(&b'.') {
        frac = digits(i + 1);
        i += 1 + frac;
    }
    if int == 0 && frac == 0 {
        return false;
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(bytes.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        let exp = digits(i);
        if exp == 0 {
            return false;
        }
        i += exp;
    }
    i == bytes.len()
}

/// An unsigned integer in `radix`, rounded to the nearest double.
fn radix_integer(digits: &str, radix: u32) -> f64 {
    let mut exact: u128 = 0;
    for (i, c) in digits.chars().enumerate() {
        let d = c.to_digit(radix).expect("checked digit");
        match exact.checked_mul(u128::from(radix)).and_then(|n| n.checked_add(u128::from(d))) {
            Some(n) => exact = n,
            None => {
                // Beyond 128 bits: scale the rest (rounding is approximate there).
                let rest = digits.len() - i;
                return exact as f64 * f64::from(radix).powi(rest as i32);
            }
        }
    }
    exact as f64
}

/// `Math.min(a, b)`: NaN if either is NaN, and -0 below +0.
pub fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == 0.0 && b == 0.0 {
        if a.is_sign_negative() { a } else { b }
    } else {
        a.min(b)
    }
}

/// `Number.prototype.toString()`.
pub fn number_to_string(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}
