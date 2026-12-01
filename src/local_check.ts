// The inner loop: run an input the agent wrote (a request, and optionally
// the model reply to replay) through both implementations with a fake
// model, and show every difference in full. Seconds per hypothesis.
//
// The fake model streams one SSE event per chunk unless the caller gives
// its own chunks, and the sandbox config stands in for production's.
//
//   bun run local-check <request.json> [reply.json] [--build current|<build id>] [--config <path>]
import { existsSync, readFileSync } from "node:fs";
import { crashDivergence, fingerprint, firstDivergence, type Divergence, type Fingerprint } from "./compare.ts";
import {
  buildBinary,
  buildPort,
  legacyPost,
  legacyPre,
  loadLegacy,
  portPost,
  portPre,
  SANDBOX_CONFIG,
  upstreamBody,
  type RunResult,
} from "./impls.ts";

export interface LocalCheckResult {
  match: boolean;
  /** What production would record for this input (first divergence), or null. */
  fingerprint: Fingerprint | null;
  report: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function defaultReply(model: unknown): Record<string, unknown> {
  return {
    id: "msg_local",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 2 },
  };
}

function sseEvent(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A Messages API response object as the SSE events the model would stream for it. */
export function toSseEvents(message: Record<string, any>): string[] {
  const { content = [], usage = {}, stop_reason = "end_turn", stop_sequence = null, ...rest } = message;
  const events = [
    sseEvent("message_start", {
      type: "message_start",
      message: { ...rest, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } },
    }),
  ];
  (content as any[]).forEach((block, index) => {
    const start = (content_block: unknown) => events.push(sseEvent("content_block_start", { type: "content_block_start", index, content_block }));
    const delta = (d: unknown) => events.push(sseEvent("content_block_delta", { type: "content_block_delta", index, delta: d }));
    switch (block.type) {
      case "text":
        start({ type: "text", text: "" });
        delta({ type: "text_delta", text: block.text });
        break;
      case "thinking":
        start({ type: "thinking", thinking: "", signature: "" });
        delta({ type: "thinking_delta", thinking: block.thinking });
        delta({ type: "signature_delta", signature: block.signature });
        break;
      case "tool_use":
      case "server_tool_use":
        start({ ...block, input: {} });
        delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) });
        break;
      default:
        start(block);
    }
    events.push(sseEvent("content_block_stop", { type: "content_block_stop", index }));
  });
  events.push(
    sseEvent("message_delta", { type: "message_delta", delta: { stop_reason, stop_sequence }, usage: { output_tokens: usage.output_tokens ?? 0 } }),
    sseEvent("message_stop", { type: "message_stop" }),
  );
  return events;
}

function hex(bytes: Uint8Array, from: number, n = 12): string {
  return [...bytes.slice(from, from + n)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
}

function show(text: string | null, at: number): string {
  if (text === null) return "(missing)";
  const bytes = encoder.encode(text);
  if (bytes.length <= 600) return decoder.decode(bytes);
  const from = Math.max(0, at - 120);
  return `…${decoder.decode(bytes.slice(from, at + 240))}…  (bytes ${from}..${Math.min(bytes.length, at + 240)} of ${bytes.length})`;
}

function describe(d: Divergence): string {
  if (d.relation === "crash") return `    port crashed: ${d.portText}`;
  const lines = [
    `    piece ${d.pieceIndex}/${d.pieceCount} "${d.label}": ${d.relation}, legacy ${d.legacyLen} B, port ${d.portLen} B, first difference at byte ${d.firstDiffByte}`,
  ];
  if (d.legacyText !== null && d.portText !== null) {
    lines.push(`    bytes at the difference: legacy ${hex(encoder.encode(d.legacyText), d.firstDiffByte)} | port ${hex(encoder.encode(d.portText), d.firstDiffByte)}`);
  }
  lines.push(`    legacy: ${show(d.legacyText, d.firstDiffByte)}`, `    port:   ${show(d.portText, d.firstDiffByte)}`);
  return lines.join("\n");
}

function stepReport(legacy: RunResult, port: RunResult, phase: string): { lines: string[]; first: Divergence | null } {
  if (!port.ok) {
    const d = crashDivergence(phase, port.crash!);
    return { lines: [`  ${phase}: PORT CRASHED`, describe(d)], first: d };
  }
  const lines: string[] = [];
  for (const step of legacy.steps) {
    const other = port.steps.find((s) => s.step === step.step);
    const d = firstDivergence([step], other ? [other] : []);
    lines.push(`  ${step.step.padEnd(17)} ${d ? "DIFF" : "MATCH"}`);
    if (d) lines.push(describe(d));
  }
  for (const extra of port.steps.filter((s) => !legacy.steps.some((l) => l.step === s.step))) {
    lines.push(`  ${extra.step.padEnd(17)} DIFF (the port ran a step the legacy service did not)`);
  }
  return { lines, first: firstDivergence(legacy.steps, port.steps) };
}

export interface LocalCheckInput {
  /** An object is serialized with JSON.stringify; a string is sent byte for byte. */
  request: unknown;
  /** A Messages API response object (or its JSON text), streamed one event per chunk. */
  reply?: unknown;
  /** The SSE stream as explicit chunks, replayed as given. Overrides `reply`. */
  replyChunks?: string[];
  binary: string;
  /** Checkout whose legacy pipeline is the reference (default: this one). */
  checkout?: string;
  config?: string;
}

export async function localCheck(opts: LocalCheckInput): Promise<LocalCheckResult> {
  const legacy = await loadLegacy(opts.checkout);
  const config = opts.config ?? SANDBOX_CONFIG;
  const text = typeof opts.request === "string" ? opts.request : JSON.stringify(opts.request);
  const raw = encoder.encode(text);
  const L = legacyPre(legacy, raw, config);
  if (!L.ok) return { match: false, fingerprint: null, report: `legacy pipeline crashed (input not representative): ${L.crash}` };
  const P = await portPre(opts.binary, raw, config);
  const pre = stepReport(L, P, "pre");
  const lines = ["pre-model steps:", ...pre.lines];
  let first = pre.first;
  const upstream = upstreamBody(L.steps);
  if (upstream === null) {
    lines.push("(the legacy pipeline rejected the request: no model call, no output steps)");
  } else {
    let stream = false;
    try {
      stream = JSON.parse(text)?.stream === true;
    } catch {}
    let chunks: Uint8Array[];
    if (opts.replyChunks) {
      chunks = opts.replyChunks.map((c) => encoder.encode(c));
    } else {
      const reply = typeof opts.reply === "string" ? JSON.parse(opts.reply) : (opts.reply ?? defaultReply(JSON.parse(upstream).model));
      chunks = toSseEvents(reply as Record<string, any>).map((e) => encoder.encode(e));
    }
    const LO = legacyPost(legacy, chunks, stream);
    if (!LO.ok) {
      lines.push(`legacy output steps crashed (reply not representative): ${LO.crash}`);
    } else {
      const PO = await portPost(opts.binary, chunks, stream);
      const post = stepReport(LO, PO, "post");
      const source = opts.replyChunks ? `${chunks.length} given chunks` : opts.reply ? "mock reply, one event per chunk" : "default text reply, one event per chunk";
      lines.push(`output steps (${source}, customer ${stream ? "streams" : "gets the message"}):`, ...post.lines);
      // Production calls the model only when the pre-model steps matched.
      first ??= post.first;
    }
  }
  const fp = first ? fingerprint(first) : null;
  lines.push(
    fp
      ? `fingerprint production would record: ${fp.key}  (${fp.step} / ${fp.piece} / ${fp.relation}, legacy ${fp.legacy_len} B, port ${fp.port_len} B, byte ${fp.first_diff_byte})`
      : "fingerprint production would record: none (MATCH)",
  );
  return { match: fp === null, fingerprint: fp, report: lines.join("\n") };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args.splice(at, 2)[1] : undefined;
  };
  const build = flag("--build") ?? "current";
  const config = flag("--config");
  const [requestPath, replyPath] = args;
  if (!requestPath) {
    console.error("usage: bun run local-check <request.json> [reply.json] [--build current|<id>] [--config <path>]");
    process.exit(2);
  }
  let binary: string;
  if (build === "current") {
    const b = await buildPort();
    if (!b.ok) throw new Error(`cargo build failed:\n${b.output}`);
    binary = b.binary;
  } else {
    binary = buildBinary(build);
    if (!existsSync(binary)) throw new Error(`no binary for build ${build}`);
  }
  const result = await localCheck({
    request: readFileSync(requestPath, "utf8"),
    reply: replyPath ? readFileSync(replyPath, "utf8") : undefined,
    binary,
    config,
  });
  console.log(result.report);
  process.exit(result.match ? 0 : 1);
}
