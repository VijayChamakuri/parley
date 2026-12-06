"""Load the scenario corpus using the JSON Schema exported by packages/shared."""

from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[3]
SCENARIOS_DIR = ROOT / "sim" / "scenarios"
AUDIO_DIR = ROOT / "sim" / "audio" / "scenarios"
RUN_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\Z")

# This covers the keywords emitted for scenarioSchema. A contract change that
# needs another keyword fails loudly instead of silently skipping validation.
KEYWORDS = {
    "$schema",
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "minItems",
    "maxItems",
    "minLength",
    "maxLength",
    "minimum",
    "maximum",
    "pattern",
    "enum",
}


def validate(value: Any, schema: dict[str, Any], path: str = "$") -> None:
    if schema.keys() - KEYWORDS:
        raise ValueError(f"{path}: unsupported JSON Schema keyword")
    kind = schema["type"]
    numeric = type(value) is int or (type(value) is float and math.isfinite(value))
    valid = {
        "object": isinstance(value, dict),
        "array": isinstance(value, list),
        "string": isinstance(value, str),
        "integer": numeric and int(value) == value,
        "number": numeric,
        "boolean": isinstance(value, bool),
    }
    if not valid.get(kind):
        raise ValueError(f"{path}: expected {kind}")
    if "enum" in schema and value not in schema["enum"]:
        raise ValueError(f"{path}: invalid enum value")
    if kind == "object":
        keys = schema.get("properties", {})
        if missing := set(schema.get("required", [])) - value.keys():
            raise ValueError(f"{path}: missing {', '.join(sorted(missing))}")
        if schema.get("additionalProperties") is False and value.keys() - keys.keys():
            raise ValueError(f"{path}: unexpected properties")
        for key in value.keys() & keys.keys():
            validate(value[key], keys[key], f"{path}.{key}")
    if kind == "array":
        if not schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", math.inf):
            raise ValueError(f"{path}: array length out of range")
        for i, item in enumerate(value):
            validate(item, schema["items"], f"{path}[{i}]")
    if kind == "string":
        if not schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", math.inf):
            raise ValueError(f"{path}: text length out of range")
        if "pattern" in schema and re.fullmatch(schema["pattern"], value, flags=re.ASCII) is None:
            raise ValueError(f"{path}: invalid format")
    if numeric and not schema.get("minimum", -math.inf) <= value <= schema.get("maximum", math.inf):
        raise ValueError(f"{path}: number out of range")


def load_scenarios(directory: Path = SCENARIOS_DIR) -> dict[str, dict[str, Any]]:
    schema = json.loads((directory / "schema.json").read_text(encoding="utf-8"))
    scenarios = {}
    for file in sorted(directory.glob("*.json")):
        if file.name == "schema.json":
            continue
        item = json.loads(file.read_text(encoding="utf-8"))
        validate(item, schema, file.name)
        if item["id"] != file.stem:
            raise ValueError(f"{file.name}: scenario ID must match the filename")
        scenarios[item["id"]] = item
    return scenarios
