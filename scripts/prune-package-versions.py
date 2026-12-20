#!/usr/bin/env python3
"""Plan or apply the coordinated five-version Sleet retention policy."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

from nuget_version import parse_version
from json_input import DuplicateJsonKeyError, loads


class PlanError(ValueError):
    """Raised when an incomplete or unsafe retention plan is requested."""


def version_key(version: str) -> tuple[Any, ...]:
    try:
        return parse_version(version).key
    except ValueError as error:
        raise PlanError(str(error)) from error


def plan_prune(
    inventory: dict[str, list[str]],
    expected_ids: list[str],
    pin: str,
    max_versions: int = 5,
    max_deletes: int = 10,
) -> dict[str, Any]:
    if (not expected_ids or any(not isinstance(package_id, str) or not package_id.strip()
                                for package_id in expected_ids)
            or len({package_id.casefold() for package_id in expected_ids}) != len(expected_ids)):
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
    if set(inventory_ids) - set(expected_keys):
        raise PlanError("inventory contains an unexpected package ID")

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
            if identity in identities:
                raise PlanError(f"duplicate NuGet version identity for {package_id}: {version}")
            if identity in union and parse_version(union[identity]).normalized != parse_version(version).normalized:
                raise PlanError(f"ambiguous NuGet version ordering: {union[identity]} and {version}")
            union.setdefault(identity, version)
            identities[identity] = version
        versions_by_id[package_id] = identities

    pin_key = version_key(pin)
    if pin_key not in union:
        raise PlanError("pinned version is not present on the feed")
    if parse_version(pin).normalized != parse_version(union[pin_key]).normalized:
        raise PlanError(f"ambiguous NuGet version ordering for pin: {pin}")
    if any(pin_key not in versions_by_id[package_id] for package_id in expected_ids):
        raise PlanError("pinned version is missing from one or more package IDs")

    complete = {
        identity: version for identity, version in union.items()
        if all(identity in versions_by_id[package_id] for package_id in expected_ids)
    }
    ordered = sorted(complete.values(), key=version_key, reverse=True)
    newest = ordered[0]
    newest_stable = next(
        (version for version in ordered if not parse_version(version).prerelease),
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
        data = loads(path.read_text(encoding="utf-8"))
    except DuplicateJsonKeyError as error:
        raise PlanError(f"cannot read inventory JSON: {error}") from error
    except (OSError, UnicodeDecodeError, ValueError) as error:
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


def read_expected_ids(path: Path, inventory_path: Path) -> list[str]:
    try:
        if path.samefile(inventory_path):
            raise PlanError("expected IDs must come from a file independent of the inventory")
        data = loads(path.read_text(encoding="utf-8"))
    except PlanError:
        raise
    except DuplicateJsonKeyError as error:
        raise PlanError(f"cannot read expected package IDs: {error}") from error
    except (OSError, UnicodeDecodeError, ValueError) as error:
        raise PlanError(f"cannot read expected package IDs: {error}") from error
    if not isinstance(data, list) or not data or any(
        not isinstance(item, str) or not item.strip() for item in data
    ):
        raise PlanError("expected package IDs must be a non-empty JSON array of non-empty strings")
    return data


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inventory", required=True, type=Path)
    parser.add_argument("--pin", required=True, help="Desktop pin read from the current engine mirror")
    parser.add_argument("--config", type=Path, default=Path("eng/sleet.json"))
    parser.add_argument("--source", help="Sleet source name (required for multi-source configurations)")
    parser.add_argument("--expected-ids", type=Path, help="independent JSON array of expected package IDs")
    parser.add_argument("--apply", action="store_true", help="delete planned versions; default is dry-run")
    args = parser.parse_args()

    try:
        if args.apply and args.expected_ids is None:
            raise PlanError("--apply requires an independent --expected-ids file")
        inventory, package_ids = read_inventory(args.inventory)
        if args.expected_ids is not None:
            package_ids = read_expected_ids(args.expected_ids, args.inventory)
        else:
            print("warning: dry run uses inventory-derived package IDs; "
                  "supply an independent --expected-ids file before applying", file=sys.stderr)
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
        if args.source is not None:
            command.extend(["--source", args.source])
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
