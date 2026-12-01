// The seam between the inner and outer loops: the merge checks every fix
// must pass, the shortcut lint, and the engineer's review.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PORT_DIR, ROOT } from "./impls.ts";
import { localCheck } from "./local_check.ts";

export const FIXTURES_DIR = join(PORT_DIR, "tests", "fixtures");

async function run(cmd: string[], cwd = ROOT): Promise<{ ok: boolean; output: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, output: (out + err).trimEnd() };
}

export async function git(...args: string[]): Promise<string> {
  const r = await run(["git", ...args]);
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.output}`);
  return r.output;
}

export async function runCargoTests(): Promise<{ ok: boolean; output: string }> {
  const r = await run(["cargo", "test", "--release", "--quiet", "--color", "never"], PORT_DIR);
  const lines = r.output.split("\n").filter((l) => !/^\s*$|^running 0 tests|0 passed; 0 failed/.test(l));
  return { ok: r.ok, output: lines.slice(-60).join("\n") };
}

export interface Fixture {
  key: string;
  root_cause: string;
  request: unknown;
  reply?: unknown;
}

export function loadFixtures(): { file: string; fixture: Fixture }[] {
  if (!existsSync(FIXTURES_DIR)) return [];
  return readdirSync(FIXTURES_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => ({ file, fixture: JSON.parse(readFileSync(join(FIXTURES_DIR, file), "utf8")) }));
}

/** Every regression fixture must still match. */
export async function checkFixtures(binary: string): Promise<{ count: number; failures: string[] }> {
  const fixtures = loadFixtures();
  const failures: string[] = [];
  for (const { file, fixture } of fixtures) {
    const r = await localCheck({ request: fixture.request, reply: fixture.reply, binary });
    if (!r.match) failures.push(`${file} (${fixture.root_cause}) now diverges: ${r.fingerprint?.step} / ${r.fingerprint?.piece}`);
  }
  return { count: fixtures.length, failures };
}

/** The working tree's change to port/, new files included. */
export async function portDiff(): Promise<string> {
  await git("add", "--intent-to-add", "--", "port");
  return git("diff", "HEAD", "--", "port", ":(exclude)port/tests/fixtures");
}

/** Put port/ back to HEAD (a failed or rejected worker's changes). */
export async function discardPortChanges(): Promise<void> {
  await git("reset", "--quiet", "--", "port");
  await git("checkout", "--", "port");
  await git("clean", "-fdq", "--", "port");
}

function strings(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "object" && parsed !== null) return strings(parsed, out);
    } catch {}
    out.add(value);
  } else if (Array.isArray(value)) {
    value.forEach((v) => strings(v, out));
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) strings(v, out);
  }
  return out;
}

/**
 * Shortcuts the article's engineers kept catching, as far as a lint can:
 * code that special-cases the repro, weakened tests, edits outside the port.
 */
export function lintDiff(diff: string, repro: { repro_request?: unknown; repro_reply?: unknown }): string[] {
  const problems: string[] = [];
  const known = readFileSync(join(ROOT, "legacy", "pipeline.ts"), "utf8");
  const literals = [...strings(repro.repro_request), ...strings(repro.repro_reply)].filter(
    (s) => s.length >= 4 && !known.includes(s) && !/^(msg|toolu)_/.test(s),
  );
  // Tests may quote the repro; the implementation may not.
  const added: string[] = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      if (line.slice(4) !== "/dev/null") file = line.slice(6);
      continue;
    }
    if (line.startsWith("+") && !file.startsWith("port/tests/")) added.push(line.slice(1).replace(/\/\/.*$/, ""));
    if (file.startsWith("port/tests/") && line.startsWith("-") && line.includes("assert")) {
      problems.push(`the diff removes an assertion in ${file}: ${line.slice(1).trim()}`);
    }
  }
  const stringLiterals = added.flatMap((l) => [...l.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!));
  for (const lit of literals) {
    if (stringLiterals.some((s) => s.includes(lit))) problems.push(`the diff adds the literal "${lit}" from your repro: fix the class of input, not the repro`);
  }
  return problems;
}

/** Changes outside port/ and AGENTS.md: the worker must not have any. */
export async function outsideChanges(): Promise<string[]> {
  const status = await git("status", "--porcelain");
  return status
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((p) => !p.startsWith("port/") && p !== "AGENTS.md");
}

export interface ReviewDecision {
  approved: boolean;
  reviewer: string;
  reason?: string;
}

/** The engineer at the seam. `auto` approves (for unattended runs) but still prints the diff. */
export function engineerReview(diff: string, summary: string, auto: boolean): ReviewDecision {
  console.log(`\n----- PR for review -----\n${summary}\n\n${diff}\n-------------------------`);
  if (auto) return { approved: true, reviewer: "auto-approve (--auto-approve)" };
  const answer = prompt("Approve this fix? [y, or a reason to reject]")?.trim() ?? "";
  if (/^y(es)?$/i.test(answer)) return { approved: true, reviewer: "engineer" };
  return { approved: false, reviewer: "engineer", reason: answer || "rejected without a reason" };
}
