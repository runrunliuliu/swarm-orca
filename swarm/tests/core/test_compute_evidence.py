"""Pulled compute artifacts sealed into the delivery evidence archive.

Issue #743 Phase 4 deliverable 3: `compute_evidence.py archive` turns a directory
of `orca compute pull` output into a registered `delivery_archive` entry —
per-file SHA256 in `manifest.json`, index line, read-back — plus a
`compute/summary.json` tying the files to their session and remote paths.
`verify` re-digests every manifest entry, the same check the next tick runs.
"""

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import compute_evidence as evidence
import delivery_archive
from coordinator_io import digest

WORKTREE = "repo-1::/workspace/example"


class CollectArtifactsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.artifacts = self.base / "pulled"
        self.artifacts.mkdir()

    def test_collects_nested_files_under_compute_prefix(self):
        (self.artifacts / "logs").mkdir()
        (self.artifacts / "logs" / "train.log").write_text("epoch 1\n")
        (self.artifacts / "metrics.json").write_text('{"loss": 0.5}\n')
        files = evidence.collect_artifacts(str(self.artifacts))
        targets = {f["target"] for f in files}
        self.assertEqual(targets, {"compute/artifacts/logs/train.log",
                                   "compute/artifacts/metrics.json"})
        for item in files:
            delivery_archive.relative_target(item["target"])

    def test_skips_symlinks_and_rejects_empty_dir(self):
        (self.artifacts / "real.txt").write_text("x")
        os.symlink(self.artifacts / "real.txt", self.artifacts / "link.txt")
        files = evidence.collect_artifacts(str(self.artifacts))
        self.assertEqual([f["target"] for f in files], ["compute/artifacts/real.txt"])

        empty = self.base / "empty"
        empty.mkdir()
        with self.assertRaises(ValueError):
            evidence.collect_artifacts(str(empty))
        with self.assertRaises(ValueError):
            evidence.collect_artifacts(str(self.base / "missing"))


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.root = self.base / "archive-root"
        self.root.mkdir(mode=0o700)
        self.artifacts = self.base / "pulled"
        (self.artifacts / "logs").mkdir(parents=True)
        (self.artifacts / "logs" / "train.log").write_text("epoch 1\n")
        (self.artifacts / "metrics.json").write_text('{"loss": 0.5}\n')
        self.report = self.base / "report.md"
        self.report.write_text("# delivery\n")

    def run_archive(self, **overrides):
        options = dict(
            issue=743, title="feat(compute): phase 4 swarm orchestration linkage",
            worktree=WORKTREE, report=self.report.read_text(),
            artifacts_dir=str(self.artifacts),
            sessions=["colab:orca-colab-abc"],
            remote_paths=["/content/out"])
        options.update(overrides)
        return evidence.archive(str(self.root), **options)

    def test_archive_seals_artifacts_summary_and_indexes(self):
        result = self.run_archive()
        directory = Path(result["path"])
        self.assertEqual(result["state"], delivery_archive.ARCHIVED)
        self.assertTrue((directory / "compute/artifacts/logs/train.log").is_file())
        self.assertTrue((directory / "compute/artifacts/metrics.json").is_file())

        manifest = json.loads((directory / delivery_archive.MANIFEST).read_text())
        sealed = {row["path"]: row["sha256"] for row in manifest["files"]}
        for rel in ("compute/artifacts/logs/train.log", "compute/artifacts/metrics.json",
                    "compute/summary.json"):
            self.assertIn(rel, sealed)
            self.assertEqual(
                sealed[rel],
                digest((directory / rel).read_bytes()))

        summary = json.loads((directory / "compute/summary.json").read_text())
        self.assertEqual(summary["kind"], "compute_artifacts")
        self.assertEqual(summary["sessions"], ["colab:orca-colab-abc"])
        self.assertEqual(summary["remote_paths"], ["/content/out"])
        self.assertEqual(len(summary["files"]), 2)

        lookup = delivery_archive.lookup(str(self.root), issue=743)
        self.assertEqual(lookup["state"], delivery_archive.ARCHIVED)
        self.assertEqual(lookup["archived"][0]["path"], str(directory))

    def test_pulled_summary_json_does_not_collide_with_archive_summary(self):
        # Training outputs commonly contain their own summary.json; the artifact
        # namespace (compute/artifacts/) must not collide with compute/summary.json.
        (self.artifacts / "summary.json").write_text('{"own": true}\n')
        result = self.run_archive()
        directory = Path(result["path"])
        self.assertTrue((directory / "compute/artifacts/summary.json").is_file())
        summary = json.loads((directory / "compute/summary.json").read_text())
        self.assertEqual(summary["kind"], "compute_artifacts")

    def test_verify_passes_then_fails_on_tamper(self):
        result = self.run_archive()
        directory = result["path"]
        self.assertTrue(evidence.verify(directory)["ok"])

        (Path(directory) / "compute/artifacts/metrics.json").write_text('{"loss": 0.1}\n')
        checked = evidence.verify(directory)
        self.assertFalse(checked["ok"])
        self.assertEqual(checked["mismatched"], ["compute/artifacts/metrics.json"])

    def test_verify_rejects_missing_manifest(self):
        with self.assertRaises(ValueError):
            evidence.verify(str(self.base / "no-such-dir"))


class CliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.root = self.base / "archive-root"
        self.root.mkdir(mode=0o700)
        self.artifacts = self.base / "pulled"
        self.artifacts.mkdir()
        (self.artifacts / "train.log").write_text("done\n")
        self.report = self.base / "report.md"
        self.report.write_text("# delivery\n")

    def test_archive_subcommand_exit_zero_and_verify_roundtrip(self):
        out = io.StringIO()
        with redirect_stdout(out):
            code = evidence.main([
                "archive", "--root", str(self.root), "--issue", "743",
                "--title", "compute phase 4", "--worktree", WORKTREE,
                "--report", str(self.report),
                "--artifacts-dir", str(self.artifacts),
                "--session", "colab:s1"])
        self.assertEqual(code, 0)
        receipt = json.loads(out.getvalue())
        self.assertTrue(receipt["ok"])

        out = io.StringIO()
        with redirect_stdout(out):
            code = evidence.main(["verify", "--directory", receipt["path"]])
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(out.getvalue())["ok"])

    def test_empty_artifacts_dir_is_an_error_not_an_empty_archive(self):
        empty = self.base / "empty"
        empty.mkdir()
        err = io.StringIO()
        with redirect_stderr(err):
            code = evidence.main([
                "archive", "--root", str(self.root), "--issue", "743",
                "--title", "compute phase 4", "--worktree", WORKTREE,
                "--report", str(self.report),
                "--artifacts-dir", str(empty)])
        self.assertEqual(code, 2)
        self.assertIn("artifacts_empty", err.getvalue())


if __name__ == "__main__":
    unittest.main()
