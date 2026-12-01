from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "harness"))
import shadow


class ShadowTests(unittest.TestCase):
    def test_model_gets_only_legacy_prompt_and_is_skipped_for_rejection(self):
        calls = []
        response = {"answer": "answer", "cache_creation_input_tokens": 2}

        def model(prompt):
            calls.append(prompt)
            return response

        raw = ' { "text":"hello", "schema":{"z":"one","a":"two"} } '
        captured, differences = shadow.compare(raw, model)
        self.assertEqual(differences, [])
        self.assertEqual(captured, response)
        self.assertEqual(calls, ['"hello"\n{"z":"one","a":"two"}'])

        self.assertEqual(shadow.compare('{"text":"","schema":{}}', model), (None, []))
        self.assertEqual(shadow.compare('{"broken":', model), (None, []))
        self.assertEqual(len(calls), 1)

    def test_fingerprint_deduplicates_concurrent_captures_and_keeps_raw_sample(self):
        response = {"answer": "example", "cache_creation_input_tokens": 0}
        difference = shadow.Difference("build_prompt", 0, b"abcd", b"ax")
        shape = sha256(b"build_prompt:0:1:-2").hexdigest()[:12]
        raw = '  {"text":"first","schema":{}}\n'
        with TemporaryDirectory() as temp:
            logs = Path(temp)
            index_path = logs / "index.json"
            with patch.multiple(shadow, LOGS=logs, INDEX=index_path):
                shadow.record("v1", raw, response, [difference])
                path = shadow.sample_path(shape)
                original = path.read_bytes()

                def record_more(number):
                    shadow.record("v2", str(number), response, [difference])

                with ThreadPoolExecutor(max_workers=4) as pool:
                    list(pool.map(record_more, range(20)))

                index = json.loads(index_path.read_bytes())
                self.assertEqual(path.read_bytes(), original)
                self.assertEqual(json.loads(original)["request"], raw)
                self.assertEqual(json.loads(original)["model_response"], response)
                self.assertEqual(set(index["clusters"]), {shape})
                self.assertEqual(index["clusters"][shape]["hits"], {"v1": 1, "v2": 20})
                self.assertEqual(index["clusters"][shape]["status"], "unresolved")


if __name__ == "__main__":
    unittest.main()
