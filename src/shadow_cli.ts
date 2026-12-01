// One shadow pass and its clusters, without workers: `bun run shadow [--requests N] [--seed S]`.
import { main } from "./harness.ts";

await main(process.argv.slice(2), false);
