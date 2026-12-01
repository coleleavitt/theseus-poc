// One thread per fingerprint (the article's Slack thread): its state, and
// an append-only log under var/threads/<key>.md that humans can read.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fingerprint } from "./compare.ts";
import { VAR_DIR } from "./impls.ts";
import type { FeatureFlag } from "./traffic.ts";

export type ThreadStatus =
  | "open" // novel fingerprint, waiting for a worker
  | "merged" // fix merged; the outer loop is watching live traffic for the fingerprint
  | "closed" // fingerprint gone from its stratum after the fix
  | "stuck"; // workers failed; needs an engineer

export interface Thread {
  key: string;
  status: ThreadStatus;
  fingerprint: Fingerprint;
  stratum: FeatureFlag[];
  opened_pass: number;
  last_seen_pass: number;
  hits: number;
  attempts: number;
  reopened: number;
  fixed_build?: string;
  commit?: string;
  clean_passes: number;
}

const STATE = join(VAR_DIR, "threads.json");
const LOGS = join(VAR_DIR, "threads");

export function loadThreads(): Record<string, Thread> {
  return existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
}

export function saveThreads(threads: Record<string, Thread>): void {
  mkdirSync(VAR_DIR, { recursive: true });
  writeFileSync(STATE, JSON.stringify(threads, null, 2) + "\n");
}

export function threadLog(key: string, who: string, message: string): void {
  mkdirSync(LOGS, { recursive: true });
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  appendFileSync(join(LOGS, `${key}.md`), `**${stamp} ${who}:** ${message}\n\n`);
}
