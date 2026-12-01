// The outer loop. Each pass shadows a sample of production traffic, checks
// merged fixes on it against builds without them, has the coordinator link
// new fingerprints to bugs, and dispatches workers (several at once, each in
// its own worktree) to open threads. Between passes it ships scheduled
// legacy releases, reviews every legacy change for the port to mirror, and,
// once parity holds, moves traffic to the port a share at a time, rolling
// back when the port serves a divergence.
//
//   bun run harness [--passes 30] [--requests 80] [--seed 3000] [--workers 3]
//                   [--auto-approve] [--github owner/repo [--reviewers a,b]] [--run <name>]
//                   [--no-cutover] [--interval 45]
//   bun run shadow  [--requests 80] [--seed 3000]           (one pass, no workers)
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_MODEL, repros, Worker, type Submission, type WorkerOutcome } from "./agent.ts";
import { GitHubChannel, LocalChannel, type Channel, type ReviewDecision } from "./channel.ts";
import { linkNewClusters, reviewLegacyChange } from "./coordinator.ts";
import { family } from "./compare.ts";
import { proposeRules } from "./curate.ts";
import { buildBinary, buildPort, ROOT, VAR_DIR, type Build } from "./impls.ts";
import { applyRelease, isDue, loadReleases } from "./releases.ts";
import {
  checkFixtures,
  commitMemory,
  fixturesDir,
  loadLints,
  NOTES,
  readSection,
  RULES,
  runCargoTests,
  writeSection,
  type Fixture,
} from "./review.ts";
import { doubleBilled, EXEMPTIONS, loadExemptions, shadowPass, type ShadowRecord } from "./shadow.ts";
import { loadComments, loadThreads, newThread, recordComment, saveThreads, type Thread } from "./threads.ts";
import { TRAFFIC_MODEL, type Release } from "./traffic.ts";
import { clusters as clusterRecords, formatClusters, summarize, type Cluster } from "./triage.ts";
import { gitOk, Workspace } from "./workspace.ts";

interface Options {
  passes: number;
  requests: number;
  seed: number;
  workers: number;
  autoApprove: boolean;
  github?: string;
  reviewers?: string[];
  run: string;
  minEvidence: number;
  cleanPasses: number;
  maxAttempts: number;
  cutover: boolean;
  interval: number;
  dispatch: boolean;
}

function parseArgs(argv: string[], dispatch: boolean): Options {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const num = (flag: string, fallback: number) => Number(value(flag) ?? fallback);
  const seed = num("--seed", 3000);
  return {
    passes: dispatch ? num("--passes", 30) : 1,
    requests: num("--requests", 80),
    seed,
    workers: num("--workers", 3),
    autoApprove: argv.includes("--auto-approve"),
    github: value("--github"),
    reviewers: value("--reviewers")?.split(","),
    run: value("--run") ?? `seed${seed}`,
    minEvidence: num("--min-evidence", 3),
    cleanPasses: num("--clean-passes", 1),
    maxAttempts: num("--max-attempts", 2),
    cutover: dispatch && !argv.includes("--no-cutover"),
    interval: num("--interval", 45),
    dispatch,
  };
}

const CUTOVER_STEPS = [10, 50, 100];

interface State {
  run: string;
  legacy_reviewed: string;
  releases: Release[];
  /** Percent of traffic the port serves; `resume` is the step to return to after a rollback. */
  cutover: { share: number; resume: number; done: boolean };
  curated_comments: number;
}

const STATE = join(VAR_DIR, "state.json");
const HISTORY = join(VAR_DIR, "history.jsonl");

function loadState(run: string, head: string): State {
  if (existsSync(STATE)) return JSON.parse(readFileSync(STATE, "utf8"));
  return { run, legacy_reviewed: head, releases: [], cutover: { share: 0, resume: 0, done: false }, curated_comments: 0 };
}

function nextPass(): number {
  return existsSync(HISTORY) ? readFileSync(HISTORY, "utf8").split("\n").filter(Boolean).length + 1 : 1;
}

/** A pass that did not finish (the process died) did not happen: drop what it wrote, so resuming replays it cleanly. */
function dropUnfinishedPass(pass: number): void {
  const ledger = join(VAR_DIR, "ledger.jsonl");
  if (existsSync(ledger)) {
    const kept = readFileSync(ledger, "utf8").split("\n").filter((l) => l && JSON.parse(l).pass < pass);
    writeFileSync(ledger, kept.map((l) => l + "\n").join(""));
  }
  rmSync(join(VAR_DIR, "records", `pass-${pass}.jsonl`), { force: true });
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

/** Serializes changes to main: merges, memory commits, releases. */
class Lock {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

class Harness {
  readonly threads = loadThreads();
  readonly mainLock = new Lock();
  readonly running = new Map<string, Promise<void>>();
  readonly workers = new Map<string, Worker>();
  readonly slots: boolean[];
  readonly events: string[] = [];
  currentPass = 0;
  passHead = "HEAD";

  constructor(
    readonly opts: Options,
    readonly state: State,
    readonly channel: Channel,
  ) {
    this.slots = Array.from({ length: opts.workers }, () => false);
    // Resuming a run: threads whose worker died with the last process go back to the queue.
    for (const t of this.list("working", "review")) t.status = "open";
  }

  private event(text: string): void {
    this.events.push(text);
    console.log(`  ${text}`);
  }

  private save(): void {
    saveThreads(this.threads);
    writeFileSync(STATE, JSON.stringify(this.state, null, 2) + "\n");
  }

  private list(...statuses: Thread["status"][]): Thread[] {
    return Object.values(this.threads).filter((t) => statuses.includes(t.status));
  }

  /** Whether the thread's latest fix is in the build this pass runs. */
  private async deployed(t: Thread): Promise<boolean> {
    const fix = t.fixes.at(-1) ?? (t.covered_by ? this.threads[t.covered_by]?.fixes.at(-1) : undefined);
    if (!fix) return false;
    const proc = Bun.spawn(["git", "merge-base", "--is-ancestor", fix.commit, this.passHead], { cwd: ROOT, stdout: "ignore", stderr: "ignore" });
    return (await proc.exited) === 0;
  }

  // ---- legacy changes ------------------------------------------------------

  private async shipReleases(pass: number): Promise<void> {
    for (const spec of loadReleases()) {
      if (this.state.releases.includes(spec.id) || !isDue(spec, pass, this.state.cutover.share)) continue;
      const result = await this.mainLock.run(() => applyRelease(spec));
      if (result.problems.length) {
        this.event(`release ${spec.id} refused by the drift check: ${result.problems.join("; ")}`);
        continue;
      }
      this.state.releases.push(spec.id);
      this.event(`release shipped to legacy: ${spec.title} (${result.commit})`);
    }
  }

  /** The daily read of merged legacy changes. */
  private async reviewLegacy(pass: number): Promise<void> {
    const head = await gitOk(ROOT, "rev-parse", "--short", "HEAD");
    const changed = await gitOk(ROOT, "diff", "--name-only", this.state.legacy_reviewed, "HEAD", "--", "legacy/");
    if (!changed) {
      this.state.legacy_reviewed = head;
      return;
    }
    const log = await gitOk(ROOT, "log", "--format=%h %s%n%b", `${this.state.legacy_reviewed}..HEAD`, "--", "legacy/");
    const diff = await gitOk(ROOT, "diff", this.state.legacy_reviewed, "HEAD", "--", "legacy/");
    const review = await reviewLegacyChange(log, diff);
    if (review.needs_port) {
      const t = newThread(this.threads, { kind: "drift", title: review.title, drift: { from: this.state.legacy_reviewed, to: head, summary: review.summary } }, pass);
      await this.channel.open(t, `The drift review of legacy changes ${this.state.legacy_reviewed}..${head} found work for the port:\n\n${review.summary}`);
      this.event(`drift review: ${t.id} opened (${review.title})`);
    } else {
      this.event(`drift review: legacy ${this.state.legacy_reviewed}..${head} needs no port change`);
    }
    this.state.legacy_reviewed = head;
  }

  // ---- the outer loop ------------------------------------------------------

  /** Builds without the fixes being verified: each merged thread's baseline, and the first build of each thread without a fix. */
  private controls(primary: Build): Build[] {
    const ids = new Set<string>();
    for (const t of this.list("merged")) if (t.fixes.at(-1)) ids.add(t.fixes.at(-1)!.baseline);
    for (const t of this.list("open", "stuck", "working", "review")) if (t.first_build) ids.add(t.first_build);
    ids.delete(primary.id);
    return [...ids].filter((id) => existsSync(buildBinary(id))).map((id) => ({ ok: true, id, binary: buildBinary(id), output: "" }));
  }

  /** The A/B check: the thread's keys must be gone on the build with the fix while traffic still triggers them on the build without it. */
  private async verify(t: Thread, records: ShadowRecord[], pass: number): Promise<void> {
    const fix = t.fixes.at(-1)!;
    // A request that failed upstream still compared every step before the
    // model call, on both builds: its control key counts as evidence.
    const onFix = records.filter((r) => r.fingerprint && t.keys.includes(r.fingerprint.key));
    const onControl = records.filter((r) => t.keys.includes(r.controls[fix.baseline] ?? ""));
    if (onFix.length > 0) {
      const strata = [...new Set(onFix.flatMap((r) => Object.entries(r.features).filter(([, v]) => v === true).map(([k]) => k)))];
      const note = `outer loop, pass ${pass}: after fix ${fix.commit} the fingerprint is still on production traffic: ${onFix.length} requests on build ${onFix[0]!.build} (on the build without the fix: ${onControl.length}). Their features: ${strata.join(", ") || "none"}. The fix matched in the sandbox, so production differs from it somehow.`;
      t.status = "open";
      t.reopened++;
      t.clean_passes = 0;
      t.notes.push(note);
      await this.channel.reopen(t, `${note} Reopened.`);
      this.event(`${t.id} reopened: its fingerprint is still on traffic after ${fix.commit}`);
      return;
    }
    if (onControl.length < this.opts.minEvidence) {
      await this.channel.post(t, "outer loop", `pass ${pass}: ${onControl.length} requests triggered the bug on the build without the fix (need ${this.opts.minEvidence}); waiting for more traffic.`);
      return;
    }
    t.clean_passes++;
    await this.channel.post(t, "outer loop", `pass ${pass}: on the same traffic, the build without the fix (${fix.baseline}) shows the fingerprint on ${onControl.length} requests and the build with it on 0.`);
    if (t.clean_passes >= this.opts.cleanPasses) {
      t.status = "closed";
      await this.channel.close(t, `closed after ${t.clean_passes} clean pass(es): fix ${fix.commit} verified on production traffic.`);
      this.event(`${t.id} verified on traffic and closed`);
    }
  }

  /**
   * Threads without a fix of their own whose keys vanished, while the build
   * they were first seen on still shows them: another fix covered them. An
   * open thread closes; a worker on one is told.
   */
  private async closeCovered(records: ShadowRecord[], primary: Build, found: Cluster[]): Promise<void> {
    for (const t of this.list("open", "stuck", "working")) {
      if (t.kind !== "fingerprint" || !t.first_build || t.first_build === primary.id) continue;
      if (found.some((c) => t.keys.includes(c.key))) continue;
      const onControl = records.filter((r) => t.keys.includes(r.controls[t.first_build!] ?? ""));
      if (onControl.length < this.opts.minEvidence) continue;
      const fixes = this.list("merged", "closed").flatMap((o) => o.fixes.map((f) => `${f.commit} (${o.id})`));
      if (t.status === "working") {
        const worker = this.workers.get(t.id);
        if (worker && !worker.notices.length) {
          const merged = this.list("merged", "closed").flatMap((o) => o.fixes.map((f) => `- ${o.id} (${f.commit}): ${f.root_cause}\n\`\`\`diff\n${f.diff.slice(0, 3000)}\n\`\`\``));
          worker.notices.push(
            `on pass ${this.currentPass} this thread's keys are gone from production traffic on build ${primary.id}, while build ${t.first_build} still shows them on ${onControl.length} requests: a fix merged since seems to cover this bug. Your worktree does not have it yet. The merged fixes:\n${merged.join("\n")}\nUnless one of them leaves your change still needed, call give_up with covered_by set to the thread whose fix covers this one.`,
          );
          await this.channel.post(t, "coordinator", `told the worker that merged fixes seem to cover this thread (gone on ${primary.id}, ${onControl.length} requests on ${t.first_build}).`);
        }
        continue;
      }
      t.status = "closed";
      await this.channel.close(t, `gone without a fix of its own: build ${t.first_build} still shows it on ${onControl.length} requests of this traffic, build ${primary.id} on none. Covered by: ${fixes.join(", ")}.`);
      this.event(`${t.id} closed: covered by another thread's fix`);
    }
  }

  /** Known keys update their threads; the coordinator links the new ones. */
  private async triage(found: Cluster[], primary: Build, pass: number): Promise<void> {
    const owner = (key: string) => Object.values(this.threads).find((t) => t.keys.includes(key) && t.status !== "exempt");
    const fresh: Cluster[] = [];
    for (const c of found) {
      const t = owner(c.key);
      if (!t) {
        fresh.push(c);
        continue;
      }
      t.hits += c.count;
      t.last_seen_pass = pass;
      t.fingerprint ??= c.fingerprint;
      if (t.status === "closed" && (await this.deployed(t))) {
        t.status = "open";
        t.reopened++;
        await this.channel.reopen(t, `pass ${pass}: regression, key ${c.key} is back (${c.count} requests). Reopened.`);
        this.event(`${t.id} reopened: regression`);
      }
    }
    if (fresh.length === 0) return;
    const decisions = await linkNewClusters(fresh, Object.values(this.threads));
    // "same:<key>" decisions join the thread opened for that key, so new threads go first.
    decisions.sort((a, b) => Number(a.thread.startsWith("same:")) - Number(b.thread.startsWith("same:")));
    const openedFor = new Map<string, Thread>();
    for (const d of decisions) {
      const c = fresh.find((x) => x.key === d.key)!;
      let t = d.thread.startsWith("same:") ? openedFor.get(d.thread.slice(5)) : d.thread === "new" ? undefined : this.threads[d.thread];
      if (!t) {
        t = newThread(
          this.threads,
          { kind: "fingerprint", title: d.title ?? family(c.fingerprint), keys: [c.key], fingerprint: c.fingerprint, stratum: c.stratum, first_build: primary.id },
          pass,
        );
        t.hits = c.count;
        openedFor.set(c.key, t);
        await this.channel.open(
          t,
          `${family(c.fingerprint)}: ${c.count} requests (${pct(c.share)}), stratum [${c.stratum.join(", ")}].\n\n\`\`\`json\n${JSON.stringify(c.fingerprint)}\n\`\`\`\n\nCoordinator: ${d.reason}`,
        );
        this.event(`${t.id} opened: ${t.title}`);
        continue;
      }
      t.keys.push(c.key);
      t.hits += c.count;
      t.last_seen_pass = pass;
      t.stratum = t.stratum.filter((f) => c.stratum.includes(f));
      const note = `coordinator, pass ${pass}: linked new key ${c.key} (${family(c.fingerprint)}, byte ${c.fingerprint.first_diff_byte}, ${c.count} requests): ${d.reason}`;
      if ((t.status === "merged" || t.status === "closed") && (await this.deployed(t))) {
        t.status = "open";
        t.reopened++;
        t.clean_passes = 0;
        t.notes.push(`${note} It appeared after the fix was merged.`);
        await this.channel.reopen(t, `${note} Reopened: it appeared after the fix was merged.`);
        this.event(`${t.id} reopened: new key linked after its fix`);
      } else {
        await this.channel.post(t, "coordinator", note);
      }
    }
  }

  /** Messages engineers left on threads no worker is running for. */
  private async readIdleThreads(): Promise<void> {
    for (const t of this.list("open", "stuck", "merged")) {
      const messages = await this.channel.inbox(t).catch(() => []);
      if (messages.length === 0) continue;
      t.notes.push(...messages.map((m) => `engineer: ${m}`));
      for (const m of messages) recordComment(t.id, "message", m);
      if (t.status === "stuck") {
        t.status = "open";
        t.attempts = 0;
        this.event(`${t.id} unstuck by an engineer's message`);
      }
    }
  }

  private updateCutover(summary: ReturnType<typeof summarize>, converged: boolean): void {
    const c = this.state.cutover;
    if (!this.opts.cutover || c.done) return;
    if (c.share > 0 && summary.portDiffs > 0) {
      this.event(`ROLLBACK: ${summary.portDiffs} of ${summary.portServed} requests the port served diverged; all traffic back to legacy`);
      c.resume = Math.max(0, CUTOVER_STEPS.indexOf(c.share));
      c.share = 0;
      return;
    }
    if (!converged) return;
    if (c.share === 0) {
      c.share = CUTOVER_STEPS[c.resume]!;
      this.event(`cutover: the port now serves ${c.share}% of traffic, legacy shadows it`);
    } else if (c.share === 100) {
      c.done = true;
      this.event("cutover complete: the port served all traffic for a clean pass; legacy can be retired");
    } else {
      c.share = CUTOVER_STEPS[CUTOVER_STEPS.indexOf(c.share) + 1]!;
      this.event(`cutover: the port now serves ${c.share}% of traffic`);
    }
  }

  // ---- workers -------------------------------------------------------------

  private dispatch(clustersByThread: Map<string, Cluster[]>): void {
    const rank = (t: Thread) => ({ drift: 0, memory: 0, sweep: 1, fingerprint: 2 })[t.kind] * 1e6 - (clustersByThread.get(t.id) ?? []).reduce((n, c) => n + c.count, 0);
    const ready = this.list("open").sort((a, b) => rank(a) - rank(b));
    for (const t of ready) {
      const slot = this.slots.indexOf(false);
      if (slot < 0) return;
      this.slots[slot] = true;
      t.status = "working";
      const job = this.work(t, clustersByThread.get(t.id) ?? [], slot)
        .catch(async (e) => {
          t.status = "open";
          t.attempts++;
          await this.channel.post(t, "coordinator", `the worker crashed: ${String(e).slice(0, 2000)}`).catch(() => undefined);
          console.error(`  ${t.id} worker crashed:`, e);
        })
        .finally(() => {
          this.slots[slot] = false;
          this.running.delete(t.id);
          this.workers.delete(t.id);
          this.save();
        });
      this.running.set(t.id, job);
      this.event(`dispatch: worker on ${t.id} (${t.kind}: ${t.title})`);
    }
  }

  private async waitForDecision(t: Thread): Promise<ReviewDecision> {
    if (this.opts.autoApprove) return { approved: true, reviewer: "auto-approve (--auto-approve)" };
    console.log(`  review waiting: ${t.id} (${t.kind})${t.pr ? ` PR #${t.pr}` : t.issue ? ` issue #${t.issue}` : ""}`);
    for (;;) {
      const d = await this.channel.decision(t).catch(() => null);
      if (d) return d;
      await Bun.sleep(this.opts.github ? 15_000 : 3_000);
    }
  }

  private async rejectionToMemory(t: Thread, reason: string): Promise<void> {
    recordComment(t.id, "rejection", reason);
    await this.mainLock.run(async () => {
      writeSection(NOTES, [...readSection(NOTES), `${t.id}: ${reason.replace(/\s+/g, " ")}`]);
      await commitMemory(`memory: note from the review of ${t.id}`, ["AGENTS.md"]);
    });
  }

  /**
   * Merge a reviewed branch into main. Returns a problem for the worker, or
   * the build of main just before the merge: the same code without this fix,
   * which the outer loop runs as the fix's control.
   */
  private async mergeToMain(t: Thread, ws: Workspace, checkPort: boolean): Promise<string | Build> {
    return this.mainLock.run(async () => {
      const conflicts = await ws.mergeMain();
      if (conflicts.length) {
        return `main moved and your branch now conflicts in ${conflicts.join(", ")}; those files hold conflict markers. Resolve them, run run_tests, and submit again.`;
      }
      if (checkPort) {
        const build = await ws.build();
        if (!build.ok) return `after merging main your branch does not build:\n${build.output}`;
        const fixtures = await checkFixtures(build.binary, ws.dir, join(VAR_DIR, "tmp", t.id));
        const cargo = await runCargoTests(ws.dir, ws.targetDir);
        const failures = [...fixtures.failures, ...(cargo.ok ? [] : [`cargo test:\n${cargo.output}`])];
        if (failures.length) return `after merging main (other fixes landed) these fail:\n- ${failures.join("\n- ")}`;
      }
      const before = await buildPort();
      if (!before.ok) throw new Error(`main does not build:\n${before.output}`);
      await gitOk(ROOT, "merge", "--ff-only", "--quiet", ws.branch);
      return before;
    });
  }

  private writeFixture(t: Thread, ws: Workspace, s: Submission): void {
    const dir = fixturesDir(ws.dir);
    mkdirSync(dir, { recursive: true });
    // Fixtures of earlier merged fixes on this thread, plus this submission's repros.
    const merged = join(fixturesDir(ROOT), `${t.id}.json`);
    const earlier: Fixture[] = existsSync(merged) ? JSON.parse(readFileSync(merged, "utf8")) : [];
    const path = join(dir, `${t.id}.json`);
    const fresh = repros(s).map((r) => ({ thread: t.id, root_cause: s.root_cause, ...r }));
    writeFileSync(path, JSON.stringify([...earlier, ...fresh], null, 2) + "\n");
  }

  private async work(t: Thread, clusters: Cluster[], slot: number): Promise<void> {
    const ws = await Workspace.create(t.id, this.opts.run, slot);
    t.branch = ws.branch;
    // The baseline is the worktree as created: main at dispatch, whatever merged since the pass's build.
    const baseline = await ws.build();
    if (!baseline.ok) throw new Error(`main does not build in the worktree:\n${baseline.output}`);
    const worker = new Worker(t, clusters, ws, baseline, this.channel);
    this.workers.set(t.id, worker);
    const started = Date.now();
    const cost = () => {
      const u = worker.usage;
      return `${worker.turns} turns, ${((Date.now() - started) / 1000).toFixed(0)} s, ${u.input + u.cache_read + u.cache_write} input tokens (${u.cache_read} cached), ${u.output} output`;
    };
    await this.channel.post(t, "coordinator", `assigned a worker (${AGENT_MODEL}, attempt ${t.attempts + 1}) in worktree ${ws.branch}, starting from build ${baseline.id}.`);
    let outcome: WorkerOutcome = await worker.start();
    for (let round = 0; round < 4; round++) {
      if (outcome.status === "submitted") {
        const s = outcome.submission!;
        // A merge the worker just resolved, then the fix itself.
        await ws.concludeMerge();
        this.writeFixture(t, ws, s);
        await ws.commitAll(
          `port: ${s.title.replace(/\.$/, "").slice(0, 72)}`,
          `${s.fix_summary}\n\nRoot cause: ${s.root_cause}\nThread: ${t.id} (${t.kind}${t.fingerprint ? `, ${family(t.fingerprint)}` : ""}, keys ${t.keys.join(" ")})\nRegression fixture: port/tests/fixtures/${t.id}.json`,
        );
        const conflicts = await ws.mergeMain();
        if (conflicts.length) {
          outcome = await worker.run(`Before review, main was merged into your branch and it conflicts in ${conflicts.join(", ")}; those files hold conflict markers. Resolve them, run run_tests, and submit again.`);
          continue;
        }
        await this.channel.post(t, "worker", `submitted (${cost()}).\n\nRoot cause: ${s.root_cause}\n\nFix: ${s.fix_summary}`);
        t.status = "review";
        this.save();
        const diff = await ws.diff(["port"]);
        await this.channel.requestReview(t, {
          title: `${t.id}: ${s.title}`,
          body: `**Thread ${t.id}** (${t.kind}): ${t.title}\n\n**Root cause:** ${s.root_cause}\n\n**Fix:** ${s.fix_summary}\n\nChecked by the harness: the repro shows the problem on build ${baseline.id} and matches on this branch; every regression fixture and cargo test passes; the shortcut lints pass.`,
          diff,
          branch: ws.branch,
        });
        console.log(`\n----- PR ${t.id}: ${s.title} -----\n${diff}\n-----`);
        const decision = await this.waitForDecision(t);
        if (decision.approved) {
          const fixDiff = await ws.diff(["port/src", "port/Cargo.toml"]);
          const merged = await this.mergeToMain(t, ws, true);
          if (typeof merged === "string") {
            t.status = "working";
            outcome = await worker.run(merged);
            continue;
          }
          const commit = await gitOk(ROOT, "rev-parse", "--short", "HEAD");
          const build = await buildPort();
          if (!build.ok) throw new Error(`main does not build after merging ${t.id}:\n${build.output}`);
          // Drift and sweep work is done once merged, unless traffic already showed its fingerprints.
          const done = t.kind !== "fingerprint" && t.keys.length === 0;
          t.fixes.push({ commit, title: s.title, root_cause: s.root_cause, fix_summary: s.fix_summary, diff: fixDiff.slice(0, 12_000), baseline: merged.id, build: build.id, pass: this.currentPass });
          t.status = done ? "closed" : "merged";
          t.clean_passes = 0;
          await this.channel.finishReview(t, true, `merged ${commit} (${decision.reviewer}); build ${build.id} deployed to the shadow.${done ? "" : " Watching production traffic for the fingerprint."}`);
          if (done) await this.channel.close(t, `${t.kind} work merged in ${commit}.`);
          this.event(`${t.id} merged ${commit}: ${cost()}`);
          await ws.remove();
          return;
        }
        await this.channel.post(t, decision.reviewer, `rejected: ${decision.reason}`);
        await this.rejectionToMemory(t, decision.reason!);
        this.event(`${t.id} review: rejected (${decision.reason!.slice(0, 120)}); note added to AGENTS.md, worker continues`);
        t.status = "working";
        outcome = await worker.run(`An engineer rejected your fix: ${decision.reason}\nThe note is now in AGENTS.md. Address it, then submit again.`);
        continue;
      }
      if (outcome.status === "exemption") {
        await this.channel.post(t, "worker", `proposes an exemption (${cost()}): ${outcome.reason}`);
        t.status = "review";
        this.save();
        await this.channel.requestReview(t, { title: `${t.id}: exempt ${t.fingerprint ? family(t.fingerprint) : t.title}`, body: `**Proposed exemption** for thread ${t.id}: ${outcome.reason}`, diff: "" });
        const decision = await this.waitForDecision(t);
        if (decision.approved) {
          await this.mainLock.run(async () => {
            const list = loadExemptions();
            list.push({ thread: t.id, family: family(t.fingerprint!), stratum: t.stratum, reason: outcome.reason!, approved_by: decision.reviewer });
            writeFileSync(EXEMPTIONS, JSON.stringify(list, null, 2) + "\n");
            await commitMemory(`parity: exempt ${t.id} (${family(t.fingerprint!)})`, ["parity/exemptions.json"]);
          });
          t.status = "exempt";
          t.exemption = outcome.reason;
          await this.channel.close(t, `exemption approved (${decision.reviewer}): records of ${family(t.fingerprint!)} with [${t.stratum.join(", ")}] no longer count as mismatches.`);
          this.event(`${t.id} exempt: ${outcome.reason!.slice(0, 100)}`);
          await ws.remove();
          return;
        }
        await this.channel.post(t, decision.reviewer, `rejected the exemption: ${decision.reason}`);
        await this.rejectionToMemory(t, decision.reason!);
        t.status = "working";
        outcome = await worker.run(`An engineer rejected the exemption: ${decision.reason}\nThe note is now in AGENTS.md. Address it.`);
        continue;
      }
      break;
    }
    const cover = outcome.covered_by ? this.threads[outcome.covered_by] : undefined;
    // A fix that was rejected and then abandoned leaves its PR open.
    if (t.pr) await this.channel.finishReview(t, false, `not merged: the worker ended (${outcome.status}).`);
    if (t.kind === "sweep" && outcome.status === "gave_up") {
      t.status = "closed";
      await this.channel.close(t, `sweep found nothing to fix (${cost()}): ${outcome.reason}`);
      this.event(`${t.id} sweep: nothing violates the rule (${cost()})`);
    } else if (outcome.status === "gave_up" && cover && cover.id !== t.id && cover.fixes.length) {
      t.status = "closed";
      t.covered_by = cover.id;
      await this.channel.close(t, `covered by ${cover.id}'s fix ${cover.fixes.at(-1)!.commit}, says the worker (${cost()}): ${outcome.reason} If the keys come back on a build with that fix, the thread reopens.`);
      this.event(`${t.id} closed: covered by ${cover.id} (${cost()})`);
    } else {
      t.attempts++;
      t.status = t.attempts >= this.opts.maxAttempts ? "stuck" : "open";
      await this.channel.post(t, "coordinator", `worker ended without a merged fix (${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ""}; ${cost()}). Thread ${t.status}.${t.status === "stuck" ? " An engineer's message on the thread will reopen it." : ""}`);
      this.event(`${t.id} worker ended without a fix (${outcome.status}); thread ${t.status}`);
    }
    await ws.remove();
  }

  // ---- the memory loop: rules curation -------------------------------------

  private async curate(pass: number): Promise<void> {
    const comments = loadComments();
    if (comments.length <= this.state.curated_comments) return;
    const oldRules = readSection(RULES);
    const proposal = await proposeRules(comments, oldRules, readSection(NOTES), loadLints());
    this.state.curated_comments = comments.length;
    const t = newThread(this.threads, { kind: "memory", title: "Rules curated from review comments" }, pass);
    await this.channel.open(t, proposal.summary);
    const ws = await Workspace.create(t.id, this.opts.run, 0);
    const agents = join(ws.dir, "AGENTS.md");
    writeSection(RULES, proposal.rules, agents);
    writeSection(NOTES, [], agents);
    writeFileSync(join(ws.dir, "parity", "lints.json"), JSON.stringify(proposal.lints, null, 2) + "\n");
    await ws.commitAll("memory: rules curated from review comments", proposal.summary, ["AGENTS.md", "parity/lints.json"]);
    t.status = "review";
    await this.channel.requestReview(t, { title: `${t.id}: curated rules and lints`, body: proposal.summary, diff: await ws.diff(["AGENTS.md", "parity/lints.json"]), branch: ws.branch });
    const decision = await this.waitForDecision(t);
    if (!decision.approved) {
      await this.channel.finishReview(t, false, `not merged: ${decision.reason}`);
      t.status = "closed";
      await this.channel.close(t, "the curated rules were not merged.");
      await ws.remove();
      return;
    }
    const merged = await this.mergeToMain(t, ws, false);
    if (typeof merged === "string") throw new Error(`the curated rules do not merge: ${merged}`);
    await this.channel.finishReview(t, true, `rules and lints merged (${decision.reviewer}).`);
    t.status = "closed";
    await this.channel.close(t, `${proposal.rules.length} rules and ${proposal.lints.length} lints merged.`);
    await ws.remove();
    this.event(`memory: ${proposal.rules.length} rules, ${proposal.lints.length} lints merged`);
    for (const rule of proposal.rules.filter((r) => !oldRules.includes(r))) {
      const s = newThread(this.threads, { kind: "sweep", title: `Sweep: ${rule.slice(0, 60)}`, rule }, pass);
      await this.channel.open(s, `A new rule was approved; search the port for code that breaks it:\n\n${rule}`);
      this.event(`${s.id} opened: sweep for the new rule`);
    }
  }

  // ---- one pass ------------------------------------------------------------

  async pass(pass: number): Promise<boolean> {
    this.currentPass = pass;
    await this.shipReleases(pass);
    await this.reviewLegacy(pass);
    // The build and the commit it was made from: a thread's fix is on this
    // pass's traffic only if its commit is in that history.
    const { primary, head } = await this.mainLock.run(async () => ({ primary: await buildPort(), head: await gitOk(ROOT, "rev-parse", "HEAD") }));
    if (!primary.ok) throw new Error(`main does not build:\n${primary.output}`);
    this.passHead = head;
    const controls = this.controls(primary);
    const verifying: Thread[] = [];
    for (const t of this.list("merged")) if (await this.deployed(t)) verifying.push(t);
    const started = Date.now();
    const shadow = await shadowPass({
      pass,
      n: this.opts.requests,
      seed: this.opts.seed + pass,
      primary,
      controls,
      boost: [...this.list("merged", "open", "working", "review")].filter((t) => t.kind === "fingerprint").map((t) => t.stratum),
      releases: new Set(this.state.releases),
      portShare: this.state.cutover.share,
    });
    const records = shadow.records;
    const summary = summarize(records);
    const found = clusterRecords(records);
    console.log(
      `\n=== pass ${pass}  build ${primary.id}  match ${pct(summary.matchRate)} (${summary.matched}/${summary.compared})  exempt ${summary.exempt}  ` +
        `port serves ${this.state.cutover.share}%  model calls ${summary.modelCalls}  billed ${shadow.billed}  upstream errors ${summary.errors}  ` +
        `controls ${controls.length}  ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
    for (const t of verifying) await this.verify(t, records, pass);
    await this.triage(found, primary, pass);
    await this.closeCovered(records, primary, found);
    const statusOf = (key: string) => {
      const t = Object.values(this.threads).find((x) => x.keys.includes(key));
      return t ? `${t.id} ${t.status}` : "";
    };
    console.log(formatClusters(found, statusOf));
    await this.readIdleThreads();
    const twice = doubleBilled();
    if (twice.length) this.event(`BILLING: ${twice.length} requests billed twice (${twice.slice(0, 3).join(", ")})`);
    const busy = this.list("open", "working", "review", "merged");
    const converged = busy.length === 0 && summary.diffs === 0 && this.running.size === 0;
    if (converged && this.opts.dispatch) await this.curate(pass);
    const stillConverged = converged && this.list("open").length === 0;
    this.updateCutover(summary, stillConverged);
    const byThread = new Map<string, Cluster[]>();
    for (const c of found) {
      const t = Object.values(this.threads).find((x) => x.keys.includes(c.key));
      if (t) byThread.set(t.id, [...(byThread.get(t.id) ?? []), c]);
    }
    if (this.opts.dispatch) this.dispatch(byThread);
    this.save();
    appendFileSync(
      HISTORY,
      JSON.stringify({
        pass,
        build: primary.id,
        ...summary,
        clusters: found.map((c) => [c.key, c.count]),
        share: this.state.cutover.share,
        billed: shadow.billed,
        model_replies: shadow.modelReplies,
        double_billed: twice.length,
        controls: controls.map((b) => b.id),
        events: this.events.splice(0),
      }) + "\n",
    );
    return this.state.cutover.done || (!this.opts.cutover && stillConverged);
  }

  async waitForProgress(): Promise<void> {
    if (this.running.size === 0) return;
    await Promise.race([...this.running.values(), Bun.sleep(this.opts.interval * 1000)]);
  }
}

function printSummary(threads: Record<string, Thread>): void {
  console.log("\npass  build       compared  match    exempt  port%  clusters  events");
  for (const line of readFileSync(HISTORY, "utf8").split("\n").filter(Boolean)) {
    const h = JSON.parse(line);
    console.log(
      `${String(h.pass).padStart(4)}  ${h.build}  ${String(h.compared).padStart(8)}  ${pct(h.matchRate).padStart(6)}  ${String(h.exempt).padStart(6)}  ${String(h.share).padStart(4)}  ${String(h.clusters.length).padStart(8)}  ${h.events.join("; ")}`,
    );
  }
  console.log("\nthreads:");
  for (const t of Object.values(threads)) {
    console.log(`  ${t.id}  ${t.status.padEnd(7)} ${t.kind.padEnd(11)} ${t.title}${t.keys.length ? `  [${t.keys.length} keys]` : ""}${t.fixes.length ? `  fixes ${t.fixes.map((f) => f.commit).join(",")}` : ""}`);
  }
}

export async function main(argv: string[], dispatch: boolean): Promise<void> {
  const opts = parseArgs(argv, dispatch);
  const branch = await gitOk(ROOT, "branch", "--show-current");
  if (branch !== "main") throw new Error(`run the harness on main (now on ${branch})`);
  const dirty = (await gitOk(ROOT, "status", "--porcelain")).split("\n").filter(Boolean);
  if (dirty.length) throw new Error(`commit or stash these first; the harness commits to main: ${dirty.join(", ")}`);
  mkdirSync(VAR_DIR, { recursive: true });
  const head = await gitOk(ROOT, "rev-parse", "--short", "HEAD");
  const state = loadState(opts.run, head);
  let channel: Channel = new LocalChannel();
  if (opts.github) {
    const reviewers = opts.reviewers ?? [(await Bun.$`gh api user --jq .login`.text()).trim()];
    const gh = new GitHubChannel(opts.github, `run/${state.run}`, ROOT, reviewers);
    await gh.publishBase();
    channel = gh;
  }
  const h = new Harness(opts, state, channel);
  console.log(
    `thesus: traffic model ${TRAFFIC_MODEL}, worker model ${AGENT_MODEL}, ${opts.requests} requests per pass, ${opts.workers} workers, channel ${channel.name}${opts.autoApprove ? ", auto-approve" : ""}`,
  );
  const first = nextPass();
  dropUnfinishedPass(first);
  for (let pass = first; pass < first + opts.passes; pass++) {
    const done = await h.pass(pass);
    if (done) break;
    await h.waitForProgress();
  }
  if (h.running.size) {
    console.log(`\nwaiting for ${h.running.size} worker(s) to finish…`);
    await Promise.all(h.running.values());
  }
  printSummary(h.threads);
}

if (import.meta.main) await main(process.argv.slice(2), !process.argv.includes("--no-workers"));
