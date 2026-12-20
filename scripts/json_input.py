"""Strict JSON input helpers that reject ambiguous object keys."""

import json
from typing import Any


class DuplicateJsonKeyError(ValueError):
    """Raised when a JSON object repeats a key, including case variants."""


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    values: dict[str, Any] = {}
    folded_keys: set[str] = set()
    for key, value in pairs:
        folded = key.casefold()
        if folded in folded_keys:
            raise DuplicateJsonKeyError(f"duplicate JSON object key: {key}")
        values[key] = value
        folded_keys.add(folded)
    return values


def loads(text: str | bytes | bytearray) -> Any:
    return json.loads(text, object_pairs_hook=_unique_object)


def load(stream: Any) -> Any:
    return json.load(stream, object_pairs_hook=_unique_object)
