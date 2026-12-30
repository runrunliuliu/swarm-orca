import json
import os
import shutil
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path

from deploy.publish_control_plane import ARTIFACT
from deploy.sync_skills import CODE, manifest, required
from test_peer_compose_policy_init import Fixture as PeerPolicyFixture

SCRIPT = Path(__file__).resolve().parents[2] / "deploy" / "install-control-plane.sh"

PROBE = '''import sys

args = sys.argv[1:]
# The installer probes the artifact directly before the switch (`--control-plane`), then the
# installed paths afterwards; the two exit codes let a test fail exactly one of them.
pre, post = {pre}, {post}
sys.exit(pre if "--control-plane" in args else post)
'''


def write(path, text="x\n"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


DEFAULTS = required(manifest())


def platform_fixture(code):
    for path in ("skills/manifest.json", "policy/platform-baseline.md", "deploy/sync_skills.py"):
        (code / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(CODE / path, code / path)
    for name in sum(manifest().values(), []):
        if (CODE / "skills" / name).is_dir():
            write(code / "skills" / name / "SKILL.md", f"---\nname: {name}\n---\n")


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.directories = []
        self.root = self.temporary()
        self.source = self.root / "orca_src"
        write(self.source / "AGENTS.md")
        write(self.source / "swarm-private-integration.md")
        write(self.source / "workspaces.json", "{}\n")
        write(self.source / "workspace-directory-policy.md")
        for name in ("NOTICE.md", "MIGRATION_STATUS.md", "ARTIFACT.md"):
            write(self.source / "swarm-orca" / name)
        write(self.source / "swarm-orca" / "LICENSE")
        write(self.source / "swarm-orca" / "orca" / "LICENSE")
        write(self.source / "swarm-orca" / "swarm" / "AGENTS.md")
        write(self.source / "swarm-orca" / "swarm" / "coordinator_launch.py")
        platform_fixture(self.source / "swarm-orca" / "swarm")
        # The artifact carries the real tools, so the installer's probes validate for real. Tests
        # that need a specific exit code replace readiness with the stub below.
        repo_swarm = Path(__file__).resolve().parents[2]
        shutil.copyfile(repo_swarm / "control_plane_readiness.py",
                        self.source / "swarm-orca" / "swarm" / "control_plane_readiness.py")
        write(self.source / "swarm-orca" / "swarm" / "deploy" / "__init__.py", "")
        shutil.copyfile(repo_swarm / "deploy" / "publish_control_plane.py",
                        self.source / "swarm-orca" / "swarm" / "deploy" / "publish_control_plane.py")
        write(self.source / "swarm-orca" / "orca" / "skills" / "orca-cli" / "SKILL.md",
              "---\nname: orca-cli\n---\n")
        write(self.source / "swarm-orca" / "orca" / "skills" / "orchestration" / "SKILL.md",
              "---\nname: orchestration\n---\n")
        write(self.source / "swarm" / "coordinator-model.json", "{}\n")
        write(self.source / "swarm" / "worker-model-profiles.json", "{}\n")
        write(self.source / "skills" / "runtime-selection.md")
        write(self.source / "skills" / "orca-cli" / "SKILL.md",
              "---\nname: orca-cli\n---\n\n[runtime selection](references/runtime-selection.md)\n")
        write(self.source / "skills" / "orca-cli" / "references" / "runtime-selection.md")
        write(self.source / "skills" / "orchestration" / "SKILL.md",
              "---\nname: orchestration\n---\n")
        self.artifacts = self.root / "artifacts"
        self.artifacts.mkdir()
        self.skills = self.root / "skills-home"
        self.skills.mkdir()
        self.pointer = self.artifacts / "current"
        self.override = self.write_override()
        self.home = self.root / "home"
        self.policy = self.home / ".config/swarm/peer-compose-host-v1.json"

    def tearDown(self):
        for directory in self.directories:
            shutil.rmtree(directory, ignore_errors=True)

    def temporary(self):
        directory = tempfile.mkdtemp()
        self.directories.append(directory)
        return Path(directory)

    def probe_stub(self, pre=0, post=0):
        """Replace readiness with a stub: only exit codes the real tool cannot produce on demand."""
        write(self.source / "swarm-orca" / "swarm" / "control_plane_readiness.py",
              PROBE.format(pre=pre, post=post))

    def write_override(self, **overrides):
        cli = write(self.root / "bin" / "orca-server-cli", "#!/bin/sh\n")
        cli.chmod(0o755)
        data = {
            "schemaVersion": 1,
            "label": "test",
            "hostnames": [socket.gethostname()],
            "verifiedOn": "2026-11-13",
            "paths": {"worktreeBase": str(self.root), "artifactRoot": str(self.artifacts),
                      "serverCli": str(cli)},
            "runtime": {"default": "independent_servers.test", "legacy": "legacy_desktop"},
            "projectSetups": {"test": "0000"},
        }
        data.update(overrides)
        return write(self.artifacts / "hosts" / ("%s.json" % socket.gethostname()),
                     json.dumps(data))

    def run_installer(self, *extra, timeout=120, policy_override=""):
        command = ["bash", str(SCRIPT),
                   "--source-root", str(self.source),
                   "--artifact-root", str(self.artifacts),
                   "--pointer", str(self.pointer),
                   "--skills-dir", str(self.skills),
                   "--host-override", str(self.override),
                   "--allow-unpinned-source"] + list(extra)
        environment = dict(os.environ)
        environment.pop("SWARM_INSTALL_PROBE", None)
        for key in ("CODEX_HOME", "TRAE_HOME", "CLAUDE_CONFIG_DIR", "SWARM_SKILLS_DIR"):
            environment.pop(key, None)
        environment.update(HOME=str(self.home), PEER_COMPOSE_HOST_POLICY=policy_override,
                           XDG_CONFIG_HOME=str(self.root / "service-config"))
        return subprocess.run(command, capture_output=True, text=True, env=environment,
                              timeout=timeout)

    def artifact_names(self):
        return sorted(path.name for path in self.artifacts.glob("%s-*" % ARTIFACT))

    def link_targets(self):
        return {entry.name: os.readlink(entry) for entry in self.skills.iterdir()}

    # ------------------------------------------------------------------ tests

    def test_a_dry_run_reports_the_plan_and_writes_nothing(self):
        result = self.run_installer()
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn("will publish", result.stdout)
        self.assertIn(f"policy source: default ({self.policy})", result.stdout)
        self.assertFalse(self.home.exists())
        self.assertEqual(self.artifact_names(), [])
        self.assertEqual(self.link_targets(), {})
        self.assertFalse(self.pointer.exists())

    def test_enabling_peer_lists_missing_inputs_without_writing(self):
        result = self.run_installer("--enable-peer")
        self.assertEqual(result.returncode, 78, result.stdout + result.stderr)
        output = result.stdout + result.stderr
        self.assertIn(str(self.policy), output)
        for option in ("policy-id", "archive-root", "scheduler-policy", "repo", "scaffold",
                       "preset"):
            self.assertIn(f"--peer-{option}", output)
        self.assertFalse(self.home.exists())
        self.assertFalse(self.pointer.exists())

    def test_peer_plan_and_apply_can_add_a_policy_without_grants(self):
        fixture = PeerPolicyFixture()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        self.assertEqual(self.run_installer("--apply").returncode, 0)
        self.assertFalse(self.policy.exists())
        inputs = ("--enable-peer", "--peer-policy-id", "host-a",
                  "--peer-archive-root", str(fixture.archive),
                  "--peer-scheduler-policy", str(fixture.scheduler),
                  "--peer-repo", f"repo-a={fixture.repo}",
                  "--peer-scaffold", f"repo-a={fixture.head}",
                  "--peer-preset", str(fixture.preset))
        plan = self.run_installer(*inputs)
        self.assertEqual(plan.returncode, 3, plan.stdout + plan.stderr)
        self.assertFalse(self.home.exists())
        applied = self.run_installer(*inputs, "--apply")
        self.assertEqual(applied.returncode, 0, applied.stdout + applied.stderr)
        policy = json.loads(self.policy.read_bytes())
        self.assertEqual(policy["policyId"], "host-a")
        self.assertEqual(policy["approvedGrants"], [])
        inode = self.policy.stat().st_ino
        again = self.run_installer("--enable-peer", "--apply")
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        self.assertIn("preserved", again.stdout)
        self.assertEqual(self.policy.stat().st_ino, inode)

        override = self.root / "invalid-policy"
        override.mkdir()
        invalid = self.run_installer("--enable-peer", policy_override=str(override))
        self.assertEqual(invalid.returncode, 78, invalid.stdout + invalid.stderr)
        self.assertIn(f"policy setup failed for {override}: expected a regular file", invalid.stderr)
        self.assertEqual(self.policy.stat().st_ino, inode)

    def test_check_is_an_explicit_alias_for_the_read_only_mode(self):
        result = self.run_installer("--check")
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn("read-only", result.stdout)
        self.assertEqual(self.artifact_names(), [])

    def test_apply_publishes_links_and_verifies(self):
        result = self.run_installer("--apply")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        names = self.artifact_names()
        self.assertEqual(len(names), 1)
        self.assertEqual(self.pointer.resolve().name, names[0])
        for skill in DEFAULTS:
            self.assertEqual(self.link_targets()[skill], "%s/code/skills/%s" % (self.pointer, skill))

    def test_apply_reports_the_private_overlay_resolution(self):
        result = self.run_installer("--apply")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertRegex(result.stdout, r"overlay: ok .*buildId=[0-9a-f]{12}")
        self.assertIn("entries=2", result.stdout)
        self.assertIn("broken=0", result.stdout)

    def test_a_broken_overlay_reference_blocks_before_the_pointer_switches(self):
        write(self.source / "skills" / "orca-cli" / "SKILL.md",
              "---\nname: orca-cli\n---\n\n[gone](references/absent.md)\n")
        result = self.run_installer("--apply")
        self.assertEqual(result.returncode, 78)
        self.assertIn("overlay-reference-broken", result.stderr)
        # Phase A may publish the immutable artifact; the host must not point at it or link it.
        self.assertFalse(self.pointer.exists())
        self.assertEqual(self.link_targets(), {})

    def test_a_second_apply_is_idempotent(self):
        self.skills = self.home / ".agents/skills"
        self.skills.mkdir(parents=True)
        (self.home / ".trae").mkdir()
        self.assertEqual(self.run_installer("--apply").returncode, 0)
        again = self.run_installer("--apply")
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(len(self.artifact_names()), 1)
        self.assertIn("converged", again.stdout)
        rules = self.home / ".trae/AGENTS.md"
        rules.write_text("user update")
        self.assertEqual(self.run_installer().returncode, 3)
        self.assertEqual(self.run_installer("--apply").returncode, 0)
        self.assertTrue(rules.read_text().startswith("user update"))

    def test_a_missing_host_override_stops_with_a_template(self):
        self.override.unlink()
        result = self.run_installer("--apply")
        self.assertEqual(result.returncode, 78)
        self.assertIn("host override missing", result.stderr)
        self.assertIn('"hostnames"', result.stderr)
        self.assertEqual(self.artifact_names(), [])

    def test_the_template_is_asked_for_before_a_missing_artifact_root(self):
        self.override.unlink()
        missing = self.root / "not-created"
        result = subprocess.run(
            ["bash", str(SCRIPT), "--source-root", str(self.source),
             "--artifact-root", str(missing), "--pointer", str(missing / "current"),
             "--skills-dir", str(self.skills), "--host-override", str(missing / "hosts" / "h.json"),
             "--allow-unpinned-source"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 78)
        self.assertIn("host override missing", result.stderr)

    def test_an_unpinned_source_needs_the_flag(self):
        command = ["bash", str(SCRIPT), "--source-root", str(self.source),
                   "--artifact-root", str(self.artifacts), "--pointer", str(self.pointer),
                   "--skills-dir", str(self.skills), "--host-override", str(self.override)]
        result = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(result.returncode, 78)
        self.assertIn("--allow-unpinned-source", result.stderr)

    def git_checkout(self):
        """A real clean checkout at swarm-orca: the `none` mode still asks git about it."""
        repo = self.source / "swarm-orca"
        for command in (["init", "-q", "-b", "main"], ["add", "-A"],
                        ["-c", "commit.gpgsign=false", "-c", "user.email=t@example.com",
                         "-c", "user.name=t", "commit", "-qm", "fixture"]):
            subprocess.run(["git", "-C", str(repo)] + command, check=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        return repo

    def test_a_plain_source_root_is_a_pin_source_through_the_superproject_flag(self):
        # orca_src is a plain directory on this host: no commit names it, so the pin is the
        # swarm-orca commit plus the content digest. The installer must take the pin probe (it is
        # not a dirty or unpinned artifact) and record which shape the pin has.
        self.git_checkout()
        result = subprocess.run(
            ["bash", str(SCRIPT), "--source-root", str(self.source),
             "--artifact-root", str(self.artifacts), "--pointer", str(self.pointer),
             "--skills-dir", str(self.skills), "--host-override", str(self.override),
             "--source-superproject", "none", "--apply"],
            capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("superproject=none", result.stdout)
        self.assertNotIn("pin check skipped", result.stdout)
        identity = json.loads((self.pointer.resolve() / ".swarm-build.json").read_text(
            encoding="utf-8"))
        self.assertEqual(identity["source"]["superproject"], "none")
        self.assertEqual(identity["source"]["privateInputs"], "content-digest")
        self.assertIsNone(identity["source"]["orcaSrcCommit"])
        self.assertFalse(identity["source"]["unpinned"])
        self.assertEqual(len(identity["source"]["swarmOrcaCommit"]), 40)

    def test_the_superproject_flag_refuses_a_root_that_can_be_described(self):
        self.git_checkout()
        for command in (["init", "-q", "-b", "main"],
                        ["-c", "commit.gpgsign=false", "-c", "user.email=t@example.com",
                         "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root"]):
            subprocess.run(["git", "-C", str(self.source)] + command, check=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        result = subprocess.run(
            ["bash", str(SCRIPT), "--source-root", str(self.source),
             "--artifact-root", str(self.artifacts), "--pointer", str(self.pointer),
             "--skills-dir", str(self.skills), "--host-override", str(self.override),
             "--source-superproject", "none"],
            capture_output=True, text=True)
        self.assertEqual(result.returncode, 78)
        self.assertIn("source-superproject-present", result.stderr)
        self.assertEqual(self.artifact_names(), [])

    def test_a_missing_option_value_is_a_usage_error_not_a_hang(self):
        result = subprocess.run(["bash", str(SCRIPT), "--source-root"],
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 78)
        self.assertIn("requires a value", result.stderr)

    def test_an_existing_real_directory_is_not_replaced(self):
        write(self.skills / "swarm-orchestration" / "SKILL.md", "---\nname: local\n---\n")
        result = self.run_installer("--apply")
        self.assertEqual(result.returncode, 78)
        self.assertIn("refusing to replace", result.stderr)
        self.assertEqual(self.artifact_names(), [])

    def test_an_unmanaged_symlink_is_refused_even_when_forced(self):
        local = self.root / "my-own-skill"
        local.mkdir()
        (self.skills / "orca-cli").symlink_to(local)
        refused = self.run_installer("--apply")
        self.assertEqual(refused.returncode, 78)
        self.assertIn("does not manage", refused.stderr)
        self.assertEqual(self.artifact_names(), [])
        forced = self.run_installer("--apply", "--force-links")
        self.assertEqual(forced.returncode, 78)
        self.assertEqual((self.skills / "orca-cli").resolve(), local.resolve())

    def test_a_failed_artifact_probe_never_touches_the_pointer(self):
        self.probe_stub(pre=1, post=0)
        result = self.run_installer("--apply")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("failed the readiness probe", result.stderr)
        self.assertFalse(self.pointer.exists())
        self.assertEqual(self.link_targets(), {})

    def test_a_failed_post_switch_probe_removes_a_new_pointer(self):
        self.skills = self.home / ".agents/skills"
        self.skills.mkdir(parents=True)
        rules = write(self.home / ".claude/CLAUDE.md", "private notes")
        (self.home / ".trae").mkdir()
        self.probe_stub(pre=0, post=1)
        result = self.run_installer("--apply")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("rolling back", result.stderr)
        self.assertEqual(rules.read_bytes(), b"private notes")
        self.assertFalse((self.home / ".trae/AGENTS.md").exists())
        self.assertEqual(list((self.home / ".trae/skills").iterdir()), [])
        self.assertFalse(self.pointer.exists(), "a first install must not keep a failed pointer")
        self.assertEqual(self.link_targets(), {})

    def test_a_failed_post_switch_probe_restores_the_previous_pointer_and_links(self):
        self.assertEqual(self.run_installer("--apply").returncode, 0)
        first = os.readlink(self.pointer)
        before = self.link_targets()
        write(self.source / "swarm" / "coordinator-model.json", '{"changed": true}\n')
        self.probe_stub(pre=0, post=1)
        result = self.run_installer("--apply")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(os.readlink(self.pointer), first)
        self.assertEqual(self.link_targets(), before)

    def test_an_override_for_another_host_blocks_before_any_write(self):
        self.assertEqual(self.run_installer("--apply").returncode, 0)
        published = self.artifact_names()
        write(self.source / "swarm" / "coordinator-model.json", '{"changed": true}\n')
        self.write_override(hostnames=["some-other-host"])
        result = self.run_installer("--apply")
        self.assertEqual(result.returncode, 78)
        self.assertIn("pre-flight check failed", result.stderr)
        self.assertEqual(self.artifact_names(), published, "nothing new may be published")

    def test_a_failed_switch_restores_managed_previous_links(self):
        """Links that pointed at another artifact layout are restored, not left on the new one."""
        self.assertEqual(self.run_installer("--apply").returncode, 0)
        first = os.readlink(self.pointer)
        manual = self.artifacts / "manual" / "code" / "skills"
        for skill in DEFAULTS:
            write(manual / skill / "SKILL.md", "---\nname: %s\n---\n" % skill)
            entry = self.skills / skill
            entry.unlink()
            entry.symlink_to(manual / skill)
        before = self.link_targets()
        write(self.source / "swarm" / "coordinator-model.json", '{"changed": true}\n')
        self.probe_stub(pre=0, post=1)
        result = self.run_installer("--apply")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("rolling back", result.stderr)
        self.assertEqual(os.readlink(self.pointer), first)
        self.assertEqual(self.link_targets(), before)

    def test_skip_skills_leaves_the_directory_alone(self):
        result = self.run_installer("--apply", "--skip-skills")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.link_targets(), {})
        self.assertEqual(len(self.artifact_names()), 1)

    def standalone_checkout(self, git_init=True):
        root = self.temporary() / "swarm-orca"
        write(root / "AGENTS.md")
        write(root / "NOTICE.md")
        write(root / "MIGRATION_STATUS.md")
        write(root / "ARTIFACT.md")
        write(root / "LICENSE")
        write(root / "orca" / "LICENSE")
        write(root / "swarm" / "AGENTS.md")
        write(root / "swarm" / "coordinator_launch.py")
        write(root / "swarm" / "coordinator-model.json", "{}\n")
        write(root / "swarm" / "worker-model-profiles.json", "{}\n")
        platform_fixture(root / "swarm")
        repo_swarm = Path(__file__).resolve().parents[2]
        shutil.copyfile(repo_swarm / "control_plane_readiness.py",
                        root / "swarm" / "control_plane_readiness.py")
        write(root / "swarm" / "deploy" / "__init__.py", "")
        shutil.copyfile(repo_swarm / "deploy" / "publish_control_plane.py",
                        root / "swarm" / "deploy" / "publish_control_plane.py")
        for stub in ("orca-cli", "orchestration"):
            write(root / "orca" / "skills" / stub / "SKILL.md", "---\nname: %s\n---\n" % stub)
        if git_init:
            for command in (["init", "-q", "-b", "main"], ["add", "-A"],
                            ["-c", "commit.gpgsign=false", "-c", "user.email=t@example.com",
                             "-c", "user.name=t", "commit", "-qm", "standalone"]):
                subprocess.run(["git", "-C", str(root)] + command, check=True,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        return root

    def test_provision_creates_user_writable_artifact_root_and_skills_dir_without_sudo(self):
        artifacts = self.root / "fresh-user-swarm"
        skills = self.root / "fresh-skills"
        pointer = artifacts / "current"
        override = self.write_override()
        dry = subprocess.run(
            ["bash", str(SCRIPT), "--source-root", str(self.source),
             "--artifact-root", str(artifacts), "--pointer", str(pointer),
             "--skills-dir", str(skills), "--host-override", str(override),
             "--provision", "--allow-unpinned-source"],
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(dry.returncode, 3, dry.stdout + dry.stderr)
        self.assertFalse(artifacts.exists())
        self.assertFalse(skills.exists())
        applied = subprocess.run(
            ["bash", str(SCRIPT), "--source-root", str(self.source),
             "--artifact-root", str(artifacts), "--pointer", str(pointer),
             "--skills-dir", str(skills), "--host-override", str(override),
             "--provision", "--allow-unpinned-source", "--apply"],
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(applied.returncode, 0, applied.stdout + applied.stderr)
        self.assertTrue(artifacts.is_dir())
        self.assertTrue(skills.is_dir())
        self.assertEqual(len(list(skills.iterdir())), len(DEFAULTS))

    def test_standalone_layout_installs_without_host_override_and_converges(self):
        standalone = self.standalone_checkout(git_init=True)
        artifacts = self.root / "standalone-swarm"
        skills = self.root / "standalone-skills"
        env = dict(os.environ)
        env["SWARM_ARTIFACT_ROOT"] = str(artifacts)
        env["SWARM_SKILLS_DIR"] = str(skills)
        env.pop("SWARM_POINTER", None)
        env.pop("SWARM_HOST_OVERRIDE_DIR", None)
        applied = subprocess.run(
            ["bash", str(SCRIPT), "--source-root", str(standalone),
             "--layout", "standalone", "--provision", "--apply"],
            capture_output=True, text=True, env=env, timeout=120,
        )
        self.assertEqual(applied.returncode, 0, applied.stdout + applied.stderr)
        self.assertIn("layout=standalone", applied.stdout)
        self.assertIn("overlay: not-applicable", applied.stdout)
        self.assertNotIn("pin check skipped", applied.stdout)
        converged = subprocess.run(
            ["bash", str(SCRIPT), "--source-root", str(standalone),
             "--layout", "standalone", "--provision"],
            capture_output=True, text=True, env=env, timeout=120,
        )
        self.assertEqual(converged.returncode, 0, converged.stdout + converged.stderr)
        self.assertIn("converged", converged.stdout)

    def test_standalone_with_config_dir_and_explicit_missing_override_blocks(self):
        standalone = self.standalone_checkout(git_init=True)
        cfg = self.root / "local-cfg"
        write(cfg / "coordinator-model.json", '{"local": true}\n')
        write(cfg / "worker-model-profiles.json", '{"profiles": {}}\n')
        artifacts = self.root / "standalone-cfg-swarm"
        skills = self.root / "standalone-cfg-skills"
        blocked = subprocess.run(
            ["bash", str(SCRIPT), "--source-root", str(standalone),
             "--layout", "standalone", "--config-dir", str(cfg),
             "--artifact-root", str(artifacts), "--skills-dir", str(skills),
             "--host-override", str(self.root / "absent-override.json"),
             "--provision", "--apply"],
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(blocked.returncode, 78)
        self.assertIn("host override missing", blocked.stderr)
        applied = subprocess.run(
            ["bash", str(SCRIPT), "--source-root", str(standalone),
             "--layout", "standalone", "--config-dir", str(cfg),
             "--artifact-root", str(artifacts), "--skills-dir", str(skills),
             "--provision", "--apply"],
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(applied.returncode, 0, applied.stdout + applied.stderr)
        self.assertIn("config=config-dir", applied.stdout)
        self.assertTrue(((artifacts / "current").resolve() / "config" / "coordinator-model.json").is_file())


if __name__ == "__main__":
    unittest.main()
