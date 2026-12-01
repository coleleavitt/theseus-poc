//! Usage counting (the `count_usage` step of the legacy service).

use serde::Serialize;
use serde_json::Value;

use crate::Piece;
use crate::wire;

#[derive(Debug, Serialize)]
struct Usage {
    input_tokens: f64,
    output_tokens: f64,
    cache_creation_input_tokens: f64,
    cache_read_input_tokens: f64,
}

#[derive(Debug, Serialize)]
struct Billing {
    billable_input_tokens: f64,
    output_tokens: f64,
}

/// The usage piece and the billing piece.
pub fn pieces(response: &Value) -> Vec<Piece> {
    let field = |name: &str| response.pointer(&format!("/usage/{name}")).and_then(Value::as_f64).unwrap_or(0.0);
    let usage = Usage {
        input_tokens: field("input_tokens"),
        output_tokens: field("output_tokens"),
        cache_creation_input_tokens: field("cache_creation_input_tokens"),
        cache_read_input_tokens: field("cache_read_input_tokens"),
    };
    let billing = Billing {
        billable_input_tokens: usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens,
        output_tokens: usage.output_tokens,
    };
    vec![
        Piece::new("usage", wire::to_string(&usage)),
        Piece::new("billing", wire::to_string(&billing)),
    ]
}
