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

#[test]
fn tool_use_output_keeps_id_and_name() {
    let steps = post(
        br#"{"id":"msg_1","model":"m","stop_reason":"tool_use","content":[{"type":"tool_use","id":"toolu_1","name":"t","input":{"q":"x"}}],"usage":{"input_tokens":3,"output_tokens":4}}"#,
    )
    .unwrap();
    let block = piece(&steps, "process_output", "content[tool_use]");
    assert!(block.starts_with(r#"{"type":"tool_use","id":"toolu_1","name":"t","input":"#));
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
