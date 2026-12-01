//! Safety screening of the customer's own text (`screen` in the legacy
//! service).

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::{js, surrogates};

/// The screens: a category and the legacy pattern, which has no `u` flag, so
/// `\b` and `\d` are ASCII-only while `\s` is JavaScript's [`js::SPACE`].
static SCREENS: LazyLock<[(&str, Regex); 2]> = LazyLock::new(|| {
    let s: String = js::SPACE
        .iter()
        .map(|range| {
            format!(
                "\\x{{{:x}}}-\\x{{{:x}}}",
                u32::from(*range.start()),
                u32::from(*range.end())
            )
        })
        .collect();
    let pattern = |p: String| Regex::new(&p).expect("the screen patterns are valid");
    [
        (
            "credential",
            pattern(format!(
                r"(?-u:\b)(?:api[_-]?key|secret|password)[{s}]*[:=][{s}]*[^{s}]{{8,}}"
            )),
        ),
        (
            "card_number",
            pattern(r"(?-u:\b)[0-9]{4}(?:[ -]?[0-9]{4}){3}(?-u:\b)".to_owned()),
        ),
    ]
});

/// The screening result.
#[derive(Debug, Serialize)]
pub struct Screened {
    pub flagged: bool,
    pub categories: Vec<&'static str>,
}

impl Screened {
    /// The error message when a screen flagged the request.
    pub fn problem(&self) -> Option<String> {
        self.flagged
            .then(|| format!("request blocked by safety screening: {}", self.categories.join(", ")))
    }
}

/// Screens the text of the user turns of a validated request, folded with
/// NFKC and then lowercased. Rust's case mapping is on a newer Unicode than
/// the legacy runtime's 17.0, but the characters it maps differently are
/// non-ASCII letters that map to non-ASCII letters of the same UTF-16 length,
/// which the patterns cannot tell apart.
pub fn screen(body: &Value) -> Screened {
    let text = code_units(&user_text(body).nfkc().collect::<String>().to_lowercase());
    let categories: Vec<_> = SCREENS
        .iter()
        .filter(|(_, pattern)| pattern.is_match(&text))
        .map(|(category, _)| *category)
        .collect();
    Screened {
        flagged: !categories.is_empty(),
        categories,
    }
}

/// The user turns' text: string contents and text blocks, one per line.
fn user_text(body: &Value) -> String {
    let mut parts = Vec::new();
    for message in body["messages"].as_array().into_iter().flatten() {
        if message["role"] != "user" {
            continue;
        }
        match &message["content"] {
            Value::Array(blocks) => parts.extend(
                blocks
                    .iter()
                    .filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str()),
            ),
            content => parts.extend(content.as_str()),
        }
    }
    parts.join("\n")
}

/// The text as patterns without the `u` flag see it: UTF-16 code units. A
/// surrogate (half of a pair, or a lone one) is no space, word character or
/// digit; U+FFFD stands in for each.
fn code_units(text: &str) -> String {
    surrogates::units(text)
        .map(|unit| char::from_u32(u32::from(unit)).unwrap_or('\u{FFFD}'))
        .collect()
}
