#!/usr/bin/env python3
"""Plan or apply the coordinated five-version Sleet retention policy."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any


VERSION_RE = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:\.(0|[1-9]\d*))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)


class PlanError(ValueError):
    """Raised when an incomplete or unsafe retention plan is requested."""


def version_key(version: str) -> tuple[Any, ...]:
    match = VERSION_RE.fullmatch(version)
    if match is None:
        raise PlanError(f"invalid SemVer 2 version: {version}")
    major, minor, patch, revision, prerelease = match.groups()
    release = tuple(int(part or 0) for part in (major, minor, patch, revision))
    if prerelease is None:
        return release, 1, ()

    identifiers: list[tuple[int, int | str]] = []
    for identifier in prerelease.split("."):
        if identifier.isdigit():
            numeric = int(identifier)
            if numeric > 2**31 - 1:
                raise PlanError(
                    f"numeric prerelease identifier exceeds NuGet's 32-bit limit: {identifier}"
                )
            identifiers.append((0, numeric))
        else:
            identifiers.append((1, identifier.casefold()))
    return release, 0, tuple(identifiers)


def plan_prune(
    inventory: dict[str, list[str]],
    expected_ids: list[str],
    pin: str,
    max_versions: int = 5,
    max_deletes: int = 10,
) -> dict[str, Any]:
    if not expected_ids or len({package_id.casefold() for package_id in expected_ids}) != len(expected_ids):
        raise PlanError(
            "expected package IDs must be non-empty and unique; reject case-equivalent package IDs"
        )
    inventory_ids: dict[str, str] = {}
    for package_id in inventory:
        identity = package_id.casefold()
        if identity in inventory_ids:
            raise PlanError("inventory contains case-equivalent package IDs")
        inventory_ids[identity] = package_id
    expected_keys = [package_id.casefold() for package_id in expected_ids]
    if any(package_id not in inventory_ids for package_id in expected_keys):
        raise PlanError("inventory is missing an expected package ID")

    versions_by_id: dict[str, dict[tuple[Any, ...], str]] = {}
    union: dict[tuple[Any, ...], str] = {}
    package_names: dict[str, str] = {}
    for package_id, package_key in zip(expected_ids, expected_keys):
        inventory_name = inventory_ids[package_key]
        package_names[package_id] = inventory_name
        versions = inventory[inventory_name]
        if not isinstance(versions, list) or not versions:
            raise PlanError(f"inventory has no versions for {package_id}")
        if any(not isinstance(version, str) for version in versions):
            raise PlanError(f"inventory contains a non-string version for {package_id}")
        identities: dict[tuple[Any, ...], str] = {}
        for version in versions:
            identity = version_key(version)
            union.setdefault(identity, version)
            identities.setdefault(identity, version)
        versions_by_id[package_id] = identities

    pin_key = version_key(pin)
    if pin_key not in union:
        raise PlanError("pinned version is not present on the feed")
    if any(pin_key not in versions_by_id[package_id] for package_id in expected_ids):
        raise PlanError("pinned version is missing from one or more package IDs")

    complete = {
        identity: version for identity, version in union.items()
        if all(identity in versions_by_id[package_id] for package_id in expected_ids)
    }
    ordered = sorted(complete.values(), key=version_key, reverse=True)
    newest = ordered[0]
    newest_stable = next(
        (version for version in ordered if VERSION_RE.fullmatch(version).group(5) is None),
        None,
    )
    newest_key = version_key(newest)
    newest_complete_key = max(complete)
    partial_by_id = {
        package_id: {
            identity for identity in versions_by_id[package_id]
            if identity not in complete and identity > newest_complete_key
        }
        for package_id in expected_ids
    }
    partial_kept = set().union(*partial_by_id.values())
    complete_limit = max_versions - max(map(len, partial_by_id.values()), default=0)

    keep = {pin_key, newest_key}
    if newest_stable is not None:
        keep.add(version_key(newest_stable))
    if len(keep) > complete_limit:
        raise PlanError("protected complete versions and in-progress partial versions exceed the retention limit")
    for version in ordered:
        if len(keep) >= complete_limit:
            break
        keep.add(version_key(version))

    if len(keep) > complete_limit:
        raise PlanError("protected versions exceed the configured retention limit")

    deletes = [
        {"id": package_names[package_id], "version": version}
        for package_id in expected_ids
        for version in sorted(
            (version for identity, version in versions_by_id[package_id].items()
             if identity not in keep and identity not in partial_kept),
            key=version_key,
        )
    ]
    protected = {pin_key, newest_key}
    if newest_stable is not None:
        protected.add(version_key(newest_stable))
    if any(version_key(item["version"]) in protected for item in deletes):
        raise PlanError("plan would delete a protected version")
    if len({version_key(item["version"]) for item in deletes}) > max_deletes:
        raise PlanError(f"plan would delete more than {max_deletes} distinct versions")

    return {
        "pin": pin,
        "newest": newest,
        "newest_stable": newest_stable,
        "keep": [version for version in ordered if version_key(version) in keep],
        "partial_kept": [union[identity] for identity in sorted(partial_kept, reverse=True)],
        "deletes": deletes,
        "pin_outside_newest_four": pin_key not in {version_key(version) for version in ordered[:4]},
    }


def read_inventory(path: Path) -> tuple[dict[str, list[str]], list[str]]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise PlanError(f"cannot read inventory JSON: {error}") from error
    if not isinstance(data, dict) or not isinstance(data.get("packages"), dict):
        raise PlanError("inventory must contain a packages object")
    packages = data["packages"]
    if any(not isinstance(key, str) or not isinstance(value, list) for key, value in packages.items()):
        raise PlanError("inventory packages must map IDs to version arrays")
    expected_ids = data.get("package_ids", list(packages))
    if not isinstance(expected_ids, list) or any(not isinstance(item, str) for item in expected_ids):
        raise PlanError("inventory package_ids must be an array of strings")
    return packages, expected_ids


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inventory", required=True, type=Path)
    parser.add_argument("--pin", required=True, help="Desktop pin read from the current engine mirror")
    parser.add_argument("--config", type=Path, default=Path("eng/sleet.json"))
    parser.add_argument("--apply", action="store_true", help="delete planned versions; default is dry-run")
    args = parser.parse_args()

    try:
        inventory, package_ids = read_inventory(args.inventory)
        plan = plan_prune(inventory, package_ids, args.pin)
    except PlanError as error:
        print(f"prune refused: {error}", file=sys.stderr)
        return 2

    if plan["pin_outside_newest_four"]:
        print(
            "warning: Desktop pin is outside the four newest feed versions; "
            "the pin and newest stable release (if present) remain protected within the five-version limit",
            file=sys.stderr,
        )
    print(json.dumps({**plan, "dry_run": not args.apply}, indent=2))
    if not args.apply:
        return 0

    for item in plan["deletes"]:
        command = [
            "dotnet",
            "sleet",
            "delete",
            "--config",
            str(args.config),
            "--id",
            item["id"],
            "--version",
            item["version"],
        ]
        result = subprocess.run(command, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if result.returncode != 0:
            print(
                f"prune stopped: sleet delete failed for {item['id']} {item['version']} "
                f"(exit {result.returncode})",
                file=sys.stderr,
            )
            return result.returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
