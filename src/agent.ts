// The worker agent: Claude (through the shared account store) with tools
// over its own worktree. It gets one thread (a fingerprint, a legacy change
// to mirror, or a rule to sweep for) and nothing about the traffic behind
// it, reproduces the problem locally, fixes the port, and submits. The
// harness re-checks every claim before an engineer sees the diff, and
// engineers' messages on the thread reach the worker while it works.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import type { Channel } from "./channel.ts";
import { send } from "./claude.ts";
import { family } from "./compare.ts";
import { ROOT, VAR_DIR, type Build } from "./impls.ts";
import { localCheck, type LocalCheckResult } from "./local_check.ts";
import { checkFixtures, configFile, lintDiff, loadFixtures, loadLints, runCargoTests } from "./review.ts";
import { recordComment, type Thread } from "./threads.ts";
import type { Cluster } from "./triage.ts";
import { gitOk, type Workspace } from "./workspace.ts";

export const AGENT_MODEL = process.env.THESUS_AGENT_MODEL ?? "claude-opus-5-5";
const MAX_RESULT = 14_000;

export interface Repro {
  request: unknown;
  reply?: unknown;
  reply_chunks?: string[];
  config?: unknown;
}

export interface Submission {
  title: string;
  root_cause: string;
  fix_summary: string;
  repro_request: unknown;
  repro_reply?: unknown;
  repro_chunks?: string[];
  repro_config?: unknown;
  more_repros?: Repro[];
}

export function repros(s: Submission): Repro[] {
  return [{ request: s.repro_request, reply: s.repro_reply, reply_chunks: s.repro_chunks, config: s.repro_config }, ...(s.more_repros ?? [])];
}

export interface Usage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface WorkerOutcome {
  status: "submitted" | "exemption" | "gave_up" | "out_of_turns";
  submission?: Submission;
  reason?: string;
  covered_by?: string;
  turns: number;
  usage: Usage;
}

const REPRO_PROPS = {
  request: { description: "The customer request: a JSON object, or a string sent byte for byte." },
  reply: { description: "A Messages API response object to replay; the fake model streams it one SSE event per chunk." },
  reply_chunks: {
    type: "array",
    items: { type: "string" },
    description: "The model's SSE stream as explicit network chunks (overrides reply), to test how chunk boundaries are handled.",
  },
  config: {
    description:
      "A deployment config to use instead of config/sandbox.json: an object, or a string sent byte for byte (to control how numbers are written, such as 200000.0).",
  },
};

const TOOLS = [
  {
    name: "list_files",
    description: "List a directory of your worktree (recursive, sources only).",
    input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "read_file",
    description: "Read a file with line numbers. offset is the first line (1-based), limit the number of lines.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } },
      required: ["path"],
    },
  },
  {
    name: "grep",
    description: "ripgrep a regex over legacy/, port/ and config/sandbox.json (or the given path). Returns file:line:text.",
    input_schema: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"] },
  },
  {
    name: "write_file",
    description: "Create or overwrite a .rs or .toml file under port/.",
    input_schema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  },
  {
    name: "edit_file",
    description: "Replace one exact, unique occurrence of old_string with new_string in a file under port/.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "local_check",
    description:
      "Run one request through both implementations with a fake model and show every difference in full. " +
      "build 'baseline' is the build the thread was assigned on; 'current' (default) rebuilds your worktree first. " +
      "Uses config/sandbox.json unless you pass a config. Reports the fingerprint production would record and whether it is this thread's.",
    input_schema: {
      type: "object",
      properties: { ...REPRO_PROPS, build: { type: "string", enum: ["current", "baseline"] } },
      required: ["request"],
    },
  },
  {
    name: "run_tests",
    description: "cargo test the port and replay every regression fixture against the current build.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "submit_fix",
    description:
      "Submit the fix. The harness checks that the repro shows the problem on the baseline build and matches on yours, " +
      "that all fixtures and tests pass and that the diff takes no shortcuts. Returns the problems, or hands the diff to an engineer.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Commit subject: imperative, at most 60 characters." },
        root_cause: { type: "string", description: "One sentence: which inputs diverge and why." },
        fix_summary: { type: "string" },
        repro_request: REPRO_PROPS.request,
        repro_reply: REPRO_PROPS.reply,
        repro_chunks: REPRO_PROPS.reply_chunks,
        repro_config: REPRO_PROPS.config,
        more_repros: {
          type: "array",
          description: "Further repros (a sweep fixing several places submits one per place).",
          items: { type: "object", properties: REPRO_PROPS, required: ["request"] },
        },
      },
      required: ["title", "root_cause", "fix_summary", "repro_request"],
    },
  },
  {
    name: "propose_exemption",
    description:
      "Propose that this difference is deliberate or cannot be matched, instead of a fix. An engineer decides; " +
      "if approved, matching records stop counting as mismatches. Explain why matching the legacy bytes is wrong or impossible.",
    input_schema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
  },
  {
    name: "give_up",
    description: "Stop without a fix and say what blocked you (for a sweep: that nothing violates the rule).",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string" },
        covered_by: { type: "string", description: "If another thread's merged fix already removes this bug: that thread's id." },
      },
      required: ["reason"],
    },
  },
];

function fixesSoFar(): string {
  const lines = loadFixtures(ROOT).map(({ fixture }) => `- ${fixture.thread}: ${fixture.root_cause}`);
  return [...new Set(lines)].join("\n") || "(none yet)";
}

function systemPrompt(): string {
  const lints = loadLints();
  return `You are a parity worker on the Rust port of a gateway service. The legacy TypeScript service in legacy/pipeline.ts runs production today and is the definition of correct. The Rust port in port/ must produce byte-identical output at every pipeline step: validate, resolve_settings, build_prompt, tokenize, screen and upstream (before the model call), process_output and count_usage (on the model's streamed reply).

Production shadows live traffic through both implementations. The model runs once per request and its SSE stream is replayed, in the network chunks it arrived in, through both output paths. You cannot see that traffic: customer requests are private. When outputs differ, production records only a fingerprint: the step, the piece of the step's output (label, index and count), the byte length on each side, the byte offset of the first difference, and how the lengths relate. Text is never recorded. A request records only its first divergence. One bug can leave several fingerprint keys (the same mistake at different offsets); the coordinator links them to one thread.

The sandbox is not production. Your local_check uses config/sandbox.json, while production runs with its own deployment config, which you cannot read. Your fake model streams one SSE event per chunk unless you pass reply_chunks. When a fix matches locally but the fingerprint stays on traffic, suspect the differences between the sandbox and production.

You work in your own git worktree; paths are relative to it. Other workers fix other threads at the same time.

How to work a thread:
1. Hypothesize which inputs produce this shape of difference. Read the legacy code for that step and the port code for it. Same length usually means reordering or substitution; a shorter port piece means the port drops or fails to escape something; a longer one means it adds or keeps something.
2. Reproduce: write a request (and for output steps, the model reply to replay) and run local_check with build "baseline" until it reports this thread's fingerprint, or the same step, piece and length relation. Inputs you write are yours, so local_check shows full text.
3. Fix the port so the legacy behavior holds for the whole class of inputs, not just your repro. Then run local_check on the current build until it reports MATCH, and run run_tests.
4. Sweep: look for the same class of bug elsewhere in port/ and fix it in the same change.
5. Call submit_fix. If it reports problems, fix them and submit again. If matching the legacy is wrong or impossible, call propose_exemption instead.

Work efficiently: read the relevant files in full once, keep hypotheses concrete, and prefer one decisive local_check over many small ones.

${readFileSync(join(ROOT, "AGENTS.md"), "utf8")}
## Lints every diff must pass
${lints.length ? lints.map((l) => `- \`${l.pattern}\` in ${l.paths ?? "port/src/"}: ${l.message}`).join("\n") : "(none yet)"}

## Fixes so far
${fixesSoFar()}`;
}

function clip(text: string, max = MAX_RESULT): string {
  return text.length <= max ? text : text.slice(0, max) + `\n… (${text.length - max} more characters)`;
}

async function taskPrompt(thread: Thread, clusters: Cluster[], ws: Workspace, baseline: string): Promise<string> {
  const parts: string[] = [`Thread ${thread.id} (${thread.kind}): ${thread.title}. You start from build ${baseline}.`];
  if (thread.kind === "fingerprint") {
    parts.push(`Largest fingerprint linked to this bug:\n${JSON.stringify(thread.fingerprint, null, 2)}`);
    if (clusters.length) {
      parts.push(
        `Keys seen this pass (${thread.keys.length} linked in all):\n` +
          clusters
            .map((c) => `  ${c.key}  ${family(c.fingerprint)}  ${c.count} requests (${(c.share * 100).toFixed(1)}%)  shapes ${c.samples.map((s) => `${s.piece_index}/${s.pieces}:${s.legacy_len}/${s.port_len}@${s.first_diff_byte}`).join(" ")}`)
            .join("\n"),
      );
    }
    parts.push(`Feature flags every one of these requests had: ${thread.stratum.length ? thread.stratum.join(", ") : "(none in common)"}.`);
  }
  if (thread.kind === "drift" && thread.drift) {
    const diff = await gitOk(ws.dir, "diff", thread.drift.from, thread.drift.to, "--", "legacy/");
    parts.push(
      `The legacy service changed (${thread.drift.from}..${thread.drift.to}); the port must mirror it. The coordinator's review:\n${thread.drift.summary}\n\nThe legacy diff:\n\`\`\`diff\n${clip(diff, 8000)}\n\`\`\`\nRepro: an input that diverges on the baseline build because of this change, and matches on yours.`,
    );
  }
  if (thread.kind === "sweep" && thread.rule) {
    parts.push(
      `An engineer approved this rule:\n  ${thread.rule}\nSearch the port for code that breaks it. For each place where you can show a divergence, fix it and give a repro that diverges on the baseline build and matches on yours (repro_request for the first, more_repros for the rest). If nothing breaks the rule, call give_up and say so.`,
    );
  }
  for (const fix of thread.fixes) {
    parts.push(
      `An earlier fix on this thread (merged as ${fix.commit} in pass ${fix.pass}, and in your worktree) did not remove the bug from production traffic.\nRoot cause it claimed: ${fix.root_cause}\nWhat it did: ${fix.fix_summary}\nIts diff:\n\`\`\`diff\n${clip(fix.diff, 6000)}\n\`\`\``,
    );
  }
  if (thread.notes.length) parts.push(`Notes on the thread:\n${thread.notes.map((n) => `- ${n}`).join("\n")}`);
  if (thread.attempts) parts.push(`Earlier workers ended without a merged fix ${thread.attempts} time(s).`);
  parts.push("Reproduce it, fix the port, and submit.");
  return parts.join("\n\n");
}

const DENIED = ["var", "node_modules", ".git", "port/target", "src", "scenario", "runs", "config/production.json", "tests", "README.md", "parity"];

function denied(rel: string): boolean {
  return DENIED.some((d) => rel === d || rel.startsWith(d + "/"));
}

export class Worker {
  readonly messages: any[] = [];
  readonly usage: Usage = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  turns = 0;
  /** What the coordinator tells the worker while it works; delivered at its next turn. */
  readonly notices: string[] = [];
  private readonly transcript: string;
  private readonly scratch: string;

  constructor(
    readonly thread: Thread,
    readonly clusters: Cluster[],
    readonly ws: Workspace,
    readonly baseline: Build,
    readonly channel: Channel,
    readonly maxTurns = 45,
  ) {
    const dir = join(VAR_DIR, "agents");
    mkdirSync(dir, { recursive: true });
    const earlier = readdirSync(dir).filter((f) => f.startsWith(`${thread.id}-worker`)).length;
    this.transcript = join(dir, `${thread.id}-worker${earlier + 1}.jsonl`);
    this.scratch = join(VAR_DIR, "tmp", thread.id);
    mkdirSync(this.scratch, { recursive: true });
  }

  private resolve(path: string): string {
    const rel = normalize(path).replace(/^\.?\/+/, "");
    const abs = join(this.ws.dir, rel);
    const back = relative(this.ws.dir, abs);
    if (back.startsWith("..") || denied(back)) throw new Error(`${path}: outside the files you may read`);
    return abs;
  }

  private writable(path: string): string {
    const abs = this.resolve(path);
    const rel = relative(this.ws.dir, abs);
    if (!rel.startsWith("port/") || rel.startsWith("port/tests/fixtures/") || !/\.(rs|toml)$/.test(rel)) {
      throw new Error(`${path}: you may only write .rs and .toml files under port/ (not port/tests/fixtures/)`);
    }
    return abs;
  }

  private log(entry: unknown) {
    appendFileSync(this.transcript, JSON.stringify(entry) + "\n");
  }

  private note(text: string) {
    console.log(`    [${this.thread.id}] ${text}`);
  }

  async start(): Promise<WorkerOutcome> {
    return this.run(await taskPrompt(this.thread, this.clusters, this.ws, this.baseline.id));
  }

  /** Continue the same conversation (an engineer's rejection, a merge conflict). */
  async run(userText: string): Promise<WorkerOutcome> {
    this.messages.push({ role: "user", content: [{ type: "text", text: userText }] });
    this.log({ role: "user", text: userText });
    const system = [{ type: "text", text: systemPrompt(), cache_control: { type: "ephemeral" } }];
    for (let turnsThisRun = 0; turnsThisRun < this.maxTurns; turnsThisRun++) {
      await this.deliverMessages();
      this.turns++;
      const response = await send({
        model: AGENT_MODEL,
        max_tokens: 16_000,
        thinking: { type: "adaptive" },
        system,
        tools: TOOLS,
        messages: withCacheBreakpoint(this.messages),
      });
      const u = response.usage ?? {};
      this.usage.input += u.input_tokens ?? 0;
      this.usage.output += u.output_tokens ?? 0;
      this.usage.cache_read += u.cache_read_input_tokens ?? 0;
      this.usage.cache_write += u.cache_creation_input_tokens ?? 0;
      this.messages.push({ role: "assistant", content: response.content });
      this.log({ role: "assistant", content: response.content.filter((b: any) => b.type !== "thinking") });
      for (const b of response.content) if (b.type === "text" && b.text.trim()) this.note(b.text.trim().split("\n")[0]!.slice(0, 160));
      const calls = response.content.filter((b: any) => b.type === "tool_use");
      if (calls.length === 0) {
        this.messages.push({ role: "user", content: [{ type: "text", text: "Continue with the tools. Finish with submit_fix, propose_exemption or give_up." }] });
        continue;
      }
      const results: any[] = [];
      let outcome: WorkerOutcome | null = null;
      for (const call of calls) {
        const { text, done } = await this.call(call.name, call.input ?? {});
        results.push({ type: "tool_result", tool_use_id: call.id, content: clip(text) });
        this.log({ tool: call.name, input: call.name === "write_file" ? { path: call.input?.path } : call.input, result: clip(text).slice(0, 3000) });
        if (done) outcome = done;
      }
      this.messages.push({ role: "user", content: results });
      if (outcome) return outcome;
    }
    return { status: "out_of_turns", turns: this.turns, usage: this.usage };
  }

  /** Engineers' messages on the thread and the coordinator's notices, added to the conversation as they arrive. */
  private async deliverMessages(): Promise<void> {
    const fresh = await this.channel.inbox(this.thread).catch(() => []);
    this.thread.notes.push(...fresh.map((m) => `engineer: ${m}`));
    for (const m of fresh) recordComment(this.thread.id, "message", m);
    const lines = [...fresh.map((m) => `An engineer wrote on the thread: ${m}`), ...this.notices.splice(0).map((n) => `The coordinator: ${n}`)];
    if (lines.length === 0) return;
    const text = lines.join("\n\n");
    this.note(`message delivered`);
    this.log({ role: "user", text });
    const last = this.messages.at(-1);
    if (last?.role === "user") last.content = [...last.content, { type: "text", text }];
    else this.messages.push({ role: "user", content: [{ type: "text", text }] });
  }

  private async call(name: string, input: any): Promise<{ text: string; done?: WorkerOutcome }> {
    this.note(`${name} ${describeCall(name, input)}`);
    try {
      switch (name) {
        case "list_files":
          return { text: this.listFiles(input.path ?? ".") };
        case "read_file":
          return { text: this.readFile(input.path, input.offset, input.limit) };
        case "grep":
          return { text: await this.grep(input.pattern, input.path) };
        case "write_file":
          mkdirSync(dirname(this.writable(input.path)), { recursive: true });
          writeFileSync(this.writable(input.path), input.content);
          return { text: `wrote ${input.path}` };
        case "edit_file":
          return { text: this.editFile(input.path, input.old_string, input.new_string) };
        case "local_check":
          return { text: await this.localCheckTool(input) };
        case "run_tests":
          return { text: await this.runTests() };
        case "submit_fix":
          return this.submit(input as Submission);
        case "propose_exemption":
          return { text: "ok", done: { status: "exemption", reason: input.reason, turns: this.turns, usage: this.usage } };
        case "give_up":
          return { text: "ok", done: { status: "gave_up", reason: input.reason, covered_by: input.covered_by, turns: this.turns, usage: this.usage } };
        default:
          return { text: `unknown tool ${name}` };
      }
    } catch (e) {
      return { text: `error: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  private listFiles(path: string): string {
    const root = this.resolve(path);
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir).sort()) {
        const abs = join(dir, name);
        const rel = relative(this.ws.dir, abs);
        if (denied(rel)) continue;
        if (statSync(abs).isDirectory()) walk(abs);
        else out.push(`${rel}  (${statSync(abs).size} B)`);
      }
    };
    walk(root);
    return out.join("\n") || "(empty)";
  }

  private readFile(path: string, offset = 1, limit = 600): string {
    const lines = readFileSync(this.resolve(path), "utf8").split("\n");
    const from = Math.max(1, offset);
    const slice = lines.slice(from - 1, from - 1 + limit);
    const body = slice.map((l, i) => `${String(from + i).padStart(5)}  ${l}`).join("\n");
    const more = from - 1 + limit < lines.length ? `\n… ${lines.length - (from - 1 + limit)} more lines` : "";
    return body + more;
  }

  private async grep(pattern: string, path?: string): Promise<string> {
    const d = this.ws.dir;
    const targets = path ? [this.resolve(path)] : [join(d, "legacy"), join(d, "port", "src"), join(d, "port", "tests"), join(d, "port", "Cargo.toml"), join(d, "config", "sandbox.json")];
    const proc = Bun.spawn(["rg", "-n", "--no-heading", "--glob", "!target", "-e", pattern, ...targets], { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return (out.replaceAll(d + "/", "") || err || "(no matches)").trim();
  }

  private editFile(path: string, oldString: string, newString: string): string {
    const abs = this.writable(path);
    const text = readFileSync(abs, "utf8");
    const count = text.split(oldString).length - 1;
    if (count !== 1) throw new Error(`old_string occurs ${count} times in ${path}; it must occur exactly once`);
    writeFileSync(abs, text.replace(oldString, () => newString));
    return `edited ${path}`;
  }

  private async currentBinary(): Promise<string> {
    const build = await this.ws.build();
    if (!build.ok) throw new Error(`cargo build failed:\n${build.output}`);
    return build.binary;
  }

  private check(r: Repro, binary: string, tag: string): Promise<LocalCheckResult> {
    return localCheck({
      request: r.request,
      reply: r.reply,
      replyChunks: r.reply_chunks,
      config: configFile(r.config, this.scratch, tag),
      binary,
      checkout: this.ws.dir,
    });
  }

  /** Whether a fingerprint is this thread's: one of its keys, or the same step, piece and length relation. */
  private isTarget(fp: LocalCheckResult["fingerprint"]): boolean {
    if (!fp) return false;
    if (this.thread.kind !== "fingerprint") return true;
    const families = new Set([this.thread.fingerprint, ...this.clusters.map((c) => c.fingerprint)].filter(Boolean).map((f) => family(f!)));
    return this.thread.keys.includes(fp.key) || families.has(family(fp));
  }

  private async localCheckTool(input: any): Promise<string> {
    const baseline = input.build === "baseline";
    const binary = baseline ? this.baseline.binary : await this.currentBinary();
    const result = await this.check(input, binary, "check");
    const verdict = !result.fingerprint
      ? ""
      : this.thread.kind !== "fingerprint"
        ? "(a divergence)"
        : this.thread.keys.includes(result.fingerprint.key)
          ? "this IS one of this thread's fingerprint keys"
          : this.isTarget(result.fingerprint)
            ? "same step, piece and length relation as this thread (a different offset)"
            : `not this thread's fingerprint (thread ${this.thread.id}: ${this.thread.fingerprint ? family(this.thread.fingerprint) : "-"})`;
    return `build ${baseline ? `baseline ${this.baseline.id}` : "current"}${input.config ? " with your config" : " with config/sandbox.json"}\n${result.report}\n${verdict}`.trim();
  }

  private async runTests(): Promise<string> {
    const binary = await this.currentBinary();
    const cargo = await runCargoTests(this.ws.dir, this.ws.targetDir);
    const fixtures = await checkFixtures(binary, this.ws.dir, this.scratch);
    return `cargo test: ${cargo.ok ? "ok" : "FAILED"}\n${cargo.output}\n\nregression fixtures: ${fixtures.failures.length === 0 ? `all ${fixtures.count} match` : fixtures.failures.join("\n")}`;
  }

  private async submit(s: Submission): Promise<{ text: string; done?: WorkerOutcome }> {
    const problems: string[] = [];
    const all = repros(s);
    if (s.repro_request === undefined) problems.push("repro_request is missing");
    const build = await this.ws.build();
    for (const [i, r] of all.entries()) {
      const name = i === 0 ? "repro" : `more_repros[${i - 1}]`;
      const before = await this.check(r, this.baseline.binary, `before-${i}`);
      if (i === 0 || this.thread.kind === "sweep") {
        if (!before.fingerprint && typeof r.request !== "string" && JSON.stringify(r.request).includes("\ufffd")) {
          problems.push(
            `${name} is an object holding U+FFFD: a lone surrogate escape in a tool call's object arrives as U+FFFD, so the baseline has nothing to show. Pass the request as a JSON string that holds the raw request text with the escape written in it.`,
          );
        } else if (!before.fingerprint) {
          problems.push(
            `${name} matches on the baseline build: it does not show the problem (an object repro is written with JSON.stringify after your tool call was parsed; to send exact bytes, such as a lone surrogate escape, give the request as a string)`,
          );
        }
        else if (!this.isTarget(before.fingerprint)) {
          problems.push(`${name} gives ${before.fingerprint.key} (${family(before.fingerprint)}) on the baseline build, not this thread's fingerprint`);
        }
      }
      if (build.ok) {
        const after = await this.check(r, build.binary, `after-${i}`);
        if (!after.match) problems.push(`${name} still diverges on your build:\n${after.report}`);
      }
    }
    if (!build.ok) {
      problems.push(`the port does not build:\n${build.output}`);
    } else {
      const fixtures = await checkFixtures(build.binary, this.ws.dir, this.scratch);
      problems.push(...fixtures.failures.map((f) => `regression fixture fails: ${f}`));
      const cargo = await runCargoTests(this.ws.dir, this.ws.targetDir);
      if (!cargo.ok) problems.push(`cargo test fails:\n${cargo.output}`);
    }
    const outside = (await this.ws.changedPaths()).filter((p) => !p.startsWith("port/"));
    if (outside.length) problems.push(`the change touches files outside port/: ${outside.join(", ")}`);
    if (!(await this.ws.diff(["port/src", "port/Cargo.toml"])).trim()) problems.push("the change does not modify the port's code (port/src, port/Cargo.toml)");
    problems.push(...lintDiff(await this.ws.diff(), all.map((r) => [r.request, r.reply, r.reply_chunks]), this.ws.dir));
    if (problems.length > 0) return { text: `NOT ACCEPTED. Fix these and submit again:\n- ${problems.join("\n- ")}` };
    return { text: "Accepted: handed to an engineer for review.", done: { status: "submitted", submission: s, turns: this.turns, usage: this.usage } };
  }
}

function describeCall(name: string, input: any): string {
  if (name === "local_check") return `(${input.build ?? "current"}${input.config ? ", own config" : ""}${input.reply_chunks ? `, ${input.reply_chunks.length} chunks` : ""})`;
  if (["submit_fix", "give_up", "propose_exemption"].includes(name)) return "";
  return input.path ?? input.pattern ?? "";
}

/** One rolling cache breakpoint on the newest message; earlier ones are cleared. */
function withCacheBreakpoint(messages: any[]): any[] {
  return messages.map((m, i) => {
    if (i !== messages.length - 1 || !Array.isArray(m.content) || m.content.length === 0) return m;
    const content = m.content.map((b: any, j: number) => (j === m.content.length - 1 ? { ...b, cache_control: { type: "ephemeral" } } : b));
    return { ...m, content };
  });
}
