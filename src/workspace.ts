// Each worker's sandbox: a git worktree of main on its own branch, with its
// own cargo target directory, so several workers can edit, build and test
// the port at the same time.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildPort, ROOT, VAR_DIR, type Build } from "./impls.ts";

export async function git(cwd: string, ...args: string[]): Promise<{ ok: boolean; output: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, output: (out + err).trimEnd() };
}

export async function gitOk(cwd: string, ...args: string[]): Promise<string> {
  const r = await git(cwd, ...args);
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.output}`);
  return r.output;
}

export class Workspace {
  private constructor(
    readonly threadId: string,
    readonly dir: string,
    readonly branch: string,
    readonly targetDir: string,
  ) {}

  /** A fresh worktree of main for the thread. `slot` picks a reusable cargo cache. */
  static async create(threadId: string, run: string, slot: number): Promise<Workspace> {
    const dir = join(VAR_DIR, "worktrees", threadId);
    const branch = `thesus/${run}/${threadId}`;
    if (existsSync(dir)) await gitOk(ROOT, "worktree", "remove", "--force", dir);
    await gitOk(ROOT, "worktree", "prune");
    mkdirSync(join(VAR_DIR, "worktrees"), { recursive: true });
    await gitOk(ROOT, "worktree", "add", "--quiet", "-B", branch, dir, "main");
    return new Workspace(threadId, dir, branch, join(VAR_DIR, "cargo", `slot-${slot}`));
  }

  build(): Promise<Build> {
    return buildPort(this.dir, this.targetDir);
  }

  /** Paths changed in the worktree, committed on the branch or not, relative to main. */
  async changedPaths(): Promise<string[]> {
    const committed = await gitOk(this.dir, "diff", "--name-only", "main...HEAD");
    const working = await gitOk(this.dir, "status", "--porcelain", "--untracked-files=all");
    const paths = [...committed.split("\n"), ...working.split("\n").map((l) => l.slice(3))].filter(Boolean);
    return [...new Set(paths)];
  }

  /** The branch's change to the port since it left main, uncommitted work included. */
  async diff(paths = ["port", ":(exclude)port/tests/fixtures"]): Promise<string> {
    await gitOk(this.dir, "add", "--intent-to-add", "--", "port");
    const base = await gitOk(this.dir, "merge-base", "main", "HEAD");
    return gitOk(this.dir, "diff", base, "--", ...paths);
  }

  async commitAll(subject: string, body: string, paths = ["port"]): Promise<void> {
    await gitOk(this.dir, "add", "-A", "--", ...paths);
    const staged = await git(this.dir, "diff", "--cached", "--quiet");
    if (!staged.ok) await gitOk(this.dir, "commit", "--quiet", "-m", subject, "-m", body);
  }

  /** Merge main into the branch. Returns the conflicted files (left with markers), or none. */
  async mergeMain(): Promise<string[]> {
    const r = await git(this.dir, "merge", "--quiet", "--no-edit", "main");
    if (r.ok) return [];
    const conflicted = (await gitOk(this.dir, "diff", "--name-only", "--diff-filter=U")).split("\n").filter(Boolean);
    if (conflicted.length === 0) throw new Error(`merging main into ${this.branch} failed: ${r.output}`);
    return conflicted;
  }

  /** Conclude a merge the worker resolved. */
  async concludeMerge(): Promise<void> {
    const merging = await git(this.dir, "rev-parse", "--verify", "--quiet", "MERGE_HEAD");
    if (!merging.ok) return;
    await gitOk(this.dir, "add", "-A", "--", "port");
    await gitOk(this.dir, "commit", "--quiet", "--no-edit");
  }

  async head(): Promise<string> {
    return gitOk(this.dir, "rev-parse", "--short", "HEAD");
  }

  async remove(): Promise<void> {
    await git(ROOT, "worktree", "remove", "--force", this.dir);
  }
}
