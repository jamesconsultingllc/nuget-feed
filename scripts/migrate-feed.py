#!/usr/bin/env python3
"""Validate a BaGetter export, then copy its packages into the Sleet feed.

Not used: that migration was dropped, and the feed was filled by a fresh publish.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

from nuget_version import parse_version
from json_input import DuplicateJsonKeyError, load, loads


def version_identity(version: str) -> str:
    return parse_version(version).normalized


def package_identity(path: Path) -> tuple[str, str]:
    try:
        with zipfile.ZipFile(path) as archive:
            nuspecs = [entry for entry in archive.infolist()
                       if "/" not in entry.filename and entry.filename.lower().endswith(".nuspec")]
            if len(nuspecs) != 1 or nuspecs[0].file_size > 2 * 1024 * 1024:
                raise ValueError("package must contain exactly one root nuspec of at most 2 MiB")
            root = ET.fromstring(archive.read(nuspecs[0]))
        metadata = root.findall("{*}metadata")
        if len(metadata) != 1:
            raise ValueError("package must contain exactly one metadata element")
        ids = metadata[0].findall("{*}id")
        versions = metadata[0].findall("{*}version")
        if len(ids) != 1 or len(versions) != 1:
            raise ValueError("package must contain exactly one ID and version")
        package_id = ids[0].text
        version = versions[0].text
        if not package_id or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._-]*", package_id):
            raise ValueError("invalid package ID in nuspec")
        if not version:
            raise ValueError("missing package version in nuspec")
        return package_id.lower(), version_identity(version)
    except (OSError, zipfile.BadZipFile, ET.ParseError) as error:
        raise ValueError(f"cannot read package identity from {path.name}") from error


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def select_missing_packages(files: list[Path], config: Path, source: str) -> list[Path]:
    try:
        settings = loads(config.read_text(encoding="utf-8"))
        matches = [item for item in settings["sources"] if item.get("name") == source]
        base = matches[0]["baseURI"] if len(matches) == 1 else None
        url = urllib.parse.urlsplit(base)
        if (url.scheme != "https" or not url.hostname or url.username or url.password
                or url.query or url.fragment or url.path not in ("", "/")):
            raise ValueError("source baseURI must be an HTTPS origin")
        username = os.environ.get("NUGET_FEED_USERNAME", "")
        password = os.environ.get("NUGET_FEED_PASSWORD", "")
        if not username or not password or ":" in username:
            raise ValueError("NUGET_FEED_USERNAME and NUGET_FEED_PASSWORD are required")
    except DuplicateJsonKeyError as error:
        raise ValueError(f"duplicate key in Sleet config: {error}") from error
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, KeyError, TypeError, AttributeError) as error:
        raise ValueError("cannot read the selected Sleet source baseURI") from error

    authorization = "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode()
    opener = urllib.request.build_opener(NoRedirect())
    base = base.rstrip("/") + "/"

    def fetch(relative: str, allow_missing: bool = False):
        request = urllib.request.Request(base + relative, headers={"Authorization": authorization})
        try:
            return opener.open(request, timeout=60)
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
            if allow_missing and status == 404:
                return None
            raise ValueError(f"destination read failed (HTTP {status})") from error
        except (urllib.error.URLError, OSError, http.client.HTTPException) as error:
            raise ValueError("destination read failed") from error

    with fetch("index.json") as response:
        if response.status != 200:
            raise ValueError("destination feed index could not be verified")

    missing: list[Path] = []
    seen: set[tuple[str, str]] = set()
    indexes: dict[str, dict[str, str]] = {}
    for path in files:
        package_id, version = package_identity(path)
        identity = (package_id, version)
        if identity in seen:
            raise ValueError(f"duplicate package identity in export: {package_id} {version}")
        seen.add(identity)
        if package_id not in indexes:
            response = fetch(f"flatcontainer/{package_id}/index.json", allow_missing=True)
            versions: dict[str, str] = {}
            if response is not None:
                try:
                    with response:
                        data = load(response)
                    if not isinstance(data, dict) or not isinstance(data.get("versions"), list):
                        raise ValueError("invalid destination package index")
                    for entry in data["versions"]:
                        if not isinstance(entry, str):
                            raise ValueError("invalid destination package version")
                        key = version_identity(entry)
                        if key in versions:
                            raise ValueError("duplicate destination package identity")
                        versions[key] = entry.lower()
                except DuplicateJsonKeyError as error:
                    raise ValueError(f"duplicate key in destination package index: {error}") from error
                except (json.JSONDecodeError, UnicodeDecodeError, OSError,
                        http.client.HTTPException) as error:
                    raise ValueError("cannot read destination package index") from error
            indexes[package_id] = versions
        stored = indexes[package_id].get(version)
        if stored is None:
            missing.append(path)
            continue
        remote_path = f"flatcontainer/{package_id}/{stored}/{package_id}.{stored}.nupkg"
        try:
            with fetch(remote_path) as response, path.open("rb") as package_file:
                remote_digest = hashlib.file_digest(response, "sha512").digest()
                local_digest = hashlib.file_digest(package_file, "sha512").digest()
        except (OSError, http.client.HTTPException) as error:
            raise ValueError(f"cannot compare destination package {package_id} {version}") from error
        if remote_digest != local_digest:
            raise ValueError(f"destination package differs: {package_id} {version}")
    return missing


def read_manifest(root: Path) -> bytes:
    if root.is_symlink() or not root.is_dir():
        raise ValueError("export directory must be a non-symlink directory")
    manifest_path = root / "manifest.json"
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError("manifest must be a non-symlink regular file")
    try:
        return manifest_path.read_bytes()
    except OSError as error:
        raise ValueError(f"cannot read export manifest: {error}") from error


def validate_export(root: Path, manifest_bytes: bytes | None = None) -> list[Path]:
    if root.is_symlink() or not root.is_dir():
        raise ValueError("export directory must be a non-symlink directory")
    export_root = root.resolve()
    if manifest_bytes is None:
        manifest_bytes = read_manifest(root)
    try:
        manifest: Any = loads(manifest_bytes)
    except DuplicateJsonKeyError as error:
        raise ValueError(f"duplicate key in export manifest: {error}") from error
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError(f"cannot read export manifest: {error}") from error

    entries = manifest.get("packages") if isinstance(manifest, dict) else None
    if not isinstance(entries, list) or not entries:
        raise ValueError("manifest must contain a non-empty packages array")

    files: list[Path] = []
    seen: set[str] = set()
    folded_paths: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("manifest package entries must be objects")
        relative = entry.get("path")
        expected = entry.get("sha512")
        if not isinstance(relative, str) or not isinstance(expected, str):
            raise ValueError("each manifest entry needs path and sha512")
        package = Path(relative)
        if package.name.casefold().endswith(".symbols.nupkg"):
            raise ValueError(f"legacy symbol package cannot be migrated: {relative}")
        if package.is_absolute() or ".." in package.parts or package.suffix != ".nupkg":
            raise ValueError(f"unsafe package path in manifest: {relative}")
        normalized = package.as_posix()
        normalized_key = normalized.casefold()
        if normalized_key in folded_paths:
            raise ValueError(f"duplicate package path in manifest: {normalized}")
        seen.add(normalized)
        folded_paths.add(normalized_key)
        source = root / package
        if source.is_symlink() or not source.is_file():
            raise ValueError(f"package is missing or not a regular file: {normalized}")
        try:
            resolved_source = source.resolve(strict=True)
            resolved_source.relative_to(export_root)
        except (OSError, ValueError) as error:
            raise ValueError(f"package path escapes export directory: {normalized}") from error
        try:
            with resolved_source.open("rb") as package_file:
                digest = hashlib.file_digest(package_file, "sha512").hexdigest().upper()
        except OSError as error:
            raise ValueError(f"cannot hash package {normalized}: {error}") from error
        if digest != expected.upper():
            raise ValueError(f"SHA-512 mismatch for {normalized}")
        files.append(resolved_source)

    def scan_error(error: OSError) -> None:
        raise ValueError(f"cannot scan export directory: {error}") from error

    scanned: set[str] = set()
    scanned_folded: dict[str, list[str]] = {}
    for directory, directories, filenames in os.walk(export_root, followlinks=False, onerror=scan_error):
        for name in directories:
            if (Path(directory) / name).is_symlink():
                raise ValueError("export contains a symlinked directory")
        for name in filenames:
            path = Path(directory) / name
            if path.suffix.casefold() == ".nupkg":
                relative = path.relative_to(export_root).as_posix()
                scanned.add(relative)
                scanned_folded.setdefault(relative.casefold(), []).append(relative)
    for paths in scanned_folded.values():
        if len(paths) > 1:
            raise ValueError(f"case-ambiguous package paths in export: {', '.join(sorted(paths))}")
    unlisted = sorted(scanned - seen)
    if unlisted:
        raise ValueError(f"unlisted package in export: {', '.join(unlisted)}")
    missing = sorted(seen - scanned)
    if missing:
        raise ValueError(f"manifest package path does not match export exactly: {', '.join(missing)}")
    return files


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export-dir", required=True, type=Path)
    parser.add_argument("--config", type=Path, default=Path("eng/sleet.json"))
    parser.add_argument("--source", default="feed")
    parser.add_argument(
        "--staging-dir",
        type=Path,
        help="existing directory for the temporary verified copy (default: system temp)",
    )
    parser.add_argument("--apply", action="store_true", help="push and validate; default is dry-run")
    args = parser.parse_args()

    try:
        manifest_bytes = read_manifest(args.export_dir)
        files = validate_export(args.export_dir, manifest_bytes)
    except ValueError as error:
        print(f"migration refused: {error}", file=sys.stderr)
        return 2

    print(f"verified {len(files)} package files; dry_run={not args.apply}")
    if not args.apply:
        return 0
    try:
        temporary_dir = tempfile.TemporaryDirectory(
            prefix="nuget-feed-migration-", dir=args.staging_dir
        )
    except OSError as error:
        print(f"migration refused: cannot create staging directory: {error}", file=sys.stderr)
        return 2
    with temporary_dir as temporary:
        staged = Path(temporary) / "verified"
        pending = Path(temporary) / "pending"
        try:
            staged.mkdir()
            required = sum(source.stat().st_size for source in files)
            required += len(manifest_bytes)
            available = shutil.disk_usage(staged).free
            if available < required:
                print(
                    f"migration refused: staging needs {required} bytes but only "
                    f"{available} bytes are free; choose another --staging-dir",
                    file=sys.stderr,
                )
                return 2
            for source in files:
                destination = staged / source.relative_to(args.export_dir.resolve())
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, destination)
            (staged / "manifest.json").write_bytes(manifest_bytes)
            staged_files = validate_export(staged, manifest_bytes)
            missing = select_missing_packages(staged_files, args.config, args.source)
            for package in missing:
                target = pending / package.relative_to(staged.resolve())
                target.parent.mkdir(parents=True, exist_ok=True)
                os.link(package, target)
        except OSError as error:
            print(f"migration refused: staging failed: {error}", file=sys.stderr)
            return 2
        except ValueError as error:
            print(f"migration refused: {error}", file=sys.stderr)
            return 2
        commands = []
        if missing:
            commands.append(
                ["dotnet", "sleet", "push", str(pending), "--config", str(args.config), "--source", args.source]
            )
        commands.append(["dotnet", "sleet", "validate", "--config", str(args.config), "--source", args.source])
        for command in commands:
            result = subprocess.run(command, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if result.returncode != 0:
                print(f"migration stopped: {command[2]} failed (exit {result.returncode})", file=sys.stderr)
                return result.returncode
        try:
            if select_missing_packages(staged_files, args.config, args.source):
                raise ValueError("destination is missing one or more exported packages after migration")
        except ValueError as error:
            print(f"migration stopped: {error}", file=sys.stderr)
            return 2
    print("migration copy and feed validation completed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
