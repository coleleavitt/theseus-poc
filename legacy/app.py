"""Behavioral oracle for the PoC request and model-response formats."""

import json


def compact(value, *, ascii_only=False):
    return json.dumps(value, ensure_ascii=ascii_only, separators=(",", ":"))


def reject_constant(value):
    raise ValueError(f"Invalid JSON constant: {value}")


def prepare(raw_request):
    try:
        request = json.loads(raw_request, parse_constant=reject_constant)
        compact(request).encode("utf-8")
    except (ValueError, RecursionError):
        return {"parse": ["invalid JSON"]}

    if (not isinstance(request, dict) or request.keys() != {"text", "schema"}
            or not isinstance(request["text"], str)
            or not isinstance(request["schema"], dict)
            or not all(isinstance(value, str) for value in request["schema"].values())):
        return {"parse": ["invalid request"]}

    text, schema = request["text"], request["schema"]
    checkpoints = {"parse": [compact([text, schema])], "validate": ["ok" if text else "empty text"]}
    if text:
        checkpoints["build_prompt"] = [compact(text, ascii_only=True), compact(schema, ascii_only=True)]
    return checkpoints


def process_output(model_response):
    tokens = model_response["cache_creation_input_tokens"]
    output = {"answer": model_response["answer"]}
    if tokens:
        output["cache_creation_input_tokens"] = tokens
    return [compact(output)]
