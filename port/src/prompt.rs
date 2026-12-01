//! Prompt assembly (`buildPrompt` in the legacy service).

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Serialize)]
pub struct TextBlock<'a> {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub text: &'a Value,
}

impl<'a> TextBlock<'a> {
    pub fn new(text: &'a Value) -> Self {
        Self { kind: "text", text }
    }
}

#[derive(Debug, Serialize)]
pub struct ToolDef<'a> {
    pub name: &'a Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<&'a Value>,
    pub input_schema: &'a Value,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Block<'a> {
    Text(TextBlock<'a>),
    ToolUse {
        #[serde(rename = "type")]
        kind: &'static str,
        id: &'a Value,
        name: &'a Value,
        input: &'a Value,
    },
    ToolResult {
        #[serde(rename = "type")]
        kind: &'static str,
        tool_use_id: &'a Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        content: Option<ToolResultContent<'a>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        is_error: Option<&'a Value>,
    },
    Other(&'a Value),
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum ToolResultContent<'a> {
    Text(&'a Value),
    Blocks(Vec<Block<'a>>),
}

#[derive(Debug, Serialize)]
pub struct Message<'a> {
    pub role: &'a Value,
    pub content: Vec<Block<'a>>,
}

#[derive(Debug, Default)]
pub struct Prompt<'a> {
    pub system: Vec<TextBlock<'a>>,
    pub tools: Vec<ToolDef<'a>>,
    pub messages: Vec<Message<'a>>,
}

fn normalize(block: &Value) -> Block<'_> {
    match block.get("type").and_then(Value::as_str) {
        Some("text") => Block::Text(TextBlock::new(&block["text"])),
        Some("tool_use") => Block::ToolUse {
            kind: "tool_use",
            id: &block["id"],
            name: &block["name"],
            input: &block["input"],
        },
        Some("tool_result") => Block::ToolResult {
            kind: "tool_result",
            tool_use_id: &block["tool_use_id"],
            content: block.get("content").map(|content| match content {
                Value::Array(items) => ToolResultContent::Blocks(items.iter().map(normalize).collect()),
                text => ToolResultContent::Text(text),
            }),
            is_error: block.get("is_error"),
        },
        _ => Block::Other(block),
    }
}

/// The prompt of a validated request.
pub fn build(body: &Value) -> Prompt<'_> {
    let system = match body.get("system") {
        None => Vec::new(),
        Some(Value::Array(blocks)) => blocks.iter().map(|b| TextBlock::new(&b["text"])).collect(),
        Some(text) => vec![TextBlock::new(text)],
    };
    let tools = body
        .get("tools")
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .map(|t| ToolDef {
                    name: &t["name"],
                    description: t.get("description"),
                    input_schema: &t["input_schema"],
                })
                .collect()
        })
        .unwrap_or_default();
    let messages = body["messages"]
        .as_array()
        .map(|messages| {
            messages
                .iter()
                .map(|m| Message {
                    role: &m["role"],
                    content: match &m["content"] {
                        Value::Array(blocks) => blocks.iter().map(normalize).collect(),
                        text => vec![Block::Text(TextBlock::new(text))],
                    },
                })
                .collect()
        })
        .unwrap_or_default();
    Prompt {
        system,
        tools,
        messages,
    }
}
