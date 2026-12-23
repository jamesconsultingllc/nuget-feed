"""Focused tests for the retention planner and migration-copy validator."""

import base64
import hashlib
import http.client
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
import xml.etree.ElementTree as ElementTree
import zipfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


prune = load_module("prune_package_versions", "prune-package-versions.py")
migrate = load_module("migrate_feed", "migrate-feed.py")
sample = load_module("make_sample_feed", "make-sample-feed.py")
from nuget_version import parse_version
from json_input import DuplicateJsonKeyError, loads as strict_json_loads


class StrictJsonTests(unittest.TestCase):
    def test_rejects_exact_case_variant_and_nested_duplicate_keys(self):
        samples = [
            '{"packages":{"A":["1.0.0"],"A":["2.0.0"]}}',
            '{"packages":{"Engine":["1.0.0"],"engine":["2.0.0"]}}',
            '{"packages":{"A":["1.0.0"]},"metadata":{"version":1,"version":2}}',
        ]
        for sample in samples:
            with self.subTest(sample=sample), self.assertRaisesRegex(
                DuplicateJsonKeyError, "duplicate JSON object key"
            ):
                strict_json_loads(sample)


class NuGetVersionTests(unittest.TestCase):
    def test_shared_version_table_for_prune_and_migration(self):
        cases = [
            ("1", "1.0.0"),
            ("1.2", "1.2.0"),
            ("01.002.003.000", "1.2.3"),
            (" 01 . 002 . 003. 004 -ALPHA.1+Build.00 ", "1.2.3.4-alpha.1"),
            ("2147483647.0.0", "2147483647.0.0"),
            ("1.2.3-9999999999", "1.2.3-9999999999"),
            ("1.2.3-0A", "1.2.3-0a"),
            ("1.2.3-01", None),
            ("1.2.3-alpha.01", None),
            ("2147483648.0.0", None),
            ("1.2147483648", None),
            ("1.2.3.2147483648", None),
            ("1.2.3.4.5", None),
            ("1.2+", None),
            ("1..2", None),
        ]
        for value, normalized in cases:
            with self.subTest(value=value):
                if normalized is None:
                    with self.assertRaises(ValueError):
                        parse_version(value)
                    with self.assertRaises(prune.PlanError):
                        prune.version_key(value)
                    with self.assertRaises(ValueError):
                        migrate.version_identity(value)
                else:
                    parsed = parse_version(value)
                    self.assertEqual(parsed.normalized, normalized)
                    self.assertEqual(prune.version_key(value), parsed.key)
                    self.assertEqual(migrate.version_identity(value), normalized)
                    self.assertEqual(parsed.key, parse_version(normalized).key)

    def test_nuget_prerelease_comparison_and_ambiguous_labels(self):
        ordered = ["1.0--1", "1.0-2", "1.0-2147483647", "1.0-10000000000",
                   "1.0-9999999999", "1.0-alpha", "1.0"]
        self.assertEqual(sorted(reversed(ordered), key=prune.version_key), ordered)
        with self.assertRaisesRegex(prune.PlanError, "duplicate NuGet version identity"):
            prune.plan_prune({"A": ["1.0--01", "1.0--1", "1.0"]}, ["A"], "1.0")
        with self.assertRaisesRegex(prune.PlanError, "ambiguous NuGet version ordering for pin"):
            prune.plan_prune({"A": ["1.0--01", "1.0"]}, ["A"], "1.0--1")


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

    def test_partial_pin_refuses_apply_before_deleting(self):
        self.inventory[self.ids[1]].remove("1.0.0")
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "inventory.json"
            expected = Path(temporary) / "expected.json"
            path.write_text(json.dumps({"packages": self.inventory}), encoding="utf-8")
            expected.write_text(json.dumps(self.ids), encoding="utf-8")
            stderr = io.StringIO()
            with patch.object(sys, "argv", ["prune", "--inventory", str(path),
                                           "--pin", "1.0.0", "--expected-ids", str(expected), "--apply"]), \
                    patch.object(prune.subprocess, "run") as run, redirect_stderr(stderr):
                self.assertEqual(prune.main(), 2)
            self.assertIn("pinned version is missing", stderr.getvalue())
            run.assert_not_called()

    def test_normalizes_pin_and_inventory_identity_before_deletion(self):
        newest = [f"2.0.0-rc.{i}" for i in range(1, 7)]
        inventory = {
            "A": ["1.0.0", "1.1.0", *newest],
            "B": ["1.0.0+build.7", "1.1.0.0", *newest],
            "C": ["1.0.0.0", "1.1.0+build.8", *newest],
        }
        plan = prune.plan_prune(inventory, ["A", "B", "C"], "1.0.0+other")
        self.assertEqual(len(plan["keep"]), 5)
        self.assertEqual(plan["newest_stable"], "1.1.0")
        self.assertTrue(all(prune.version_key(item["version"]) != prune.version_key("1.0.0")
                            for item in plan["deletes"]))
        self.assertTrue(all(prune.version_key(item["version"]) != prune.version_key("1.1.0")
                            for item in plan["deletes"]))
        self.assertFalse(any(prune.version_key(item["version"]) == prune.version_key("1.0.0")
                             for item in plan["deletes"]))

    def test_uneven_histories_keep_complete_releases_and_handle_partial_versions(self):
        complete = ["1.0.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0", "1.6.0"]
        inventory = {
            "Engine": ["0.9.0", *complete, "1.5.5", "1.7.0"],
            "Runtime": ["0.9.0", *complete, "1.7.0"],
            "Engine.Client": complete,
            "Formats.Email": complete,
        }
        plan = prune.plan_prune(inventory, list(inventory), "1.2.0+build")
        self.assertEqual(plan["keep"], ["1.6.0", "1.5.0", "1.4.0", "1.2.0"])
        self.assertEqual(plan["partial_kept"], ["1.7.0"])
        self.assertEqual({item["version"] for item in plan["deletes"]},
                         {"0.9.0", "1.0.0", "1.3.0", "1.5.5"})
        self.assertFalse(any(prune.version_key(item["version"]) == prune.version_key("1.2.0")
                             for item in plan["deletes"]))
        for package_id, versions in inventory.items():
            remaining = set(versions) - {item["version"] for item in plan["deletes"]
                                         if item["id"] == package_id}
            self.assertLessEqual(len(remaining), 5)

    def test_old_pin_plus_one_middle_partial_does_not_break_retention_cap(self):
        complete = ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0"]
        inventory = {
            "Engine": [*complete, "1.2.5"],
            "Engine.Client": complete,
        }
        plan = prune.plan_prune(inventory, list(inventory), "1.0.0")
        for package_id, versions in inventory.items():
            deleted = {item["version"] for item in plan["deletes"] if item["id"] == package_id}
            self.assertLessEqual(len(set(versions) - deleted), 5)
        self.assertIn({"id": "Engine", "version": "1.2.5"}, plan["deletes"])
        self.assertFalse(any(item["version"] == "1.0.0" for item in plan["deletes"]))

    def test_two_middle_partial_publishes_are_deleted_to_preserve_cap(self):
        complete = ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0"]
        inventory = {
            "Engine": [*complete, "1.1.5", "1.2.5"],
            "Engine.Client": complete,
        }
        plan = prune.plan_prune(inventory, list(inventory), "1.0.0")
        partial_deletes = {item["version"] for item in plan["deletes"] if item["id"] == "Engine"}
        self.assertTrue({"1.1.5", "1.2.5"}.issubset(partial_deletes))
        for package_id, versions in inventory.items():
            deleted = {item["version"] for item in plan["deletes"] if item["id"] == package_id}
            self.assertLessEqual(len(set(versions) - deleted), 5)

    def test_matches_package_ids_case_insensitively_and_rejects_case_aliases(self):
        plan = prune.plan_prune(
            {"Engine": self.versions},
            ["engine"],
            "1.0.0",
        )
        self.assertEqual({item["id"] for item in plan["deletes"]}, {"Engine"})
        with self.assertRaisesRegex(prune.PlanError, "case-equivalent package IDs"):
            prune.plan_prune({"Engine": self.versions, "engine": self.versions},
                             ["Engine", "engine"], "1.0.0")
        with self.assertRaisesRegex(prune.PlanError, "case-equivalent package IDs"):
            prune.plan_prune({"Engine": self.versions}, ["Engine", "engine"], "1.0.0")

    def test_rejects_out_of_range_release_before_apply(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "inventory.json"
            expected = Path(temporary) / "expected.json"
            path.write_text(json.dumps({"packages": {
                "A": [*self.versions, "2147483648.0.0"]
            }}), encoding="utf-8")
            expected.write_text('["A"]', encoding="utf-8")
            stderr = io.StringIO()
            with patch.object(sys, "argv", ["prune", "--inventory", str(path),
                                           "--pin", "1.0.0", "--expected-ids", str(expected), "--apply"]), \
                    patch.object(prune.subprocess, "run") as run, redirect_stderr(stderr):
                self.assertEqual(prune.main(), 2)
            self.assertIn("32-bit limit", stderr.getvalue())
            run.assert_not_called()

    def test_apply_passes_optional_sleet_source_to_every_delete(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "inventory.json"
            expected = Path(temporary) / "expected.json"
            path.write_text(json.dumps({"packages": self.inventory}), encoding="utf-8")
            expected.write_text(json.dumps(self.ids), encoding="utf-8")
            for source in (None, "production"):
                argv = ["prune", "--inventory", str(path), "--pin", "1.0.0",
                        "--expected-ids", str(expected), "--apply"]
                if source is not None:
                    argv += ["--source", source]
                with patch.object(sys, "argv", argv), \
                        patch.object(prune.subprocess, "run",
                                     return_value=subprocess.CompletedProcess([], 0)) as run, \
                        redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    self.assertEqual(prune.main(), 0)
                self.assertGreater(run.call_count, 0)
                for call in run.call_args_list:
                    command = call.args[0]
                    if source is None:
                        self.assertNotIn("--source", command)
                    else:
                        self.assertEqual(command[command.index("--source") + 1], source)

    def test_apply_requires_independent_expected_ids_even_if_inventory_declares_them(self):
        with tempfile.TemporaryDirectory() as temporary:
            inventory = Path(temporary) / "inventory.json"
            inventory.write_text(json.dumps({"packages": self.inventory, "package_ids": self.ids}),
                                 encoding="utf-8")
            for args in ([], ["--expected-ids", str(inventory)]):
                stderr = io.StringIO()
                with patch.object(sys, "argv", ["prune", "--inventory", str(inventory),
                                               "--pin", "1.0.0", "--apply", *args]), \
                        patch.object(prune.subprocess, "run") as run, \
                        redirect_stdout(io.StringIO()), redirect_stderr(stderr):
                    self.assertEqual(prune.main(), 2)
                self.assertIn("independent", stderr.getvalue())
                run.assert_not_called()

    def test_expected_ids_must_match_inventory_and_are_case_insensitive(self):
        with tempfile.TemporaryDirectory() as temporary:
            inventory = Path(temporary) / "inventory.json"
            expected = Path(temporary) / "expected.json"
            inventory.write_text(json.dumps({"packages": self.inventory}), encoding="utf-8")
            cases = [
                (self.ids + ["Missing"], "missing an expected", False),
                (self.ids[:1], "unexpected package ID", False),
                ([self.ids[0], self.ids[0].lower()], "case-equivalent", False),
                ([], "non-empty", False),
                ([self.ids[0], ""], "non-empty", False),
                ("not an array", "non-empty", False),
                ([item.lower() for item in self.ids], "", True),
            ]
            for ids, message, succeeds in cases:
                with self.subTest(ids=ids):
                    expected.write_text(json.dumps(ids), encoding="utf-8")
                    stderr, stdout = io.StringIO(), io.StringIO()
                    with patch.object(sys, "argv", ["prune", "--inventory", str(inventory),
                                                   "--pin", "1.0.0", "--apply",
                                                   "--expected-ids", str(expected)]), \
                            patch.object(prune.subprocess, "run",
                                         return_value=subprocess.CompletedProcess([], 0)) as run, \
                            redirect_stdout(stdout), redirect_stderr(stderr):
                        self.assertEqual(prune.main(), 0 if succeeds else 2)
                    if succeeds:
                        self.assertGreater(run.call_count, 0)
                        self.assertEqual({call.args[0][call.args[0].index("--id") + 1]
                                          for call in run.call_args_list}, set(self.ids))
                    else:
                        self.assertIn(message, stderr.getvalue())
                        run.assert_not_called()

    def test_dry_run_warns_when_no_independent_list_is_supplied(self):
        with tempfile.TemporaryDirectory() as temporary:
            inventory = Path(temporary) / "inventory.json"
            inventory.write_text(json.dumps({"packages": self.inventory, "package_ids": self.ids}),
                                 encoding="utf-8")
            stderr = io.StringIO()
            with patch.object(sys, "argv", ["prune", "--inventory", str(inventory),
                                           "--pin", "1.3.0"]), \
                    redirect_stdout(io.StringIO()), redirect_stderr(stderr):
                self.assertEqual(prune.main(), 0)
            self.assertIn("inventory-derived", stderr.getvalue())

    def test_apply_refuses_unreadable_or_malformed_expected_list(self):
        with tempfile.TemporaryDirectory() as temporary:
            inventory = Path(temporary) / "inventory.json"
            expected = Path(temporary) / "expected.json"
            inventory.write_text(json.dumps({"packages": self.inventory}), encoding="utf-8")
            for content in (None, "{"):
                with self.subTest(content=content):
                    if content is not None:
                        expected.write_text(content, encoding="utf-8")
                    stderr = io.StringIO()
                    with patch.object(sys, "argv", ["prune", "--inventory", str(inventory),
                                                   "--pin", "1.0.0", "--apply",
                                                   "--expected-ids", str(expected)]), \
                            patch.object(prune.subprocess, "run") as run, redirect_stderr(stderr):
                        self.assertEqual(prune.main(), 2)
                    self.assertIn("cannot read expected package IDs", stderr.getvalue())
                    run.assert_not_called()

    def test_duplicate_inventory_keys_refuse_before_planning(self):
        samples = [
            '{"packages":{"Engine":["1.0.0"],"Engine":["1.1.0"]}}',
            '{"packages":{"Engine":["1.0.0"],"engine":["1.1.0"]}}',
            '{"packages":{"Engine":["1.0.0"]},"metadata":{"x":1,"x":2}}',
        ]
        with tempfile.TemporaryDirectory() as temporary:
            inventory = Path(temporary) / "inventory.json"
            for sample in samples:
                with self.subTest(sample=sample):
                    inventory.write_text(sample, encoding="utf-8")
                    stderr = io.StringIO()
                    with patch.object(sys, "argv", ["prune", "--inventory", str(inventory),
                                                   "--pin", "1.0.0"]), \
                            patch.object(prune, "plan_prune") as planner, \
                            redirect_stdout(io.StringIO()), redirect_stderr(stderr):
                        self.assertEqual(prune.main(), 2)
                    self.assertIn("duplicate JSON object key", stderr.getvalue())
                    planner.assert_not_called()

    def test_duplicate_expected_id_file_keys_refuse_before_planning(self):
        with tempfile.TemporaryDirectory() as temporary:
            inventory = Path(temporary) / "inventory.json"
            expected = Path(temporary) / "expected.json"
            inventory.write_text(json.dumps({"packages": self.inventory}), encoding="utf-8")
            expected.write_text('[{"id":"A","id":"B"}]', encoding="utf-8")
            stderr = io.StringIO()
            with patch.object(sys, "argv", ["prune", "--inventory", str(inventory), "--pin",
                                           "1.0.0", "--expected-ids", str(expected)]), \
                    patch.object(prune, "plan_prune") as planner, \
                    redirect_stdout(io.StringIO()), redirect_stderr(stderr):
                self.assertEqual(prune.main(), 2)
            self.assertIn("duplicate JSON object key", stderr.getvalue())
            planner.assert_not_called()

    def test_duplicate_version_identities_are_not_silently_collapsed(self):
        with self.assertRaisesRegex(prune.PlanError, "duplicate NuGet version identity"):
            prune.plan_prune({"A": ["1.0.0", "1.0.0+build"]}, ["A"], "1.0.0")

    def test_equivalent_deletes_are_counted_once_and_keep_original_spelling(self):
        prereleases = [f"2.0.0-rc.{i}" for i in range(1, 6)]
        inventory = {
            "A": ["1.0.0+build", "1.1.0+build", *prereleases],
            "B": ["1.0.0.0", "1.1.0.0", *prereleases],
        }
        plan = prune.plan_prune(inventory, ["A", "B"], "2.0.0-rc.5", max_deletes=2)
        self.assertEqual(plan["newest_stable"], "1.1.0+build")
        self.assertEqual([(item["id"], item["version"]) for item in plan["deletes"]],
                         [("A", "1.0.0+build"), ("A", "2.0.0-rc.1"),
                          ("B", "1.0.0.0"), ("B", "2.0.0-rc.1")])

    def test_reports_partial_newer_version_without_deleting_it(self):
        self.inventory[self.ids[1]].remove("1.5.0")
        plan = prune.plan_prune(self.inventory, self.ids, "1.0.0")
        self.assertEqual(plan["newest"], "1.4.0")
        self.assertEqual(plan["partial_kept"], ["1.5.0"])
        self.assertFalse(any(item["version"] == "1.5.0" for item in plan["deletes"]))

    def test_partial_stable_does_not_displace_newest_complete_stable(self):
        complete = ["1.0.0", "1.1.0", *[f"2.0.0-rc.{i}" for i in range(1, 7)]]
        inventory = {"Engine": [*complete, "1.2.0"], "Engine.Client": complete}
        plan = prune.plan_prune(inventory, list(inventory), "2.0.0-rc.5")
        self.assertEqual(plan["newest_stable"], "1.1.0")
        self.assertIn("1.1.0", plan["keep"])
        self.assertNotIn("1.2.0", plan["keep"])
        self.assertNotIn("1.2.0", plan["partial_kept"])
        self.assertIn({"id": "Engine", "version": "1.2.0"}, plan["deletes"])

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
        versions = ["1.0.0-DEV"] + self.versions[1:]
        second = ["1.0.0-dev"] + self.versions[1:]
        plan = prune.plan_prune({"A": versions, "B": second}, ["A", "B"], "1.0.0-DeV")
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
                self.assertEqual("Desktop pin is outside" in stderr.getvalue(), warned)
                if warned:
                    self.assertIn("newest stable release", stderr.getvalue())

    def test_rejects_missing_package_and_invalid_versions(self):
        with self.assertRaisesRegex(prune.PlanError, "missing an expected"):
            prune.plan_prune({}, self.ids, "1.0.0")
        self.inventory[self.ids[0]][0] = "not-a-version"
        with self.assertRaisesRegex(prune.PlanError, "invalid NuGet version"):
            prune.plan_prune(self.inventory, self.ids, "1.0.0")

    def test_inventory_reader_requires_expected_mapping(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "inventory.json"
            path.write_text(json.dumps({"packages": self.inventory}), encoding="utf-8")
            packages, ids = prune.read_inventory(path)
            self.assertEqual(packages, self.inventory)
            self.assertEqual(ids, list(self.inventory))


class MigrationTests(unittest.TestCase):
    def select_all_then_none(self):
        first = True

        def select(files, *_args):
            nonlocal first
            result = files if first else []
            first = False
            return result
        return select

    def make_symlink(self, link, target, is_directory=False):
        try:
            link.symlink_to(target, target_is_directory=is_directory)
        except OSError as error:
            if sys.platform != "win32":
                raise
            self.skipTest(f"cannot create symlink on Windows: {error}")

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

    def test_validates_relative_export_path_with_symlinked_ancestor(self):
        with tempfile.TemporaryDirectory() as temporary:
            parent = Path(temporary)
            root = parent / "real" / "export"
            root.mkdir(parents=True)
            package = root / "listed.nupkg"
            package.write_bytes(b"fixture")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            self.make_symlink(parent / "alias", parent / "real", is_directory=True)
            relative_root = Path(os.path.relpath(parent / "alias" / "export"))
            self.assertFalse(relative_root.is_absolute())
            self.assertEqual(migrate.validate_export(relative_root), [package.resolve()])

    def test_duplicate_manifest_keys_refuse_before_staging_or_push(self):
        samples = [
            '{"packages":[],"packages":[]}',
            '{"packages":[{"path":"one.nupkg","path":"two.nupkg","sha512":"00"}]}',
            '{"packages":[],"metadata":{"x":1,"x":2}}',
        ]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for sample in samples:
                with self.subTest(sample=sample):
                    (root / "manifest.json").write_text(sample, encoding="utf-8")
                    stderr = io.StringIO()
                    with patch.object(sys, "argv", ["migrate", "--export-dir", str(root),
                                                   "--apply"]), \
                            patch.object(migrate.subprocess, "run") as run, \
                            redirect_stdout(io.StringIO()), redirect_stderr(stderr):
                        self.assertEqual(migrate.main(), 2)
                    self.assertIn("duplicate JSON object key", stderr.getvalue())
                    run.assert_not_called()

    def test_manifest_rejects_case_equivalent_package_paths(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            package = root / "listed.nupkg"
            package.write_bytes(b"fixture")
            digest = hashlib.sha512(b"fixture").hexdigest()
            (root / "manifest.json").write_text(json.dumps({"packages": [
                {"path": "listed.nupkg", "sha512": digest},
                {"path": "LISTED.nupkg", "sha512": digest},
            ]}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "duplicate package path"):
                migrate.validate_export(root)

    def test_refuses_case_ambiguous_files_even_if_only_one_is_listed(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "listed.nupkg").write_bytes(b"fixture")
            try:
                with (root / "LISTED.nupkg").open("xb") as other:
                    other.write(b"different fixture")
                walk = migrate.os.walk
            except FileExistsError:
                def walk(path, **_kwargs):
                    return iter([(str(path), [], ["manifest.json", "listed.nupkg", "LISTED.nupkg"])])
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            stderr = io.StringIO()
            with patch.object(sys, "argv", ["migrate", "--export-dir", str(root), "--apply"]), \
                    patch.object(migrate.os, "walk", side_effect=walk), \
                    patch.object(migrate.subprocess, "run") as run, \
                    redirect_stdout(io.StringIO()), redirect_stderr(stderr):
                self.assertEqual(migrate.main(), 2)
            self.assertIn("case-ambiguous package paths", stderr.getvalue())
            self.assertIn("listed.nupkg", stderr.getvalue())
            self.assertIn("LISTED.nupkg", stderr.getvalue())
            self.assertNotIn("different fixture", stderr.getvalue())
            run.assert_not_called()

    def test_manifest_path_must_match_scanned_case_exactly(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "listed.nupkg").write_bytes(b"fixture")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            with patch.object(migrate.os, "walk", side_effect=lambda path, **_kwargs: iter([
                (str(path), [], ["manifest.json", "LISTED.nupkg"])
            ])):
                with self.assertRaisesRegex(ValueError, "unlisted package.*LISTED.nupkg"):
                    migrate.validate_export(root)

    def test_duplicate_sleet_config_keys_refuse_before_network_access(self):
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / "sleet.json"
            config.write_text(
                '{"sources":[{"name":"feed","baseURI":"https://feed.example/",'
                '"baseURI":"https://other.example/"}]}',
                encoding="utf-8",
            )
            with patch.dict(migrate.os.environ, {
                "NUGET_FEED_USERNAME": "test", "NUGET_FEED_PASSWORD": "fixture"
            }), patch.object(migrate.urllib.request, "build_opener") as opener:
                with self.assertRaisesRegex(ValueError, "duplicate key in Sleet config"):
                    migrate.select_missing_packages([], config, "feed")
            opener.assert_not_called()

    def test_duplicate_destination_index_keys_refuse_before_push(self):
        class Response(io.BytesIO):
            status = 200

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            package = root / "example.nupkg"
            with zipfile.ZipFile(package, "w") as archive:
                archive.writestr(
                    "example.nuspec",
                    "<package><metadata><id>Example</id><version>1.0.0</version>"
                    "</metadata></package>",
                )
            config = root / "sleet.json"
            config.write_text(json.dumps({"sources": [
                {"name": "feed", "baseURI": "https://feed.example/"}
            ]}), encoding="utf-8")

            def open_request(request, timeout):
                if request.full_url.endswith("/index.json") and "/flatcontainer/" not in request.full_url:
                    return Response(b"{}")
                return Response(b'{"versions":["1.0.0"],"versions":["2.0.0"]}')

            with patch.dict(migrate.os.environ, {
                "NUGET_FEED_USERNAME": "test", "NUGET_FEED_PASSWORD": "fixture"
            }), patch.object(migrate.urllib.request, "build_opener",
                            return_value=SimpleNamespace(open=open_request)):
                with self.assertRaisesRegex(ValueError, "duplicate key in destination package index"):
                    migrate.select_missing_packages([package], config, "feed")

    def test_package_identity_rejects_duplicate_nuspec_elements(self):
        samples = [
            "<metadata><id>A</id><id>B</id><version>1.0</version></metadata>",
            "<metadata><id>A</id><version>1.0</version><version>2.0</version></metadata>",
            "<metadata><id>A</id><version>1.0</version></metadata>"
            "<metadata><id>B</id><version>2.0</version></metadata>",
        ]
        with tempfile.TemporaryDirectory() as temporary:
            package = Path(temporary) / "example.nupkg"
            for sample in samples:
                with self.subTest(sample=sample):
                    with zipfile.ZipFile(package, "w") as archive:
                        archive.writestr("example.nuspec", f"<package>{sample}</package>")
                    with self.assertRaisesRegex(ValueError, "exactly one"):
                        migrate.package_identity(package)

    def test_destination_http_protocol_failure_is_reported(self):
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / "sleet.json"
            config.write_text(json.dumps({"sources": [
                {"name": "feed", "baseURI": "https://feed.example/"}
            ]}), encoding="utf-8")
            def open_request(*_args, **_kwargs):
                raise http.client.BadStatusLine("fixture")

            opener = SimpleNamespace(open=open_request)
            with patch.dict(migrate.os.environ, {
                "NUGET_FEED_USERNAME": "test", "NUGET_FEED_PASSWORD": "fixture"
            }), patch.object(migrate.urllib.request, "build_opener", return_value=opener):
                with self.assertRaisesRegex(ValueError, "destination read failed"):
                    migrate.select_missing_packages([], config, "feed")

    def test_hashes_packages_incrementally_in_both_validation_passes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            content = b"fixture package" * 100000
            package = root / "listed.nupkg"
            package.write_bytes(content)
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": package.name, "sha512": hashlib.sha512(content).hexdigest()
            }]}), encoding="utf-8")
            original_read_bytes = Path.read_bytes

            def read_manifest_only(path):
                if path.suffix == ".nupkg":
                    self.fail("package must not be read into memory")
                return original_read_bytes(path)

            with patch.object(sys, "argv", ["migrate", "--export-dir", str(root), "--apply"]), \
                    patch.object(Path, "read_bytes", read_manifest_only), \
                    patch.object(migrate, "select_missing_packages", side_effect=self.select_all_then_none()), \
                    patch.object(migrate.hashlib, "file_digest", wraps=hashlib.file_digest) as digest, \
                    patch.object(migrate.subprocess, "run",
                                 return_value=subprocess.CompletedProcess([], 0)) as run, \
                    redirect_stdout(io.StringIO()):
                self.assertEqual(migrate.main(), 0)
            self.assertEqual(digest.call_count, 2)
            self.assertEqual(run.call_count, 2)

    def test_hash_read_failure_refuses_migration(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "listed.nupkg").write_bytes(b"fixture")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            stderr = io.StringIO()
            with patch.object(sys, "argv", ["migrate", "--export-dir", str(root), "--apply"]), \
                    patch.object(migrate.hashlib, "file_digest", side_effect=OSError("read failed")), \
                    patch.object(migrate.subprocess, "run") as run, redirect_stderr(stderr):
                self.assertEqual(migrate.main(), 2)
            self.assertIn("cannot hash package listed.nupkg", stderr.getvalue())
            run.assert_not_called()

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
            self.make_symlink(root / "link.nupkg", target)
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "link.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "not a regular file"):
                migrate.validate_export(root)

    def test_rejects_symlinked_export_and_manifest(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            export = root / "export"
            export.mkdir()
            manifest = export / "manifest.json"
            manifest.write_text('{"packages":[]}', encoding="utf-8")
            self.make_symlink(root / "link", export, is_directory=True)
            with self.assertRaisesRegex(ValueError, "non-symlink directory"):
                migrate.validate_export(root / "link")
            manifest.rename(export / "target.json")
            self.make_symlink(manifest, export / "target.json")
            with self.assertRaisesRegex(ValueError, "non-symlink regular file"):
                migrate.validate_export(export)
            manifest.unlink()
            manifest.mkdir()
            with self.assertRaisesRegex(ValueError, "non-symlink regular file"):
                migrate.validate_export(export)

    def test_rejects_legacy_symbol_packages(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "example.symbols.nupkg").write_bytes(b"fixture")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "example.symbols.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "legacy symbol package"):
                migrate.validate_export(root)

    def test_staged_copy_uses_original_manifest_when_export_changes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            package = root / "listed.nupkg"
            manifest = root / "manifest.json"
            package.write_bytes(b"original")
            manifest.write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"original").hexdigest()
            }]}), encoding="utf-8")
            copyfile = migrate.shutil.copyfile

            def change_then_copy(source, destination):
                package.write_bytes(b"changed")
                manifest.write_text(json.dumps({"packages": [{
                    "path": "listed.nupkg", "sha512": hashlib.sha512(b"changed").hexdigest()
                }]}), encoding="utf-8")
                return copyfile(source, destination)

            stderr = io.StringIO()
            with patch.object(sys, "argv", ["migrate", "--export-dir", str(root), "--apply"]), \
                    patch.object(migrate.shutil, "copyfile", side_effect=change_then_copy), \
                    patch.object(migrate.subprocess, "run") as run, \
                    redirect_stderr(stderr), redirect_stdout(io.StringIO()):
                self.assertEqual(migrate.main(), 2)
            self.assertIn("SHA-512 mismatch", stderr.getvalue())
            run.assert_not_called()

    def test_seed_instructions_use_manifest_checked_migration(self):
        setup = (ROOT / "docs" / "setup.md").read_text(encoding="utf-8")
        line = next(line for line in setup.splitlines() if "**O8 " in line)
        self.assertIn("sleet init --config eng/sleet.json --source feed --set galleryenabled:false", line)
        self.assertIn("scripts/migrate-feed.py --export-dir <export-dir>", line)
        self.assertIn("--apply", line)
        self.assertIn("without `--skip-existing`", line)
        self.assertNotIn("sleet push", line)

    def test_owner_credential_check_uses_fresh_packages_and_no_fallback(self):
        setup = (ROOT / "docs" / "setup.md").read_text(encoding="utf-8")
        self.assertIn('packages="$(mktemp -d)"', setup)
        self.assertIn('--packages "$packages" --no-http-cache --force', setup)
        self.assertIn("-p:RestoreFallbackFolders=", setup)
        self.assertIn("only** from `jcfeed`", setup)
        step = next(line for line in setup.splitlines() if "**O11 " in line)
        self.assertIn("fresh-packages-directory credential check", step)

    def test_package_fixture_contains_icon_and_readme(self):
        fixture = ROOT / "test" / "fixtures" / "assets-package"
        assets = json.loads((fixture / "assets.json").read_text(encoding="utf-8"))
        with zipfile.ZipFile(fixture / "example.assets.1.0.0.nupkg") as package:
            self.assertEqual(package.read("icon.png"), base64.b64decode(assets["iconBase64"]))
            self.assertEqual(package.read("readme.md"), assets["readme"].encode())
            self.assertIn(b"<icon>icon.png</icon>", package.read("example.assets.nuspec"))
            self.assertIn(b"<readme>readme.md</readme>", package.read("example.assets.nuspec"))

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
                    self.assertEqual([path.name for path in Path(command[3]).rglob("*.nupkg")],
                                     ["listed.nupkg"])
                    self.assertNotIn("--skip-existing", command)
                return subprocess.CompletedProcess(command, 0)

            with patch.object(sys, "argv", ["migrate", "--export-dir", str(root), "--apply"]), \
                    patch.object(migrate, "select_missing_packages", side_effect=self.select_all_then_none()), \
                    patch.object(migrate.subprocess, "run", side_effect=run) as sleet, \
                    redirect_stdout(io.StringIO()):
                self.assertEqual(migrate.main(), 0)
            self.assertEqual(sleet.call_count, 2)

    def test_resume_compares_existing_bytes_and_pushes_only_missing_packages(self):
        self.check_resume(existing_differs=False)

    def test_resume_refuses_existing_package_with_different_bytes(self):
        self.check_resume(existing_differs=True)

    def test_failed_push_stops_before_validation(self):
        self.check_resume(existing_differs=False, push_fails=True)

    def test_resume_all_existing_packages_runs_only_validation(self):
        self.check_resume(existing_differs=False, all_existing=True)

    def test_resume_matches_noncanonical_nuspec_versions_to_destination(self):
        for version in ("1.2", "01.2.3"):
            with self.subTest(version=version):
                self.check_resume(existing_differs=False, existing_version=version)

    def test_post_push_comparison_refuses_changed_destination(self):
        self.check_resume(existing_differs=False, corrupt_after_push=True)

    def test_destination_read_failure_stops_before_push(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "listed.nupkg").write_bytes(b"fixture")
            (root / "manifest.json").write_text(json.dumps({"packages": [{
                "path": "listed.nupkg", "sha512": hashlib.sha512(b"fixture").hexdigest()
            }]}), encoding="utf-8")
            config = root / "sleet.json"
            config.write_text(json.dumps({"sources": [
                {"name": "feed", "baseURI": "https://feed.example/"}
            ]}), encoding="utf-8")

            def unavailable(request, timeout):
                raise urllib.error.HTTPError(request.full_url, 403, "forbidden", {}, None)

            stderr = io.StringIO()
            with patch.dict(migrate.os.environ, {
                "NUGET_FEED_USERNAME": "test", "NUGET_FEED_PASSWORD": "pass"
            }), patch.object(sys, "argv", [
                "migrate", "--export-dir", str(root), "--config", str(config), "--apply"
            ]), patch.object(migrate.urllib.request, "build_opener",
                            return_value=SimpleNamespace(open=unavailable)), \
                    patch.object(migrate.subprocess, "run") as run, \
                    redirect_stdout(io.StringIO()), redirect_stderr(stderr):
                self.assertEqual(migrate.main(), 2)
            self.assertIn("destination read failed (HTTP 403)", stderr.getvalue())
            self.assertNotIn("pass", stderr.getvalue())
            run.assert_not_called()

    def check_resume(self, existing_differs, push_fails=False, all_existing=False,
                     corrupt_after_push=False, existing_version="1.0.0+build"):
        class Response(io.BytesIO):
            status = 200

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            export = root / "export"
            export.mkdir()
            packages = []
            for package_id in ("existing", "missing"):
                path = export / f"{package_id}.nupkg"
                with zipfile.ZipFile(path, "w") as archive:
                    version = existing_version if package_id == "existing" else "1.0.0+build"
                    archive.writestr(f"{package_id}.nuspec",
                                     f"<package><metadata><id>{package_id}</id>"
                                     f"<version>{version}</version></metadata></package>")
                packages.append(path)
            (export / "manifest.json").write_text(json.dumps({"packages": [
                {"path": path.name, "sha512": hashlib.sha512(path.read_bytes()).hexdigest()}
                for path in packages
            ]}), encoding="utf-8")
            config = root / "sleet.json"
            config.write_text(json.dumps({"sources": [
                {"name": "feed", "baseURI": "https://feed.example/"}
            ]}), encoding="utf-8")
            original = packages[0].read_bytes()
            stored = migrate.version_identity(existing_version) + ".0"
            responses = {
                "/index.json": b"{}",
                "/flatcontainer/existing/index.json": json.dumps({"versions": [stored]}).encode(),
                f"/flatcontainer/existing/{stored}/existing.{stored}.nupkg":
                    b"different" if existing_differs else original,
            }
            if all_existing:
                responses["/flatcontainer/missing/index.json"] = b'{"versions":["1.0.0"]}'
                responses["/flatcontainer/missing/1.0.0/missing.1.0.0.nupkg"] = packages[1].read_bytes()
            calls = []

            def open_request(request, timeout):
                self.assertEqual(timeout, 60)
                self.assertEqual(request.get_header("Authorization"), "Basic dGVzdDpwYXNz")
                path = urllib.parse.urlsplit(request.full_url).path
                if path not in responses:
                    raise urllib.error.HTTPError(request.full_url, 404, "not found", {}, None)
                return Response(responses[path])

            def run(command, **_kwargs):
                calls.append(command[2])
                if command[2] == "push":
                    self.assertNotIn("--force", command)
                    self.assertNotIn("--skip-existing", command)
                    self.assertEqual(
                        [path.name for path in Path(command[3]).rglob("*.nupkg")],
                        ["missing.nupkg"],
                    )
                    if push_fails:
                        return subprocess.CompletedProcess(command, 7)
                    responses["/flatcontainer/missing/index.json"] = b'{"versions":["1.0.0"]}'
                    responses["/flatcontainer/missing/1.0.0/missing.1.0.0.nupkg"] = (
                        b"changed" if corrupt_after_push else packages[1].read_bytes()
                    )
                return subprocess.CompletedProcess(command, 0)

            stderr = io.StringIO()
            with patch.dict(migrate.os.environ, {
                "NUGET_FEED_USERNAME": "test", "NUGET_FEED_PASSWORD": "pass"
            }), patch.object(sys, "argv", [
                "migrate", "--export-dir", str(export), "--config", str(config), "--apply"
            ]), patch.object(migrate.urllib.request, "build_opener",
                            return_value=SimpleNamespace(open=open_request)), \
                    patch.object(migrate.subprocess, "run", side_effect=run), \
                    redirect_stdout(io.StringIO()), redirect_stderr(stderr):
                result = migrate.main()
            if existing_differs:
                self.assertEqual(result, 2)
                self.assertIn("destination package differs: existing 1.0.0", stderr.getvalue())
                self.assertEqual(calls, [])
            elif push_fails:
                self.assertEqual(result, 7)
                self.assertIn("push failed", stderr.getvalue())
                self.assertEqual(calls, ["push"])
            elif corrupt_after_push:
                self.assertEqual(result, 2)
                self.assertIn("destination package differs: missing 1.0.0", stderr.getvalue())
                self.assertEqual(calls, ["push", "validate"])
            else:
                self.assertEqual(result, 0)
                self.assertEqual(calls, ["validate"] if all_existing else ["push", "validate"])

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
                    self.assertEqual(Path(command[3]).parent.parent, staging)
                    self.assertEqual([path.name for path in Path(command[3]).rglob("*.nupkg")],
                                     ["listed.nupkg"])
                return subprocess.CompletedProcess(command, 0)

            with patch.object(sys, "argv", [
                "migrate", "--export-dir", str(export), "--staging-dir", str(staging), "--apply"
            ]), patch.object(migrate, "select_missing_packages", side_effect=self.select_all_then_none()), \
                    patch.object(migrate.subprocess, "run", side_effect=run), \
                    redirect_stdout(io.StringIO()):
                self.assertEqual(migrate.main(), 0)


class SampleFeedTests(unittest.TestCase):
    def test_refuses_the_production_feed_and_anything_but_an_https_origin(self):
        for value in [
            "https://nuget.jamesconsulting.biz/",
            "https://NUGET.jamesconsulting.biz",
            "https://preview.nuget.jamesconsulting.biz/",
            "http://develop.nuget-preview.jamesconsulting.biz/",
            "https://develop.nuget-preview.jamesconsulting.biz/feed/",
            "https://user:secret@develop.nuget-preview.jamesconsulting.biz/",
            "https://develop.nuget-preview.jamesconsulting.biz:8443/",
            "https://develop.nuget-preview.jamesconsulting.biz/?x=1",
            "https://nuget.jamesconsulting.biz./",
            "https://NUGET.jamesconsulting.biz./",
            "https://preview.nuget.jamesconsulting.biz./",
            "https://nuget.jamesconsulting.biz%2e/",
            "https://nuget.jamesconsulting.biz%2E/",
            "https://\uff4euget.jamesconsulting.biz/",
            "https://develop..nuget-preview.jamesconsulting.biz/",
        ]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                sample.preview_base_uri(value)
        self.assertEqual(sample.preview_base_uri("https://Develop.nuget-preview.jamesconsulting.biz"),
                         "https://develop.nuget-preview.jamesconsulting.biz/")

    def test_refuses_production_before_writing_anything(self):
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / "out"
            with redirect_stderr(io.StringIO()) as errors:
                code = sample.main(["--out", str(out), "--base-uri", "https://nuget.jamesconsulting.biz/"])
            self.assertEqual(code, 1)
            self.assertIn("production", errors.getvalue())
            self.assertFalse(out.exists())

    def test_refuses_a_folder_that_is_not_empty(self):
        with tempfile.TemporaryDirectory() as temporary:
            (Path(temporary) / "keep.txt").write_text("keep", encoding="utf-8")
            with redirect_stderr(io.StringIO()):
                self.assertEqual(sample.main(["--out", temporary, "--packages-only"]), 1)
            self.assertEqual([path.name for path in Path(temporary).iterdir()], ["keep.txt"])

    def test_writes_made_up_packages_that_nuget_can_read(self):
        with tempfile.TemporaryDirectory() as temporary:
            with redirect_stdout(io.StringIO()):
                self.assertEqual(sample.main(["--out", temporary, "--packages-only"]), 0)
            packages = sorted((Path(temporary) / "packages").glob("*.nupkg"))
            self.assertEqual(len(packages), len(sample.SAMPLES))
            for path, item in zip(packages, sorted(sample.SAMPLES, key=lambda s: f"{s['id']}.{s['version']}.nupkg")):
                self.assertEqual(migrate.package_identity(path), (item["id"].lower(), item["version"]))
                with zipfile.ZipFile(path) as archive:
                    names = archive.namelist()
                self.assertEqual("README.md" in names, item["readme"])
                self.assertEqual("icon.png" in names, item["icon"])
                self.assertTrue(item["id"].startswith("Example."))

    def test_packages_are_reproducible(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            one = sample.write_packages(Path(first))
            two = sample.write_packages(Path(second))
            self.assertEqual([path.read_bytes() for path in one], [path.read_bytes() for path in two])

    def test_builds_a_local_feed_with_the_gallery_and_uploads_nothing(self):
        commands = []

        def run(command, cwd, check):
            commands.append(command)
            if command[5:6] == ["init"]:
                config = json.loads(Path(command[command.index("--config") + 1]).read_text(encoding="utf-8"))
                self.assertEqual(config["sources"], [{
                    "name": "sample", "type": "local", "path": str(Path(out) / "feed"),
                    "baseURI": "https://develop.nuget-preview.jamesconsulting.biz/"
                }])
                (Path(out) / "feed" / "index.html").write_text("<!DOCTYPE html>", encoding="utf-8")
            return subprocess.CompletedProcess(command, 0)

        with tempfile.TemporaryDirectory() as out:
            feed = sample.build_feed(Path(out), sample.DEFAULT_BASE_URI, run=run)
            self.assertEqual(feed, Path(out) / "feed")
        self.assertEqual(commands[0], ["dotnet", "tool", "restore", "--configfile",
                                       str(sample.ROOT / "eng" / "nuget.tools.config")])
        self.assertEqual([command[5] for command in commands[1:]], ["init", "push", "validate"])
        self.assertIn("galleryenabled:true", commands[1])
        for command in commands[1:]:
            self.assertEqual(command[command.index("--source") + 1], "sample")

    def test_restores_tools_from_nuget_org_only(self):
        config = sample.ROOT / "eng" / "nuget.tools.config"
        sources = ElementTree.parse(config).getroot().find("packageSources")
        self.assertEqual([child.tag for child in sources], ["clear", "add"])
        self.assertEqual(sources[1].attrib["value"], "https://api.nuget.org/v3/index.json")

    def test_a_relative_out_works_from_outside_the_repository(self):
        commands = []
        build_feed = sample.build_feed

        def run(command, cwd, check):
            commands.append((command, cwd))
            if command[5:6] == ["init"]:
                config = json.loads(Path(command[command.index("--config") + 1]).read_text(encoding="utf-8"))
                Path(config["sources"][0]["path"], "index.html").write_text("<!DOCTYPE html>", encoding="utf-8")
            return subprocess.CompletedProcess(command, 0)

        with tempfile.TemporaryDirectory() as caller:
            previous = os.getcwd()
            os.chdir(caller)
            try:
                with patch.object(sample, "build_feed", lambda out, base_uri: build_feed(out, base_uri, run=run)), \
                        redirect_stdout(io.StringIO()):
                    self.assertEqual(sample.main(["--out", os.path.join("nested", "out")]), 0)
            finally:
                os.chdir(previous)
            expected = Path(caller).resolve() / "nested" / "out"
            push = next(command for command, _ in commands if command[5:6] == ["push"])
            self.assertTrue(all(cwd == sample.ROOT for _, cwd in commands[1:]))
            pushed = Path(push[6])
            self.assertTrue(pushed.is_absolute(), pushed)
            self.assertEqual(pushed, expected / "packages")
            self.assertEqual(len(list(pushed.glob("*.nupkg"))), len(sample.SAMPLES))
            self.assertTrue((expected / "feed" / "index.html").is_file())

    def test_build_feed_refuses_a_relative_folder(self):
        with self.assertRaisesRegex(ValueError, "absolute"):
            sample.build_feed(Path("relative-out"), sample.DEFAULT_BASE_URI,
                              run=lambda command, cwd, check: self.fail("nothing may run"))
        self.assertFalse(Path("relative-out").exists())

    def test_fails_when_sleet_fails_or_writes_no_gallery(self):
        with tempfile.TemporaryDirectory() as out:
            with self.assertRaisesRegex(RuntimeError, "exit code 3"):
                sample.build_feed(Path(out) / "a", sample.DEFAULT_BASE_URI,
                                  run=lambda command, cwd, check: subprocess.CompletedProcess(command, 3))
            with self.assertRaisesRegex(RuntimeError, "index.html"):
                sample.build_feed(Path(out) / "b", sample.DEFAULT_BASE_URI,
                                  run=lambda command, cwd, check: subprocess.CompletedProcess(command, 0))


if __name__ == "__main__":
    unittest.main()
