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
