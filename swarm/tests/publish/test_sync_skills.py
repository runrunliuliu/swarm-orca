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


class AgentMatrixTests(unittest.TestCase):
    """Contract suite for the per-agent capability matrix (issue #792)."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        env = patch.dict(os.environ, {"HOME": str(self.home)}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.root = self.home / "artifacts"
        self.directory = self.home / ".agents/skills"

    def plan(self):
        return list(sync.plan(sync.CODE, self.root, self.root / "current",
                              self.directory, ()))

    def installed(self):
        return {agent for agent, _, _ in sync.installed_agents()}

    def test_uninstalled_host_syncs_nothing_beyond_canonical(self):
        self.assertEqual(self.installed(), set())
        changes = self.plan()
        self.assertTrue(changes)
        self.assertTrue(all(not name.startswith(str(self.home)) or
                            ".agents" in name for name, _, _ in changes))

    def test_detect_gates_agent_fanout(self):
        cases = {
            "trae": ".trae", "codex": ".codex", "claude": ".claude",
            "openclaude": ".openclaude", "qoder": ".qoder",
            "codebuddy": ".codebuddy", "gemini": ".gemini",
            "pi": ".pi/agent", "omp": ".omp/agent",
            "prime-agent": ".prime/agent", "copilot": ".copilot",
            "grok": ".grok", "cursor": ".cursor", "droid": ".factory",
            "continue": ".continue", "aug": ".augment", "zcode": ".zcode",
            "hermes": ".hermes",
        }
        for agent, relative in cases.items():
            with self.subTest(agent=agent):
                target = self.home / relative
                target.mkdir(parents=True)
                self.assertIn(agent, self.installed())
                skills, rules = sync.agent_paths(agent)
                if sync.AGENTS[agent]["skills"]:
                    self.assertEqual(skills, target / sync.AGENTS[agent]["skills"])
                if sync.AGENTS[agent]["rules"]:
                    self.assertEqual(rules, target / sync.AGENTS[agent]["rules"])
                else:
                    self.assertIsNone(rules)
                for child in target.iterdir():
                    if child.is_dir() and not child.is_symlink():
                        import shutil
                        shutil.rmtree(child)
                    else:
                        child.unlink()
                target.rmdir()

    def test_xdg_and_env_overrides_resolve_agent_homes(self):
        xdg = self.home / "xdg-config"
        (xdg / "opencode").mkdir(parents=True)
        (xdg / "muse").mkdir(parents=True)
        (xdg / "amp").mkdir(parents=True)
        with patch.dict(os.environ, {"XDG_CONFIG_HOME": str(xdg)}):
            self.assertEqual(sync.agent_paths("opencode")[0],
                             xdg / "opencode/skills")
            self.assertEqual(sync.agent_paths("muse")[0], xdg / "muse/skills")
            self.assertEqual(sync.agent_paths("amp")[1], xdg / "amp/AGENTS.md")
            self.assertIsNone(sync.agent_paths("amp")[0])
            self.assertEqual(self.installed(), {"opencode", "muse", "amp"})
        pi_dir = self.home / "custom-pi"
        pi_dir.mkdir()
        with patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(pi_dir)}):
            self.assertEqual(sync.agent_paths("pi")[1], pi_dir / "AGENTS.md")
            self.assertIn("pi", self.installed())
        with patch.dict(os.environ, {"PI_CODING_AGENT_DIR": "relative/path"}):
            with self.assertRaises(ValueError):
                sync.agent_paths("pi")

    def test_antigravity_requires_cli_or_config_dir(self):
        gemini = self.home / ".gemini"
        gemini.mkdir()
        self.assertIn("gemini", self.installed())
        self.assertNotIn("antigravity", self.installed())
        (gemini / "antigravity-cli").mkdir()
        self.assertIn("antigravity", self.installed())
        skills, rules = sync.agent_paths("antigravity")
        self.assertEqual(skills, gemini / "config/skills")
        self.assertEqual(rules, gemini / "config/AGENTS.md")

    def test_shared_rules_file_planned_once(self):
        shared = self.home / "shared-agent"
        shared.mkdir()
        with patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(shared),
                                     "OMP_CODING_AGENT_DIR": str(shared)}):
            changes = self.plan()
        rules_targets = [name for name, _, _ in changes
                         if name == str(shared / "AGENTS.md")]
        self.assertEqual(len(rules_targets), 1)
        skills_targets = [name for name, _, _ in changes
                          if name.startswith(str(shared / "skills"))]
        self.assertTrue(skills_targets)
        # Each manifest skill appears exactly once even though two agents share
        # the directory: the skills dedup already collapses them.
        self.assertEqual(len(skills_targets),
                         len(set(skills_targets)))

    def test_rules_only_agent_gets_policy_without_skills_dir(self):
        amp = self.home / ".config/amp"
        amp.mkdir(parents=True)
        changes = self.plan()
        rules_changes = [c for c in changes if c[0] == str(amp / "AGENTS.md")]
        self.assertEqual(len(rules_changes), 1)
        self.assertFalse(any(c[0].startswith(str(amp / "skills")) for c in changes))
        sync.apply(changes)
        text = (amp / "AGENTS.md").read_text()
        self.assertIn(sync.BEGIN, text)
        self.assertFalse((amp / "skills").exists())

    def test_rules_only_agent_passes_readiness_when_converged(self):
        amp = self.home / ".config/amp"
        amp.mkdir(parents=True)
        code = self.root / "current/code"
        for name in readiness.REQUIRED_SKILLS:
            skill = code / "skills" / name / "SKILL.md"
            skill.parent.mkdir(parents=True, exist_ok=True)
            skill.write_text(f"---\nname: {name}\n---\n")
        baseline = code / "policy/platform-baseline.md"
        baseline.parent.mkdir(parents=True, exist_ok=True)
        baseline.write_bytes((sync.CODE / "policy/platform-baseline.md").read_bytes())
        sync.apply(self.plan())
        self.assertIn("amp", self.installed())
        self.assertIsNone(sync.agent_paths("amp")[0])
        check = readiness.skill_block("agents")
        self.assertEqual(readiness.check_installed_skills(check, code), [])
        # A drifted amp rules file is still reported even though amp owns no skills dir.
        (amp / "AGENTS.md").write_text("user update")
        problems = readiness.check_installed_skills(check, code)
        self.assertIn(f"policy-drift: {amp / 'AGENTS.md'}", problems)

    def test_readiness_skips_rulesless_agents_and_dedupes_shared_rules(self):
        (self.home / ".grok").mkdir()
        shared = self.home / "shared-agent"
        shared.mkdir()
        with patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(shared),
                                     "OMP_CODING_AGENT_DIR": str(shared)}):
            check = readiness.skill_block("agents")
            problems = readiness.check_installed_skills(check, None)
        self.assertFalse(any("grok" in item and "policy-" in item
                             for item in problems))
        drift = [item for item in problems
                 if item.startswith("policy-") and "shared-agent" in item]
        self.assertEqual(len(drift), 1)
