// The engineer's side of the local channel.
//
//   bun run say <thread> <message>          a message on a thread (reaches its worker, or the next one)
//   bun run review <thread> approve|<why>   answer an open review
//   bun run threads                         list the threads
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INBOX_DIR, REVIEWS_DIR } from "./channel.ts";
import { loadThreads } from "./threads.ts";

const [command, thread, ...rest] = process.argv.slice(2);
const text = rest.join(" ").trim();

if (command === "say" && thread && text) {
  mkdirSync(INBOX_DIR, { recursive: true });
  appendFileSync(join(INBOX_DIR, `${thread}.jsonl`), JSON.stringify({ at: new Date().toISOString(), text }) + "\n");
  console.log(`sent to ${thread}`);
} else if (command === "review" && thread && text) {
  mkdirSync(REVIEWS_DIR, { recursive: true });
  writeFileSync(join(REVIEWS_DIR, `${thread}.decision`), text);
  console.log(`answered the review of ${thread}`);
} else if (command === "threads") {
  for (const t of Object.values(loadThreads())) {
    console.log(`${t.id}  ${t.status.padEnd(7)} ${t.kind.padEnd(11)} ${t.title}${t.issue ? `  #${t.issue}` : ""}${t.pr ? `  PR #${t.pr}` : ""}`);
  }
} else {
  console.error("usage: bun run say <thread> <message> | bun run review <thread> approve|<reason> | bun run threads");
  process.exit(2);
}
