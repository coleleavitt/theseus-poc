//! The context-window check (the `tokenize` step of the legacy service).

use serde::Serialize;
use unicode_properties::{GeneralCategoryGroup, UnicodeGeneralCategory};

use crate::{js, surrogates};

/// The token estimate of each prompt piece.
#[derive(Debug, Serialize)]
pub struct Estimate {
    pub system: u64,
    pub tools: u64,
    pub messages: u64,
    pub total: u64,
}

impl Estimate {
    /// The estimate of the prompt pieces, given as their JSON text.
    pub fn new(system: &str, tools: &str, messages: &str) -> Self {
        let (system, tools, messages) = (tokens(system), tokens(tools), tokens(messages));
        Self {
            system,
            tools,
            messages,
            total: system + tools + messages,
        }
    }

    /// The error message when the prompt does not fit in `window` tokens.
    /// `window` is the config's value as written: `total > window` converts
    /// it with ToNumber, and the message writes it with `String(window)`.
    pub fn problem(&self, window: Option<&serde_json::Value>) -> Option<String> {
        let window = window.filter(|&window| self.total as f64 > js::to_number(window))?;
        Some(format!(
            "prompt is too long: {} tokens > {} maximum",
            self.total,
            js::to_string(&js::Js::Json(window.clone()))
        ))
    }
}

/// What the legacy pattern `/\p{L}+|\p{N}+|[^\s\p{L}\p{N}]+/gu` makes of a
/// character: the kind of run it belongs to, or `None` for a space.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Run {
    Letters,
    Numbers,
    Other,
}

fn run_of(c: char) -> Option<Run> {
    // ASCII, most of any prompt, without the Unicode table lookup.
    if c.is_ascii() {
        return match c {
            'a'..='z' | 'A'..='Z' => Some(Run::Letters),
            '0'..='9' => Some(Run::Numbers),
            '\t'..='\r' | ' ' => None,
            _ => Some(Run::Other),
        };
    }
    match c.general_category_group() {
        GeneralCategoryGroup::Letter => Some(Run::Letters),
        GeneralCategoryGroup::Number => Some(Run::Numbers),
        _ if js::is_space(c) => None,
        _ => Some(Run::Other),
    }
}

/// Runs of letters, of numbers and of other non-space characters; one token
/// per started four UTF-16 code units of each run.
fn tokens(text: &str) -> u64 {
    let mut total = 0;
    let mut current: Option<(Run, usize)> = None;
    for c in surrogates::decode(text).chars() {
        let run = run_of(c);
        // JavaScript string lengths count UTF-16 code units, so a character
        // outside the Basic Multilingual Plane counts twice.
        let width = c.len_utf16();
        match &mut current {
            Some((kind, units)) if Some(*kind) == run => *units += width,
            _ => {
                total += current.map_or(0, |(_, units)| units.div_ceil(4) as u64);
                current = run.map(|kind| (kind, width));
            }
        }
    }
    total + current.map_or(0, |(_, units)| units.div_ceil(4) as u64)
}
