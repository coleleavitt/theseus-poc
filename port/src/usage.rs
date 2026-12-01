//! Usage counting (the `count_usage` step of the legacy service).

use serde::Serialize;
use serde_json::{Map, Value};

use crate::Piece;
use crate::js::{self, Js};
use crate::wire;

#[derive(Debug, Serialize)]
struct Usage {
    input_tokens: Value,
    output_tokens: Value,
    cache_creation_input_tokens: Value,
    cache_read_input_tokens: Value,
}

#[derive(Debug, Serialize)]
struct Billing {
    billable_input_tokens: Value,
    output_tokens: Value,
}

/// The usage piece and the billing piece for the assembled usage. A field
/// that is missing or null counts as 0; the others are summed with
/// JavaScript's `+`, whatever their type.
pub fn pieces(usage: &Map<String, Value>) -> Vec<Piece> {
    let field = |name: &str| {
        usage
            .get(name)
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(Value::from(0))
    };
    let usage = Usage {
        input_tokens: field("input_tokens"),
        output_tokens: field("output_tokens"),
        cache_creation_input_tokens: field("cache_creation_input_tokens"),
        cache_read_input_tokens: field("cache_read_input_tokens"),
    };
    let sum = [&usage.cache_creation_input_tokens, &usage.cache_read_input_tokens]
        .into_iter()
        .fold(Js::Json(usage.input_tokens.clone()), |sum, tokens| {
            js::add(&sum, &Js::Json(tokens.clone()))
        });
    let billing = Billing {
        billable_input_tokens: sum.to_json().expect("a sum is never undefined"),
        output_tokens: usage.output_tokens.clone(),
    };
    vec![
        Piece::new("usage", wire::to_string(&usage)),
        Piece::new("billing", wire::to_string(&billing)),
    ]
}
