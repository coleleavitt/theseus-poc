// Runs the two implementations: the legacy pipeline in-process, the Rust
// port as a subprocess (`port pre|post`, steps as JSON on stdout).
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as legacy from "../legacy/pipeline.ts";
import type { Step } from "../legacy/pipeline.ts";

export type { Piece, Step } from "../legacy/pipeline.ts";

export const ROOT = join(import.meta.dir, "..");
export const PORT_DIR = join(ROOT, "port");
export const VAR_DIR = join(ROOT, "var");
const CURRENT_BINARY = join(PORT_DIR, "target", "release", "port");

export interface RunResult {
  ok: boolean;
  steps: Step[];
  /** Set when the implementation crashed (non-zero exit, panic, exception). */
  crash?: string;
}

export function legacyPre(raw: Uint8Array): RunResult & { upstream: Record<string, unknown> | null } {
  try {
    const result = legacy.pre(raw);
    return { ok: true, steps: result.steps, upstream: result.upstream };
  } catch (e) {
    return { ok: false, steps: [], upstream: null, crash: String(e) };
  }
}

export function legacyPost(raw: Uint8Array): RunResult {
  try {
    return { ok: true, steps: legacy.post(raw).steps };
  } catch (e) {
    return { ok: false, steps: [], crash: String(e) };
  }
}

export async function runPort(binary: string, mode: "pre" | "post", input: Uint8Array): Promise<RunResult> {
  const proc = Bun.spawn([binary, mode], { stdin: input, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) return { ok: false, steps: [], crash: `exit ${code}: ${stderr.trim().slice(0, 2000)}` };
  return { ok: true, steps: JSON.parse(stdout).steps };
}

function portSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (name === "target" || name.startsWith(".")) continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(rs|toml|lock)$/.test(name)) out.push(path);
    }
  };
  walk(PORT_DIR);
  return out;
}

/** Content hash of the port's sources: the build id the shadow records carry. */
export function buildId(): string {
  const hash = createHash("sha256");
  for (const path of portSources()) {
    hash.update(relative(PORT_DIR, path)).update("\0").update(readFileSync(path)).update("\0");
  }
  return hash.digest("hex").slice(0, 10);
}

export function buildDir(id: string): string {
  return join(VAR_DIR, "builds", id);
}

/**
 * `cargo build --release` of the working tree, then a copy of the binary
 * under var/builds/<build id>/ so later runs can still execute this build.
 */
export async function buildPort(): Promise<{ ok: boolean; id: string; binary: string; output: string }> {
  const id = buildId();
  const binary = join(buildDir(id), "port");
  if (existsSync(binary)) return { ok: true, id, binary, output: "" };
  const proc = Bun.spawn(["cargo", "build", "--release", "--quiet", "--color", "never"], {
    cwd: PORT_DIR,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const output = (stdout + stderr).trim();
  if (code !== 0) return { ok: false, id, binary, output };
  mkdirSync(buildDir(id), { recursive: true });
  copyFileSync(CURRENT_BINARY, binary);
  return { ok: true, id, binary, output };
}
