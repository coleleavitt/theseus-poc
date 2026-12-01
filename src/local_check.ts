// The inner loop: run an input the agent wrote (a request, and optionally the
// model reply to replay) through both implementations with a mocked model,
// and show every difference in full. Seconds per hypothesis, no real traffic.
//
//   bun run local-check <request.json> [reply.json] [--build current|baseline|<build id>]
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crashDivergence, fingerprint, firstDivergence, type Divergence, type Fingerprint } from "./compare.ts";
import { buildDir, buildPort, legacyPost, legacyPre, runPort, type RunResult } from "./impls.ts";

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

/** `request` as an object is serialized with JSON.stringify; a string is sent byte for byte. */
export async function localCheck(opts: {
  request: unknown;
  reply?: unknown;
  binary: string;
}): Promise<LocalCheckResult> {
  const raw = encoder.encode(typeof opts.request === "string" ? opts.request : JSON.stringify(opts.request));
  const legacy = legacyPre(raw);
  if (!legacy.ok) return { match: false, fingerprint: null, report: `legacy pipeline crashed (input not representative): ${legacy.crash}` };
  const port = await runPort(opts.binary, "pre", raw);
  const pre = stepReport(legacy, port, "pre");
  const lines = ["pre-model steps:", ...pre.lines];
  let first = pre.first;
  if (legacy.upstream === null) {
    lines.push("(validation rejected the request: no model call, no output steps)");
  } else {
    const replyValue = opts.reply ?? defaultReply(legacy.upstream.model);
    const reply = encoder.encode(typeof replyValue === "string" ? replyValue : JSON.stringify(replyValue));
    const legacyOut = legacyPost(reply);
    if (!legacyOut.ok) {
      lines.push(`legacy output step crashed (reply not representative): ${legacyOut.crash}`);
    } else {
      const portOut = await runPort(opts.binary, "post", reply);
      const post = stepReport(legacyOut, portOut, "post");
      lines.push(`output steps (mock reply${opts.reply ? "" : ": default text reply"}):`, ...post.lines);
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

export async function resolveBinary(build: string): Promise<string> {
  if (build === "current") {
    const b = await buildPort();
    if (!b.ok) throw new Error(`cargo build failed:\n${b.output}`);
    return b.binary;
  }
  const id = build === "baseline" ? readFileSync(join(import.meta.dir, "..", "var", "baseline"), "utf8").trim() : build;
  const binary = join(buildDir(id), "port");
  if (!existsSync(binary)) throw new Error(`no binary for build ${id}`);
  return binary;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const buildAt = args.indexOf("--build");
  const build = buildAt >= 0 ? args.splice(buildAt, 2)[1]! : "current";
  const [requestPath, replyPath] = args;
  if (!requestPath) {
    console.error("usage: bun run local-check <request.json> [reply.json] [--build current|baseline|<id>]");
    process.exit(2);
  }
  const result = await localCheck({
    request: readFileSync(requestPath, "utf8"),
    reply: replyPath ? readFileSync(replyPath, "utf8") : undefined,
    binary: await resolveBinary(build),
  });
  console.log(result.report);
  process.exit(result.match ? 0 : 1);
}
