// The worker agent: Claude (through the shared account store) with tools
// over this repository. It gets one fingerprint and nothing about the
// traffic behind it, reproduces the divergence locally, fixes the port, and
// submits. The harness re-checks every claim before an engineer sees the diff.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { send } from "./claude.ts";
import { buildPort, ROOT, VAR_DIR } from "./impls.ts";
import { localCheck } from "./local_check.ts";
import { checkFixtures, lintDiff, portDiff, runCargoTests } from "./review.ts";
import type { Cluster } from "./triage.ts";
import type { Thread } from "./threads.ts";

export const AGENT_MODEL = process.env.THESUS_AGENT_MODEL ?? "claude-opus-5-5";
const MAX_RESULT = 14_000;

export interface Submission {
  title: string;
  root_cause: string;
  fix_summary: string;
  repro_request: unknown;
  repro_reply?: unknown;
}

export interface Usage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface WorkerOutcome {
  status: "submitted" | "gave_up" | "out_of_turns";
  submission?: Submission;
  reason?: string;
  turns: number;
  usage: Usage;
}

const TOOLS = [
  {
    name: "list_files",
    description: "List a directory of the repository (recursive, sources only).",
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
    description: "ripgrep a regex over legacy/ and port/ (or the given path). Returns file:line:text.",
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
      "Run one request through both implementations with a mocked model and show every difference in full. " +
      "build 'baseline' is the build the fingerprint was recorded on; 'current' (default) rebuilds your working tree first. " +
      "The reply (a Messages API response object) is replayed through the output steps; without it a plain text reply is used. " +
      "Reports the fingerprint production would record for this input and whether it is the target.",
    input_schema: {
      type: "object",
      properties: {
        request: { description: "The customer request: a JSON object, or a string sent byte for byte." },
        reply: { description: "Optional model reply to replay: a JSON object, or a string sent byte for byte." },
        build: { type: "string", enum: ["current", "baseline"] },
      },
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
      "Submit the fix. The harness checks that the repro reproduces the target fingerprint on the baseline build, " +
      "matches on your build, that all fixtures and tests pass and that the diff takes no shortcuts. Returns the problems, or hands the diff to an engineer.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Commit subject: imperative, at most 60 characters." },
        root_cause: { type: "string", description: "One sentence: which inputs diverge and why." },
        fix_summary: { type: "string" },
        repro_request: { description: "The request that reproduces the target fingerprint." },
        repro_reply: { description: "The model reply the repro needs (output-step fingerprints)." },
      },
      required: ["title", "root_cause", "fix_summary", "repro_request"],
    },
  },
  {
    name: "give_up",
    description: "Stop without a fix and say what blocked you.",
    input_schema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
  },
];

function systemPrompt(): string {
  return `You are a parity worker on the Rust port of a gateway service. The legacy TypeScript service in legacy/pipeline.ts runs production today and is the definition of correct. The Rust port in port/ must produce byte-identical output at every pipeline step: validate, resolve_settings, build_prompt (before the model call), process_output and count_usage (on the model's reply).

Production shadows live traffic through both implementations. The model runs once per request on the legacy prompt and its reply is replayed through both output paths. You cannot see that traffic: customer requests are private. When outputs differ, production records only a fingerprint: the step, the piece of the step's output (label, index and count), the byte length on each side, the byte offset of the first difference, and how the lengths relate. Text is never recorded. A request records only its first divergence, and the same bug leaves the same fingerprint key across requests.

Your job, for one fingerprint:
1. Hypothesize which inputs produce this shape of difference. Read the legacy code for that step and the port code for it. Same length usually means reordering or substitution; a shorter port piece means the port drops or fails to escape something; a longer one means it adds or keeps something.
2. Reproduce: write a request (and for process_output or count_usage, the model reply to replay) and run local_check with build "baseline" until the fingerprint it reports is the target key. Inputs you write are yours, so local_check shows full text.
3. Fix the port so the legacy behavior holds for the whole class of inputs, not just your repro. Then run local_check on the current build until it reports MATCH, and run run_tests.
4. Sweep: look for the same class of bug elsewhere in port/ and fix it in the same change.
5. Call submit_fix. If it reports problems, fix them and submit again.

Work efficiently: read the relevant files in full once, keep hypotheses concrete, and prefer one decisive local_check over many small ones.

${readFileSync(join(ROOT, "AGENTS.md"), "utf8")}`;
}

function taskPrompt(thread: Thread, cluster: Cluster, baseline: string): string {
  return `Thread ${thread.key}: a new fingerprint on build ${baseline}.

Fingerprint (first request):
${JSON.stringify(cluster.fingerprint, null, 2)}

Cluster: ${cluster.count} requests this pass (${(cluster.share * 100).toFixed(1)}% of compared traffic).
Feature flags every one of these requests had: ${cluster.stratum.length ? cluster.stratum.join(", ") : "(none in common)"}.
Shapes seen (piece_index/pieces, legacy_len, port_len, first_diff_byte):
${cluster.samples.map((s) => `  ${s.piece_index}/${s.pieces}  ${s.legacy_len}  ${s.port_len}  ${s.first_diff_byte}`).join("\n")}
${thread.reopened ? `\nThis thread was reopened ${thread.reopened} time(s): an earlier fix did not make the fingerprint disappear from live traffic.` : ""}${thread.attempts ? `\nEarlier workers failed on this thread ${thread.attempts} time(s).` : ""}

Reproduce it, fix the port, and submit.`;
}

const DENIED = ["var", "node_modules", ".git", "port/target"];

function resolvePath(path: string): string {
  const rel = normalize(path).replace(/^\.?\/+/, "");
  const abs = join(ROOT, rel);
  const back = relative(ROOT, abs);
  if (back.startsWith("..") || DENIED.some((d) => back === d || back.startsWith(d + "/"))) {
    throw new Error(`${path}: outside the files you may read`);
  }
  return abs;
}

function writablePath(path: string): string {
  const abs = resolvePath(path);
  const rel = relative(ROOT, abs);
  if (!rel.startsWith("port/") || rel.startsWith("port/tests/fixtures/") || !/\.(rs|toml)$/.test(rel)) {
    throw new Error(`${path}: you may only write .rs and .toml files under port/ (not port/tests/fixtures/)`);
  }
  return abs;
}

function listFiles(path: string): string {
  const root = resolvePath(path);
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = relative(ROOT, abs);
      if (DENIED.some((d) => rel === d || rel.startsWith(d + "/"))) continue;
      if (statSync(abs).isDirectory()) walk(abs);
      else out.push(`${rel}  (${statSync(abs).size} B)`);
    }
  };
  walk(root);
  return out.join("\n") || "(empty)";
}

function readFile(path: string, offset = 1, limit = 600): string {
  const lines = readFileSync(resolvePath(path), "utf8").split("\n");
  const from = Math.max(1, offset);
  const slice = lines.slice(from - 1, from - 1 + limit);
  const body = slice.map((l, i) => `${String(from + i).padStart(5)}  ${l}`).join("\n");
  const more = from - 1 + limit < lines.length ? `\n… ${lines.length - (from - 1 + limit)} more lines` : "";
  return body + more;
}

async function grep(pattern: string, path?: string): Promise<string> {
  const targets = path ? [resolvePath(path)] : [join(ROOT, "legacy"), join(ROOT, "port", "src"), join(ROOT, "port", "tests"), join(ROOT, "port", "Cargo.toml")];
  const proc = Bun.spawn(["rg", "-n", "--no-heading", "--glob", "!target", "-e", pattern, ...targets], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return (out.replaceAll(ROOT + "/", "") || err || "(no matches)").trim();
}

function editFile(path: string, oldString: string, newString: string): string {
  const abs = writablePath(path);
  const text = readFileSync(abs, "utf8");
  const count = text.split(oldString).length - 1;
  if (count !== 1) throw new Error(`old_string occurs ${count} times in ${path}; it must occur exactly once`);
  writeFileSync(abs, text.replace(oldString, () => newString));
  return `edited ${path}`;
}

function clip(text: string): string {
  return text.length <= MAX_RESULT ? text : text.slice(0, MAX_RESULT) + `\n… (${text.length - MAX_RESULT} more characters)`;
}

export class Worker {
  readonly messages: any[] = [];
  readonly usage: Usage = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  turns = 0;
  private readonly transcript: string;

  constructor(
    readonly thread: Thread,
    readonly cluster: Cluster,
    readonly baseline: { id: string; binary: string },
    readonly maxTurns = 45,
  ) {
    mkdirSync(join(VAR_DIR, "agents"), { recursive: true });
    this.transcript = join(VAR_DIR, "agents", `${thread.key}-attempt${thread.attempts + 1}.jsonl`);
  }

  private log(entry: unknown) {
    appendFileSync(this.transcript, JSON.stringify(entry) + "\n");
  }

  private note(text: string) {
    console.log(`    [worker ${this.thread.key}] ${text}`);
  }

  async start(): Promise<WorkerOutcome> {
    return this.run(taskPrompt(this.thread, this.cluster, this.baseline.id));
  }

  /** Continue the same conversation (an engineer's rejection, for example). */
  async run(userText: string): Promise<WorkerOutcome> {
    this.messages.push({ role: "user", content: [{ type: "text", text: userText }] });
    this.log({ role: "user", text: userText });
    const system = [{ type: "text", text: systemPrompt(), cache_control: { type: "ephemeral" } }];
    for (let turnsThisRun = 0; turnsThisRun < this.maxTurns; turnsThisRun++) {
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
        this.messages.push({ role: "user", content: [{ type: "text", text: "Continue with the tools. Finish with submit_fix or give_up." }] });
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

  private async call(name: string, input: any): Promise<{ text: string; done?: WorkerOutcome }> {
    this.note(`${name} ${describeCall(name, input)}`);
    try {
      switch (name) {
        case "list_files":
          return { text: listFiles(input.path ?? ".") };
        case "read_file":
          return { text: readFile(input.path, input.offset, input.limit) };
        case "grep":
          return { text: await grep(input.pattern, input.path) };
        case "write_file":
          mkdirSync(dirname(writablePath(input.path)), { recursive: true });
          writeFileSync(writablePath(input.path), input.content);
          return { text: `wrote ${input.path}` };
        case "edit_file":
          return { text: editFile(input.path, input.old_string, input.new_string) };
        case "local_check":
          return { text: await this.localCheck(input) };
        case "run_tests":
          return { text: await this.runTests() };
        case "submit_fix":
          return this.submit(input as Submission);
        case "give_up":
          return { text: "ok", done: { status: "gave_up", reason: input.reason, turns: this.turns, usage: this.usage } };
        default:
          return { text: `unknown tool ${name}` };
      }
    } catch (e) {
      return { text: `error: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  private async currentBinary(): Promise<string> {
    const build = await buildPort();
    if (!build.ok) throw new Error(`cargo build failed:\n${build.output}`);
    return build.binary;
  }

  private async localCheck(input: any): Promise<string> {
    const binary = input.build === "baseline" ? this.baseline.binary : await this.currentBinary();
    const result = await localCheck({ request: input.request, reply: input.reply, binary });
    const target = this.thread.key;
    const verdict = result.fingerprint?.key === target ? "this IS the target fingerprint" : `target is ${target}: not this one`;
    return `build ${input.build === "baseline" ? `baseline ${this.baseline.id}` : "current"}\n${result.report}\n${result.fingerprint ? verdict : ""}`.trim();
  }

  private async runTests(): Promise<string> {
    const binary = await this.currentBinary();
    const cargo = await runCargoTests();
    const fixtures = await checkFixtures(binary);
    return `cargo test: ${cargo.ok ? "ok" : "FAILED"}\n${cargo.output}\n\nregression fixtures: ${fixtures.failures.length === 0 ? `all ${fixtures.count} match` : fixtures.failures.join("\n")}`;
  }

  private async submit(s: Submission): Promise<{ text: string; done?: WorkerOutcome }> {
    const problems: string[] = [];
    if (s.repro_request === undefined) problems.push("repro_request is missing");
    const before = await localCheck({ request: s.repro_request, reply: s.repro_reply, binary: this.baseline.binary });
    if (before.fingerprint?.key !== this.thread.key) {
      problems.push(`the repro does not reproduce ${this.thread.key} on the baseline build (it gives ${before.fingerprint?.key ?? "MATCH"})`);
    }
    const build = await buildPort();
    if (!build.ok) {
      problems.push(`the port does not build:\n${build.output}`);
    } else {
      const after = await localCheck({ request: s.repro_request, reply: s.repro_reply, binary: build.binary });
      if (!after.match) problems.push(`the repro still diverges on your build:\n${after.report}`);
      const fixtures = await checkFixtures(build.binary);
      problems.push(...fixtures.failures.map((f) => `regression fixture fails: ${f}`));
      const cargo = await runCargoTests();
      if (!cargo.ok) problems.push(`cargo test fails:\n${cargo.output}`);
    }
    problems.push(...lintDiff(await portDiff(), s));
    if (problems.length > 0) return { text: `NOT ACCEPTED. Fix these and submit again:\n- ${problems.join("\n- ")}` };
    return { text: "Accepted: handed to an engineer for review.", done: { status: "submitted", submission: s, turns: this.turns, usage: this.usage } };
  }
}

function describeCall(name: string, input: any): string {
  if (name === "local_check") return `(${input.build ?? "current"})`;
  if (name === "submit_fix" || name === "give_up") return "";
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
