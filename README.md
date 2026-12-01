# thesus

A working proof of concept of the verification harness Anthropic described in
[Migrating our Messages API to Rust](https://www.anthropic.com/research/migrating-api-to-rust)
(2026-11-25), written in Bun/TypeScript. Claude is reached through
[`@coleleavitt/anthropic-napi`](../../../RustProjects/active/anthropic/anthropic-napi)
(the shared account store's Node-API binding): it hands out the OAuth bearer
tokens, and keeps quota, 429 cooldowns and 401 refreshes in Rust.

The question the harness answers: when a live system is ported, the tests
pass, and real traffic still disagrees, how do you find and fix each
disagreement **without reading customer data**?

## The pieces

| article | here |
|---|---|
| Python Messages API (production, the definition of correct) | `legacy/pipeline.ts`: a small gateway with five steps (validate, resolve_settings, build_prompt, then process_output and count_usage on the model reply) |
| The Rust port | `port/`: a Rust crate, `port pre` / `port post` print each step's output. Its own tests pass from the start. |
| Shadowing live traffic, model called once | `src/shadow.ts`: every request runs through both pipelines; the model (Claude Haiku, a real call through the napi token) runs once on the legacy prompt and its exact reply bytes are replayed through both output paths |
| Step checkpoints, first difference | `src/compare.ts`: outputs are compared step by step, piece by piece; a request records only its first divergence |
| Fingerprint, `Text: None` | `src/compare.ts`: step, piece label and index, byte length on each side, byte offset of the first difference, length relation, `text: null`. The key is a hash of step, piece and relation, so one bug gives one key across requests |
| Triage every 10–30 minutes | `src/triage.ts`: clusters a pass by key, ranks by count, finds the stratum (feature flags every hit shares) |
| Coordinator, Slack thread per fingerprint | `src/harness.ts` + `src/threads.ts`: a thread per novel key, with an append-only log in `var/threads/<key>.md` |
| Inner loop: sandbox with a mocked model | `src/local_check.ts`: an agent-written request (and optional model reply) through both pipelines, every difference in full, plus the fingerprint production would record |
| Worker agent | `src/agent.ts`: Claude Opus 5.5 with tools to read the code, edit only `port/`, run `local_check` on the baseline or current build, run tests, and submit |
| Human gate at the seam | `src/review.ts`: the submission is re-checked by the harness (repro reproduces the target on the baseline build, matches on the new build, every regression fixture still matches, `cargo test` passes), a lint rejects shortcuts (the fix quotes literals from the repro, assertions removed, edits outside `port/`), then an engineer approves or rejects |
| Outer loop: watch the new build | `src/harness.ts`: the next pass oversamples the fixed fingerprint's stratum. The thread closes when the stratum's requests get past that step without the key, and reopens if the key comes back |
| Memory loop | `AGENTS.md`: the worker reads it every run. Review rejections become rules, each merged fix is recorded, and its repro becomes `port/tests/fixtures/<key>.json`, replayed by every later submission and by `bun test` |

The traffic (`src/traffic.ts`) is a seeded mix of request shapes: chat, tool
use, forced tool calls that carry emoji and accents, multi-turn tool history,
extended thinking with and without a temperature, stop sequences, and invalid
requests. It exists only in memory during a pass. Nothing about a request
except its feature flags and its fingerprint is written to disk, and the worker
never sees either the traffic or the records.

## The seeded bugs

The port was first written correct and fuzzed to full parity against the
legacy pipeline (1,509 generated requests and replies, edge cases included).
Then three porting mistakes of the kinds the article describes were put back
in. The worker is told none of this; it gets one fingerprint at a time.

1. `serde_json` without `preserve_order`: user JSON objects (tool schemas,
   tool inputs) and `json!` bodies come out with sorted keys. Same length,
   different bytes. It hits every request with tools and every validation
   error.
2. Tool-call inputs written as raw UTF-8. The legacy service escapes every
   character outside printable ASCII in tool inputs as `\uXXXX` (the old
   Python `json.dumps` behavior). The port piece is shorter. Every request
   that reaches it already diverged on bug 1, so it is invisible until bug 1
   is fixed.
3. The temperature override with extended thinking: the legacy service forces
   `temperature` to 1 when thinking is on; the port passes the client's value
   through. Only the thinking + temperature stratum.

## Results

### Run 1: unattended

`runs/2026-12-01-run1-seed1000/` is a complete unattended run (`bun run
harness --auto-approve`, seed 1000, 40 requests per pass, Haiku 4.5 as the
traffic model, Opus 5.5 as the worker). The whole run took about two and a
half minutes.

| pass | build | match | clusters | action |
|---:|---|---:|---:|---|
| 1 | eed96e5f87 | 35.0% (14/40) | 3 | worker fixed `7f61c7577c` validate / verdict in 10 turns |
| 2 | b5f20ee960 | 55.0% (22/40) | 2 | worker fixed `41cb418c28` build_prompt / tools in 10 turns |
| 3 | b4dd6b6948 | 57.5% (23/40) | 2 | worker fixed `44f92214f8` process_output / content[tool_use] in 9 turns |
| 4 | 0fbf1c331d | 92.5% (37/40) | 1 | worker fixed `150f38f960` resolve_settings / settings in 7 turns |
| 5 | a69b45dca4 | 100.0% (40/40) | 0 | converged; every thread closed by the outer loop |

What the run shows:

- **The tests lied, as in the article.** The port's own `cargo test` passed
  from the first commit, while live parity was 35%.
- **Fingerprints were enough.** Each worker got only the text-free
  fingerprint and its cluster statistics. In both runs, every worker's first
  `local_check` call already reproduced the target fingerprint with an input
  it wrote itself. For example, the first worker's repro was a request with
  `max_tokens: 0`.
- **Masking.** The tool-input escaping bug (`44f92214f8`) was invisible until
  the key-order fix landed. It then appeared at once as a third of the traffic.
- **Two symptoms, one root cause.** Validation errors and tool schemas both
  came from sorted `serde_json` maps. The first worker fixed only the error
  body (with structs). The second found the general cause and enabled
  `preserve_order`. It also copied a JavaScript detail the seeded bug did not
  need: integer-like keys are enumerated first after `JSON.parse`.
- **Independent check.** A private fuzz set of 1,511 requests and replies,
  which the workers never saw, has 0 differences against the final port.
  The set covers edge cases outside the traffic mix: integral floats, DEL,
  U+2028, duplicate keys and integer-like keys.

Each thread log (`threads/<key>.md`) reads like the article's Slack thread:
opened by the coordinator, assigned, the worker's root cause and fix, the
merge, and the outer loop closing it. `records/` shows what production keeps
per request (feature flags and a fingerprint, never text), and `agents/` has
each worker's tool calls.

### Run 2: a different seed, a human reviewer, the memory loop

`runs/2026-12-01-run2-seed2000/` starts again from the seeded port, with seed
2000, and runs without `--auto-approve`. The engineer's answers were piped
into the review prompt: reject the first PR, approve the rest. The port
commits of this run are in `patches/`.

| pass | build | match | clusters | action |
|---:|---|---:|---:|---|
| 1 | eed96e5f87 | 42.5% (17/40) | 3 | `41cb418c28` build_prompt / tools: rejected once, fixed after the review (18 turns, 81 s) |
| 2 | dd3a3ae690 | 62.5% (25/40) | 2 | `44f92214f8` process_output / content[tool_use] fixed (8 turns, 34 s) |
| 3 | 1e50c2e93f | 95.0% (38/40) | 1 | `150f38f960` resolve_settings / settings fixed (8 turns, 28 s) |
| 4 | f8338eee6d | 100.0% (40/40) | 0 | converged |
| 5 | f8338eee6d | 100.0% (40/40) | 0 | shadow-only pass after the harness change below: `7f61c7577c` closed as covered |

- **The review rejection became a rule.** The engineer rejected the first PR
  with "add a unit test that pins the exact legacy bytes". The harness wrote
  that comment into `AGENTS.md`. The same worker added three exact-bytes
  tests and resubmitted. The two later workers were never rejected. They read
  the rule at startup and pinned their fixes with unit tests anyway. The port
  went from 9 tests to 15.
- **One root cause, two threads.** This run's first worker fixed the general
  cause (`preserve_order`, plus its own JavaScript-order writer). That also
  removed the validation-error fingerprint, so `7f61c7577c` never needed a
  worker. The harness used to leave such a thread open. It now closes it as
  covered, once its stratum's traffic gets past the step clean (pass 5).
- **Independent check.** The private fuzz set (1,511 cases) has 0
  differences against this run's port too.

The two runs fixed the same bugs with different code. Run 1 split the
key-order fix across two PRs; run 2 did it in one. Both match the legacy
service byte for byte.

## Run it

`package.json` takes `@coleleavitt/anthropic-napi` from a local `file:` path
(`~/RustProjects/active/anthropic/anthropic-napi`); point it at your checkout
of anthropic-rs.

```sh
bun install                     # copies the napi addon into node_modules
bun run shadow                  # one shadow pass, clusters, no workers
bun run harness --auto-approve  # the whole loop until convergence (drop --auto-approve to review each PR yourself)
bun run local-check repro.json [reply.json] [--build baseline|current|<id>]
bun test tests/                 # every regression fixture still matches
```

Options: `--passes N` (8), `--requests N` per pass (40), `--seed N`,
`--min-stratum N` (requests of the stratum that must get past the step before
a fix counts as verified, 3), `--clean-passes N` (1), `--max-attempts N` (2).
`THESUS_AGENT_MODEL` (default `claude-opus-5-5`) and `THESUS_TRAFFIC_MODEL`
(default `claude-haiku-4-5`) pick the models. State lives in `var/`
(records, threads, builds by content hash, worker transcripts). To start over
with the bugs back in place, check out the first commit (`020857f`) and
delete `var/`.

Requests are shaped like Claude Code's (billing block, identity block,
Claude Code betas and user agent), which OAuth tokens need for the Sonnet and
Opus 5.5 models; see `src/claude.ts`.
