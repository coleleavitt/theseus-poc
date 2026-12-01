// Runs the two implementations: the legacy pipeline in-process (loaded from a
// checkout, by content, so a legacy release mid-run takes effect), the Rust
// port as a subprocess.
//
//   port pre --config <path>   < request bytes
//   port post [--stream]       < the model's SSE chunks, each a u32 big-endian length + bytes
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Config, Step } from "../legacy/pipeline.ts";

export type { Config, Piece, Step } from "../legacy/pipeline.ts";

export const ROOT = join(import.meta.dir, "..");
export const VAR_DIR = join(ROOT, "var");
export const SANDBOX_CONFIG = join(ROOT, "config", "sandbox.json");
export const PRODUCTION_CONFIG = join(ROOT, "config", "production.json");

export interface RunResult {
  ok: boolean;
  steps: Step[];
  /** Set when the implementation crashed (non-zero exit, panic, exception). */
  crash?: string;
}

type Legacy = typeof import("../legacy/pipeline.ts");
const legacyModules = new Map<string, Promise<Legacy>>();

/** The legacy pipeline as it is in `checkout` right now. */
export function loadLegacy(checkout = ROOT): Promise<Legacy> {
  const path = join(checkout, "legacy", "pipeline.ts");
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 12);
  const key = `${path}?v=${hash}`;
  if (!legacyModules.has(key)) legacyModules.set(key, import(key));
  return legacyModules.get(key)!;
}

const configs = new Map<string, Config>();
export function loadConfig(path: string): Config {
  if (!configs.has(path)) configs.set(path, JSON.parse(readFileSync(path, "utf8")));
  return configs.get(path)!;
}

export function legacyPre(legacy: Legacy, raw: Uint8Array, configPath: string): RunResult {
  try {
    return { ok: true, steps: legacy.pre(raw, loadConfig(configPath)) };
  } catch (e) {
    return { ok: false, steps: [], crash: String(e) };
  }
}

export function legacyPost(legacy: Legacy, chunks: Uint8Array[], stream: boolean): RunResult {
  try {
    return { ok: true, steps: legacy.post(chunks, { stream }) };
  } catch (e) {
    return { ok: false, steps: [], crash: String(e) };
  }
}

/** The body the pipeline sends to the model, or null when it rejected the request. */
export function upstreamBody(steps: Step[]): string | null {
  return steps.find((s) => s.step === "upstream")?.pieces[0]?.text ?? null;
}

async function spawnPort(binary: string, args: string[], input: Uint8Array): Promise<RunResult> {
  const proc = Bun.spawn([binary, ...args], { stdin: input, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) return { ok: false, steps: [], crash: `exit ${code}: ${stderr.trim().slice(0, 2000)}` };
  return { ok: true, steps: JSON.parse(stdout).steps };
}

export function portPre(binary: string, raw: Uint8Array, configPath: string): Promise<RunResult> {
  return spawnPort(binary, ["pre", "--config", configPath], raw);
}

export function frames(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + 4 + c.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const c of chunks) {
    view.setUint32(at, c.length);
    out.set(c, at + 4);
    at += 4 + c.length;
  }
  return out;
}

export function portPost(binary: string, chunks: Uint8Array[], stream: boolean): Promise<RunResult> {
  return spawnPort(binary, stream ? ["post", "--stream"] : ["post"], frames(chunks));
}

function portSources(portDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (name === "target" || name.startsWith(".")) continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(rs|toml|lock)$/.test(name)) out.push(path);
    }
  };
  walk(portDir);
  return out;
}

/** Content hash of a checkout's port sources: the build id records carry. */
export function buildId(portDir: string): string {
  const hash = createHash("sha256");
  for (const path of portSources(portDir)) {
    hash.update(relative(portDir, path)).update("\0").update(readFileSync(path)).update("\0");
  }
  return hash.digest("hex").slice(0, 10);
}

export function buildBinary(id: string): string {
  return join(VAR_DIR, "builds", id, "port");
}

export interface Build {
  ok: boolean;
  id: string;
  binary: string;
  output: string;
}

/**
 * `cargo build --release` of a checkout's port, then a copy of the binary
 * under var/builds/<build id>/ so any later run can still execute it.
 * `targetDir` keeps each worker's cargo cache apart.
 */
export async function buildPort(checkout = ROOT, targetDir = join(checkout, "port", "target")): Promise<Build> {
  const portDir = join(checkout, "port");
  const id = buildId(portDir);
  const binary = buildBinary(id);
  if (existsSync(binary)) return { ok: true, id, binary, output: "" };
  const proc = Bun.spawn(["cargo", "build", "--release", "--quiet", "--color", "never"], {
    cwd: portDir,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir },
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
  mkdirSync(join(VAR_DIR, "builds", id), { recursive: true });
  copyFileSync(join(targetDir, "release", "port"), binary);
  return { ok: true, id, binary, output };
}
