// The seam between the inner and outer loops: the checks every fix must
// pass before an engineer sees it, the lints that turn repeated review
// comments into mechanical checks, the drift check on legacy changes, and
// the memory file every agent reads.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./impls.ts";
import { localCheck } from "./local_check.ts";
import { git, gitOk } from "./workspace.ts";

export function fixturesDir(checkout = ROOT): string {
  return join(checkout, "port", "tests", "fixtures");
}

export async function runCargoTests(checkout: string, targetDir: string): Promise<{ ok: boolean; output: string }> {
  const proc = Bun.spawn(["cargo", "test", "--release", "--quiet", "--color", "never"], {
    cwd: join(checkout, "port"),
    env: { ...process.env, CARGO_TARGET_DIR: targetDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const lines = (out + err).split("\n").filter((l) => !/^\s*$|^running 0 tests|0 passed; 0 failed/.test(l));
  return { ok: code === 0, output: lines.slice(-60).join("\n") };
}

/** A regression input a merged fix left behind; `config` names a sandbox-relative config the repro needs. */
export interface Fixture {
  thread: string;
  root_cause: string;
  request: unknown;
  reply?: unknown;
  reply_chunks?: string[];
  config?: unknown;
}

export function loadFixtures(checkout = ROOT): { file: string; fixture: Fixture }[] {
  const dir = fixturesDir(checkout);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap((file) => {
      const parsed = JSON.parse(readFileSync(join(dir, file), "utf8"));
      return (Array.isArray(parsed) ? parsed : [parsed]).map((fixture: Fixture) => ({ file, fixture }));
    });
}

/** Writes a config object for a check and returns its path. */
export function configFile(config: unknown, dir: string, name: string): string | undefined {
  if (config === undefined) return undefined;
  const path = join(dir, `${name}.config.json`);
  writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config));
  return path;
}

/** Every regression fixture must still match. */
export async function checkFixtures(binary: string, checkout: string, scratch: string): Promise<{ count: number; failures: string[] }> {
  const fixtures = loadFixtures(checkout);
  const failures: string[] = [];
  for (const [i, { file, fixture }] of fixtures.entries()) {
    const r = await localCheck({
      request: fixture.request,
      reply: fixture.reply,
      replyChunks: fixture.reply_chunks,
      config: configFile(fixture.config, scratch, `fixture-${i}`),
      binary,
      checkout,
    });
    if (!r.match) failures.push(`${file} (${fixture.root_cause}) now diverges: ${r.fingerprint?.step} / ${r.fingerprint?.piece}`);
  }
  return { count: fixtures.length, failures };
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

export interface LintRule {
  pattern: string;
  message: string;
  /** Path prefix the rule applies to (default port/src/). */
  paths?: string;
}

export const LINTS = join(ROOT, "parity", "lints.json");

export function loadLints(): LintRule[] {
  return existsSync(LINTS) ? JSON.parse(readFileSync(LINTS, "utf8")) : [];
}

/**
 * Shortcuts the article's engineers kept catching, as far as a lint can:
 * code that special-cases the repro, weakened tests, and the patterns
 * reviewers banned (parity/lints.json).
 */
export function lintDiff(diff: string, repros: unknown[], checkout = ROOT): string[] {
  const problems: string[] = [];
  const known = readFileSync(join(checkout, "legacy", "pipeline.ts"), "utf8");
  const literals = [...new Set(repros.flatMap((r) => [...strings(r)]))].filter(
    (s) => s.length >= 4 && !known.includes(s) && !/^(msg|toolu)_/.test(s),
  );
  const rules = loadLints();
  const added: { file: string; line: string }[] = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      if (line.slice(4) !== "/dev/null") file = line.slice(6);
      continue;
    }
    if (line.startsWith("+")) added.push({ file, line: line.slice(1) });
    if (file.startsWith("port/tests/") && line.startsWith("-") && line.includes("assert")) {
      problems.push(`the diff removes an assertion in ${file}: ${line.slice(1).trim()}`);
    }
  }
  // Tests may quote the repro; the implementation may not.
  const code = added.filter((a) => !a.file.startsWith("port/tests/"));
  const stringLiterals = code.flatMap((a) => [...a.line.replace(/\/\/.*$/, "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!));
  for (const lit of literals) {
    if (stringLiterals.some((s) => s.includes(lit))) problems.push(`the diff adds the literal "${lit}" from your repro: fix the class of input, not the repro`);
  }
  for (const rule of rules) {
    const re = new RegExp(rule.pattern);
    for (const a of added.filter((a) => a.file.startsWith(rule.paths ?? "port/src/"))) {
      if (re.test(a.line)) problems.push(`lint (${rule.pattern}) in ${a.file}: ${rule.message}  [${a.line.trim()}]`);
    }
  }
  return problems;
}

/**
 * The drift check on a commit: changing the legacy service needs a matching
 * change to the port, or a `Port-Exemption:` trailer that says why not (for
 * example, that a parity thread will port it).
 */
export function driftProblemsFor(files: string[], message: string): string[] {
  if (!files.some((f) => f.startsWith("legacy/"))) return [];
  if (files.some((f) => f.startsWith("port/"))) return [];
  if (/^Port-Exemption: \S/m.test(message)) return [];
  return [`changes legacy/ (${files.filter((f) => f.startsWith("legacy/")).join(", ")}) without a port change or a Port-Exemption: trailer`];
}

export async function driftProblems(rev: string, cwd = ROOT): Promise<string[]> {
  const files = (await gitOk(cwd, "show", "--name-only", "--format=", rev)).split("\n").filter(Boolean);
  const message = await gitOk(cwd, "show", "--no-patch", "--format=%B", rev);
  return driftProblemsFor(files, message).map((p) => `${rev} ${p}`);
}

const AGENTS = join(ROOT, "AGENTS.md");
export const RULES = "## Rules learned from review";
export const NOTES = "## Notes from review";

function section(text: string, heading: string): { start: number; end: number } {
  const start = text.indexOf(heading) + heading.length;
  const next = text.indexOf("\n## ", start);
  return { start, end: next < 0 ? text.length : next };
}

export function readSection(heading: string, path = AGENTS): string[] {
  const text = readFileSync(path, "utf8");
  const { start, end } = section(text, heading);
  return text
    .slice(start, end)
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2));
}

export function writeSection(heading: string, lines: string[], path = AGENTS): void {
  const text = readFileSync(path, "utf8");
  const { start, end } = section(text, heading);
  const body = lines.map((l) => `- ${l}`).join("\n");
  writeFileSync(path, `${text.slice(0, start)}\n${body}${body ? "\n" : ""}${end < text.length ? "\n" : ""}${text.slice(end).replace(/^\n+/, "")}`);
}

/** Commit memory files on main (AGENTS.md, parity/). */
export async function commitMemory(subject: string, paths: string[]): Promise<void> {
  await gitOk(ROOT, "add", "--", ...paths);
  const staged = await git(ROOT, "diff", "--cached", "--quiet");
  if (!staged.ok) await gitOk(ROOT, "commit", "--quiet", "-m", subject);
}
