# Theseus parity PoC

Theseus compares a Python oracle and Rust port at four checkpoints. For each accepted request it calls the model callback once with the legacy prompt, then supplies the same response to both implementations. Replays use stored responses. The Python harness uses the standard library. The demo uses synthetic data.

The same 50-request replay matched **9/50 (18%)** on `build-v1`, with three distinct mismatch clusters, and **50/50 (100%)** on `build-v2`. Both tags are included for reproduction.

## Run the verifier

From the repository root, run:

```sh
cargo build --locked
python3 harness/shadow.py --build-id build-v2 --demo
python3 harness/local_check.py tests/parity_cases/a358921f4a0f.json
cargo test --locked
python3 -m unittest discover -s tests
```

The checked-out demo includes the fixes. The `build-v1` tag preserves all three seeded defects and can be built in a separate checkout. The demo replays the same 50 requests on either version. Every replay adds to the counts for its build ID in that checkout. Use a fresh build ID for independent measurements.

For your own cases, pass JSON files to `shadow.py --build-id <id> <case.json> ...` or an individual case to `local_check.py <case.json>`. Use the following case format:

```json
{
  "request": "{\"text\":\"Hello\",\"schema\":{}}",
  "model_response": {"answer": "Hi", "cache_creation_input_tokens": 0}
}
```

The request is original JSON text with a string `text` and a `schema` object whose values are strings. The response contains a string answer and an unsigned 64-bit token count. Use a null response for a request the oracle rejects before inference. For live input call `run_shadow(raw_request, model_fn, build_id)` in `harness/shadow.py`. A single request can register several differences if multiple checkpoint pieces diverge.

The verifier exits 0 for a match, 1 for a difference, and 2 if it cannot run the check. Its unified diff uses up to 120 original bytes per side. Capture stores counts by build and one sample per fingerprint in the Git-ignored `logs/` directory.

## Triage and review

Run `python3 harness/triage.py --build-id <id>` from a clean checkout of the recorded build with an authenticated Claude CLI. It picks the highest-hit unresolved cluster and leaves the committed repair on a local `theseus/fix-<hash>` branch with status `pending_review`. Review the commit before integrating it. The sample and the minimized fixture must both pass on a fresh build before a fix is committed.

Claude can inspect the raw sample and launch the named verifier and Cargo commands under restricted CLI permissions. Cargo and the compiled port execute with the invoking account's permissions. Use payloads that are authorized for that Claude account. Capture files stay local to the checkout unless an agent reads them. Commit synthetic fixtures so real request content stays out of version history.

To record a review rejection, run:

```sh
python3 harness/memory.py "Describe the general behavior the next repair must preserve."
```

Future triage sessions receive the appended rule from `CLAUDE.md`. The demo branch integrates the three candidate patches for replay and includes a simulated review rule.
