// The benchmark corpus: harness traffic (every request class, both
// releases shipped) with, for each request the legacy service sends to the
// model, one of three streams captured from the real API, in the chunks the
// network delivered. Both benchmarks read the same file.
//
//   bun run bench/corpus.ts [requests] [seed]   -> var/bench/corpus.jsonl
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pre } from "../legacy/pipeline.ts";
import { loadConfig, PRODUCTION_CONFIG, ROOT, upstreamBody, VAR_DIR } from "../src/impls.ts";
import { generate } from "../src/traffic.ts";

const n = Number(process.argv[2] ?? 2000);
const seed = Number(process.argv[3] ?? 7000);
const streams = ["tool", "thinking", "text"].map((name) => JSON.parse(readFileSync(join(ROOT, "bench", "streams", `${name}.json`), "utf8")) as string[]);
const config = loadConfig(PRODUCTION_CONFIG);
const encoder = new TextEncoder();
const lines = generate(n, seed, [], new Set(["service_tier"])).map((r, i) => {
  const request = JSON.stringify(r.body);
  const reachesModel = upstreamBody(pre(encoder.encode(request), config)) !== null;
  const cls = r.features.oversized ? "oversized" : r.features.invalid || r.features.screened ? "rejected" : "chat";
  return JSON.stringify({ request, stream: r.body.stream === true, reply: reachesModel ? streams[i % 3] : null, class: cls });
});
mkdirSync(join(VAR_DIR, "bench"), { recursive: true });
writeFileSync(join(VAR_DIR, "bench", "corpus.jsonl"), lines.join("\n") + "\n");
console.log(`${lines.length} requests -> var/bench/corpus.jsonl`);
