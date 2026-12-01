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

## Fixes so far
- `7f61c7577c` (validate / verdict): Every rejected request diverges because the port builds the error body with serde_json's json! macro, whose map (without preserve_order) sorts keys alphabetically ({"error":{"message",...,"type"},"type"}), while legacy JSON.stringify keeps insertion order ({"type":"error","error":{"type","message"}}): same length, first difference at byte 2.
- `41cb418c28` (build_prompt / tools): Requests with tools whose input_schema (or any other passed-through JSON object) has keys not in alphabetical order diverge because the port parses into serde_json's default BTreeMap, which re-sorts keys, while legacy JSON.parse/JSON.stringify keep insertion order (with array-index keys first, ascending): same length, differing at the first out-of-order key.
- `44f92214f8` (process_output / content[tool_use]): Model replies with a tool_use block whose input contains any character at or above U+007F diverge because legacy asciiJson escapes each such UTF-16 code unit as a lowercase \uXXXX, while the port wrote the input with plain JSON (raw UTF-8), so the port piece is shorter (e.g. 4 bytes per 2-byte char like ü).
- `150f38f960` (resolve_settings / settings): Requests with thinking.type "enabled" and a temperature diverge because legacy resolveSettings overrides temperature to 1 when thinking is enabled, while the port copied the client temperature through unchanged (e.g. 0.7 → 2 bytes longer at the temperature value).
