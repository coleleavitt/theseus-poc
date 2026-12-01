// The drift check as a CI step: every commit in the range that changes the
// legacy service must change the port too, or say why not in a
// `Port-Exemption:` trailer.
//
//   bun run drift-check [<rev-range>]   (default: the last commit)
import { ROOT } from "./impls.ts";
import { driftProblems } from "./review.ts";
import { gitOk } from "./workspace.ts";

const range = process.argv[2] ?? "HEAD^!";
const revs = (await gitOk(ROOT, "rev-list", range)).split("\n").filter(Boolean);
const problems = (await Promise.all(revs.map((rev) => driftProblems(rev.slice(0, 10))))).flat();
for (const p of problems) console.log(p);
console.log(`${revs.length} commit(s) checked, ${problems.length} problem(s)`);
process.exit(problems.length ? 1 : 0);
