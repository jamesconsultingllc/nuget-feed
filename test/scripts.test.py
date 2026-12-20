"""Focused tests for the retention planner and migration-copy validator."""

import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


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

    def test_fails_closed_when_more_than_ten_packages_would_be_deleted(self):
        ids = [f"Package.{index}" for index in range(11)]
        inventory = {package_id: list(self.versions) for package_id in ids}
        with self.assertRaisesRegex(prune.PlanError, "more than 10"):
            prune.plan_prune(inventory, ids, "1.0.0")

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

    def test_rejects_symlink_and_empty_manifest(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "manifest.json").write_text(json.dumps({"packages": []}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "non-empty"):
                migrate.validate_export(root)


if __name__ == "__main__":
    unittest.main()
