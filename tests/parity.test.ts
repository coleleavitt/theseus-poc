// The merge check every fix must keep passing: each regression fixture a
// worker left behind still matches on the current build.
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildPort, VAR_DIR } from "../src/impls.ts";
import { localCheck } from "../src/local_check.ts";
import { configFile, loadFixtures } from "../src/review.ts";

const build = await buildPort();
const scratch = join(VAR_DIR, "tmp", "tests");
mkdirSync(scratch, { recursive: true });

test("the port builds", () => {
  expect(build.ok).toBe(true);
});

for (const [i, { file, fixture }] of loadFixtures().entries()) {
  test(`fixture ${file}: ${fixture.root_cause}`, async () => {
    const result = await localCheck({
      request: fixture.request,
      reply: fixture.reply,
      replyChunks: fixture.reply_chunks,
      config: configFile(fixture.config, scratch, `fixture-${i}`),
      binary: build.binary,
    });
    expect(result.report).toContain("fingerprint production would record: none (MATCH)");
  });
}
