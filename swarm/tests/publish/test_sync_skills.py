import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import control_plane_readiness as readiness
from deploy import sync_skills as sync


class SyncTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        env = patch.dict(os.environ, {"HOME": str(home), "TRAE_HOME": str(home / "custom")}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.root = home / "artifacts"
        self.directory = home / ".agents/skills"
        self.rules = home / "custom/AGENTS.md"
        self.rules.parent.mkdir()
        self.rules.write_bytes(b"user\r\n")
        (home / ".codex").mkdir()

    def plan(self, *optional):
        return list(sync.plan(sync.CODE, self.root, self.root / "current", self.directory, optional))

    def test_fanout_opt_in_upgrade_and_restore(self):
        changes = self.plan("orca-local-redeploy")
        self.assertFalse(self.directory.exists())
        sync.apply(changes)
        self.assertEqual(self.plan("orca-local-redeploy"), [])
        self.assertTrue(self.rules.read_bytes().startswith(b"user\r\n"))
        self.assertTrue((self.rules.parent / "skills/mentor-mode").is_symlink())
        self.assertFalse((self.directory / "software-development").is_symlink())
        sync.apply(self.plan())
        self.assertFalse((self.directory / "orca-local-redeploy").is_symlink())
        sync.rollback(changes)
        self.assertEqual(self.rules.read_bytes(), b"user\r\n")
        self.assertFalse((Path.home() / ".codex/AGENTS.md").exists())
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_foreign_link_and_malformed_block_abort_before_writes(self):
        self.directory.mkdir(parents=True)
        link = self.directory / "mentor-mode"
        link.symlink_to(self.root / "../personal")
        with self.assertRaises(ValueError):
            self.plan()
        link.unlink()
        self.rules.write_text(sync.BEGIN)
        with self.assertRaises(ValueError):
            self.plan()
        self.assertFalse(link.is_symlink())

    def test_readiness_detects_agent_drift_with_intact_canonical_links(self):
        for name in readiness.REQUIRED_SKILLS:
            skill = self.root / "current/code/skills" / name / "SKILL.md"
            skill.parent.mkdir(parents=True)
            skill.write_text(f"---\nname: {name}\n---\n")
        sync.apply(self.plan())
        check = readiness.skill_block("agents")
        code = self.root / "current/code"
        baseline = code / "policy/platform-baseline.md"
        baseline.parent.mkdir()
        baseline.write_text("different baseline")
        self.assertIn(f"policy-drift: {self.rules}", readiness.check_installed_skills(check, code))
        baseline.write_bytes((sync.CODE / "policy/platform-baseline.md").read_bytes())
        self.assertEqual(readiness.check_installed_skills(check, code), [])
        (self.rules.parent / "skills/mentor-mode").unlink()
        self.rules.write_text("user update")
        errors = readiness.check_installed_skills(check, code)
        self.assertIn("skills-invalid: trae/mentor-mode", errors)
        self.assertIn(f"policy-drift: {self.rules}", errors)

    def test_interrupted_apply_restores_previous_bytes(self):
        changes = self.plan()
        Path(changes[-1][0]).write_text("concurrent edit")
        with self.assertRaises(ValueError):
            sync.apply(changes)
        self.assertEqual(self.rules.read_bytes(), b"user\r\n")
        self.assertEqual(list(self.directory.iterdir()), [])
