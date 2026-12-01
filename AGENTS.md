# Rules for parity workers

This file is the memory loop: every agent reads it at the start of every run.
An engineer's review rejection is added under "Notes from review" right away;
the rules curator later groups the notes into "Rules learned from review",
which an engineer approves.

- `legacy/pipeline.ts` is the definition of correct. Never edit it, and never
  change the port to what seems right: match the legacy bytes.
- Read the legacy code for a step before changing the port; never guess its behavior.
- Fix the class of input, not the repro. No port code may test for values
  taken from your repro (tool names, strings, numbers).
- Do not delete or weaken a test or an assertion to make it pass.
- Only `port/` is yours to change. The harness owns `port/tests/fixtures/`.
- When matching the legacy bytes is impossible or the difference is a
  deliberate decision, propose an exemption with the reason instead of a
  workaround; an engineer decides.

## Rules learned from review

## Notes from review
- T02: The fix is right, but it has no test that fails on the old code. Add a test to port/tests/pipeline.rs that pins the exact legacy bytes of the settings piece with assert_eq! on the text. Do not use assert_same in new tests: it compares parsed JSON values, so it cannot catch key order or escaping differences, which are exactly the bugs this port has.
- T03: Right fix, same gap as the T02 review: there is no test that fails on the old code. Pin the exact legacy bytes of the tools piece in port/tests/pipeline.rs with assert_eq! on the text. The bug is key order, which assert_same cannot see.
- T01: Right fix, and it is the same change as PR #20 (T03): one bug in two threads. Same gap as the T02 review, too: add a test to port/tests/pipeline.rs that pins the exact legacy bytes with assert_eq! on the text, using a tool_choice request, which is this thread's stratum. assert_same cannot see key order.
- T10: This duplicates T09 (PR #23, approved): the drift review opened this thread a second time after the harness restarted. Don't merge it: call give_up with covered_by T09.
- T05: The clamp is right and pinned. The other half of the change, reading config limits with as_f64, has no test. Add one that builds a Config whose limits are written as 64000.0 and 200000.0 and pins the exact settings bytes for an over-limit request, plus the tokenize verdict for a prompt over a 200000.0 window. Every behavior a change touches needs a test that fails without it.
