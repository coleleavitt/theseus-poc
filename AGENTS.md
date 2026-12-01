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
