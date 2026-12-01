// The coordinating agent. A script groups records by fingerprint; the
// coordinator is called only for new kinds of record. It decides whether a
// new fingerprint belongs to a bug a thread already owns (the same bug can
// leave several keys) or is a new bug, and it reads every legacy change to
// decide whether the port has to mirror it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_MODEL } from "./agent.ts";
import { answerWithTool } from "./claude.ts";
import { family } from "./compare.ts";
import { ROOT } from "./impls.ts";
import type { Thread } from "./threads.ts";
import type { Cluster } from "./triage.ts";

export interface LinkDecision {
  key: string;
  /** An existing thread id, "new", or "same:<key>" for the new thread of another key in the batch. */
  thread: string;
  title?: string;
  reason: string;
}

function forcedTool<T>(system: string, user: string, tool: { name: string; description: string; input_schema: object }): Promise<T> {
  return answerWithTool<T>(AGENT_MODEL, system, user, tool);
}

function threadSummary(t: Thread): Record<string, unknown> {
  return {
    id: t.id,
    kind: t.kind,
    status: t.status,
    title: t.title,
    fingerprint: t.fingerprint ? { family: family(t.fingerprint), legacy_len: t.fingerprint.legacy_len, port_len: t.fingerprint.port_len, first_diff_byte: t.fingerprint.first_diff_byte } : undefined,
    keys: t.keys.length,
    stratum: t.stratum,
    root_cause: t.fixes.at(-1)?.root_cause,
    drift: t.drift?.summary,
    exemption: t.exemption,
    notes: t.notes.slice(-4),
  };
}

const SYSTEM = `You coordinate parity work on the Rust port of a gateway service; the legacy TypeScript service is the definition of correct. Production shadows live traffic through both and records, for each request, only a text-free fingerprint of the first difference: step, piece, byte lengths, first differing byte and how the lengths relate, plus feature flags of the request. A script groups records by fingerprint key (step, piece, first differing byte, length difference) and calls you only for keys it has not seen before.

One bug often leaves several keys: the same missing escape or reordering lands at different offsets in different requests, and the length relation can vary too (a wrong number can have more digits for one request and as many for another; lost events can show as a missing piece or as a different label). Link a new key to an existing thread when it is most likely the same bug: same step and piece, a distinguishing feature flag in common, a root cause that explains it, or a thread whose fix did not fully remove the bug. Several workers run at once, so two threads for one bug waste a worker; two bugs in one thread get caught later, when the thread's fix leaves some of its keys on traffic. Open a new thread when it is most likely a different bug. Never link a key to a thread of a different step or piece unless that thread's notes or root cause explain why. Give every new thread a short title that names the symptom (not a guess at the fix).`;

/** Link each new cluster to a thread or open a new one. */
export async function linkNewClusters(clusters: Cluster[], threads: Thread[]): Promise<LinkDecision[]> {
  const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
  const user = `New fingerprint keys this pass:
${JSON.stringify(
  clusters.map((c) => ({
    key: c.key,
    family: family(c.fingerprint),
    requests: c.count,
    share: Number(c.share.toFixed(3)),
    stratum: c.stratum,
    shapes: c.samples,
  })),
  null,
  1,
)}

Threads so far:
${JSON.stringify(threads.map(threadSummary), null, 1)}

The memory every agent reads (AGENTS.md):
${agents}

Decide for every new key.`;
  const out = await forcedTool<{ decisions: LinkDecision[] }>(SYSTEM, user, {
    name: "triage",
    description: "Record a decision for every new key.",
    input_schema: {
      type: "object",
      properties: {
        decisions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              thread: {
                type: "string",
                description: 'An existing thread id; "new" to open a thread; or "same:<key>" to put this key in the new thread opened for another key of this batch.',
              },
              title: { type: "string", description: "For a new thread: the symptom, at most 70 characters." },
              reason: { type: "string", description: "One sentence." },
            },
            required: ["key", "thread", "reason"],
          },
        },
      },
      required: ["decisions"],
    },
  });
  const known = new Set(threads.map((t) => t.id));
  const batch = new Set(clusters.map((c) => c.key));
  const valid = (d: LinkDecision) => d.thread === "new" || known.has(d.thread) || (d.thread.startsWith("same:") && batch.has(d.thread.slice(5)));
  return clusters.map(
    (c) =>
      out.decisions.find((d) => d.key === c.key && valid(d)) ?? {
        key: c.key,
        thread: "new",
        title: `${family(c.fingerprint)}`,
        reason: "the coordinator gave no valid decision for this key",
      },
  );
}

export interface DriftReview {
  needs_port: boolean;
  title: string;
  summary: string;
}

/** The daily read of merged legacy changes: does the port have to mirror this one? */
export async function reviewLegacyChange(log: string, diff: string): Promise<DriftReview> {
  return forcedTool<DriftReview>(
    `You review changes merged into the legacy service, the definition of correct for a Rust port that must match it byte for byte at every step. For each change decide whether the port must mirror it, and if so describe precisely what behavior changed (inputs affected, steps and pieces whose output changes), so a worker can port it without guessing.`,
    `Commits:\n${log}\n\nDiff of legacy/:\n${diff}`,
    {
      name: "drift",
      description: "Record the review of this legacy change.",
      input_schema: {
        type: "object",
        properties: {
          needs_port: { type: "boolean" },
          title: { type: "string", description: "Short title for the parity thread, at most 70 characters." },
          summary: { type: "string", description: "What changed in behavior, for the worker." },
        },
        required: ["needs_port", "title", "summary"],
      },
    },
  );
}
