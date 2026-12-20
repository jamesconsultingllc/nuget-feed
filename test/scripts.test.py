"""Focused tests for the retention planner and migration-copy validator."""

import hashlib
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


prune = load_module("prune_package_versions", "prune-package-versions.py")
migrate = load_module("migrate_feed", "migrate-feed.py")


class PruneTests(unittest.TestCase):
    def setUp(self):
        self.ids = ["Anonymize.Engine", "Anonymize.Engine.Client"]
        self.versions = [
            "1.0.0",
            "1.1.0",
            "1.2.0",
            "1.3.0",
            "1.4.0",
            "1.5.0",
        ]
        self.inventory = {package_id: list(self.versions) for package_id in self.ids}

    def test_keeps_newest_four_and_old_pin_when_pin_aged_out(self):
        plan = prune.plan_prune(self.inventory, self.ids, "1.0.0")
        self.assertEqual(plan["keep"], ["1.5.0", "1.4.0", "1.3.0", "1.2.0", "1.0.0"])
        self.assertEqual(len(plan["deletes"]), 2)
        self.assertTrue(all(item["version"] == "1.1.0" for item in plan["deletes"]))

    def test_pin_in_newest_window_keeps_exactly_five_versions(self):
        plan = prune.plan_prune(self.inventory, self.ids, "1.3.0")
        self.assertEqual(set(plan["keep"]), set(self.versions[-5:]))
        self.assertEqual(len(plan["deletes"]), 2)

    def test_keeps_stable_release_older_than_five_prereleases(self):
        versions = ["1.0.0", "1.1.0+build"] + [f"2.0.0-rc.{i}" for i in range(1, 7)]
        plan = prune.plan_prune({"A": versions}, ["A"], "2.0.0-rc.5")
        self.assertEqual(plan["newest_stable"], "1.1.0+build")
        self.assertEqual(plan["keep"], [
            "2.0.0-rc.6", "2.0.0-rc.5", "2.0.0-rc.4", "2.0.0-rc.3", "1.1.0+build"
        ])
        self.assertEqual({item["version"] for item in plan["deletes"]},
                         {"1.0.0", "2.0.0-rc.1", "2.0.0-rc.2"})

    def test_pin_and_newest_stable_are_same_version(self):
        versions = ["1.0.0"] + [f"2.0.0-rc.{i}" for i in range(1, 7)]
        plan = prune.plan_prune({"A": versions}, ["A"], "1.0.0")
        self.assertEqual(plan["keep"], [
            "2.0.0-rc.6", "2.0.0-rc.5", "2.0.0-rc.4", "2.0.0-rc.3", "1.0.0"
        ])

    def test_without_stable_release_keeps_pin_and_newest_versions(self):
        versions = [f"2.0.0-rc.{i}" for i in range(1, 8)]
        plan = prune.plan_prune({"A": versions}, ["A"], "2.0.0-rc.1")
        self.assertIsNone(plan["newest_stable"])
        self.assertEqual(plan["keep"], [
            "2.0.0-rc.7", "2.0.0-rc.6", "2.0.0-rc.5", "2.0.0-rc.4", "2.0.0-rc.1"
        ])

    def test_pin_and_stable_outside_newest_four_are_both_kept(self):
        versions = ["1.0.0", "1.1.0-beta"] + [f"2.0.0-rc.{i}" for i in range(1, 7)]
        inventory = {package_id: list(versions) for package_id in self.ids}
        plan = prune.plan_prune(inventory, self.ids, "1.1.0-BETA")
        self.assertEqual(plan["keep"], [
            "2.0.0-rc.6", "2.0.0-rc.5", "2.0.0-rc.4", "1.1.0-beta", "1.0.0"
        ])
        self.assertTrue(plan["pin_outside_newest_four"])
        self.assertEqual({item["version"] for item in plan["deletes"]},
                         {"2.0.0-rc.1", "2.0.0-rc.2", "2.0.0-rc.3"})

    def test_uses_nuget_semver_prerelease_order_and_ignores_build_metadata(self):
        ordered = sorted(
            ["2.0.0-rc.10", "2.0.0-rc.2", "2.0.0", "2.0.0-alpha+build.5"],
            key=prune.version_key,
            reverse=True,
        )
        self.assertEqual(ordered, ["2.0.0", "2.0.0-rc.10", "2.0.0-rc.2", "2.0.0-alpha+build.5"])

    def test_fails_closed_when_pin_is_missing(self):
        with self.assertRaisesRegex(prune.PlanError, "pinned version"):
            prune.plan_prune(self.inventory, self.ids, "9.0.0")

    def test_fails_closed_when_newest_is_missing_from_any_package(self):
        self.inventory[self.ids[1]].remove("1.5.0")
        with self.assertRaisesRegex(prune.PlanError, "newest version is missing"):
            prune.plan_prune(self.inventory, self.ids, "1.0.0")

    def test_allows_one_deleted_version_across_eleven_packages(self):
        ids = [f"Package.{index}" for index in range(11)]
        inventory = {package_id: list(self.versions) for package_id in ids}
        plan = prune.plan_prune(inventory, ids, "1.0.0")
        self.assertEqual(len(plan["deletes"]), 11)
        self.assertEqual({item["version"] for item in plan["deletes"]}, {"1.1.0"})

    def test_fails_closed_when_more_than_ten_distinct_versions_would_be_deleted(self):
        ids = ["Package"]
        inventory = {"Package": [f"1.{index}.0" for index in range(16)]}
        with self.assertRaisesRegex(prune.PlanError, "more than 10"):
            prune.plan_prune(inventory, ids, "1.0.0")

    def test_allows_exactly_ten_distinct_versions_to_be_deleted(self):
        versions = [f"1.{index}.0" for index in range(15)]
        plan = prune.plan_prune({"A": versions}, ["A"], "1.0.0")
        self.assertEqual(len(plan["deletes"]), 10)

    def test_protects_pin_and_coordinates_newest_case_insensitively(self):
        inventory = {
            "A": ["1.0.0-DEV", "2.0.0-RC"],
            "B": ["1.0.0-dev", "2.0.0-rc"],
        }
        plan = prune.plan_prune(inventory, ["A", "B"], "1.0.0-DeV", max_versions=2)
        self.assertEqual(plan["deletes"], [])
        self.assertEqual(len(plan["keep"]), 2)

    def test_older_pin_case_variants_remain_protected(self):
        versions = ["1.0.0-DEV", "1.0.0-dev"] + self.versions[1:]
        plan = prune.plan_prune({"A": versions}, ["A"], "1.0.0-DeV")
        self.assertFalse(any(item["version"].casefold() == "1.0.0-dev" for item in plan["deletes"]))
        self.assertEqual(len(plan["keep"]), 5)

    def test_pin_is_required_even_for_apply(self):
        result = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "prune-package-versions.py"),
             "--inventory", "unused.json", "--apply"],
            capture_output=True, text=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--pin", result.stderr)

    def test_warns_on_stderr_only_when_pin_is_outside_newest_four(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "inventory.json"
            path.write_text(json.dumps({"packages": self.inventory}), encoding="utf-8")
            for pin, warned in [("1.0.0", True), ("1.2.0", False)]:
                stderr, stdout = io.StringIO(), io.StringIO()
                with patch.object(sys, "argv", ["prune", "--inventory", str(path), "--pin", pin]), \
                        redirect_stderr(stderr), redirect_stdout(stdout):
                    self.assertEqual(prune.main(), 0)
                self.assertEqual("warning:" in stderr.getvalue(), warned)

    def test_rejects_missing_package_and_invalid_versions(self):
        with self.assertRaisesRegex(prune.PlanError, "missing an expected"):
            prune.plan_prune({}, self.ids, "1.0.0")
        self.inventory[self.ids[0]][0] = "not-a-version"
        with self.assertRaisesRegex(prune.PlanError, "invalid SemVer"):
            prune.plan_prune(self.inventory, self.ids, "1.0.0")

    def test_inventory_reader_requires_expected_mapping(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "inventory.json"
            path.write_text(json.dumps({"packages": self.inventory}), encoding="utf-8")
            packages, ids = prune.read_inventory(path)
            self.assertEqual(packages, self.inventory)
            self.assertEqual(ids, list(self.inventory))


class MigrationTests(unittest.TestCase):
    def test_validates_export_hashes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            package = root / "Anonymize.Engine" / "1.0.0" / "anonymize.engine.1.0.0.nupkg"
            package.parent.mkdir(parents=True)
            package.write_bytes(b"fixture package")
            digest = hashlib.sha512(package.read_bytes()).hexdigest().upper()
            (root / "manifest.json").write_text(
                json.dumps({"packages": [{"path": package.relative_to(root).as_posix(), "sha512": digest}]}),
                encoding="utf-8",
            )
            self.assertEqual(migrate.validate_export(root), [package.resolve()])

    def test_rejects_hash_mismatch_and_path_traversal(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            package = root / "package.nupkg"
            package.write_bytes(b"fixture")
            manifest = root / "manifest.json"
            manifest.write_text(
                json.dumps({"packages": [{"path": "package.nupkg", "sha512": "0"}]}),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "SHA-512 mismatch"):
                migrate.validate_export(root)
            manifest.write_text(
                json.dumps({"packages": [{"path": "../package.nupkg", "sha512": "0"}]}),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "unsafe package path"):
                migrate.validate_export(root)

    def test_rejects_empty_manifest(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "manifest.json").write_text(json.dumps({"packages": []}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "non-empty"):
                migrate.validate_export(root)

    def test_rejects_manifest_package_symlink(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            target = root / "target.bin"
            target.write_bytes(b"fixture")
            try:
                (root / "link.nupkg").symlink_to(target)
            except OSError as error:
                if sys.platform != "win32":
                    raise
                self.skipTest(f"cannot create symlink on Windows: {error}")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "link.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "not a regular file"):
                migrate.validate_export(root)

    def test_rejects_extra_unlisted_package(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "listed.nupkg").write_bytes(b"fixture")
            (root / "extra.nupkg").write_bytes(b"unverified")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "unlisted package"):
                migrate.validate_export(root)

    def test_apply_refuses_unlisted_package_before_invoking_sleet(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "listed.nupkg").write_bytes(b"fixture")
            (root / "extra.nupkg").write_bytes(b"unverified")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            with patch.object(sys, "argv", ["migrate", "--export-dir", str(root), "--apply"]), \
                    patch.object(migrate.subprocess, "run") as run, redirect_stderr(io.StringIO()):
                self.assertEqual(migrate.main(), 2)
            run.assert_not_called()

    def test_apply_pushes_only_verified_staged_packages(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "listed.nupkg").write_bytes(b"fixture")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")

            def run(command, **_kwargs):
                if command[2] == "push":
                    self.assertNotEqual(Path(command[3]), root)
                    self.assertEqual(len(migrate.validate_export(Path(command[3]))), 1)
                return subprocess.CompletedProcess(command, 0)

            with patch.object(sys, "argv", ["migrate", "--export-dir", str(root), "--apply"]), \
                    patch.object(migrate.subprocess, "run", side_effect=run) as sleet, \
                    redirect_stdout(io.StringIO()):
                self.assertEqual(migrate.main(), 0)
            self.assertEqual(sleet.call_count, 2)

    def test_staging_disk_space_is_checked_before_copy_or_push(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "listed.nupkg").write_bytes(b"fixture")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            stderr = io.StringIO()
            with patch.object(sys, "argv", ["migrate", "--export-dir", str(root), "--apply"]), \
                    patch.object(migrate.shutil, "disk_usage", return_value=SimpleNamespace(free=0)), \
                    patch.object(migrate.shutil, "copyfile") as copy, \
                    patch.object(migrate.subprocess, "run") as sleet, \
                    redirect_stderr(stderr), redirect_stdout(io.StringIO()):
                self.assertEqual(migrate.main(), 2)
            self.assertIn("choose another --staging-dir", stderr.getvalue())
            copy.assert_not_called()
            sleet.assert_not_called()

    def test_apply_uses_selected_staging_directory(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            export = root / "export"
            export.mkdir()
            staging = root / "staging"
            staging.mkdir()
            (export / "listed.nupkg").write_bytes(b"fixture")
            (export / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")

            def run(command, **_kwargs):
                if command[2] == "push":
                    self.assertEqual(Path(command[3]).parent, staging)
                    self.assertEqual(len(migrate.validate_export(Path(command[3]))), 1)
                return subprocess.CompletedProcess(command, 0)

            with patch.object(sys, "argv", [
                "migrate", "--export-dir", str(export), "--staging-dir", str(staging), "--apply"
            ]), patch.object(migrate.subprocess, "run", side_effect=run), \
                    redirect_stdout(io.StringIO()):
                self.assertEqual(migrate.main(), 0)


if __name__ == "__main__":
    unittest.main()
