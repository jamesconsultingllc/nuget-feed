#!/usr/bin/env python3
"""Build a small, made-up NuGet feed with Sleet, gallery included, for a Worker preview.

Everything stays on this machine: the packages are invented, and the feed is written to a local
folder. Uploading it to the preview bucket is a separate step for the owner, see docs/setup.md.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.parse
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parents[1]
# Restores the pinned Sleet from nuget.org only, never from a feed in the machine's own NuGet settings.
TOOLS_CONFIG = ROOT / "eng" / "nuget.tools.config"
PRODUCTION_HOST = "nuget.jamesconsulting.biz"
DEFAULT_BASE_URI = "https://develop.nuget-preview.jamesconsulting.biz/"
FIXED_TIME = (2026, 1, 1, 0, 0, 0)
HOST_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")

# A 1 x 1 half-transparent green PNG, so the gallery has an icon to show.
ICON = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)

SAMPLES: list[dict] = [
    {"id": "Example.Gallery.Core", "version": "1.0.0", "readme": True, "icon": True,
     "description": "Made-up core package for checking the feed gallery."},
    {"id": "Example.Gallery.Core", "version": "1.1.0", "readme": True, "icon": True,
     "description": "Made-up core package for checking the feed gallery."},
    {"id": "Example.Gallery.Core", "version": "2.0.0-preview.1", "readme": True, "icon": True,
     "description": "Made-up prerelease of the core package."},
    {"id": "Example.Gallery.Extensions", "version": "1.0.0", "readme": True, "icon": False,
     "description": "Made-up package that depends on Example.Gallery.Core.",
     "dependencies": [("Example.Gallery.Core", "[1.1.0, )")]},
    {"id": "Example.Gallery.Tools", "version": "0.3.0", "readme": False, "icon": False,
     "description": "Made-up package without a readme or an icon."},
]

CONTENT_TYPES = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="nuspec" ContentType="application/octet" />'
    '<Default Extension="md" ContentType="application/octet" />'
    '<Default Extension="png" ContentType="application/octet" />'
    '<Default Extension="_" ContentType="application/octet" />'
    "</Types>"
)


def preview_base_uri(value: str) -> str:
    url = urllib.parse.urlsplit(value)
    host = (url.hostname or "").lower()
    if (url.scheme != "https" or not host or url.username or url.password or url.port
            or url.query or url.fragment or url.path not in ("", "/")):
        raise ValueError("--base-uri must be an HTTPS origin, such as " + DEFAULT_BASE_URI)
    # Only plain names, so a trailing dot, an escape or a look-alike letter cannot pass for another host.
    if not all(HOST_LABEL.fullmatch(label) for label in host.split(".")):
        raise ValueError("--base-uri must name its host in plain letters, digits and hyphens")
    if host == PRODUCTION_HOST or host.endswith("." + PRODUCTION_HOST):
        raise ValueError("--base-uri must not be the production feed")
    return f"https://{host}/"


def nuspec(sample: dict) -> str:
    lines = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd">',
        "  <metadata>",
        f"    <id>{escape(sample['id'])}</id>",
        f"    <version>{escape(sample['version'])}</version>",
        "    <authors>Example Author</authors>",
        f"    <description>{escape(sample['description'])}</description>",
        '    <license type="expression">MIT</license>',
        "    <tags>example sample gallery</tags>",
    ]
    if sample.get("readme"):
        lines.append("    <readme>README.md</readme>")
    if sample.get("icon"):
        lines.append("    <icon>icon.png</icon>")
    dependencies = sample.get("dependencies", [])
    if dependencies:
        lines.append("    <dependencies>")
        lines.append('      <group targetFramework=".NETStandard2.0">')
        for package_id, versions in dependencies:
            lines.append(f'        <dependency id="{escape(package_id)}" version="{escape(versions)}" />')
        lines.append("      </group>")
        lines.append("    </dependencies>")
    lines += ["  </metadata>", "</package>", ""]
    return "\n".join(lines)


def readme(sample: dict) -> str:
    return (
        f"# {sample['id']}\n\n"
        f"{sample['description']}\n\n"
        "This package is invented for testing. It contains no code.\n\n"
        "## Install\n\n"
        "```sh\n"
        f"dotnet add package {sample['id']} --version {sample['version']}\n"
        "```\n\n"
        "- [ ] An unchecked task\n"
        "- [x] A checked task\n"
    )


def write_package(sample: dict, directory: Path) -> Path:
    path = directory / f"{sample['id']}.{sample['version']}.nupkg"
    entries: list[tuple[str, bytes]] = [
        ("[Content_Types].xml", CONTENT_TYPES.encode("utf-8")),
        (f"{sample['id']}.nuspec", nuspec(sample).encode("utf-8")),
        ("lib/netstandard2.0/_._", b""),
    ]
    if sample.get("readme"):
        entries.append(("README.md", readme(sample).encode("utf-8")))
    if sample.get("icon"):
        entries.append(("icon.png", ICON))
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries:
            info = zipfile.ZipInfo(name, FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, data)
    return path


def write_packages(directory: Path) -> list[Path]:
    directory.mkdir(parents=True, exist_ok=True)
    return [write_package(sample, directory) for sample in SAMPLES]


def sleet_commands(config: Path, packages: Path) -> list[list[str]]:
    sleet = ["dotnet", "tool", "run", "sleet", "--"]
    source = ["--config", str(config), "--source", "sample"]
    return [
        ["dotnet", "tool", "restore", "--configfile", str(TOOLS_CONFIG)],
        sleet + ["init", *source, "--set", "galleryenabled:true"],
        sleet + ["push", str(packages), *source],
        sleet + ["validate", *source],
    ]


def build_feed(out: Path, base_uri: str, run=subprocess.run) -> Path:
    # Sleet runs with cwd=ROOT, so every path it is given must already be absolute.
    if not out.is_absolute():
        raise ValueError("the output folder must be an absolute path")
    packages = out / "packages"
    feed = out / "feed"
    write_packages(packages)
    feed.mkdir(parents=True)
    with tempfile.TemporaryDirectory() as temporary:
        config = Path(temporary) / "sleet.json"
        config.write_text(json.dumps({
            "sources": [{"name": "sample", "type": "local", "path": str(feed), "baseURI": base_uri}]
        }, indent=2), encoding="utf-8")
        for command in sleet_commands(config, packages):
            result = run(command, cwd=ROOT, check=False)
            if result.returncode != 0:
                raise RuntimeError(f"command failed with exit code {result.returncode}: {' '.join(command[:5])}")
    if not (feed / "index.html").is_file():
        raise RuntimeError("Sleet did not write the gallery page index.html")
    return feed


def empty_output(value: str) -> Path:
    path = Path(value).resolve()
    if path.exists() and (not path.is_dir() or any(path.iterdir())):
        raise ValueError("--out must be a new or empty folder")
    return path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True, help="new or empty folder for packages/ and feed/")
    parser.add_argument("--base-uri", default=DEFAULT_BASE_URI,
                        help=f"feed origin written into index.json (default {DEFAULT_BASE_URI})")
    parser.add_argument("--packages-only", action="store_true",
                        help="write the made-up packages without running Sleet")
    args = parser.parse_args(argv)
    try:
        base_uri = preview_base_uri(args.base_uri)
        out = empty_output(args.out)
        if args.packages_only:
            written = write_packages(out / "packages")
            print(f"Wrote {len(written)} made-up packages to {out / 'packages'}")
            return 0
        feed = build_feed(out, base_uri)
    except (ValueError, RuntimeError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    files = sum(1 for path in feed.rglob("*") if path.is_file())
    print(f"Built a sample feed of {len(SAMPLES)} made-up packages, {files} files, at {feed}")
    print("Nothing was uploaded. To publish it to the preview bucket, follow docs/setup.md.")
    return 0


if __name__ == "__main__":
    os.environ.setdefault("DOTNET_CLI_TELEMETRY_OPTOUT", "1")
    sys.exit(main())
