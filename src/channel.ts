// Where threads live and where engineers answer. Every channel keeps the
// local log under var/threads/; the GitHub channel also mirrors each thread
// to an issue and each fix to a pull request, and reads engineers' comments
// from both.
//
// Local engineers answer with `bun run say <thread> <message>` and
// `bun run review <thread> approve|<reason>`; on GitHub they comment on the
// issue, and comment `/approve` (or anything else: a rejection) on the PR.
// Only the reviewers' comments count (`--reviewers`, default: the gh user).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VAR_DIR } from "./impls.ts";
import { threadLog, type Thread } from "./threads.ts";

export interface ReviewRequest {
  title: string;
  body: string;
  diff: string;
  /** The fix branch; an exemption proposal has none. */
  branch?: string;
}

export interface ReviewDecision {
  approved: boolean;
  reviewer: string;
  reason?: string;
}

export interface Channel {
  readonly name: string;
  open(thread: Thread, summary: string): Promise<void>;
  post(thread: Thread, who: string, text: string): Promise<void>;
  /** Engineers' messages on the thread since the last call. */
  inbox(thread: Thread): Promise<string[]>;
  requestReview(thread: Thread, request: ReviewRequest): Promise<void>;
  /** The engineer's answer to the open review, once there is one. */
  decision(thread: Thread): Promise<ReviewDecision | null>;
  finishReview(thread: Thread, merged: boolean, note: string): Promise<void>;
  close(thread: Thread, note: string): Promise<void>;
  reopen(thread: Thread, note: string): Promise<void>;
}

export const INBOX_DIR = join(VAR_DIR, "inbox");
export const REVIEWS_DIR = join(VAR_DIR, "reviews");

function readLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

export class LocalChannel implements Channel {
  readonly name = "local";
  private readonly consumed = new Map<string, number>();

  async open(thread: Thread, summary: string): Promise<void> {
    threadLog(thread.id, "coordinator", `opened ${thread.id} (${thread.kind}): ${thread.title}\n\n${summary}`);
  }

  async post(thread: Thread, who: string, text: string): Promise<void> {
    threadLog(thread.id, who, text);
  }

  async inbox(thread: Thread): Promise<string[]> {
    const lines = readLines(join(INBOX_DIR, `${thread.id}.jsonl`));
    const from = this.consumed.get(thread.id) ?? 0;
    this.consumed.set(thread.id, lines.length);
    const messages = lines.slice(from).map((l) => JSON.parse(l).text as string);
    for (const m of messages) threadLog(thread.id, "engineer", m);
    return messages;
  }

  async requestReview(thread: Thread, request: ReviewRequest): Promise<void> {
    mkdirSync(REVIEWS_DIR, { recursive: true });
    rmSync(join(REVIEWS_DIR, `${thread.id}.decision`), { force: true });
    writeFileSync(join(REVIEWS_DIR, `${thread.id}.md`), `# ${request.title}\n\n${request.body}\n\n\`\`\`diff\n${request.diff}\n\`\`\`\n`);
    threadLog(thread.id, "coordinator", `review requested: ${request.title}. Answer with \`bun run review ${thread.id} approve\` or \`bun run review ${thread.id} "<reason>"\` (diff in var/reviews/${thread.id}.md).`);
  }

  async decision(thread: Thread): Promise<ReviewDecision | null> {
    const path = join(REVIEWS_DIR, `${thread.id}.decision`);
    if (!existsSync(path)) return null;
    const answer = readFileSync(path, "utf8").trim();
    rmSync(path);
    return /^(y|yes|approve)$/i.test(answer)
      ? { approved: true, reviewer: "engineer" }
      : { approved: false, reviewer: "engineer", reason: answer || "rejected without a reason" };
  }

  async finishReview(thread: Thread, _merged: boolean, note: string): Promise<void> {
    threadLog(thread.id, "merge", note);
  }

  async close(thread: Thread, note: string): Promise<void> {
    threadLog(thread.id, "coordinator", note);
  }

  async reopen(thread: Thread, note: string): Promise<void> {
    threadLog(thread.id, "outer loop", note);
  }
}

const MARK = "<!-- thesus -->";
const MAX_COMMENT = 60_000;

const TRANSIENT = /timeout|timed out|dial tcp|connection reset|EOF|HTTP 5\d\d|502|503|504|rate limit/i;

/** A gh command; network failures are retried, since a run outlives many of them. */
async function gh(args: string[], input?: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const proc = Bun.spawn(["gh", ...args], { stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code === 0) return out.trim();
    if (attempt >= 5 || !TRANSIENT.test(err)) throw new Error(`gh ${args.slice(0, 3).join(" ")}: ${err.trim()}`);
    await Bun.sleep(3000 * attempt);
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err.trim()}`);
  return out.trim();
}

function clip(text: string): string {
  return text.length <= MAX_COMMENT ? text : `${text.slice(0, MAX_COMMENT)}\n\n… (${text.length - MAX_COMMENT} more characters in the local log)`;
}

interface GitHubState {
  seen: Record<string, number>;
}

/** Threads as issues and fixes as PRs into `base` (a per-run branch, never main). */
export class GitHubChannel implements Channel {
  readonly name: string;
  private readonly local = new LocalChannel();
  private readonly statePath = join(VAR_DIR, "github.json");
  private readonly state: GitHubState;

  constructor(
    readonly repo: string,
    readonly base: string,
    readonly root: string,
    /** GitHub logins whose comments count as an engineer's. */
    readonly reviewers: string[],
    readonly remote = "github",
  ) {
    this.name = `github ${repo} (base ${base}, reviewers ${reviewers.join(", ")})`;
    this.state = existsSync(this.statePath) ? JSON.parse(readFileSync(this.statePath, "utf8")) : { seen: {} };
  }

  private save(): void {
    writeFileSync(this.statePath, JSON.stringify(this.state, null, 2) + "\n");
  }

  /** Publish the run's base branch (local main). */
  async publishBase(): Promise<void> {
    await git(this.root, "push", "--quiet", "--force", this.remote, `main:refs/heads/${this.base}`);
  }

  private comment(kind: "issue" | "pr", n: number, who: string, text: string): Promise<string> {
    return gh([kind, "comment", String(n), "--repo", this.repo, "--body-file", "-"], clip(`${MARK}\n**${who}:** ${text}`));
  }

  /** The local log is the record; a GitHub mirror that fails is logged, not fatal. */
  private async mirror(what: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      console.error(`  github: ${what} failed: ${String(e).slice(0, 300)}`);
    }
  }

  /**
   * The engineers' comments on an issue or PR that this channel has not
   * returned yet: comments by the reviewers, without the harness's mark.
   * Review bots on the repository comment too; they are not engineers.
   */
  private async humanComments(n: number): Promise<string[]> {
    const raw = await gh(["api", `repos/${this.repo}/issues/${n}/comments?per_page=100`]);
    const key = String(n);
    const seen = this.state.seen[key] ?? 0;
    const fresh = (JSON.parse(raw) as { id: number; body: string; user: { login: string } }[]).filter((c) => c.id > seen);
    if (fresh.length) {
      this.state.seen[key] = Math.max(...fresh.map((c) => c.id));
      this.save();
    }
    return fresh.filter((c) => this.reviewers.includes(c.user.login) && !c.body.includes(MARK)).map((c) => c.body.trim());
  }

  async open(thread: Thread, summary: string): Promise<void> {
    await this.local.open(thread, summary);
    await this.mirror(`opening the issue for ${thread.id}`, async () => {
      const url = await gh(
        ["issue", "create", "--repo", this.repo, "--title", `[thesus] ${thread.id}: ${thread.title}`, "--body-file", "-"],
        clip(`${MARK}\nThread **${thread.id}** (${thread.kind}), opened by the coordinator.\n\n${summary}\n\nComment here to steer the worker that owns this thread.`),
      );
      thread.issue = Number(url.split("/").pop());
    });
  }

  async post(thread: Thread, who: string, text: string): Promise<void> {
    await this.local.post(thread, who, text);
    if (thread.issue) await this.mirror(`commenting on #${thread.issue}`, () => this.comment("issue", thread.issue!, who, text));
  }

  async inbox(thread: Thread): Promise<string[]> {
    const messages = [...(await this.local.inbox(thread))];
    if (thread.issue) {
      for (const m of await this.humanComments(thread.issue)) {
        await this.local.post(thread, "engineer (GitHub)", m);
        messages.push(m);
      }
    }
    return messages;
  }

  async requestReview(thread: Thread, request: ReviewRequest): Promise<void> {
    await this.local.requestReview(thread, request);
    const body = `${MARK}\n${request.body}\n\nThread: #${thread.issue}\n\nComment \`/approve\` to merge, or write what is wrong: the worker reads it and continues.`;
    if (!request.branch) {
      // An exemption proposal: review it on the thread's issue.
      if (thread.issue) await this.comment("issue", thread.issue, "worker", `${request.title}\n\n${request.body}\n\nComment \`/approve\` to accept the exemption, or explain why not.`);
      return;
    }
    await git(this.root, "push", "--quiet", "--force", this.remote, `${request.branch}:refs/heads/${request.branch}`);
    if (thread.pr) {
      await this.comment("pr", thread.pr, "worker", `updated the branch: ${request.title}\n\n${request.body}`);
      return;
    }
    const url = await gh(["pr", "create", "--repo", this.repo, "--base", this.base, "--head", request.branch, "--title", request.title, "--body-file", "-"], clip(body));
    thread.pr = Number(url.split("/").pop());
    if (thread.issue) await this.comment("issue", thread.issue, "coordinator", `review requested in #${thread.pr}`);
  }

  async decision(thread: Thread): Promise<ReviewDecision | null> {
    const local = await this.local.decision(thread);
    if (local) return local;
    const n = thread.pr ?? thread.issue;
    if (!n) return null;
    const comments = await this.humanComments(n);
    if (comments.length === 0) return null;
    const last = comments[comments.length - 1]!;
    for (const c of comments) await this.local.post(thread, "engineer (GitHub)", c);
    return /^\/approve\b/i.test(last)
      ? { approved: true, reviewer: "engineer (GitHub)" }
      : { approved: false, reviewer: "engineer (GitHub)", reason: comments.join("\n\n") };
  }

  async finishReview(thread: Thread, merged: boolean, note: string): Promise<void> {
    await this.local.finishReview(thread, merged, note);
    if (!thread.pr) return;
    if (merged) {
      // Pushing the base with the fix in it is what marks the PR merged.
      await this.publishBase();
      await this.comment("pr", thread.pr, "merge", note);
    } else {
      await gh(["pr", "close", String(thread.pr), "--repo", this.repo, "--comment", note]);
    }
    thread.pr = undefined;
  }

  async close(thread: Thread, note: string): Promise<void> {
    await this.local.close(thread, note);
    if (thread.issue) await this.mirror(`closing #${thread.issue}`, () => gh(["issue", "close", String(thread.issue), "--repo", this.repo, "--comment", `${MARK}\n${note}`]));
  }

  async reopen(thread: Thread, note: string): Promise<void> {
    await this.local.reopen(thread, note);
    if (!thread.issue) return;
    await this.mirror(`reopening #${thread.issue}`, async () => {
      await gh(["issue", "reopen", String(thread.issue), "--repo", this.repo]).catch(() => "");
      await this.comment("issue", thread.issue!, "outer loop", note);
    });
  }
}
