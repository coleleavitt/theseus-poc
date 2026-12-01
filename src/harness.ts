// The outer loop: shadow a pass of traffic, verify merged fixes against it,
// open threads for novel fingerprints, and hand the biggest open one to a
// worker. One dispatch per pass, because the biggest cluster can hide the
// ones behind it.
//
//   bun run harness [--passes 8] [--requests 40] [--seed 1000] [--auto-approve]
//   bun run shadow  [--requests 40] [--seed 1000]          (one pass, no workers)
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_MODEL, Worker, type Submission, type WorkerOutcome } from "./agent.ts";
import { buildPort, ROOT, VAR_DIR } from "./impls.ts";
import { discardPortChanges, engineerReview, FIXTURES_DIR, git, outsideChanges, portDiff } from "./review.ts";
import { shadowPass, type ShadowRecord } from "./shadow.ts";
import { loadThreads, saveThreads, threadLog, type Thread } from "./threads.ts";
import { matches, TRAFFIC_MODEL } from "./traffic.ts";
import { clusters, formatClusters, summarize, type Cluster } from "./triage.ts";

const STEP_ORDER: Record<string, number> = {
  pre: 0,
  validate: 0,
  resolve_settings: 1,
  build_prompt: 2,
  post: 3,
  process_output: 3,
  count_usage: 4,
};

interface Options {
  passes: number;
  requests: number;
  seed: number;
  autoApprove: boolean;
  minStratum: number;
  cleanPasses: number;
  maxAttempts: number;
  workers: boolean;
}

function parseArgs(argv: string[], workers: boolean): Options {
  const value = (flag: string, fallback: number) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? Number(argv[i + 1]) : fallback;
  };
  return {
    passes: workers ? value("--passes", 8) : 1,
    requests: value("--requests", 40),
    seed: value("--seed", 1000),
    autoApprove: argv.includes("--auto-approve"),
    minStratum: value("--min-stratum", 3),
    cleanPasses: value("--clean-passes", 1),
    maxAttempts: value("--max-attempts", 2),
    workers,
  };
}

const HISTORY = join(VAR_DIR, "history.jsonl");

function nextPass(): number {
  if (!existsSync(HISTORY)) return 1;
  return readFileSync(HISTORY, "utf8").split("\n").filter(Boolean).length + 1;
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

/** Requests of the thread's stratum that got past the thread's step. */
function reachedPast(thread: Thread, records: ShadowRecord[]): number {
  const step = STEP_ORDER[thread.fingerprint.step] ?? 0;
  return records.filter(
    (r) =>
      matches(r.features, thread.stratum) &&
      (r.outcome === "match" || (r.outcome === "diff" && (STEP_ORDER[r.fingerprint!.step] ?? 0) > step)),
  ).length;
}

/** Did requests in the thread's stratum get past the thread's step without its fingerprint? */
function verify(thread: Thread, records: ShadowRecord[], opts: Options, pass: number): void {
  const hits = records.filter((r) => r.fingerprint?.key === thread.key);
  if (hits.length > 0) {
    thread.status = "open";
    thread.reopened++;
    thread.clean_passes = 0;
    threadLog(thread.key, "outer loop", `pass ${pass}: the fingerprint is still on live traffic after the fix (${hits.length} requests on build ${hits[0]!.build}). Reopened.`);
    return;
  }
  const reached = reachedPast(thread, records);
  if (reached < opts.minStratum) {
    threadLog(thread.key, "outer loop", `pass ${pass}: only ${reached} requests of stratum [${thread.stratum.join(", ")}] got past ${thread.fingerprint.step}; waiting for more traffic.`);
    return;
  }
  thread.clean_passes++;
  threadLog(thread.key, "outer loop", `pass ${pass}: fingerprint absent; ${reached} requests of stratum [${thread.stratum.join(", ")}] got past ${thread.fingerprint.step} clean.`);
  if (thread.clean_passes >= opts.cleanPasses) {
    thread.status = "closed";
    threadLog(thread.key, "outer loop", `closed after ${thread.clean_passes} clean pass(es).`);
  }
}

/**
 * An open thread whose fingerprint is gone although its stratum got past the
 * step: another thread's fix covered the same root cause.
 */
function closeCovered(threads: Record<string, Thread>, found: Cluster[], records: ShadowRecord[], opts: Options, pass: number): string[] {
  const closed: string[] = [];
  for (const t of Object.values(threads)) {
    if (t.status !== "open" || found.some((c) => c.key === t.key)) continue;
    const reached = reachedPast(t, records);
    if (reached < opts.minStratum) continue;
    const fixes = Object.values(threads).filter((o) => o.commit && o.status !== "open").map((o) => `${o.commit} (${o.key})`);
    t.status = "closed";
    closed.push(t.key);
    threadLog(t.key, "coordinator", `pass ${pass}: fingerprint gone without a fix of its own; ${reached} requests of stratum [${t.stratum.join(", ")}] got past ${t.fingerprint.step} clean. Covered by another thread's fix: ${fixes.join(", ")}. Closed.`);
  }
  return closed;
}

function triage(found: Cluster[], threads: Record<string, Thread>, pass: number): void {
  for (const c of found) {
    let t = threads[c.key];
    if (!t) {
      t = threads[c.key] = {
        key: c.key,
        status: "open",
        fingerprint: c.fingerprint,
        stratum: c.stratum,
        opened_pass: pass,
        last_seen_pass: pass,
        hits: 0,
        attempts: 0,
        reopened: 0,
        clean_passes: 0,
      };
      threadLog(c.key, "coordinator", `opened: ${c.fingerprint.step} / ${c.fingerprint.piece} (${c.fingerprint.relation}), ${c.count} requests (${pct(c.share)}), stratum [${c.stratum.join(", ")}].\n\n\`\`\`json\n${JSON.stringify(c.fingerprint)}\n\`\`\``);
    } else if (t.status === "closed") {
      t.status = "open";
      t.reopened++;
      t.clean_passes = 0;
      threadLog(c.key, "coordinator", `pass ${pass}: regression, the fingerprint is back (${c.count} requests). Reopened.`);
    }
    t.hits += c.count;
    t.last_seen_pass = pass;
    t.fingerprint = c.fingerprint;
    if (c.stratum.length < t.stratum.length) t.stratum = c.stratum;
  }
}

function appendToAgentsMd(section: "## Rules learned from review" | "## Fixes so far", line: string): void {
  const path = join(ROOT, "AGENTS.md");
  const text = readFileSync(path, "utf8");
  const start = text.indexOf(section) + section.length;
  const next = text.indexOf("\n## ", start);
  const end = next < 0 ? text.length : next;
  const body = text.slice(start, end).trimEnd();
  writeFileSync(path, `${text.slice(0, start)}${body}\n${line}\n${next < 0 ? "" : "\n" + text.slice(next + 1)}`);
}

async function merge(thread: Thread, s: Submission, reviewer: string, pass: number): Promise<void> {
  mkdirSync(FIXTURES_DIR, { recursive: true });
  const fixture = { key: thread.key, fingerprint: thread.fingerprint, root_cause: s.root_cause, request: s.repro_request, reply: s.repro_reply };
  writeFileSync(join(FIXTURES_DIR, `${thread.key}.json`), JSON.stringify(fixture, null, 2) + "\n");
  appendToAgentsMd("## Fixes so far", `- \`${thread.key}\` (${thread.fingerprint.step} / ${thread.fingerprint.piece}): ${s.root_cause}`);
  await git("add", "-A", "--", "port", "AGENTS.md");
  await git(
    "commit",
    "--quiet",
    "-m",
    `port: ${s.title.replace(/\.$/, "").slice(0, 72)}`,
    "-m",
    `${s.fix_summary}\n\nRoot cause: ${s.root_cause}\nFingerprint: ${thread.key} (${thread.fingerprint.step} / ${thread.fingerprint.piece} / ${thread.fingerprint.relation})\nRegression fixture: port/tests/fixtures/${thread.key}.json\nReviewed-by: ${reviewer}`,
  );
  const commit = await git("rev-parse", "--short", "HEAD");
  const build = await buildPort();
  if (!build.ok) throw new Error(`merged ${commit} does not build:\n${build.output}`);
  thread.status = "merged";
  thread.commit = commit;
  thread.fixed_build = build.id;
  thread.clean_passes = 0;
  threadLog(thread.key, "merge", `pass ${pass}: merged ${commit} (${reviewer}); build ${build.id} deployed to the shadow. Watching live traffic for the fingerprint.`);
}

async function dispatch(thread: Thread, cluster: Cluster, baseline: { id: string; binary: string }, opts: Options, pass: number): Promise<string> {
  writeFileSync(join(VAR_DIR, "baseline"), baseline.id);
  threadLog(thread.key, "coordinator", `assigned a worker (${AGENT_MODEL}, attempt ${thread.attempts + 1}) on build ${baseline.id}.`);
  console.log(`\n  dispatch: worker on ${thread.key} (${cluster.fingerprint.step} / ${cluster.fingerprint.piece}), ${AGENT_MODEL}`);
  const worker = new Worker(thread, cluster, baseline);
  const started = Date.now();
  const cost = () => {
    const u = worker.usage;
    return `${worker.turns} turns, ${((Date.now() - started) / 1000).toFixed(0)} s, ${u.input + u.cache_read + u.cache_write} input tokens (${u.cache_read} cached), ${u.output} output`;
  };
  let outcome: WorkerOutcome = await worker.start();
  for (let round = 0; outcome.status === "submitted" && round < 2; round++) {
    const s = outcome.submission!;
    threadLog(thread.key, "worker", `submitted (${cost()}).\n\nRoot cause: ${s.root_cause}\n\nFix: ${s.fix_summary}`);
    const outside = await outsideChanges();
    const diff = await portDiff();
    const decision = outside.length
      ? { approved: false, reviewer: "merge check", reason: `the change touches files outside port/: ${outside.join(", ")}` }
      : engineerReview(diff, `Thread ${thread.key}\nRoot cause: ${s.root_cause}\nFix: ${s.fix_summary}`, opts.autoApprove);
    if (decision.approved) {
      await merge(thread, s, decision.reviewer, pass);
      return `fixed ${thread.key} (${thread.commit}): ${cost()}`;
    }
    threadLog(thread.key, decision.reviewer, `rejected: ${decision.reason}`);
    appendToAgentsMd("## Rules learned from review", `- ${decision.reason}`);
    console.log(`  review: rejected (${decision.reason}); rule added to AGENTS.md, worker continues`);
    outcome = await worker.run(`An engineer rejected your fix: ${decision.reason}\nThe rule is now in AGENTS.md. Address it, then submit again.`);
  }
  thread.attempts++;
  const diff = await portDiff();
  writeFileSync(join(VAR_DIR, "agents", `${thread.key}-attempt${thread.attempts}.diff`), diff);
  await discardPortChanges();
  thread.status = thread.attempts >= opts.maxAttempts ? "stuck" : "open";
  threadLog(thread.key, "coordinator", `worker ended without a merged fix (${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ""}); its diff is in var/agents/. Thread ${thread.status}.`);
  return `worker on ${thread.key} failed (${outcome.status}): ${cost()}`;
}

export async function main(argv: string[], workers: boolean): Promise<void> {
  const opts = parseArgs(argv, workers);
  const dirty = await outsideChanges();
  if (dirty.length) throw new Error(`commit or stash these first; a worker may only change port/: ${dirty.join(", ")}`);
  mkdirSync(VAR_DIR, { recursive: true });
  const threads = loadThreads();
  const first = nextPass();
  console.log(`thesus: traffic model ${TRAFFIC_MODEL}, worker model ${AGENT_MODEL}, ${opts.requests} requests per pass`);
  for (let pass = first; pass < first + opts.passes; pass++) {
    const build = await buildPort();
    if (!build.ok) throw new Error(`the port does not build:\n${build.output}`);
    const watching = Object.values(threads).filter((t) => t.status === "merged");
    const open = Object.values(threads).filter((t) => t.status === "open");
    const started = Date.now();
    const records = await shadowPass({
      pass,
      n: opts.requests,
      seed: opts.seed + pass,
      binary: build.binary,
      build: build.id,
      boost: [...watching, ...open].map((t) => t.stratum),
    });
    const summary = summarize(records);
    const found = clusters(records);
    console.log(
      `\n=== pass ${pass}  build ${build.id}  match ${pct(summary.matchRate)} (${summary.matched}/${summary.compared})  model calls ${summary.modelCalls}  upstream errors ${summary.errors}  ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
    for (const t of watching) verify(t, records, opts, pass);
    triage(found, threads, pass);
    const covered = closeCovered(threads, found, records, opts, pass);
    console.log(formatClusters(found, (key) => threads[key]!.status));
    const closed = watching.filter((t) => t.status === "closed").map((t) => t.key);
    if (closed.length) console.log(`  closed (fingerprint gone from its stratum): ${closed.join(", ")}`);
    if (covered.length) console.log(`  closed (covered by another thread's fix): ${covered.join(", ")}`);
    let action = "none";
    const stillWatching = Object.values(threads).some((t) => t.status === "merged");
    if (opts.workers) {
      const target = found.find((c) => threads[c.key]!.status === "open");
      if (target) action = await dispatch(threads[target.key]!, target, build, opts, pass);
    }
    saveThreads(threads);
    appendFileSync(HISTORY, JSON.stringify({ pass, build: build.id, ...summary, clusters: found.map((c) => [c.key, c.count]), closed: [...closed, ...covered], action }) + "\n");
    if (found.length === 0 && !stillWatching && !Object.values(threads).some((t) => t.status === "open")) {
      console.log(`\nconverged: no divergences on build ${build.id} and every fix verified on live traffic.`);
      break;
    }
  }
  console.log("\npass  build       compared  match    clusters  action");
  for (const line of readFileSync(HISTORY, "utf8").split("\n").filter(Boolean)) {
    const h = JSON.parse(line);
    console.log(`${String(h.pass).padStart(4)}  ${h.build}  ${String(h.compared).padStart(8)}  ${pct(h.matchRate).padStart(6)}  ${String(h.clusters.length).padStart(8)}  ${h.action}`);
  }
  console.log("\nthreads:");
  for (const t of Object.values(threads)) {
    console.log(`  ${t.key}  ${t.status.padEnd(7)} ${t.fingerprint.step} / ${t.fingerprint.piece} (${t.fingerprint.relation})${t.commit ? `  fix ${t.commit}` : ""}`);
  }
}

if (import.meta.main) await main(process.argv.slice(2), process.argv.includes("--no-workers") ? false : true);
