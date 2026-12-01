// One shadow pass: production traffic through the legacy pipeline and the
// port side by side. The model runs once per request, on the legacy
// pipeline's prompt, and its exact reply bytes are replayed through both
// output paths. Only text-free fingerprints and request features are kept.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ClaudeError, sendRaw, type MessagesBody } from "./claude.ts";
import { crashDivergence, fingerprint, firstDivergence, type Divergence, type Fingerprint } from "./compare.ts";
import { legacyPost, legacyPre, runPort, VAR_DIR } from "./impls.ts";
import { generate, type FeatureFlag, type Features } from "./traffic.ts";

export interface ShadowRecord {
  id: string;
  pass: number;
  build: string;
  features: Features;
  outcome: "match" | "diff" | "error";
  fingerprint?: Fingerprint;
  model_called: boolean;
  /** Upstream failure: status and error type only. */
  error?: string;
}

export type Model = (body: MessagesBody) => Promise<Uint8Array>;

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/** Compare one request; the first divergence is all a request records. */
export async function compareRequest(
  raw: Uint8Array,
  binary: string,
  model: Model,
): Promise<{ divergence: Divergence | null; modelCalled: boolean; error?: string }> {
  const legacy = legacyPre(raw);
  if (!legacy.ok) return { divergence: null, modelCalled: false, error: `legacy crashed: ${legacy.crash}` };
  const port = await runPort(binary, "pre", raw);
  if (!port.ok) return { divergence: crashDivergence("pre", port.crash!), modelCalled: false };
  const pre = firstDivergence(legacy.steps, port.steps);
  // The customer gets the legacy response either way; a request that already
  // diverged records nothing more, so it does not need the model.
  if (pre || legacy.upstream === null) return { divergence: pre, modelCalled: false };
  let reply: Uint8Array;
  try {
    reply = await model(legacy.upstream as MessagesBody);
  } catch (e) {
    const error = e instanceof ClaudeError ? `upstream ${e.status} ${safeErrorType(e.body)}` : `upstream ${String(e).slice(0, 120)}`;
    return { divergence: null, modelCalled: true, error };
  }
  const legacyOut = legacyPost(reply);
  if (!legacyOut.ok) return { divergence: null, modelCalled: true, error: `legacy crashed: ${legacyOut.crash}` };
  const portOut = await runPort(binary, "post", reply);
  if (!portOut.ok) return { divergence: crashDivergence("post", portOut.crash!), modelCalled: true };
  return { divergence: firstDivergence(legacyOut.steps, portOut.steps), modelCalled: true };
}

function safeErrorType(body: string): string {
  try {
    return JSON.parse(body)?.error?.type ?? "unknown";
  } catch {
    return "unknown";
  }
}

export interface PassOptions {
  pass: number;
  n: number;
  seed: number;
  binary: string;
  build: string;
  boost?: FeatureFlag[][];
  concurrency?: number;
  model?: Model;
}

export async function shadowPass(opts: PassOptions): Promise<ShadowRecord[]> {
  const traffic = generate(opts.n, opts.seed, opts.boost ?? []);
  const model = opts.model ?? sendRaw;
  const encoder = new TextEncoder();
  const records = await pool(traffic, opts.concurrency ?? 6, async (req): Promise<ShadowRecord> => {
    const raw = encoder.encode(JSON.stringify(req.body));
    const { divergence, modelCalled, error } = await compareRequest(raw, opts.binary, model);
    const base = { id: req.id, pass: opts.pass, build: opts.build, features: req.features, model_called: modelCalled };
    if (error) return { ...base, outcome: "error", error };
    if (divergence) return { ...base, outcome: "diff", fingerprint: fingerprint(divergence) };
    return { ...base, outcome: "match" };
  });
  mkdirSync(join(VAR_DIR, "records"), { recursive: true });
  appendFileSync(join(VAR_DIR, "records", `pass-${opts.pass}.jsonl`), records.map((r) => JSON.stringify(r) + "\n").join(""));
  return records;
}
