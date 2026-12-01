// One thread per bug (the article's Slack thread): its state, and an
// append-only log under var/threads/<id>.md that people can read and answer.
// A bug can leave several fingerprint keys; the coordinator links each new
// key to a thread.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fingerprint } from "./compare.ts";
import { VAR_DIR } from "./impls.ts";
import type { FeatureFlag } from "./traffic.ts";

export type ThreadKind =
  | "fingerprint" // a divergence seen on shadowed traffic
  | "drift" // a legacy change the port has to mirror
  | "sweep" // a new rule: look for the same mistake elsewhere in the port
  | "memory"; // the rules curator's proposal for AGENTS.md and the lints

export type ThreadStatus =
  | "open" // waiting for a worker
  | "working" // a worker owns it
  | "review" // a fix or an exemption waits for an engineer
  | "merged" // fix merged; the outer loop is watching traffic for its keys
  | "closed" // keys gone on traffic (or the drift/sweep work merged)
  | "exempt" // an engineer approved the difference as deliberate
  | "stuck"; // workers failed; waits for an engineer's message

export interface FixRecord {
  commit: string;
  title: string;
  root_cause: string;
  fix_summary: string;
  /** The fix's change to the port, for the next worker if the thread reopens. */
  diff: string;
  /** Main just before the merge (the same code without this fix): the control for the A/B check. */
  baseline: string;
  build: string;
  pass: number;
}

export interface Thread {
  id: string;
  kind: ThreadKind;
  title: string;
  status: ThreadStatus;
  keys: string[];
  /** The fingerprint of the largest cluster linked to the thread. */
  fingerprint?: Fingerprint;
  stratum: FeatureFlag[];
  /** Build on which the thread's keys were first seen: the control while no fix is merged. */
  first_build?: string;
  opened_pass: number;
  last_seen_pass: number;
  hits: number;
  attempts: number;
  reopened: number;
  clean_passes: number;
  fixes: FixRecord[];
  drift?: { from: string; to: string; summary: string };
  rule?: string;
  exemption?: string;
  /** The thread whose merged fix also removed this one's bug. */
  covered_by?: string;
  /** Messages from engineers that the next worker should read. */
  notes: string[];
  issue?: number;
  pr?: number;
  branch?: string;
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

export function newThread(
  threads: Record<string, Thread>,
  fields: Pick<Thread, "kind" | "title"> & Partial<Thread>,
  pass: number,
): Thread {
  const n = Object.keys(threads).length + 1;
  const thread: Thread = {
    id: `T${String(n).padStart(2, "0")}`,
    status: "open",
    keys: [],
    stratum: [],
    opened_pass: pass,
    last_seen_pass: pass,
    hits: 0,
    attempts: 0,
    reopened: 0,
    clean_passes: 0,
    fixes: [],
    notes: [],
    ...fields,
  };
  threads[thread.id] = thread;
  return thread;
}

export function threadLogPath(id: string): string {
  return join(LOGS, `${id}.md`);
}

export function threadLog(id: string, who: string, message: string): void {
  mkdirSync(LOGS, { recursive: true });
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  appendFileSync(threadLogPath(id), `**${stamp} ${who}:** ${message}\n\n`);
}

const COMMENTS = join(VAR_DIR, "comments.jsonl");

/** Every engineer comment (review rejections, thread messages): what the rules curator reads. */
export function recordComment(thread: string, kind: "rejection" | "message", text: string): void {
  mkdirSync(VAR_DIR, { recursive: true });
  appendFileSync(COMMENTS, JSON.stringify({ at: new Date().toISOString(), thread, kind, text }) + "\n");
}

export function loadComments(): { at: string; thread: string; kind: string; text: string }[] {
  if (!existsSync(COMMENTS)) return [];
  return readFileSync(COMMENTS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
