"""NuGetVersion parsing, normalized identity, and release ordering."""

import re
from typing import NamedTuple


VERSION_RE = re.compile(
    r"^\s*([0-9]+(?:\s*\.\s*[0-9]+){0,3})\s*"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?\s*$"
)


class NuGetVersion(NamedTuple):
    normalized: str
    key: tuple
    prerelease: bool


def parse_version(value: str) -> NuGetVersion:
    match = VERSION_RE.fullmatch(value)
    if match is None:
        raise ValueError(f"invalid NuGet version: {value}")

    numbers = []
    for component in match.group(1).split("."):
        digits = component.strip().lstrip("0") or "0"
        if len(digits) > 10 or (len(digits) == 10 and digits > "2147483647"):
            raise ValueError(f"NuGet version release component exceeds 32-bit limit: {value}")
        numbers.append(int(digits))
    numbers.extend([0] * (4 - len(numbers)))

    prerelease = match.group(2)
    labels = []
    if prerelease:
        for label in prerelease.split("."):
            if label.isascii() and label.isdigit():
                if len(label) > 1 and label.startswith("0"):
                    raise ValueError(f"invalid NuGet prerelease label: {label}")
                if len(label) < 10 or (len(label) == 10 and label <= "2147483647"):
                    labels.append((0, int(label)))
                else:
                    labels.append((1, label.lower()))
            elif label.startswith("-") and label[1:].isascii() and label[1:].isdigit():
                digits = label[1:].lstrip("0") or "0"
                if len(digits) < 10 or (len(digits) == 10 and digits <= "2147483648"):
                    labels.append((0, -int(digits)))
                else:
                    labels.append((1, label.lower()))
            else:
                labels.append((1, label.lower()))

    normalized = ".".join(str(number) for number in numbers[:3])
    if numbers[3]:
        normalized += f".{numbers[3]}"
    if prerelease:
        normalized += f"-{prerelease.lower()}"
    return NuGetVersion(normalized, (tuple(numbers), int(not prerelease), tuple(labels)), bool(prerelease))
