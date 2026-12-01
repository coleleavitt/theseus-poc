// One shadow pass: production traffic through the legacy pipeline and the
// port side by side, with the production config. The model runs once per
// request, on the serving side's prompt, and its stream is replayed, in the
// chunks it arrived in, through every output path. Only text-free
// fingerprints and request features are kept.
//
// During a cutover the port serves a share of the traffic and the legacy
// service becomes its shadow. Either way only the serving side's usage is
// billed, so a request is counted once.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ClaudeError, sendStream } from "./claude.ts";
import { crashDivergence, family, fingerprint, firstDivergence, type Divergence, type Fingerprint } from "./compare.ts";
import {
  legacyPost,
  legacyPre,
  loadLegacy,
  portPost,
  portPre,
  PRODUCTION_CONFIG,
  ROOT,
  upstreamBody,
  VAR_DIR,
  type Build,
  type RunResult,
} from "./impls.ts";
import { generate, matches, type FeatureFlag, type Features, type Release } from "./traffic.ts";

export type Side = "legacy" | "port";

export interface ShadowRecord {
  id: string;
  pass: number;
  build: string;
  features: Features;
  served_by: Side;
  outcome: "match" | "diff" | "exempt" | "error";
  fingerprint?: Fingerprint;
  /** Control builds (without the fixes being verified): fingerprint key, or null for a match. */
  controls: Record<string, string | null>;
  model_called: boolean;
  /** Upstream failure: status and error type only. */
  error?: string;
}

export type Model = (body: string) => Promise<Uint8Array[]>;

export const liveModel: Model = (body) => sendStream(JSON.parse(body));

export interface Exemption {
  thread: string;
  family: string;
  stratum: FeatureFlag[];
  reason: string;
  approved_by: string;
}

export const EXEMPTIONS = join(ROOT, "parity", "exemptions.json");

export function loadExemptions(): Exemption[] {
  return existsSync(EXEMPTIONS) ? JSON.parse(readFileSync(EXEMPTIONS, "utf8")) : [];
}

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

function safeErrorType(body: string): string {
  try {
    return JSON.parse(body)?.error?.type ?? "unknown";
  } catch {
    return "unknown";
  }
}

function billingPiece(r: RunResult): string | null {
  return r.ok ? (r.steps.find((s) => s.step === "count_usage")?.pieces.find((p) => p.label === "billing")?.text ?? null) : null;
}

interface Compared {
  divergence: Divergence | null;
  controls: Record<string, string | null>;
  modelCalled: boolean;
  billing: string | null;
  error?: string;
}

/** Compare one request on the primary build and every control build; the first divergence is all a build records. */
export async function compareRequest(
  raw: Uint8Array,
  stream: boolean,
  primary: Build,
  controls: Build[],
  servedBy: Side,
  model: Model,
): Promise<Compared> {
  const legacy = await loadLegacy();
  const L = legacyPre(legacy, raw, PRODUCTION_CONFIG);
  if (!L.ok) return { divergence: null, controls: {}, modelCalled: false, billing: null, error: `legacy crashed: ${L.crash}` };
  const builds = [primary, ...controls];
  const pres = await Promise.all(builds.map((b) => portPre(b.binary, raw, PRODUCTION_CONFIG)));
  const preDiffs = pres.map((p) => (p.ok ? firstDivergence(L.steps, p.steps) : crashDivergence("pre", p.crash!)));
  const serving = servedBy === "port" ? pres[0]! : L;
  const upstream = serving.ok ? upstreamBody(serving.steps) : null;
  const result = (diffs: (Divergence | null)[], modelCalled: boolean, billing: string | null, error?: string): Compared => ({
    divergence: diffs[0]!,
    controls: Object.fromEntries(controls.map((b, i) => [b.id, diffs[i + 1] ? fingerprint(diffs[i + 1]!).key : null])),
    modelCalled,
    billing,
    error,
  });
  // A rejected request never reaches the model. A request that already
  // diverged everywhere records nothing more, so it does not need the model
  // either, unless the port is the one serving it.
  if (upstream === null || (servedBy === "legacy" && preDiffs.every((d) => d !== null))) {
    return result(preDiffs, false, null);
  }
  let chunks: Uint8Array[];
  try {
    chunks = await model(upstream);
  } catch (e) {
    const error = e instanceof ClaudeError ? `upstream ${e.status} ${safeErrorType(e.body)}` : `upstream ${String(e).slice(0, 120)}`;
    return result(preDiffs, true, null, error);
  }
  const LO = legacyPost(legacy, chunks, stream);
  if (!LO.ok) return result(preDiffs, true, null, `legacy crashed: ${LO.crash}`);
  const posts = await Promise.all(builds.map((b, i) => (preDiffs[i] === null || (i === 0 && servedBy === "port") ? portPost(b.binary, chunks, stream) : null)));
  const diffs = preDiffs.map((d, i) => {
    if (d !== null) return d;
    const p = posts[i]!;
    return p.ok ? firstDivergence(LO.steps, p.steps) : crashDivergence("post", p.crash!);
  });
  const billing = servedBy === "port" ? (posts[0] ? billingPiece(posts[0]) : null) : billingPiece(LO);
  return result(diffs, true, billing);
}

export interface PassOptions {
  pass: number;
  n: number;
  seed: number;
  primary: Build;
  controls: Build[];
  boost: FeatureFlag[][];
  releases: ReadonlySet<Release>;
  /** Percent of requests the port serves (0 before the cutover). */
  portShare: number;
  concurrency?: number;
  model?: Model;
}

export interface PassResult {
  records: ShadowRecord[];
  billed: number;
  modelReplies: number;
}

function servedBy(id: string, share: number): Side {
  const bucket = createHash("sha256").update(id).digest().readUInt16BE(0) % 100;
  return bucket < share ? "port" : "legacy";
}

const LEDGER = join(VAR_DIR, "ledger.jsonl");

export async function shadowPass(opts: PassOptions): Promise<PassResult> {
  const traffic = generate(opts.n, opts.seed, opts.boost, opts.releases);
  const model = opts.model ?? liveModel;
  const exemptions = loadExemptions();
  const encoder = new TextEncoder();
  const billed: string[] = [];
  let modelReplies = 0;
  const records = await pool(traffic, opts.concurrency ?? 6, async (req): Promise<ShadowRecord> => {
    const raw = encoder.encode(JSON.stringify(req.body));
    const side = servedBy(req.id, opts.portShare);
    const c = await compareRequest(raw, req.body.stream === true, opts.primary, opts.controls, side, model);
    if (c.modelCalled && !c.error) modelReplies++;
    if (c.billing !== null) billed.push(JSON.stringify({ pass: opts.pass, request: req.id, served_by: side, billing: JSON.parse(c.billing) }));
    const base = { id: req.id, pass: opts.pass, build: opts.primary.id, features: req.features, served_by: side, controls: c.controls, model_called: c.modelCalled };
    if (c.error) return { ...base, outcome: "error", error: c.error };
    if (!c.divergence) return { ...base, outcome: "match" };
    const fp = fingerprint(c.divergence);
    const exempt = exemptions.some((e) => e.family === family(fp) && matches(req.features, e.stratum));
    return { ...base, outcome: exempt ? "exempt" : "diff", fingerprint: fp };
  });
  mkdirSync(join(VAR_DIR, "records"), { recursive: true });
  appendFileSync(join(VAR_DIR, "records", `pass-${opts.pass}.jsonl`), records.map((r) => JSON.stringify(r) + "\n").join(""));
  if (billed.length) appendFileSync(LEDGER, billed.join("\n") + "\n");
  return { records, billed: billed.length, modelReplies };
}

/** Requests billed more than once anywhere in the ledger: must stay empty. */
export function doubleBilled(): string[] {
  if (!existsSync(LEDGER)) return [];
  const seen = new Set<string>();
  const twice: string[] = [];
  for (const line of readFileSync(LEDGER, "utf8").split("\n").filter(Boolean)) {
    const { request } = JSON.parse(line);
    if (seen.has(request)) twice.push(request);
    seen.add(request);
  }
  return twice;
}
