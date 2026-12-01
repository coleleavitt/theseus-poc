// The legacy service keeps changing during the migration. A scenario file
// lists product changes and when they ship (at a pass, or once the cutover
// reaches a share); each ships as a commit to legacy/ that must pass the
// drift check. Workers never see scenario/: it is the future.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./impls.ts";
import { driftProblemsFor } from "./review.ts";
import type { Release } from "./traffic.ts";
import { gitOk } from "./workspace.ts";

export interface ReleaseSpec {
  id: Release;
  title: string;
  body: string;
  when: { pass?: number; cutover?: number };
  patch: string;
}

export const RELEASES = join(ROOT, "scenario", "releases.json");

export function loadReleases(): ReleaseSpec[] {
  return existsSync(RELEASES) ? JSON.parse(readFileSync(RELEASES, "utf8")) : [];
}

export function isDue(spec: ReleaseSpec, pass: number, portShare: number): boolean {
  if (spec.when.pass !== undefined) return pass >= spec.when.pass;
  return spec.when.cutover !== undefined && portShare >= spec.when.cutover;
}

/** Commit the release to main, if the drift check lets it through. */
export async function applyRelease(spec: ReleaseSpec): Promise<{ commit?: string; problems: string[] }> {
  const patch = join(ROOT, spec.patch);
  const files = (await gitOk(ROOT, "apply", "--numstat", patch)).split("\n").filter(Boolean).map((l) => l.split("\t")[2]!);
  const message = `legacy: ${spec.title}\n\n${spec.body}\n\nPort-Exemption: the port follows in a parity thread opened by the drift review`;
  const problems = driftProblemsFor(files, message);
  if (problems.length) return { problems };
  await gitOk(ROOT, "apply", patch);
  await gitOk(ROOT, "add", "--", ...files);
  await gitOk(ROOT, "commit", "--quiet", "-m", message);
  return { commit: await gitOk(ROOT, "rev-parse", "--short", "HEAD"), problems: [] };
}
