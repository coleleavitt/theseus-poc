// The legacy pipeline over the corpus, in one long-lived process: every
// request through the steps before the model, and, for requests that reach
// the model, its reply through the output steps. Prints per-request times.
//
//   bun run bench/legacy.ts [rounds]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { post, pre } from "../legacy/pipeline.ts";
import { loadConfig, PRODUCTION_CONFIG, VAR_DIR } from "../src/impls.ts";

const rounds = Number(process.argv[2] ?? 10);
const config = loadConfig(PRODUCTION_CONFIG);
const encoder = new TextEncoder();
const corpus = readFileSync(join(VAR_DIR, "bench", "corpus.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => {
    const c = JSON.parse(l);
    return { raw: encoder.encode(c.request), stream: c.stream as boolean, reply: c.reply ? (c.reply as string[]).map((s) => encoder.encode(s)) : null, cls: c.class as string };
  });

const times: Record<string, number[]> = { pre: [], post: [] };
const byClass: Record<string, number[]> = {};
let pieces = 0;
// Warm-up: one untimed round, so the JIT has compiled the hot paths.
for (let round = 0; round <= rounds; round++) {
  for (const c of corpus) {
    const t0 = performance.now();
    const steps = pre(c.raw, config);
    const t1 = performance.now();
    let t2 = t1;
    if (c.reply) {
      const out = post(c.reply, { stream: c.stream });
      t2 = performance.now();
      pieces += out.length;
    }
    pieces += steps.length;
    if (round === 0) continue;
    times.pre!.push(t1 - t0);
    if (c.reply) times.post!.push(t2 - t1);
    (byClass[c.cls] ??= []).push(t2 - t0);
  }
}
console.log(JSON.stringify({ impl: "legacy", requests: corpus.length, rounds, pieces, times, byClass }));
