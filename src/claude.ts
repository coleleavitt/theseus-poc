// Messages API client authenticated by the shared account store through
// @coleleavitt/anthropic-napi. The binding hands out bearer tokens and keeps
// the routing bookkeeping (quota headers, 429 cooldowns, 401 refresh); this
// file only shapes the request the way Claude Code sends it, which OAuth
// tokens need for the newer models.
import { AnthropicAuth, type AccessToken } from "@coleleavitt/anthropic-napi";
import { createHash, randomUUID } from "node:crypto";

const CC_VERSION = process.env.THESUS_CC_VERSION ?? "2.1.332";
const BILLING_SALT = "59cf53e54c78";
const BETAS = ["claude-code-20250219", "oauth-2025-04-20", "interleaved-thinking-2025-05-14"];
const CC_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
const SESSION_ID = randomUUID();

const auth = new AnthropicAuth();

export type Block = Record<string, unknown>;
export interface MessagesBody {
  model: string;
  max_tokens: number;
  system?: string | Block[];
  messages: { role: string; content: string | Block[] }[];
  [key: string]: unknown;
}

function firstUserText(messages: MessagesBody["messages"]): string {
  const user = messages.find((m) => m.role === "user");
  if (!user) return "";
  if (typeof user.content === "string") return user.content;
  const text = user.content.find((b) => b.type === "text");
  return typeof text?.text === "string" ? text.text : "";
}

// cc_version=<version>.<suffix>: the suffix samples UTF-16 units 4, 7 and 20
// of the first user text.
function billingBlock(messages: MessagesBody["messages"]): string {
  const text = firstUserText(messages);
  const sampled = [4, 7, 20].map((i) => (i < text.length ? text[i] : "0")).join("");
  const suffix = createHash("sha256").update(`${BILLING_SALT}${sampled}${CC_VERSION}`).digest("hex").slice(0, 3);
  return `x-anthropic-billing-header: cc_version=${CC_VERSION}.${suffix}; cc_entrypoint=cli; cch=00000;`;
}

function shapeBody(body: MessagesBody): MessagesBody {
  const own: Block[] =
    body.system === undefined ? [] : typeof body.system === "string" ? [{ type: "text", text: body.system }] : body.system;
  return {
    ...body,
    system: [{ type: "text", text: billingBlock(body.messages) }, { type: "text", text: CC_IDENTITY }, ...own],
  };
}

function headers(token: string): Record<string, string> {
  return {
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": `claude-cli/${CC_VERSION} (external, cli)`,
    "anthropic-beta": BETAS.join(","),
    "anthropic-dangerous-direct-browser-access": "true",
    "anthropic-version": "2023-06-01",
    "x-app": "cli",
    "x-client-request-id": randomUUID(),
    "x-claude-code-session-id": SESSION_ID,
    "x-stainless-lang": "js",
    "x-stainless-retry-count": "0",
    "x-stainless-runtime": "node",
    "x-stainless-timeout": "600",
  };
}

export class ClaudeError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`Messages API ${status}: ${body.slice(0, 400)}`);
  }
}

/**
 * POST /v1/messages and return the successful response. A 429 with a
 * retry-after cools the account down in the store and moves to the next one;
 * a 401 gets one claimed refresh.
 */
async function post(body: MessagesBody, attempts = 4): Promise<Response> {
  const payload = JSON.stringify(shapeBody(body));
  let token: AccessToken = await auth.getAccessToken();
  let refreshed = false;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: headers(token.accessToken),
      body: payload,
    });
    const resHeaders = Object.fromEntries(res.headers.entries());
    await auth.recordQuotaHeaders({ accessToken: token.accessToken, headers: resHeaders }).catch(() => null);
    if (res.ok) {
      await auth.markUsed(token.accountId);
      return res;
    }
    const text = await res.text();
    if (res.status === 401 && !refreshed) {
      const next = await auth.handleUnauthorized({ accessToken: token.accessToken });
      if (next.retry && next.token) {
        token = next.token;
        refreshed = true;
        continue;
      }
    }
    const retryAfter = Number(res.headers.get("retry-after"));
    const retryable = res.status === 529 || res.status >= 500 || (res.status === 429 && retryAfter > 0);
    if (!retryable || attempt >= attempts) throw new ClaudeError(res.status, text);
    if (res.status === 429) {
      await auth.markRateLimited({ accountId: token.accountId, retryAfterMs: retryAfter * 1000 });
      token = await auth.getAccessToken();
    } else {
      await Bun.sleep(1000 * attempt);
    }
  }
}

/** The raw response bytes. */
export async function sendRaw(body: MessagesBody): Promise<Uint8Array> {
  return new Uint8Array(await (await post(body)).arrayBuffer());
}

/**
 * A streamed reply as the network delivered it: the SSE bytes in the chunks
 * they arrived in. The shadow replays these exact chunks through both
 * implementations, so chunk boundaries are part of what gets compared.
 */
export async function sendStream(body: MessagesBody): Promise<Uint8Array[]> {
  const res = await post({ ...body, stream: true });
  const chunks: Uint8Array[] = [];
  for await (const chunk of res.body!) chunks.push(chunk);
  return chunks;
}

export async function send(body: MessagesBody): Promise<any> {
  return JSON.parse(new TextDecoder().decode(await sendRaw(body)));
}

/**
 * One structured answer: the model must answer by calling `tool`. Opus 5.5
 * does not take a forced tool_choice, so the instruction is in the prompt and
 * a reply without the call gets one reminder.
 */
export async function answerWithTool<T>(
  model: string,
  system: string,
  user: string,
  tool: { name: string; description: string; input_schema: object },
): Promise<T> {
  const messages: any[] = [{ role: "user", content: `${user}\n\nAnswer by calling the ${tool.name} tool.` }];
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await send({
      model,
      max_tokens: 16_000,
      thinking: { type: "adaptive" },
      system: [{ type: "text", text: system }],
      tools: [tool],
      messages,
    });
    const call = response.content.find((b: any) => b.type === "tool_use" && b.name === tool.name);
    if (call) return call.input as T;
    messages.push({ role: "assistant", content: response.content }, { role: "user", content: `Call the ${tool.name} tool now.` });
  }
  throw new Error(`the model did not call ${tool.name}`);
}
