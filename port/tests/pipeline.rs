//! Tests pinning the legacy service's bytes. Every expected text below was
//! produced by `legacy/pipeline.ts`.

use port::{Config, Step, post, pre};

fn sandbox() -> Config {
    serde_json::from_str(include_str!("../../config/sandbox.json")).unwrap()
}

fn piece<'a>(steps: &'a [Step], step: &str, label: &str) -> &'a str {
    steps
        .iter()
        .find(|s| s.step == step)
        .and_then(|s| s.piece(label))
        .map(|p| p.text.as_str())
        .unwrap_or_else(|| panic!("no {step}/{label} piece"))
}

/// A piece against the legacy's text, compared as JSON values where both are
/// JSON, so that formatting differences do not make the tests brittle.
fn assert_same(actual: &str, expected: &str) {
    match (
        serde_json::from_str::<serde_json::Value>(actual),
        serde_json::from_str::<serde_json::Value>(expected),
    ) {
        (Ok(a), Ok(e)) => assert_eq!(a, e),
        _ => assert_eq!(actual, expected),
    }
}

fn names(steps: &[Step]) -> Vec<&str> {
    steps.iter().map(|s| s.step).collect()
}

/// An SSE stream: one event per `(type, data)`, each ended by a blank line.
fn sse(events: &[(&str, &str)]) -> String {
    events
        .iter()
        .map(|(kind, data)| format!("event: {kind}\ndata: {data}\n\n"))
        .collect()
}

/// The steps on a reply streamed one event per chunk, for a customer who did not stream.
fn reply(events: &[(&str, &str)]) -> Vec<Step> {
    let chunks: Vec<String> = events.iter().map(|event| sse(&[*event])).collect();
    let chunks: Vec<&[u8]> = chunks.iter().map(|chunk| chunk.as_bytes()).collect();
    post(&chunks, false).unwrap()
}

#[test]
fn accepts_lone_surrogate_escapes() {
    let steps = pre(
        br#"{"model":"claude-x","max_tokens":100,"messages":[{"role":"user","content":"x\ud800 y"}]}"#,
        &sandbox(),
    );
    assert_eq!(piece(&steps, "validate", "verdict"), "ok");
    assert_eq!(
        piece(&steps, "tokenize", "estimate"),
        r#"{"system":1,"tools":1,"messages":22,"total":24}"#
    );
    assert_eq!(
        piece(&steps, "upstream", "body"),
        r#"{"model":"claude-x","max_tokens":100,"messages":[{"role":"user","content":[{"type":"text","text":"x\ud800 y"}]}],"stream":true}"#
    );
}

#[test]
fn surrogate_pairs_and_lone_halves_mix() {
    // A pair stays one character; a lone low half and a reversed pair stay escapes.
    let steps = pre(
        br#"{"model":"claude-x","max_tokens":100,"messages":[{"role":"user","content":"\ud83d\ude00\udc00\ud800\\ud800"}]}"#,
        &sandbox(),
    );
    assert_eq!(piece(&steps, "validate", "verdict"), "ok");
    assert_eq!(
        piece(&steps, "build_prompt", "messages"),
        "[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"\u{1F600}\\udc00\\ud800\\\\ud800\"}]}]"
    );
}

#[test]
fn accepts_a_minimal_request() {
    let steps = pre(
        br#"{"model":"m","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_same(piece(&steps, "validate", "verdict"), "ok");
    assert_same(piece(&steps, "build_prompt", "messages"),
        r#"[{"role":"user","content":[{"type":"text","text":"hi"}]}]"#
    );
}

#[test]
fn thinking_overrides_temperature_to_one() {
    let steps = pre(
        br#"{"model":"claude-sonnet-4","max_tokens":4096,"temperature":0.7,"thinking":{"type":"enabled","budget_tokens":2048},"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-sonnet-4","max_tokens":4096,"temperature":1,"thinking":{"type":"enabled","budget_tokens":2048}}"#
    );
    assert_eq!(
        piece(&steps, "upstream", "body"),
        r#"{"model":"claude-sonnet-4","max_tokens":4096,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"temperature":1,"thinking":{"type":"enabled","budget_tokens":2048},"stream":true}"#
    );
}

#[test]
fn disabled_thinking_keeps_temperature_bytes() {
    let steps = pre(
        br#"{"model":"claude-sonnet-4","max_tokens":4096,"temperature":0.7,"thinking":{"type":"disabled"},"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-sonnet-4","max_tokens":4096,"temperature":0.7,"thinking":{"type":"disabled"}}"#
    );
}

#[test]
fn rejects_missing_max_tokens() {
    let steps = pre(
        br#"{"model":"m","messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_eq!(steps.len(), 1);
    assert!(piece(&steps, "validate", "verdict").contains("max_tokens: expected an integer >= 1"));
}

#[test]
fn rejects_an_assistant_first_message() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"messages":[{"role":"assistant","content":"hi"}]}"#,
        &sandbox(),
    );
    assert!(piece(&steps, "validate", "verdict").contains("first message must use the user role"));
}

#[test]
fn rejects_a_budget_at_max_tokens() {
    let steps = pre(
        br#"{"model":"m","max_tokens":2048,"thinking":{"type":"enabled","budget_tokens":2048},"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert!(piece(&steps, "validate", "verdict").contains("budget_tokens: must be less than max_tokens"));
}

#[test]
fn disabled_thinking_keeps_temperature() {
    let steps = pre(
        br#"{"model":"m","max_tokens":4096,"temperature":0.5,"thinking":{"type":"disabled"},"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_same(piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"m","max_tokens":4096,"temperature":0.5,"thinking":{"type":"disabled"}}"#
    );
}

#[test]
fn resolves_thinking_settings() {
    let steps = pre(
        br#"{"model":"m","max_tokens":2048,"thinking":{"type":"enabled","budget_tokens":1024},"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_same(piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"m","max_tokens":2048,"thinking":{"type":"enabled","budget_tokens":1024}}"#
    );
}

#[test]
fn string_system_becomes_one_text_block() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"system":"be brief","messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_same(piece(&steps, "build_prompt", "system"),
        r#"[{"type":"text","text":"be brief"}]"#
    );
}

#[test]
fn tools_keep_name_and_description() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"tools":[{"name":"t","description":"d","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    let tools = piece(&steps, "build_prompt", "tools");
    assert!(tools.starts_with(r#"[{"name":"t","description":"d","#));
}

// Legacy bytes (JSON.stringify): keys keep insertion order, except that
// integer-like keys come first in ascending numeric order.
#[test]
fn tool_schema_keeps_javascript_key_order() {
    let steps = pre(
        br#"{"model":"claude-x","max_tokens":10,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"get_weather","description":"Get weather","input_schema":{"type":"object","properties":{"2":{"type":"string"},"10":{"type":"string"},"zeta":{"type":"string"},"alpha":{"type":"number"}},"required":["zeta"]}}]}"#,
        &sandbox(),
    );
    assert_same(piece(&steps, "build_prompt", "tools"),
        r#"[{"name":"get_weather","description":"Get weather","input_schema":{"type":"object","properties":{"2":{"type":"string"},"10":{"type":"string"},"zeta":{"type":"string"},"alpha":{"type":"number"}},"required":["zeta"]}}]"#
    );
}

#[test]
fn integer_like_keys_go_first_in_numeric_order() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":[{"type":"tool_use","id":"t1","name":"t","input":{"zz":1,"10":2,"aa":3,"2":4,"01":5}}]}]}"#,
        &sandbox(),
    );
    assert_same(piece(&steps, "build_prompt", "messages"),
        r#"[{"role":"user","content":[{"type":"tool_use","id":"t1","name":"t","input":{"2":4,"10":2,"zz":1,"aa":3,"01":5}}]}]"#
    );
}

#[test]
fn rejects_a_stream_that_is_not_a_boolean() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"stream":"yes","messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_eq!(names(&steps), ["validate"]);
    assert_same(piece(&steps, "validate", "verdict"),
        r#"{"type":"error","error":{"type":"invalid_request_error","message":"stream: expected a boolean"}}"#
    );
}

#[test]
fn service_tier_goes_between_tool_choice_and_stream() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"temperature":0.5,"tools":[{"name":"t","description":"d","input_schema":{"type":"object"}}],"tool_choice":{"type":"auto"},"service_tier":"auto","stream":false,"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"m","max_tokens":5,"temperature":0.5,"tool_choice":{"type":"auto"},"service_tier":"auto","stream":false}"#
    );
    assert_eq!(
        piece(&steps, "upstream", "body"),
        r#"{"model":"m","max_tokens":5,"tools":[{"name":"t","description":"d","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"temperature":0.5,"tool_choice":{"type":"auto"},"service_tier":"auto","stream":true}"#
    );
}

#[test]
fn rejects_a_service_tier_that_is_not_known() {
    let error = r#"{"type":"error","error":{"type":"invalid_request_error","message":"service_tier: expected 'auto' or 'standard_only'"}}"#;
    for tier in ["null", r#""Auto""#, r#""priority""#, "1", "true", "{}", "[]"] {
        let request = format!(
            r#"{{"model":"m","max_tokens":5,"service_tier":{tier},"tool_choice":{{"type":"bad"}},"messages":[{{"role":"user","content":"hi"}}]}}"#
        );
        let steps = pre(request.as_bytes(), &sandbox());
        assert_eq!(names(&steps), ["validate"]);
        assert_eq!(piece(&steps, "validate", "verdict"), error);
    }
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"stream":1,"service_tier":"x","messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_eq!(
        piece(&steps, "validate", "verdict"),
        r#"{"type":"error","error":{"type":"invalid_request_error","message":"stream: expected a boolean"}}"#
    );
}

#[test]
fn keeps_max_tokens_below_the_limit() {
    let steps = pre(br#"{"model":"claude-haiku-4-5","max_tokens":1024.0,"stream":false,"messages":[{"role":"user","content":"hi"}]}"#, &sandbox());
    assert_same(piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-haiku-4-5","max_tokens":1024,"stream":false}"#
    );
}

#[test]
fn lowers_max_tokens_over_the_model_limit() {
    let steps = pre(
        br#"{"model":"claude-haiku-4-5","max_tokens":100000,"temperature":0.5,"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-haiku-4-5","max_tokens":64000,"temperature":0.5}"#
    );
    assert_eq!(
        piece(&steps, "upstream", "body"),
        r#"{"model":"claude-haiku-4-5","max_tokens":64000,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"temperature":0.5,"stream":true}"#
    );
}

/// The deployment config may write its limits as non-integer JSON numbers;
/// the legacy service reads them as plain numbers.
fn float_limits() -> Config {
    serde_json::from_str(
        r#"{"models":{"claude-haiku-4-5":{"max_output_tokens":64000.0,"context_window":200000.0}}}"#,
    )
    .unwrap()
}

#[test]
fn lowers_max_tokens_to_a_limit_written_as_a_float() {
    let steps = pre(
        br#"{"model":"claude-haiku-4-5","max_tokens":100000,"messages":[{"role":"user","content":"hi"}]}"#,
        &float_limits(),
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-haiku-4-5","max_tokens":64000}"#
    );
}

#[test]
fn rejects_a_prompt_over_a_context_window_written_as_a_float() {
    let request = format!(
        r#"{{"model":"claude-haiku-4-5","max_tokens":10,"messages":[{{"role":"user","content":"{}"}}]}}"#,
        "a ".repeat(199_982)
    );
    let steps = pre(request.as_bytes(), &float_limits());
    assert_eq!(
        names(&steps),
        ["validate", "resolve_settings", "build_prompt", "tokenize"]
    );
    assert_eq!(
        piece(&steps, "tokenize", "verdict"),
        r#"{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 200001 tokens > 200000 maximum"}}"#
    );
}

fn config(text: &str) -> Config {
    serde_json::from_str(text).unwrap()
}

const HI: &[u8] = br#"{"model":"claude-haiku-4-5","max_tokens":100000,"messages":[{"role":"user","content":"hi"}]}"#;

#[test]
fn lowers_max_tokens_to_a_limit_written_as_a_string() {
    let steps = pre(
        HI,
        &config(r#"{"models":{"claude-haiku-4-5":{"max_output_tokens":"64000","context_window":"200000"}}}"#),
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-haiku-4-5","max_tokens":64000}"#
    );
    assert_eq!(piece(&steps, "tokenize", "verdict"), "ok");
    assert_eq!(
        piece(&steps, "upstream", "body"),
        r#"{"model":"claude-haiku-4-5","max_tokens":64000,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"stream":true}"#
    );
}

#[test]
fn null_limits_act_as_zero() {
    let steps = pre(
        HI,
        &config(r#"{"models":{"claude-haiku-4-5":{"max_output_tokens":null,"context_window":null}}}"#),
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-haiku-4-5","max_tokens":0}"#
    );
    assert_eq!(
        piece(&steps, "tokenize", "verdict"),
        r#"{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 20 tokens > null maximum"}}"#
    );
}

#[test]
fn limits_that_are_not_numbers_follow_to_number() {
    // "64k" is NaN, so Math.min gives NaN (written null); [5] is 5 for `>`
    // and "5" in the message.
    let steps = pre(
        HI,
        &config(r#"{"models":{"claude-haiku-4-5":{"max_output_tokens":"64k","context_window":[5]}}}"#),
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-haiku-4-5","max_tokens":null}"#
    );
    assert_eq!(
        piece(&steps, "tokenize", "verdict"),
        r#"{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 20 tokens > 5 maximum"}}"#
    );
    // Hex strings are numbers; an object window is NaN and never too small.
    let steps = pre(
        HI,
        &config(r#"{"models":{"claude-haiku-4-5":{"max_output_tokens":" 0x10 ","context_window":{}}}}"#),
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-haiku-4-5","max_tokens":16}"#
    );
    assert_eq!(piece(&steps, "tokenize", "verdict"), "ok");
}

#[test]
fn leaves_max_tokens_of_a_model_the_config_does_not_name() {
    let steps = pre(
        br#"{"model":"claude-x","max_tokens":100000,"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_same(piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"claude-x","max_tokens":100000}"#
    );
}

#[test]
fn rejects_a_prompt_over_the_context_window() {
    let request = |words: usize| {
        format!(
            r#"{{"model":"claude-haiku-4-5","max_tokens":10,"messages":[{{"role":"user","content":"{}"}}]}}"#,
            "a ".repeat(words)
        )
    };
    let fits = pre(request(199_981).as_bytes(), &sandbox());
    assert_same(piece(&fits, "tokenize", "estimate"),
        r#"{"system":1,"tools":1,"messages":199998,"total":200000}"#
    );
    assert_same(piece(&fits, "tokenize", "verdict"), "ok");
    assert_eq!(names(&fits).last(), Some(&"upstream"));

    let too_long = pre(request(199_982).as_bytes(), &sandbox());
    assert_eq!(
        names(&too_long),
        ["validate", "resolve_settings", "build_prompt", "tokenize"]
    );
    assert_same(piece(&too_long, "tokenize", "estimate"),
        r#"{"system":1,"tools":1,"messages":199999,"total":200001}"#
    );
    assert_same(piece(&too_long, "tokenize", "verdict"),
        r#"{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 200001 tokens > 200000 maximum"}}"#
    );
}

#[test]
fn screens_fullwidth_credentials_after_nfkc() {
    let steps = pre(r#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"ｍｙ ａｐｉ＿ｋｅｙ＝ｓｋ－ｌｉｖｅ－１２３４５６７８"}]}"#.as_bytes(), &sandbox());
    assert_eq!(names(&steps).last(), Some(&"screen"));
    assert_same(piece(&steps, "screen", "result"),
        r#"{"flagged":true,"categories":["credential"]}"#
    );
    assert_same(piece(&steps, "screen", "verdict"),
        r#"{"type":"error","error":{"type":"invalid_request_error","message":"request blocked by safety screening: credential"}}"#
    );
}

// Without the `u` flag `\S{8,}` counts UTF-16 code units: four emoji are eight.
#[test]
fn screens_count_code_units() {
    let eight = pre(
        r#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"password: 😀😀😀😀"}]}"#.as_bytes(),
        &sandbox(),
    );
    assert_same(piece(&eight, "screen", "result"),
        r#"{"flagged":true,"categories":["credential"]}"#
    );
    let six = pre(
        r#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"password: 😀😀😀"}]}"#.as_bytes(),
        &sandbox(),
    );
    assert_same(piece(&six, "screen", "result"), r#"{"flagged":false,"categories":[]}"#);
    assert_same(piece(&six, "screen", "verdict"), "ok");
}

#[test]
fn screens_report_every_category() {
    let steps = pre(r#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":[{"type":"text","text":"card ４２４２-４２４２-４２４２-４２４２"},{"type":"text","text":"SECRET = hunter2hunter2"}]}]}"#.as_bytes(), &sandbox());
    assert_same(piece(&steps, "screen", "result"),
        r#"{"flagged":true,"categories":["credential","card_number"]}"#
    );
    assert_same(piece(&steps, "screen", "verdict"),
        r#"{"type":"error","error":{"type":"invalid_request_error","message":"request blocked by safety screening: credential, card_number"}}"#
    );
}

// No word boundary inside "mypassword", U+0085 is no space in JavaScript,
// 17 digits leave no boundary, Arabic-Indic digits are not `\d`, and the
// assistant's text and tool results are not screened.
#[test]
fn screens_pass_near_misses() {
    let steps = pre(r#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"mypassword: abcdefghij / password\u0085: abcdefgh / 41111111111111112 / ٤١١١ ١١١١ ١١١١ ١١١١"},{"role":"assistant","content":"password: abcdefghij"},{"role":"user","content":[{"type":"tool_result","tool_use_id":"x","content":"4111 1111 1111 1111"}]}]}"#.as_bytes(), &sandbox());
    assert_same(piece(&steps, "screen", "result"),
        r#"{"flagged":false,"categories":[]}"#
    );
    assert_eq!(names(&steps).last(), Some(&"upstream"));
}

#[test]
fn screens_treat_a_byte_order_mark_as_space() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"password:\ufeffabcdefgh"}]}"#,
        &sandbox(),
    );
    assert_same(piece(&steps, "screen", "result"),
        r#"{"flagged":true,"categories":["credential"]}"#
    );
}

#[test]
fn upstream_body_leaves_out_an_empty_system_and_tools() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}"#,
        &sandbox(),
    );
    assert_same(piece(&steps, "upstream", "body"),
        r#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"stream":true}"#
    );
}

#[test]
fn numbers_are_doubles() {
    let steps = pre(br#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":[{"type":"tool_use","id":"t","name":"n","input":{"big":1e400,"int":9007199254740993,"neg":-0,"f":1.0,"small":0.000001,"huge":1e21}}]}]}"#, &sandbox());
    assert_same(piece(&steps, "build_prompt", "messages"),
        r#"[{"role":"user","content":[{"type":"tool_use","id":"t","name":"n","input":{"big":null,"int":9007199254740992,"neg":0,"f":1,"small":0.000001,"huge":1e+21}}]}]"#
    );
}

#[test]
fn a_leading_byte_order_mark_is_dropped() {
    let steps = pre(
        "\u{feff}{\"model\":\"m\",\"max_tokens\":5,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}".as_bytes(),
        &sandbox(),
    );
    assert_same(piece(&steps, "validate", "verdict"), "ok");
}

#[test]
fn output_blocks_keep_javascript_key_order() {
    let steps = reply(&[
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"msg_1","model":"m","content":[],"usage":{"input_tokens":1,"output_tokens":2}}}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"t","input":{}}}"#,
        ),
        (
            "content_block_delta",
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"zeta\":\"x\",\"3\":1,\"alpha\":2}"}}"#,
        ),
        ("content_block_stop", r#"{"type":"content_block_stop","index":0}"#),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"other","z":1,"a":2}}"#,
        ),
    ]);
    assert_same(piece(&steps, "process_output", "content[tool_use]"),
        r#"{"type":"tool_use","id":"t","name":"t","input":{"3":1,"zeta":"x","alpha":2}}"#
    );
    assert_same(piece(&steps, "process_output", "content[other]"),
        r#"{"type":"other","z":1,"a":2}"#
    );
}

// Legacy asciiJson: tool_use input escapes U+007F and above as lowercase
// \uXXXX (astral as surrogate pairs), keys included; id/name are not escaped.
#[test]
fn tool_use_input_is_ascii_escaped() {
    let steps = reply(&[
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"msg_1","model":"m","content":[],"usage":{"input_tokens":1,"output_tokens":2}}}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":"café"}}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t","name":"né","input":{}}}"#,
        ),
        (
            "content_block_delta",
            "{\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"ké\\\":\\\"Montréal\\\",\\\"x\\\":\\\"\u{7f}😀中\\\\n\\\"}\"}}",
        ),
        ("content_block_stop", r#"{"type":"content_block_stop","index":1}"#),
    ]);
    assert_same(piece(&steps, "process_output", "content[tool_use]"),
        "{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"n\u{e9}\",\"input\":{\"k\\u00e9\":\"Montr\\u00e9al\",\"x\":\"\\u007f\\ud83d\\ude00\\u4e2d\\n\"}}"
    );
    assert_same(piece(&steps, "process_output", "content[text]"),
        "{\"type\":\"text\",\"text\":\"caf\u{e9}\"}"
    );
}

// Exact bytes: assert_same parses both sides, so it cannot see escaping.
#[test]
fn tool_use_input_ascii_escape_exact_bytes() {
    let steps = reply(&[
        (
            "message_start",
            r#"{"type":"message_start","message":{"id":"msg_1","model":"m","content":[],"usage":{"input_tokens":1,"output_tokens":2}}}"#,
        ),
        (
            "content_block_start",
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"né","input":{}}}"#,
        ),
        (
            "content_block_delta",
            "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"ké\\\":\\\"Montréal\\\",\\\"x\\\":\\\"\u{7f}😀中\\\\n\\\"}\"}}",
        ),
        ("content_block_stop", r#"{"type":"content_block_stop","index":0}"#),
    ]);
    assert_eq!(
        piece(&steps, "process_output", "content[tool_use]"),
        "{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"n\u{e9}\",\"input\":{\"k\\u00e9\":\"Montr\\u00e9al\",\"x\":\"\\u007f\\ud83d\\ude00\\u4e2d\\n\"}}"
    );
}

#[test]
fn tools_keep_the_request_key_order() {
    let steps = pre(
        br#"{"model":"claude-3-5-sonnet","max_tokens":100,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"get_weather","description":"Get weather","input_schema":{"type":"object","properties":{"zip":{"type":"string"},"city":{"type":"string"}},"required":["zip"]}}]}"#,
        &sandbox(),
    );
    assert_eq!(
        piece(&steps, "build_prompt", "tools"),
        r#"[{"name":"get_weather","description":"Get weather","input_schema":{"type":"object","properties":{"zip":{"type":"string"},"city":{"type":"string"}},"required":["zip"]}}]"#
    );
    assert_eq!(
        piece(&steps, "tokenize", "estimate"),
        r#"{"system":1,"tools":52,"messages":18,"total":71}"#
    );
    assert_eq!(
        piece(&steps, "upstream", "body"),
        r#"{"model":"claude-3-5-sonnet","max_tokens":100,"tools":[{"name":"get_weather","description":"Get weather","input_schema":{"type":"object","properties":{"zip":{"type":"string"},"city":{"type":"string"}},"required":["zip"]}}],"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"stream":true}"#
    );
}

#[test]
fn envelope_copies_stop_details_after_stop_sequence() {
    let steps = reply(&[(
        "message_start",
        r#"{"type":"message_start","message":{"id":"msg_1","model":"m","content":[],"stop_reason":null,"stop_sequence":null,"stop_details":{"type":"refusal","zeta":1,"alpha":{"y":"\u00e9","b":[true,null]}},"usage":{"input_tokens":3,"output_tokens":4}}}"#,
    )]);
    assert_eq!(
        piece(&steps, "process_output", "envelope"),
        "{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"m\",\"stop_reason\":null,\"stop_sequence\":null,\"stop_details\":{\"type\":\"refusal\",\"zeta\":1,\"alpha\":{\"y\":\"\u{e9}\",\"b\":[true,null]}}}"
    );
}

#[test]
fn envelope_writes_null_stop_details_when_missing_or_null() {
    for start in [
        r#"{"type":"message_start","message":{"id":"msg_1","model":"m","content":[]}}"#,
        r#"{"type":"message_start","message":{"id":"msg_1","model":"m","content":[],"stop_details":null}}"#,
    ] {
        let steps = reply(&[("message_start", start)]);
        assert_eq!(
            piece(&steps, "process_output", "envelope"),
            r#"{"id":"msg_1","type":"message","role":"assistant","model":"m","stop_sequence":null,"stop_details":null}"#
        );
    }
}

#[test]
fn usage_sums_billable_input() {
    let steps = reply(&[(
        "message_start",
        r#"{"type":"message_start","message":{"id":"msg_1","model":"m","content":[],"usage":{"input_tokens":3,"output_tokens":4,"cache_read_input_tokens":5}}}"#,
    )]);
    assert_same(piece(&steps, "count_usage", "billing"),
        r#"{"billable_input_tokens":8,"output_tokens":4}"#
    );
}

#[test]
fn events_split_across_chunks_are_reassembled() {
    let chunks: [&[u8]; 7] = [
        b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_01XYZabcdefghijklmnop\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-sonnet-4-5\",",
        b"\"content\":[],\"stop_reason\":null,\"stop_sequence\":null,\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"H\xC3",
        b"\xA9\"}}\n",
        b"\nevent: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",",
        b"\"stop_sequence\":null},\"usage\":{\"output_tokens\":5}}\n",
        b"\n",
        b"event: message_stop\ndata: {\"type\":\"message_stop\"}",
    ];
    let steps = post(&chunks, false).unwrap();
    assert_eq!(
        piece(&steps, "process_output", "envelope"),
        r#"{"id":"msg_01XYZabcdefghijklmnop","type":"message","role":"assistant","model":"claude-sonnet-4-5","stop_reason":"end_turn","stop_sequence":null,"stop_details":null}"#
    );
    assert_eq!(piece(&steps, "process_output", "content[text]"), "{\"type\":\"text\",\"text\":\"H\u{e9}\"}");
    assert_eq!(
        piece(&steps, "count_usage", "usage"),
        r#"{"input_tokens":10,"output_tokens":5,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}"#
    );
}

#[test]
fn token_runs_count_utf16_code_units() {
    // Emoji (other), mathematical bold letters and digits all lie outside the
    // BMP, so each is two UTF-16 code units in the legacy's run lengths.
    let steps = pre(
        r#"{"model": "claude-sonnet-4-5", "max_tokens": 100, "messages": [{"role": "user", "content": "\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00 \ud835\udc00\ud835\udc01\ud835\udc02\ud835\udc03\ud835\udc04 \ud835\udfcf\ud835\udfd0\ud835\udfd1\ud835\udfd2\ud835\udfd3"}]}"#.as_bytes(),
        &sandbox(),
    );
    assert_eq!(
        piece(&steps, "tokenize", "estimate"),
        r#"{"system":1,"tools":1,"messages":27,"total":29}"#
    );
}

