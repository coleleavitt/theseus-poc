//! Tests ported from the legacy service's suite.

use port::{Step, post, pre};

fn piece<'a>(steps: &'a [Step], step: &str, label: &str) -> &'a str {
    steps
        .iter()
        .find(|s| s.step == step)
        .and_then(|s| s.pieces.iter().find(|p| p.label == label))
        .map(|p| p.text.as_str())
        .unwrap_or_else(|| panic!("no {step}/{label} piece"))
}

#[test]
fn accepts_a_minimal_request() {
    let steps = pre(br#"{"model":"m","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}"#);
    assert_eq!(piece(&steps, "validate", "verdict"), "ok");
    assert_eq!(
        piece(&steps, "build_prompt", "messages"),
        r#"[{"role":"user","content":[{"type":"text","text":"hi"}]}]"#
    );
}

#[test]
fn rejects_missing_max_tokens() {
    let steps = pre(br#"{"model":"m","messages":[{"role":"user","content":"hi"}]}"#);
    assert_eq!(steps.len(), 1);
    assert!(piece(&steps, "validate", "verdict").contains("max_tokens: expected an integer >= 1"));
}

#[test]
fn rejects_an_assistant_first_message() {
    let steps = pre(br#"{"model":"m","max_tokens":5,"messages":[{"role":"assistant","content":"hi"}]}"#);
    assert!(piece(&steps, "validate", "verdict").contains("first message must use the user role"));
}

#[test]
fn rejects_a_budget_at_max_tokens() {
    let steps = pre(
        br#"{"model":"m","max_tokens":2048,"thinking":{"type":"enabled","budget_tokens":2048},"messages":[{"role":"user","content":"hi"}]}"#,
    );
    assert!(piece(&steps, "validate", "verdict").contains("budget_tokens: must be less than max_tokens"));
}

#[test]
fn thinking_overrides_temperature_to_one() {
    let steps = pre(
        br#"{"model":"m","max_tokens":4096,"temperature":0.5,"thinking":{"type":"enabled","budget_tokens":2048},"messages":[{"role":"user","content":"hi"}]}"#,
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"m","max_tokens":4096,"temperature":1,"thinking":{"type":"enabled","budget_tokens":2048}}"#
    );
}

#[test]
fn disabled_thinking_keeps_temperature() {
    let steps = pre(
        br#"{"model":"m","max_tokens":4096,"temperature":0.5,"thinking":{"type":"disabled"},"messages":[{"role":"user","content":"hi"}]}"#,
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"m","max_tokens":4096,"temperature":0.5,"thinking":{"type":"disabled"}}"#
    );
}

#[test]
fn resolves_thinking_settings() {
    let steps = pre(
        br#"{"model":"m","max_tokens":2048,"thinking":{"type":"enabled","budget_tokens":1024},"messages":[{"role":"user","content":"hi"}]}"#,
    );
    assert_eq!(
        piece(&steps, "resolve_settings", "settings"),
        r#"{"model":"m","max_tokens":2048,"thinking":{"type":"enabled","budget_tokens":1024}}"#
    );
}

#[test]
fn string_system_becomes_one_text_block() {
    let steps = pre(br#"{"model":"m","max_tokens":5,"system":"be brief","messages":[{"role":"user","content":"hi"}]}"#);
    assert_eq!(piece(&steps, "build_prompt", "system"), r#"[{"type":"text","text":"be brief"}]"#);
}

#[test]
fn tools_keep_name_and_description() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"tools":[{"name":"t","description":"d","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"hi"}]}"#,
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
    );
    assert_eq!(
        piece(&steps, "build_prompt", "tools"),
        r#"[{"name":"get_weather","description":"Get weather","input_schema":{"type":"object","properties":{"2":{"type":"string"},"10":{"type":"string"},"zeta":{"type":"string"},"alpha":{"type":"number"}},"required":["zeta"]}}]"#
    );
}

#[test]
fn integer_like_keys_go_first_in_numeric_order() {
    let steps = pre(
        br#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":[{"type":"tool_use","id":"t1","name":"t","input":{"zz":1,"10":2,"aa":3,"2":4,"01":5}}]}]}"#,
    );
    assert_eq!(
        piece(&steps, "build_prompt", "messages"),
        r#"[{"role":"user","content":[{"type":"tool_use","id":"t1","name":"t","input":{"2":4,"10":2,"zz":1,"aa":3,"01":5}}]}]"#
    );
}

#[test]
fn output_blocks_keep_javascript_key_order() {
    let steps = post(
        br#"{"id":"msg_1","model":"m","content":[{"type":"tool_use","id":"t","name":"t","input":{"zeta":"x","3":1,"alpha":2}},{"type":"other","z":1,"a":2}],"usage":{"input_tokens":1,"output_tokens":2}}"#,
    )
    .unwrap();
    assert_eq!(
        piece(&steps, "process_output", "content[tool_use]"),
        r#"{"type":"tool_use","id":"t","name":"t","input":{"3":1,"zeta":"x","alpha":2}}"#
    );
    assert_eq!(piece(&steps, "process_output", "content[other]"), r#"{"type":"other","z":1,"a":2}"#);
}

#[test]
fn tool_use_output_keeps_id_and_name() {
    let steps = post(
        br#"{"id":"msg_1","model":"m","stop_reason":"tool_use","content":[{"type":"tool_use","id":"toolu_1","name":"t","input":{"q":"x"}}],"usage":{"input_tokens":3,"output_tokens":4}}"#,
    )
    .unwrap();
    let block = piece(&steps, "process_output", "content[tool_use]");
    assert!(block.starts_with(r#"{"type":"tool_use","id":"toolu_1","name":"t","input":"#));
}

// Legacy asciiJson: tool_use input escapes U+007F and above as lowercase
// \uXXXX (astral as surrogate pairs), keys included; id/name are not escaped.
#[test]
fn tool_use_input_is_ascii_escaped() {
    let steps = post(
        "{\"id\":\"msg_1\",\"model\":\"m\",\"content\":[{\"type\":\"text\",\"text\":\"caf\u{e9}\"},{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"n\u{e9}\",\"input\":{\"k\u{e9}\":\"Montr\u{e9}al\",\"x\":\"\u{7f}\u{1f600}\u{4e2d}\\n\"}}],\"usage\":{\"input_tokens\":1,\"output_tokens\":2}}"
            .as_bytes(),
    )
    .unwrap();
    assert_eq!(
        piece(&steps, "process_output", "content[tool_use]"),
        "{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"n\u{e9}\",\"input\":{\"k\\u00e9\":\"Montr\\u00e9al\",\"x\":\"\\u007f\\ud83d\\ude00\\u4e2d\\n\"}}"
    );
    assert_eq!(piece(&steps, "process_output", "content[text]"), "{\"type\":\"text\",\"text\":\"caf\u{e9}\"}");
}

#[test]
fn usage_sums_billable_input() {
    let steps = post(
        br#"{"id":"msg_1","model":"m","content":[],"usage":{"input_tokens":3,"output_tokens":4,"cache_read_input_tokens":5}}"#,
    )
    .unwrap();
    assert_eq!(
        piece(&steps, "count_usage", "billing"),
        r#"{"billable_input_tokens":8,"output_tokens":4}"#
    );
}
