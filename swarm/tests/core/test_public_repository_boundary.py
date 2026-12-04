"""Boundary checks for the public-repository scanner.

The scanner regression is opt-in: GITLEAKS=/path/to/gitleaks (8.24.2+). Synthetic canaries live
only in temporary directories. This is not a scan of Git history or evidence attachments, and
absence of the scanner is a skip, not PASS.

The committed `.gitleaks.toml` is checked **without** the scanner. That matters because a
`.gitleaks.toml` diff maps to this module in the blast radius (`blast_radius.PATH_MAP`); a module
that only skipped would make such a diff select a run that asserts nothing and still reports
`TARGETED OK`.
"""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCANNER = os.environ.get("GITLEAKS")
CONFIG = Path(__file__).resolve().parents[3] / ".gitleaks.toml"


class ScannerConfigTest(unittest.TestCase):
    """The committed config is checked unconditionally, so a config-only diff is never a skip.

    Why: `.gitleaks.toml` is the file this module is mapped to in `blast_radius.PATH_MAP`. If the
    module ran only the opt-in scanner cases, a `.gitleaks.toml`-only diff would select it, run
    nothing, and report a pass -- the under-testing hole the path map exists to close.
    """

    def test_the_config_keeps_the_reviewed_rules_and_allowlist(self):
        text = CONFIG.read_text(encoding="utf-8")
        self.assertIn("useDefault = true", text)
        self.assertIn("[allowlist]", text)
        self.assertIn('id = "deployment-endpoint-id"', text)
        self.assertIn('id = "live-runtime-id-in-docs"', text)


@unittest.skipUnless(SCANNER, "set GITLEAKS to run the real scanner regression")
class PublicRepositoryBoundaryTests(unittest.TestCase):
    def scan(self, files):
        with tempfile.TemporaryDirectory(prefix="public-boundary-") as directory:
            root = Path(directory)
            source = root / "source"
            source.mkdir()
            for name, content in files.items():
                target = source / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")
            report = root / "report.json"
            result = subprocess.run(
                [SCANNER, "dir", str(source), "--config", str(CONFIG),
                 "--redact", "--no-banner", "--report-format", "json",
                 "--report-path", str(report)],
                capture_output=True, text=True, check=False, timeout=30,
            )
            self.assertIn(result.returncode, (0, 1), result.stderr)
            findings = json.loads(report.read_text(encoding="utf-8"))
            return {(Path(item["File"]).name, item["RuleID"]) for item in findings}

    def test_deployment_endpoint_in_test_is_reported(self):
        endpoint = "ep-" + "20000101000000" + "-example"
        self.assertIn(
            ("sample.test.ts", "deployment-endpoint-id"),
            self.scan({"orca/sample.test.ts": f'const model = "{endpoint}"'}),
        )

    def test_live_identity_in_document_is_reported(self):
        run_id = "run_" + "0123456789ab"
        self.assertIn(
            ("example.md", "live-runtime-id-in-docs"),
            self.scan({"swarm/docs/example.md": f"Observed Run: {run_id}"}),
        )

    def test_tests_reports_and_production_files_are_not_exempt(self):
        canary = "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
        names = ["orca/src/example.test.ts", "orca/docs/audits/example.json",
                 "orca/src/renderer/src/components/JiraIssueWorkspace.tsx"]
        findings = self.scan({name: f'token = "{canary}"' for name in names})
        for name in names:
            self.assertIn((Path(name).name, "github-pat"), findings)

    def test_public_placeholders_are_allowed(self):
        self.assertEqual(self.scan({
            "swarm/docs/example.md": "Run <run-id>; endpoint ep-example-coordinator",
            "orca/example.test.ts": 'model = "ep-example-coordinator"',
        }), set())


if __name__ == "__main__":
    unittest.main()
