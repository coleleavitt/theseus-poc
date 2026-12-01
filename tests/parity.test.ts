// The merge check every fix must keep passing: each regression fixture a
// worker left behind still matches on the current build.
import { expect, test } from "bun:test";
import { buildPort } from "../src/impls.ts";
import { localCheck } from "../src/local_check.ts";
import { loadFixtures } from "../src/review.ts";

const build = await buildPort();

test("the port builds", () => {
  expect(build.ok).toBe(true);
});

for (const { file, fixture } of loadFixtures()) {
  test(`fixture ${file}: ${fixture.root_cause}`, async () => {
    const result = await localCheck({ request: fixture.request, reply: fixture.reply, binary: build.binary });
    expect(result.report).toContain("fingerprint production would record: none (MATCH)");
  });
}
