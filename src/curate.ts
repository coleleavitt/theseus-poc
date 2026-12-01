// The rules curator: an agent reads every engineer comment so far (review
// rejections, thread messages) and the raw notes, groups the recurring
// problems into short rules, and proposes lints for the ones a regex can
// check. An engineer approves the proposal like any other change.
import { answerWithTool } from "./claude.ts";
import { AGENT_MODEL } from "./agent.ts";
import type { LintRule } from "./review.ts";

export interface Curation {
  rules: string[];
  lints: LintRule[];
  summary: string;
}

export async function proposeRules(
  comments: { thread: string; kind: string; text: string }[],
  rules: string[],
  notes: string[],
  lints: LintRule[],
): Promise<Curation> {
  const out = await answerWithTool<Curation>(
    AGENT_MODEL,
    `You curate the memory of the agents that fix a Rust port so it matches a legacy TypeScript service byte for byte. Every agent reads the rules before it starts. From engineers' comments and the raw notes, group recurring problems into short general rules: one line each, imperative, with the reason. Keep existing rules that still hold, merge duplicates, and drop notes that do not generalize beyond one fix. Where a rule can be checked on the added lines of a diff, propose a lint: a JavaScript regular expression, the path prefix it applies to (default port/src/), and the message a worker sees. Only propose lints that cannot flag correct code.`,
    `Engineer comments:\n${comments.map((c) => `- [${c.thread}, ${c.kind}] ${c.text}`).join("\n") || "(none)"}\n\nCurrent rules:\n${rules.map((r) => `- ${r}`).join("\n") || "(none)"}\n\nRaw notes from review:\n${notes.map((n) => `- ${n}`).join("\n") || "(none)"}\n\nCurrent lints:\n${JSON.stringify(lints)}`,
    {
      name: "propose",
      description: "Propose the full new rules list and lint list.",
      input_schema: {
        type: "object",
        properties: {
          rules: { type: "array", items: { type: "string" } },
          lints: {
            type: "array",
            items: {
              type: "object",
              properties: { pattern: { type: "string" }, paths: { type: "string" }, message: { type: "string" } },
              required: ["pattern", "message"],
            },
          },
          summary: { type: "string", description: "For the reviewing engineer: what changed and why." },
        },
        required: ["rules", "lints", "summary"],
      },
    },
  );
  out.lints = out.lints.filter((l) => {
    try {
      new RegExp(l.pattern);
      return true;
    } catch {
      return false;
    }
  });
  return out;
}
