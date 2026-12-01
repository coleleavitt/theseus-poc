use std::error::Error;
use std::io::{self, Read};

use serde_json::{Value, json};

fn ascii_json(value: &Value) -> String {
    let mut out = String::new();
    for c in value.to_string().chars() {
        if c < '\u{7f}' {
            out.push(c);
        } else {
            let mut buf = [0u16; 2];
            for unit in c.encode_utf16(&mut buf) {
                out.push_str(&format!("\\u{:04x}", unit));
            }
        }
    }
    out
}

fn prepare(raw_request: &str) -> Value {
    let Ok(request) = serde_json::from_str::<Value>(raw_request) else {
        return json!({"parse": ["invalid JSON"]});
    };
    let (Some(object), Some(text), Some(schema)) = (
        request.as_object(),
        request["text"].as_str(),
        request["schema"].as_object(),
    ) else {
        return json!({"parse": ["invalid request"]});
    };
    if object.len() != 2 || !schema.values().all(Value::is_string) {
        return json!({"parse": ["invalid request"]});
    }

    let parsed = json!([text, schema]).to_string();
    if text.is_empty() {
        return json!({"parse": [parsed], "validate": ["empty text"]});
    }
    json!({
        "parse": [parsed],
        "validate": ["ok"],
        "build_prompt": [ascii_json(&json!(text)), ascii_json(&json!(schema))]
    })
}

fn process_output(model_response: Value) -> Result<Value, &'static str> {
    let answer = model_response["answer"]
        .as_str()
        .ok_or("expected a string answer")?;
    let tokens = model_response["cache_creation_input_tokens"]
        .as_u64()
        .ok_or("expected a u64 token count")?;
    let mut output = serde_json::Map::new();
    output.insert("answer".into(), json!(answer));
    if tokens != 0 {
        output.insert("cache_creation_input_tokens".into(), json!(tokens));
    }
    Ok(json!([Value::Object(output).to_string()]))
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let result = match std::env::args().nth(1).as_deref() {
        Some("prepare") => prepare(&input),
        Some("process_output") => process_output(serde_json::from_str(&input)?)?,
        _ => return Err("usage: theseus-target <prepare|process_output>".into()),
    };
    println!("{result}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_pipeline_handles_empty_and_valid_text() {
        let empty = prepare(r#"{"text":"","schema":{}}"#);
        assert_eq!(empty["validate"], json!(["empty text"]));
        assert!(empty.get("build_prompt").is_none());

        let valid = prepare(r#"{"text":"hello","schema":{}}"#);
        assert_eq!(valid["build_prompt"], json!(["\"hello\"", "{}"]));
    }

    #[test]
    fn output_preserves_nonzero_token_counts_without_rounding() {
        let response = |tokens| json!({"answer": "example", "cache_creation_input_tokens": tokens});
        assert_eq!(
            process_output(response(0)).unwrap(),
            json!([r#"{"answer":"example"}"#])
        );
        let output = r#"{"answer":"example","cache_creation_input_tokens":18446744073709551615}"#;
        assert_eq!(process_output(response(u64::MAX)).unwrap(), json!([output]));
    }
}
