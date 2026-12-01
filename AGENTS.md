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
- Every fix needs a test in port/tests/pipeline.rs that fails on the old code. Pin the exact legacy bytes with assert_eq! on the output text, because reviewers reject fixes that nothing pins.
- Test every behavior your change touches, not just the main one. Example: if you also change how config is read (such as limits written as 64000.0 read with as_f64), add a test for that path too, because untested halves of a change get rejected.
- Build the test from a request in the thread's own stratum (for example, a tool_choice request for a tool_choice thread), so the test exercises the bug that was reported.
- Do not use assert_same in new tests. It compares parsed JSON values, so it cannot see key order or escaping differences, and those are the bugs this port has.
- Before opening a PR, check whether another thread or PR already fixes the same bug. Drift review can open the same thread twice after a harness restart, and one bug can show up in two threads. If another thread already covers it, call give_up with covered_by <that thread> instead of merging a duplicate.
- Pass repro_request, and the request argument of local_check, as a JSON string holding the raw request text, not as an object. Inside an object, escapes such as a lone \ud800 become U+FFFD before the harness sees them, so the baseline has nothing to show. Run local_check first.
- In a rule sweep, fix only port code that diverges from legacy. Leave existing tests alone, for example old assert_same tests, because the test rules cover the tests a fix adds. If no port code breaks the rule, call give_up and say so.

## Notes from review
