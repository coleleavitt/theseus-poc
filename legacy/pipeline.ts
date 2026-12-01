// The legacy gateway: the implementation production runs today, and the
// definition of correct for the port. Every step returns its output as
// labelled pieces of text, which is what the shadow compares.
//
// Quirks here are load-bearing: customers depend on them. Read this file
// before deciding how the port should behave.

export type StepName = "validate" | "resolve_settings" | "build_prompt" | "process_output" | "count_usage";
export interface Piece {
  label: string;
  text: string;
}
export interface Step {
  step: StepName;
  pieces: Piece[];
}
export interface PreResult {
  steps: Step[];
  /** The body sent to the model; null when validation rejected the request. */
  upstream: Record<string, unknown> | null;
}
export interface PostResult {
  steps: Step[];
}

type Json = any;

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const TOOL_CHOICE_TYPES = ["auto", "any", "none", "tool"];

function error(message: string): string {
  return JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } });
}

const isObject = (v: Json): boolean => typeof v === "object" && v !== null && !Array.isArray(v);

// The suffix of the error message for a malformed content block, or null.
function blockProblem(b: Json): string | null {
  if (!isObject(b) || typeof b.type !== "string") return ": expected a block with a type";
  switch (b.type) {
    case "text":
      return typeof b.text === "string" ? null : ".text: expected a string";
    case "tool_use":
      if (typeof b.id !== "string" || typeof b.name !== "string") return ": tool_use needs an id and a name";
      return isObject(b.input) ? null : ".input: expected an object";
    case "tool_result":
      if (typeof b.tool_use_id !== "string") return ".tool_use_id: expected a string";
      if (b.content === undefined || typeof b.content === "string") return null;
      if (Array.isArray(b.content) && b.content.every((c: Json) => isObject(c) && c.type === "text" && typeof c.text === "string"))
        return null;
      return ".content: expected a string or a list of text blocks";
    default:
      return null;
  }
}

function validate(body: Json): string | null {
  if (!isObject(body)) return "body: expected an object";
  if (typeof body.model !== "string" || body.model === "") return "model: field required";
  if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1) return "max_tokens: expected an integer >= 1";
  if (!Array.isArray(body.messages) || body.messages.length === 0) return "messages: at least one message is required";
  for (const [i, m] of body.messages.entries()) {
    if (!isObject(m)) return `messages.${i}: expected an object`;
    if (m.role !== "user" && m.role !== "assistant") return `messages.${i}.role: expected 'user' or 'assistant'`;
    if (typeof m.content !== "string" && !Array.isArray(m.content))
      return `messages.${i}.content: expected a string or a list of blocks`;
    if (Array.isArray(m.content)) {
      for (const [j, b] of m.content.entries()) {
        const problem = blockProblem(b);
        if (problem !== null) return `messages.${i}.content.${j}${problem}`;
      }
    }
  }
  if (body.messages[0].role !== "user") return "messages: first message must use the user role";
  if (body.system !== undefined) {
    const ok =
      typeof body.system === "string" ||
      (Array.isArray(body.system) && body.system.every((b: Json) => isObject(b) && b.type === "text" && typeof b.text === "string"));
    if (!ok) return "system: expected a string or a list of text blocks";
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return "tools: expected a list";
    for (const [i, t] of body.tools.entries()) {
      if (!isObject(t) || typeof t.name !== "string" || !TOOL_NAME.test(t.name))
        return `tools.${i}.name: must match ^[a-zA-Z0-9_-]{1,64}$`;
      if (!isObject(t.input_schema) || t.input_schema.type !== "object")
        return `tools.${i}.input_schema: expected a JSON schema of type object`;
    }
  }
  if (body.temperature !== undefined) {
    if (typeof body.temperature !== "number" || body.temperature < 0 || body.temperature > 1)
      return "temperature: expected a number between 0 and 1";
  }
  if (body.thinking !== undefined) {
    const t = body.thinking;
    if (!isObject(t) || (t.type !== "enabled" && t.type !== "disabled")) return "thinking.type: expected 'enabled' or 'disabled'";
    if (t.type === "enabled") {
      if (!Number.isInteger(t.budget_tokens) || t.budget_tokens < 1024) return "thinking.budget_tokens: expected an integer >= 1024";
      if (t.budget_tokens >= body.max_tokens) return "thinking.budget_tokens: must be less than max_tokens";
    }
  }
  if (body.stop_sequences !== undefined) {
    if (!Array.isArray(body.stop_sequences) || !body.stop_sequences.every((s: Json) => typeof s === "string" && s !== ""))
      return "stop_sequences: expected a list of non-empty strings";
  }
  if (body.tool_choice !== undefined) {
    const c = body.tool_choice;
    if (!isObject(c) || !TOOL_CHOICE_TYPES.includes(c.type)) return "tool_choice.type: expected 'auto', 'any', 'none' or 'tool'";
    if (c.type === "tool" && !(body.tools ?? []).some((t: Json) => t.name === c.name))
      return "tool_choice.name: no tool with this name";
  }
  return null;
}

function resolveSettings(body: Json): Record<string, Json> {
  const settings: Record<string, Json> = { model: body.model, max_tokens: body.max_tokens };
  const thinking = body.thinking?.type === "enabled";
  if (body.temperature !== undefined) {
    // The model only accepts temperature 1 with extended thinking. Old clients
    // still send their usual temperature; we override it rather than reject.
    settings.temperature = thinking ? 1 : body.temperature;
  }
  if (body.thinking !== undefined) {
    settings.thinking = thinking ? { type: "enabled", budget_tokens: body.thinking.budget_tokens } : { type: "disabled" };
  }
  if (body.stop_sequences !== undefined) settings.stop_sequences = body.stop_sequences;
  if (body.tool_choice !== undefined) {
    settings.tool_choice =
      body.tool_choice.type === "tool" ? { type: "tool", name: body.tool_choice.name } : { type: body.tool_choice.type };
  }
  return settings;
}

function textBlock(text: string): Json {
  return { type: "text", text };
}

function normalizeBlock(block: Json): Json {
  switch (block?.type) {
    case "text":
      return textBlock(block.text);
    case "tool_use":
      return { type: "tool_use", id: block.id, name: block.name, input: block.input };
    case "tool_result": {
      const out: Json = { type: "tool_result", tool_use_id: block.tool_use_id };
      if (block.content !== undefined)
        out.content = typeof block.content === "string" ? block.content : block.content.map(normalizeBlock);
      if (block.is_error !== undefined) out.is_error = block.is_error;
      return out;
    }
    default:
      return block;
  }
}

function buildPrompt(body: Json): { system: Json[]; tools: Json[]; messages: Json[] } {
  const system =
    body.system === undefined
      ? []
      : typeof body.system === "string"
        ? [textBlock(body.system)]
        : body.system.map((b: Json) => textBlock(b.text));
  const tools = (body.tools ?? []).map((t: Json) => {
    const out: Json = { name: t.name };
    if (t.description !== undefined) out.description = t.description;
    out.input_schema = t.input_schema;
    return out;
  });
  const messages = body.messages.map((m: Json) => ({
    role: m.role,
    content: typeof m.content === "string" ? [textBlock(m.content)] : m.content.map(normalizeBlock),
  }));
  return { system, tools, messages };
}

export function pre(raw: Uint8Array): PreResult {
  let body: Json;
  let problem: string | null;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    problem = validate(body);
  } catch {
    problem = "body: invalid JSON";
  }
  if (problem !== null) {
    return { steps: [{ step: "validate", pieces: [{ label: "verdict", text: error(problem) }] }], upstream: null };
  }
  const settings = resolveSettings(body);
  const prompt = buildPrompt(body);
  const upstream: Record<string, Json> = { model: settings.model, max_tokens: settings.max_tokens };
  if (prompt.system.length > 0) upstream.system = prompt.system;
  if (prompt.tools.length > 0) upstream.tools = prompt.tools;
  upstream.messages = prompt.messages;
  for (const key of ["temperature", "thinking", "stop_sequences", "tool_choice"]) {
    if (settings[key] !== undefined) upstream[key] = settings[key];
  }
  return {
    steps: [
      { step: "validate", pieces: [{ label: "verdict", text: "ok" }] },
      { step: "resolve_settings", pieces: [{ label: "settings", text: JSON.stringify(settings) }] },
      {
        step: "build_prompt",
        pieces: [
          { label: "system", text: JSON.stringify(prompt.system) },
          { label: "tools", text: JSON.stringify(prompt.tools) },
          { label: "messages", text: JSON.stringify(prompt.messages) },
        ],
      },
    ],
    upstream,
  };
}

// Tool inputs go out the way the original Python service wrote them with
// json.dumps: every character outside printable ASCII (0x20-0x7E) becomes a
// lowercase \uXXXX escape, astral characters as a UTF-16 surrogate pair.
// Several SDKs in the field hash or regex-match these bytes, so the escaping
// is part of the contract. Text blocks are not escaped.
function asciiJson(value: Json): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function outputBlock(block: Json): Piece {
  switch (block.type) {
    case "text":
      return { label: "content[text]", text: JSON.stringify(textBlock(block.text)) };
    case "thinking":
      return {
        label: "content[thinking]",
        text: JSON.stringify({ type: "thinking", thinking: block.thinking, signature: block.signature }),
      };
    case "redacted_thinking":
      return { label: "content[redacted_thinking]", text: JSON.stringify({ type: "redacted_thinking", data: block.data }) };
    case "tool_use":
      return {
        label: "content[tool_use]",
        text: `{"type":"tool_use","id":${JSON.stringify(block.id)},"name":${JSON.stringify(block.name)},"input":${asciiJson(block.input)}}`,
      };
    default:
      return { label: `content[${block.type}]`, text: JSON.stringify(block) };
  }
}

export function post(raw: Uint8Array): PostResult {
  const res: Json = JSON.parse(new TextDecoder().decode(raw));
  const envelope = {
    id: res.id,
    type: "message",
    role: "assistant",
    model: res.model,
    stop_reason: res.stop_reason,
    stop_sequence: res.stop_sequence ?? null,
  };
  const u = res.usage ?? {};
  const usage = {
    input_tokens: u.input_tokens ?? 0,
    output_tokens: u.output_tokens ?? 0,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
  };
  const billing = {
    billable_input_tokens: usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens,
    output_tokens: usage.output_tokens,
  };
  return {
    steps: [
      {
        step: "process_output",
        pieces: [{ label: "envelope", text: JSON.stringify(envelope) }, ...(res.content ?? []).map(outputBlock)],
      },
      {
        step: "count_usage",
        pieces: [
          { label: "usage", text: JSON.stringify(usage) },
          { label: "billing", text: JSON.stringify(billing) },
        ],
      },
    ],
  };
}
