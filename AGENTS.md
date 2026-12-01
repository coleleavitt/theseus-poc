# Rules for parity workers

This file is the memory loop: the worker reads it at the start of every run.
Engineers' review rejections are added under "Rules learned from review", and
every merged fix is recorded under "Fixes so far".

- `legacy/pipeline.ts` is the definition of correct. Never edit it, and never
  change the port to what seems right: match the legacy bytes.
- Read the legacy code for a step before changing the port; never guess its behavior.
- Fix the class of input, not the repro. No port code may test for values
  taken from your repro (tool names, strings, numbers).
- Do not delete or weaken a test or an assertion to make it pass.
- Only `port/` is yours to change. The harness owns `port/tests/fixtures/`.

## Rules learned from review
- Add a unit test to port/tests/pipeline.rs that pins the exact legacy bytes for the case you fixed; the fixture replay alone is not enough.

## Fixes so far
- `41cb418c28` (build_prompt / tools): serde_json without preserve_order stores objects in a BTreeMap, so the port wrote every object's keys sorted alphabetically (e.g. tool input_schema "properties" before "type"), while JSON.stringify keeps insertion order, with integer-like keys first in ascending numeric order.
- `44f92214f8` (process_output / content[tool_use]): Legacy writes tool_use block input via asciiJson, escaping every UTF-16 code unit U+007F..U+FFFF as lowercase \uXXXX, while the port wrote raw UTF-8, so any tool input containing non-ASCII or DEL came out shorter in the port.
- `150f38f960` (resolve_settings / settings): Requests with thinking.type "enabled" and a temperature diverge because legacy resolveSettings overrides temperature to 1 while the port passed the client's temperature through unchanged (e.g. 0.5 is 2 bytes longer than 1).
