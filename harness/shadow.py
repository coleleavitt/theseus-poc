"""Collect byte-level parity differences from live calls or stored responses."""

import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from legacy import app as legacy

LOGS = ROOT / "logs"
INDEX = LOGS / "index.json"
TARGET = ROOT / ".build/debug/theseus-target"
STEPS = ("parse", "validate", "build_prompt", "process_output")


@dataclass(frozen=True)
class Difference:
    step: str
    piece: int
    legacy: bytes
    target: bytes

    def metadata(self):
        first = next((i for i, (left, right) in enumerate(zip(self.legacy, self.target))
                      if left != right), min(len(self.legacy), len(self.target)))
        delta = len(self.target) - len(self.legacy)
        coordinate = f"{self.step}:{self.piece}:{first}:{delta}"
        return {
            "step": self.step,
            "piece": self.piece,
            "first_diff_byte": first,
            "legacy_len": len(self.legacy),
            "target_len": len(self.target),
            "length_delta": delta,
            "shape_hash": sha256(coordinate.encode()).hexdigest()[:12],
        }


def target_call(phase, payload):
    if not TARGET.is_file():
        raise RuntimeError("Build the target first with cargo build from the repository root")
    result = subprocess.run([TARGET, phase], input=payload, encoding="utf-8",
                            capture_output=True, check=True, timeout=5)
    return json.loads(result.stdout)


def compare(raw_request, model_fn):
    """Return the shared response and every mismatched checkpoint piece."""
    left = legacy.prepare(raw_request)
    right = target_call("prepare", raw_request)
    model_response = None
    if "build_prompt" in left:
        model_response = model_fn("\n".join(left["build_prompt"]))
        if (not isinstance(model_response, dict)
                or not isinstance(model_response.get("answer"), str)
                or type(model_response.get("cache_creation_input_tokens")) is not int
                or not 0 <= model_response["cache_creation_input_tokens"] < 2**64):
            raise ValueError("Model response requires a string answer and a u64 token count")
        left["process_output"] = legacy.process_output(model_response)
        right["process_output"] = target_call("process_output", legacy.compact(model_response))

    differences = []
    for step in STEPS:
        oracle, port = left.get(step, []), right.get(step, [])
        for piece in range(max(len(oracle), len(port))):
            expected = oracle[piece].encode("utf-8") if piece < len(oracle) else b""
            actual = port[piece].encode("utf-8") if piece < len(port) else b""
            if expected != actual:
                differences.append(Difference(step, piece, expected, actual))
    return model_response, differences


def read_case(path):
    case = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(case, dict) or not isinstance(case.get("request"), str):
        raise ValueError("Case requires request as the original JSON text")
    if "model_response" not in case:
        raise ValueError("Case requires model_response (null for rejected requests)")
    return case


def replay(case):
    return compare(case["request"], lambda _: case["model_response"])[1]


def sample_path(shape):
    return LOGS / "failures" / shape / "sample.json"


@contextmanager
def locked_index():
    LOGS.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(LOGS / ".index.lock", os.O_CREAT | os.O_RDWR, 0o600)
    with os.fdopen(fd, "r+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        index = (json.loads(INDEX.read_text(encoding="utf-8")) if INDEX.exists()
                 else {"active_build_id": None, "builds": {}, "clusters": {}})
        yield index
        write_json(INDEX, index)


def write_json(path, value):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as file:
        temp = Path(file.name)
        try:
            json.dump(value, file, ensure_ascii=False, indent=2)
            file.write("\n")
            file.close()
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)


def record(build_id, raw_request, model_response, differences):
    with locked_index() as index:
        index["active_build_id"] = build_id
        build = index["builds"].setdefault(build_id, {"requests": 0, "matches": 0})
        build["requests"] += 1
        build["matches"] += int(not differences)
        for difference in differences:
            meta = difference.metadata()
            shape = meta["shape_hash"]
            cluster = index["clusters"].setdefault(shape, {
                "status": "unresolved",
                "hits": {},
                "diff_meta": meta,
            })
            cluster["hits"][build_id] = cluster["hits"].get(build_id, 0) + 1
            path = sample_path(shape)
            if not path.exists():
                write_json(path, {"request": raw_request, "model_response": model_response,
                                  "diff_meta": meta})


def run_shadow(raw_request, model_fn, build_id):
    response, differences = compare(raw_request, model_fn)
    record(build_id, raw_request, response, differences)
    return differences


def demo_cases():
    groups = [
        (17, "rank", {"reasoning": "Explain", "answer": "Respond"}, 1),
        (13, "🙂", {}, 1),
        (11, "cache", {}, 0),
        (9, "plain", {}, 1),
    ]
    for count, text, schema, tokens in groups:
        for number in range(count):
            request = legacy.compact({"text": f"{text} {number:02}", "schema": schema})
            yield {"request": request,
                   "model_response": {"answer": "Synthetic reply", "cache_creation_input_tokens": tokens}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-id", required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--demo", action="store_true", help="Replay the 50 synthetic requests")
    source.add_argument("cases", nargs="*", type=Path, help="Replay sample or fixture JSON files")
    args = parser.parse_args()

    cases = demo_cases() if args.demo else map(read_case, args.cases)
    calls = matches = total = 0
    shapes = set()
    for case in cases:
        def recorded_model(_prompt):
            nonlocal calls
            calls += 1
            return case["model_response"]

        differences = run_shadow(case["request"], recorded_model, args.build_id)
        matches += int(not differences)
        total += 1
        shapes.update(diff.metadata()["shape_hash"] for diff in differences)

    print(f"{args.build_id}: {matches}/{total} matches ({matches / total:.0%}), "
          f"{len(shapes)} clusters, {calls} model callbacks")


if __name__ == "__main__":
    main()
