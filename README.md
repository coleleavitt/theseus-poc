# thesus

A working proof of concept of the verification harness Anthropic described in
[Migrating our Messages API to Rust](https://www.anthropic.com/research/migrating-api-to-rust)
(2026-11-25), written in Bun/TypeScript. Claude is reached through
[`@coleleavitt/anthropic-napi`](../../../RustProjects/active/anthropic/anthropic-napi)
(the shared account store's Node-API binding): it hands out the OAuth bearer
tokens, and keeps quota, 429 cooldowns and 401 refreshes in Rust.

The question the harness answers: when a live system is ported, the tests
pass, and real traffic still disagrees, how do you find and fix each
disagreement **without reading customer data**, while the old system keeps
changing, and then move traffic over safely?

## The flow

One shadow pass and what happens to a divergence:

```mermaid
flowchart TB
    customer(["Customer request"])
    subgraph shadow["Shadow pass, production config"]
        direction TB
        legacy["Legacy gateway<br/>legacy/pipeline.ts"]
        port["Rust port<br/>port/"]
        model[["Claude, called once<br/>on the serving side's prompt"]]
        compare{"Compare each step<br/>piece by piece"}
        legacy -- "upstream body" --> model
        model -- "SSE stream, in the<br/>network's chunks" --> legacy
        model -- "same chunks" --> port
        legacy --> compare
        port --> compare
    end
    customer --> legacy
    customer --> port
    compare -- "match" --> matched(["Match"])
    compare -- "first divergence" --> fp["Fingerprint<br/>step, piece, lengths,<br/>first differing byte<br/>text: null"]
    fp --> coord["Coordinator agent<br/>links new keys to known bugs"]
    coord --> thread["Thread per bug<br/>GitHub issue"]
    thread --> worker["Claude worker<br/>own git worktree"]
    worker <-- "repro, fix" --> check["local_check<br/>fake model, sandbox config"]
    worker --> gate["Harness checks<br/>repro differs on baseline, matches on branch<br/>fixtures, cargo test, lints"]
    gate --> engineer["Engineer<br/>reviews the PR"]
    engineer -- "comment: rejected" --> worker
    engineer -. "messages on the issue" .-> worker
    engineer -- "/approve" --> merged["Merged to main,<br/>deployed to the shadow"]
    merged -. "next pass" .-> port
    merged --> verify{"Main vs main before the fix,<br/>on the same traffic"}
    verify -- "gone on main,<br/>still on control" --> closed(["Thread closed"])
    verify -- "still on main:<br/>reopen with evidence" --> thread
```

Around that loop: the legacy service keeps changing, review comments become
rules, and traffic moves over once parity holds.

```mermaid
flowchart TB
    subgraph drift["The legacy service keeps changing"]
        direction TB
        release["Legacy release"] --> driftcheck{"drift-check: port change<br/>or Port-Exemption trailer"}
        driftcheck -- "passes" --> driftreview["Drift review agent<br/>reads the diff"]
    end
    subgraph memory["Memory loop"]
        direction TB
        comments["Review comments and<br/>messages on threads"] --> notes["Notes in AGENTS.md"]
        notes --> curator["Rules curator agent"]
        curator -- "PR, approved" --> rules["Rules in AGENTS.md,<br/>parity/lints.json"]
    end
    loop["Threads and workers<br/>(the loop above)"]
    driftreview -- "drift thread" --> loop
    rules -- "sweep thread per new rule" --> loop
    rules -. "every agent reads them" .-> loop
    loop -. "reviews" .-> comments
    subgraph cutover["Cutover: legacy shadows the port"]
        direction LR
        p10["Port serves 10%"] --> p50["50%"] --> p100["100%"] --> retired(["Legacy retired"])
        rollback["Rollback to 0%"]
        p10 -- "divergence" --> rollback
        p50 -- "divergence" --> rollback
        p100 -- "divergence" --> rollback
    end
    loop -- "parity holds,<br/>no open threads" --> p10
    rollback -- "back to the loop" --> loop
```

## The pieces

| article | here |
|---|---|
| The Python Messages API (production, the definition of correct) | `legacy/pipeline.ts`: a gateway with eight steps. Before the model: validate, resolve_settings (with per-model limits from a deployment config), build_prompt, tokenize (a token estimate and the context-window check), screen (safety screening of the customer's text, NFKC-folded), upstream (the exact body sent to the model). On the model's SSE stream: process_output (re-emitted events for streaming customers, the assembled message for the others) and count_usage. |
| The Rust port | `port/`: `port pre --config <path>` and `port post [--stream]` (the stream's network chunks as length-prefixed frames). Its own `cargo test` passes from the first commit. |
| Shadowing, the model called once | `src/shadow.ts`: each request runs through both pipelines with the production config. The model (Claude Haiku, a real streamed call) runs once, and its SSE bytes are replayed **in the chunks the network delivered** through every output path. |
| Billing counted once | Only the serving side's usage goes to the ledger (`var/ledger.jsonl`); every pass checks that no request was billed twice. |
| Checkpoints, first difference | `src/compare.ts`: step by step, piece by piece; a request records only its first divergence. |
| The fingerprint, no text | step, piece, both lengths, first differing byte, `text: null`. The key is the article's: step, piece, first differing byte and length difference. |
| A script, then a coordinating agent for new kinds of record | `src/triage.ts` clusters a pass by key; `src/coordinator.ts` (Claude Opus) gets only the keys it has not seen, and links each to a thread that owns that bug or opens a new one. One bug often leaves several keys. |
| A Slack thread per bug, engineers steering | `src/channel.ts`: a thread per bug, logged in `var/threads/<id>.md`. With `--github owner/repo` each thread is also an issue and each fix a pull request; an engineer's comment on the issue reaches the worker that owns the thread at its next turn. Locally: `bun run say <thread> <message>`. |
| Workers in their own sandboxes, in parallel | `src/workspace.ts`: each worker gets a git worktree of main and its own cargo cache; `--workers 3` run at once. |
| Inner loop: local checks against a fake model | `src/local_check.ts`: an agent-written request (and reply) through both pipelines with the sandbox config; the fake model streams one SSE event per chunk unless the agent gives its own chunks. Every difference is shown in full, with the fingerprint production would record. |
| Human review at the seam | `src/review.ts` re-checks every submission (the repro shows the problem on the worker's baseline and matches on its branch, every regression fixture and `cargo test` pass, the change only touches `port/` code, and lints catch shortcuts), then an engineer approves (`/approve` on the PR, or `bun run review <thread> approve`) or writes what is wrong. |
| Outer loop: deployments with and without the fix | Each pass also runs control builds: for every merged fix, main as it was just before the merge. A thread closes when its keys are gone on the main build while the control still shows them on the same requests, and reopens (with the old fix's diff and the new evidence) when they stay. |
| A local verifier not configured like production | `config/sandbox.json` versus `config/production.json` (workers cannot read the latter), and one-event-per-chunk fake streams versus real network chunks. |
| The Python API kept changing | `scenario/releases.json`: product changes to the legacy service ship during the run (at a pass, or once the cutover reaches a share). |
| A merge check on Python changes | `bun run drift-check [range]`: a commit that changes `legacy/` must change `port/` too or carry a `Port-Exemption:` trailer. Releases go through it. |
| A daily read of merged changes | The coordinator reads every legacy change and opens a drift thread when the port must mirror it, often before traffic shows the difference. |
| Bug or deliberate change | Workers can propose an exemption; once an engineer approves it, matching records count as `exempt`, not as mismatches (`parity/exemptions.json`). |
| Memory loop | `AGENTS.md`, which every agent reads first. A review rejection becomes a note at once; once parity holds, the rules curator (`src/curate.ts`) groups the notes and comments into rules and lints (`parity/lints.json`), an engineer approves them like any change, and each new rule opens a sweep thread: a worker searches the port for the same mistake. Each fix's repro becomes `port/tests/fixtures/<thread>.json`. |
| Moving the passengers over a few at a time | Once parity holds, the port serves 10%, then 50%, then 100% of traffic with the legacy service as its shadow. A divergence on traffic the port served rolls back to 0% at once. |

The traffic (`src/traffic.ts`) is a seeded mix: chat with and without system
prompts, tool use, forced tool calls carrying emoji and accents, multi-turn
tool history, extended thinking with and without a temperature, stop
sequences, customers asking for more output than the model allows, pasted
secrets, documents over the context window, clients that cut a string in the
middle of an emoji (a lone surrogate), invalid requests, streaming and not.
It exists only in memory during a pass. Nothing but feature flags and
fingerprints is written to disk, and workers see neither.

## Running it

```sh
bun install                      # links ../../../RustProjects/active/anthropic/anthropic-napi
bun run test                     # bun test (regression fixtures) + cargo test
bun run shadow --seed 5000       # one shadow pass, no workers
bun run harness --seed 5000      # the full loop on the local channel; review with `bun run review <thread> approve|<why>`
bun run harness --github owner/repo --run <name>   # threads as issues, fixes as PRs into run/<name>
bun run drift-check <range>      # the merge check on legacy changes
bun run local-check <request.json> [reply.json] [--config <path>]
```

Options: `--requests 80` per pass, `--workers 3` at once, `--auto-approve`
(no human review), `--reviewers a,b` (whose GitHub comments count; default the
`gh` user), `--no-cutover`, `--min-evidence 3` (requests the control build must
show before a fix is verified), `--clean-passes 1`, `--max-attempts 2`.
State lives in `var/` (gitignored); a killed run resumes where it stopped.

To start over with the current harness and the seeded port:

```sh
git switch -c rerun main
git restore -s 6148daa -SW port legacy AGENTS.md parity
git commit -m "reset to the seeded port"
rm -rf var
```

## The seeded port

`6148daa` is the port as an agent first wrote it for legacy v2, correct on a
12,578-case fuzz, with eight porting mistakes put back and its tests weakened
to pass (pieces compared as parsed JSON, the sandbox config, one SSE event per
chunk). `cargo test` passes on it: 25 tests. On traffic it matched 8%.

| # | mistake | shows on |
|---|---|---|
| 1 | objects re-sorted by key after parsing | tools, settings, every JSON piece |
| 2 | tool_use input not ASCII-escaped | output, only once streaming works |
| 3 | no temperature override with thinking | settings |
| 4 | max_tokens never clamped to the model limit | settings |
| 5 | config limits read only as integers | tokenize, **only with the production config** (`200000.0`) |
| 6 | one SSE event per network chunk | every output step on real streams |
| 7 | token runs counted in characters, not UTF-16 units | tokenize, only on astral characters |
| 8 | lone surrogate escapes rejected as invalid JSON | validate |

## Results: the GitHub run (seed 5000, human review)

Run `gh-seed5000` on [coleleavitt/theseus-poc](https://github.com/coleleavitt/theseus-poc):
issues #11 to #45 are its threads, PRs #19 to #46 its fixes, all into
`run/gh-seed5000`. I reviewed every PR as the engineer, from the PR's diff and
the harness's checks, and answered on GitHub. 40 passes of 60 requests
(2,400 requests, 1,664 model calls to Claude Haiku 4.5), 3 Opus workers at a time.

| passes | match | what happened |
|---|---|---|
| 1 | 8.3% | the coordinator opened 8 threads for 18 keys |
| 2-3 | 10.0% | I rejected 3 PRs that had no test pinning the exact bytes; T02 and T03 merged after adding them. Release 1 (`service_tier`) shipped; the drift review opened a thread for it from the diff |
| 4-5 | 20.0% | T01 closed as covered: its keys vanished on main while its first build still showed them. T09 ported `service_tier`; T10, a duplicate drift thread opened after a harness crash, closed as covered when I said so on the PR |
| 6 | 61.7% | T04 fixed SSE events split across chunks. That exposed the tool_use escaping bug (T12), which no request could reach before |
| 7-10 | 90.0% | T08 closed as covered by T04 (its worker reproduced and fixed the bug independently, then was told). I rejected T05 until the config half of its change had a test; that change also fixed the production-config bug, so T11 closed as covered |
| 11-20 | 93.3% | T07 fixed the UTF-16 token count. T06 (lone surrogates) looped twice on a repro that lost its escape; my message on its issue showed the string form, and the next submission passed |
| 21-31 | 100% | the curator turned my 7 review comments into 6 rules and a lint (PR #33); 6 sweeps followed, and one (T15) found a real divergence: config limits written as strings or null, which legacy converts with JavaScript `Number()` |
| 32 | 100% | a second curation added a rule from my message to a sweep |
| 33-34 | 100% | the port served 10%, then 50% of traffic, with legacy shadowing it |
| 35-37 | 45.0% | release 2 (`stop_details` in the envelope) shipped at 50%: the port served 27 requests, 16 diverged, and the cutover rolled back to 0% in the same pass. The drift review opened T23 |
| 38-40 | 100% | T23 merged and verified; the cutover resumed at 50%, went to 100%, and completed |

Every seeded mistake was found and fixed, plus both legacy releases, plus one
divergence that my own reference port had too (string limits in the config,
which my fuzz never tried). 23 threads: 10 from fingerprints, 3 drift, 8
sweeps, 2 curations. 12 PRs merged, 5 rejected and reworked, 4 threads closed
as covered by another fix. The 10 workers whose fixes merged took 133 turns,
19 minutes and 2.28M input tokens (88% cached); 22 workers ran in all.

Checked outside the harness on the final port: my private fuzz, 37,588 cases
over three seeds, 0 differences; `cargo test` (43 tests) and the 13 regression
fixtures pass; `bun run drift-check` over the run's 33 commits finds nothing;
the billing ledger holds 1,605 requests, each billed once (1,515 served by
legacy, 90 by the port).

### What each part caught

- **Fingerprints were enough.** No worker saw a request. They reproduced each
  bug from step, piece, lengths and first differing byte, often in one
  `local_check`.
- **Linking keys to bugs matters.** The streaming bug left 25 keys, the
  escaping bug 7, the `service_tier` release 12, at many different offsets. The
  coordinator kept most of each set together, but split two bugs across two
  threads each (key order by `tool_choice`, chunking by stream mode). Both
  times the second thread closed as covered, once after a duplicate worker.
- **Masking.** The escaping bug was invisible until the streaming fix landed:
  every request it affects diverged earlier.
- **The outer loop's controls.** Each pass ran main and, for every fix being
  verified, main as it was just before that fix merged. "Gone on main, still
  on the control, same requests" is what closed threads, including the four
  closed as covered.
- **The sandbox is not production.** Bug 5 never shows with `config/sandbox.json`.
  Its worker diagnosed it from the fingerprint (a verdict 120 bytes long means a
  7-digit total) without being able to reproduce it, because of two harness bugs
  it reported. In the shakeout run the same bug took its worker 18 turns.
- **Review taught the workers.** After my first three rejections, every later
  fix arrived with byte-exact tests before I asked (T05's covered only half its
  change, and I sent it back). Those rejections became the first curated rule.
- **The cutover's rollback** turned a legacy release into one bad pass instead
  of an incident: 16 requests, then all traffic back to legacy until the port
  caught up.

### Harness bugs the runs found

Running the harness is how it got fixed. From the shakeout run (local channel,
auto-approve, seed 4000; 11 passes to parity, then a full cutover with a
rollback) and the GitHub run:

- A fix that merged during a pass could look failed, since the pass's build
  predated it. Fixes now count as deployed only when the pass's commit has them.
- A fix's control was the worker's starting build, so fixes merged in between
  got credit for each other. The control is now main just before the merge.
- A worker whose thread another fix covered kept working; it is now told, with
  the covering fixes' diffs, and `give_up` takes `covered_by`.
- GitHub review bots on the repository (CodeRabbit, Sourcery, CodeAnt, Qodo,
  and others) were read as engineer rejections. Only `--reviewers` count now.
- A network timeout killed the run; `gh` calls retry, the GitHub mirror is not
  fatal, and a run resumes from `var/`. Resuming after the crash replayed a
  pass, so its requests were billed twice: the ledger check caught it at
  once. A resumed run now drops a pass that never finished.
- Once the port accepted lone surrogates, the real API rejected those requests,
  and verification ignored failed requests, so that fix could never verify.
  Steps compared before the model call now count.
- `local_check` cached configs by path, so a worker's rewritten config went
  stale on the legacy side; a config passed as an object lost `200000.0`.
- Thread closes left PRs and curation issues open; rewording a rule opened its
  sweep again; sweeps opened for rules about tests, where there is no port code
  to sweep.

## Speed

The video's other result, about 70% less CPU per request, is a Python result.
Here the legacy service is TypeScript on Bun, which compiles hot code to
machine code and has native JSON, so this compares Rust with JIT-compiled
JavaScript, not with an interpreter. A Python baseline would need a Python
port of the legacy service, which this PoC rules out.

Both implementations run as long-lived processes over the same corpus: 2,000
requests from the harness traffic and, for the 1,620 that reach the model, one
of three streams captured from the real API, in their network chunks
(`bench/streams/`). Each runs one untimed warm-up round, then 10 timed rounds.
CPU per request is the difference between the `/usr/bin/time` totals for 10
rounds and for 0, divided by 20,000, so startup is left out and Bun's JIT and
garbage-collector threads are counted. Both are pinned to the same 5.4 GHz core
of an Intel Core Ultra 9 275HX; five runs each, medians.

| | legacy (Bun 1.4.2) | port as merged | port, ASCII fast path |
|---|---|---|---|
| CPU per request | 0.094 ms | 0.239 ms (2.6× more) | 0.080 ms (15% less) |
| peak memory (whole run) | 395 MB | 71 MB | 71 MB |
| steps before the model, p50 / p99 | 6.0 µs / 4.6 ms | 11.6 µs / 13.5 ms | 9.5 µs / 2.1 ms |
| output steps, p50 / p99 | 14.5 µs / 62 µs | 33.6 µs / 103 µs | 33.9 µs / 106 µs |
| chat request, mean | 30.5 µs | 60.2 µs | 56.9 µs |
| oversized document, mean | 5.2 ms | 14.3 ms | 2.3 ms |

What it shows:

- The port as the workers left it used 2.6× the legacy's CPU. Nothing in the
  loop measures speed; parity was the only goal.
- A profile (callgrind) put 36% of the port's instructions in one Unicode
  table lookup per character in the token estimate. An ASCII fast path, nine
  lines in `port/src/tokenize.rs`, removed it, and the fuzz still found 0
  differences in 25,090 cases. With it the port uses 15% less CPU than the
  legacy, and oversized prompts run 2.3× faster.
- Ordinary chat requests are still about twice as slow. Three quarters of their
  time is the output steps, mostly building and re-serializing `serde_json`
  value trees (ordered maps, hashed keys, an allocation per string), where Bun's
  native JSON is hard to beat. Closing that gap would take a different design,
  such as passing event data through without building a tree.
- The port uses about a fifth of the legacy's memory.
- All of this is microseconds in front of a model call that takes hundreds of
  milliseconds, so at this size it cannot change time to first reply.

```sh
bun run bench/corpus.ts 2000 7000        # var/bench/corpus.jsonl
bun run bench/legacy.ts 10
(cd port && cargo build --release --example bench)
port/target/release/examples/bench var/bench/corpus.jsonl config/production.json 10
```

## What is still missing

- The coordinator is an agent for triage and drift review, but the loop itself
  is a script.
- Sweeps open for every new rule; the curator should say which rules are about
  port code.
- Traffic is synthetic and small (60 requests a pass); a real shadow would see
  far more shapes, and rare bugs would need longer to verify.
- Exemptions exist and are wired to review, but no run used one: every
  divergence turned out to be a bug.
- One machine, one Claude account store; no sandboxing beyond worktrees and the
  workers' tool limits.

## Runs on record

- `runs/2026-12-01-v2-github-seed5000/`: the GitHub run (records, threads,
  reviews, agent transcripts, pass history, ledger, console).
- `runs/2026-12-01-v2-shakeout-seed4000/`: the local shakeout run.
- The v1 harness (simpler legacy, two runs) is on branch `bun-shadow-parity-harness`.

Assumptions and constants: the legacy service is TypeScript, as you asked
(no Python anywhere), and copies Python's `json.dumps` escaping for tool
inputs. Claude Code request shape version 2.1.332 (`THESUS_CC_VERSION`).
Traffic model `claude-haiku-4-5`, workers and coordinator `claude-opus-5-5`
with adaptive thinking (Opus rejects a forced `tool_choice`, so structured
answers are asked for in the prompt). Cutover steps 10%, 50%, 100%; evidence
threshold 3 requests; one clean pass to close.
