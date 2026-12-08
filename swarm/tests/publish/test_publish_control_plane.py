import io
import json
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from deploy import publish_control_plane as publisher


def write(path, text="x\n"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


class Fixture(unittest.TestCase):
    def setUp(self):
        self.directories = []

    def tearDown(self):
        for directory in self.directories:
            shutil.rmtree(directory, ignore_errors=True)

    def temporary(self):
        directory = tempfile.mkdtemp()
        self.directories.append(directory)
        return Path(directory)

    def source(self, stubs=True):
        root = self.temporary() / "orca_src"
        if stubs:
            write(root / "swarm-orca" / "orca" / "skills" / "orca-cli" / "SKILL.md",
                  "---\nname: orca-cli\n---\n")
            write(root / "swarm-orca" / "orca" / "skills" / "orchestration" / "SKILL.md",
                  "---\nname: orchestration\n---\n")
        write(root / "AGENTS.md")
        write(root / "swarm-private-integration.md")
        write(root / "workspaces.json", "{}\n")
        write(root / "workspace-directory-policy.md")
        write(root / "swarm-orca" / "NOTICE.md")
        write(root / "swarm-orca" / "LICENSE", "MIT License\n")
        write(root / "swarm-orca" / "orca" / "LICENSE", "MIT License\n")
        write(root / "swarm-orca" / "MIGRATION_STATUS.md")
        write(root / "swarm-orca" / "ARTIFACT.md", "# artifact\n")
        write(root / "swarm-orca" / "swarm" / "AGENTS.md", "# code layer\n")
        write(root / "swarm-orca" / "swarm" / "coordinator_launch.py")
        write(root / "swarm-orca" / "swarm" / "docs" / "entry-paths.md")
        write(root / "swarm-orca" / "swarm" / "tests" / "test_launch.py")
        write(root / "swarm-orca" / "swarm" / "__pycache__" / "launch.pyc")
        write(root / "swarm-orca" / "swarm" / ".pytest_cache" / "CACHEDIR.TAG")
        write(root / "swarm" / "coordinator-model.json", "{}\n")
        write(root / "swarm" / "docs" / "validation" / "report.md")
        write(root / "swarm" / "trials" / "trial.md")
        write(root / "swarm" / "__pycache__" / "model.pyc")
        write(root / "skills" / "runtime-selection.md")
        return root

    def plan_report(self, source):
        return publisher.plan(SimpleNamespace(source_root=str(source), artifact_root=None))


class PlanTests(Fixture):
    def test_plan_excludes_tests_caches_and_validation_and_counts_the_rest(self):
        report = self.plan_report(self.source())
        self.assertEqual(report["fileCount"], 16)
        self.assertIn("code/tests", report["excluded"])
        self.assertIn("private/docs/validation", report["excluded"])
        self.assertIn("private/trials", report["excluded"])
        self.assertNotIn("code/.pytest_cache/CACHEDIR.TAG", report["included"])
        self.assertNotIn("code/tests/test_launch.py", report["included"])
        self.assertIn("code/coordinator_launch.py", report["included"])

    def test_plan_carries_the_two_orca_stubs_into_code_skills(self):
        report = self.plan_report(self.source())
        self.assertIn("code/skills/orca-cli/SKILL.md", report["included"])
        self.assertIn("code/skills/orchestration/SKILL.md", report["included"])

    def test_the_mit_notices_travel_with_the_bytes_they_cover(self):
        report = self.plan_report(self.source())
        self.assertIn("LICENSE", report["included"])
        self.assertIn("LICENSE-orca", report["included"])

    def test_a_missing_stub_directory_is_refused(self):
        with self.assertRaises(publisher.Failure):
            self.plan_report(self.source(stubs=False))

    def test_the_byproduct_rule_is_shared_by_the_copy_side_and_the_verifier(self):
        # One function, two callers: every run-time byproduct the publisher refuses to copy is
        # also what verification must not demand back. Keeping this list explicit is the
        # regression guard for issue #201 — a new byproduct rule must be added here, not in one
        # side only.
        for relative in ("code/skills/auto-evolve/scripts/__pycache__/x.cpython-311.pyc",
                         "code/x.pyc", "code/x.pyo", "code/.pytest_cache/CACHEDIR.TAG",
                         "code/.mypy_cache/3.11/thing.json", "code/.ruff_cache/entry",
                         "code/.DS_Store", "code/__pycache__/y.pyc"):
            self.assertTrue(publisher.runtime_byproduct(relative), relative)
            self.assertTrue(publisher.skipped(relative, ()), relative)
        # VCS metadata stays copy-side only: running code inside an installed artifact never
        # creates `.git` or `.gitignore`, so verification must not silently ignore them.
        for relative in ("code/.git/HEAD", ".git/config", "code/.gitignore"):
            self.assertTrue(publisher.skipped(relative, ()), relative)
            self.assertFalse(publisher.runtime_byproduct(relative), relative)
        for relative in ("code/coordinator_launch.py", "code/extra.txt",
                         "private/trials/trial.md", "README.md"):
            self.assertFalse(publisher.runtime_byproduct(relative), relative)
        # The per-staging-rule excluded prefixes stay copy-side: the verifier has no such table,
        # and it must not start ignoring published documents because of one.
        self.assertTrue(publisher.skipped("private/docs/validation/report.md",
                                          ("private/docs/validation",)))
        self.assertFalse(publisher.runtime_byproduct("private/docs/validation/report.md"))

    def test_plan_is_read_only(self):
        source = self.source()
        before = sorted(path.as_posix() for path in source.rglob("*"))
        self.plan_report(source)
        self.assertEqual(before, sorted(path.as_posix() for path in source.rglob("*")))

    def test_the_entry_documents_come_from_the_layout_they_document(self):
        report = self.plan_report(self.source())
        self.assertIn("code/AGENTS.md", report["included"])
        self.assertIn("README.md", report["included"])

    def test_a_document_that_links_into_the_source_layout_is_refused(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "AGENTS.md",
              "[entry](swarm/docs/entry-paths.md)\n")
        with self.assertRaises(publisher.Failure) as caught:
            self.plan_report(source)
        self.assertIn("source-layout-link", str(caught.exception))
        self.assertIn("code/AGENTS.md -> swarm/docs/entry-paths.md", str(caught.exception))

    def test_a_link_that_resolves_inside_the_artifact_is_accepted(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "AGENTS.md",
              "[entry](docs/entry-paths.md) [up](../README.md)\n")
        self.assertIn("code/AGENTS.md", self.plan_report(source)["included"])

    def test_relative_spellings_of_a_dead_link_are_refused_too(self):
        for target in ("./swarm/docs/entry-paths.md", "../swarm/docs/entry-paths.md"):
            with self.subTest(target=target):
                source = self.source()
                write(source / "swarm-orca" / "swarm" / "AGENTS.md", "[x](%s)\n" % target)
                with self.assertRaises(publisher.Failure) as caught:
                    self.plan_report(source)
                self.assertIn("source-layout-link", str(caught.exception))

    def test_a_target_that_climbs_out_of_the_artifact_is_refused(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "AGENTS.md", "[x](../../README.md)\n")
        with self.assertRaises(publisher.Failure) as caught:
            self.plan_report(source)
        self.assertIn("outside the artifact", str(caught.exception))

    def test_a_reference_style_link_is_checked(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "AGENTS.md",
              "[entry][e]\n\n[e]: swarm/docs/entry-paths.md\n")
        with self.assertRaises(publisher.Failure) as caught:
            self.plan_report(source)
        self.assertIn("source-layout-link", str(caught.exception))

    def test_a_link_inside_a_fenced_block_is_not_a_link(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "AGENTS.md",
              "```markdown\n[example](swarm/docs/entry-paths.md)\n```\n")
        self.assertIn("code/AGENTS.md", self.plan_report(source)["included"])

    def test_a_link_that_is_only_documented_as_syntax_is_not_judged(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "AGENTS.md",
              "Use `](swarm/docs/x.md)` inside a span, not a link.\n")
        self.assertIn("code/AGENTS.md", self.plan_report(source)["included"])

    def test_the_published_layers_own_test_suite_is_an_excluded_target(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "docs" / "testing" / "reliability.md",
              "[case](../../tests/core/test_launch.py)\n")
        self.assertIn("code/docs/testing/reliability.md", self.plan_report(source)["included"])

    def test_a_reference_into_an_excluded_tree_is_allowed(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "AGENTS.md",
              "[test](../../tests/test_launch.py) [upstream](../../orca/docs/x.md)\n")
        self.assertIn("code/AGENTS.md", self.plan_report(source)["included"])

    def test_a_document_that_is_not_utf8_is_refused(self):
        source = self.source()
        (source / "swarm-orca" / "swarm" / "AGENTS.md").write_bytes(b"[x](docs/\xff.md)\n")
        with self.assertRaises(publisher.Failure) as caught:
            self.plan_report(source)
        self.assertIn("document-not-utf8", str(caught.exception))

    def test_each_staged_tree_is_exempt_from_the_in_place_check(self):
        source = self.source()
        write(source / "AGENTS.md", "[ledger](swarm/ledger.md)\n")
        write(source / "swarm" / "artifact-storage.md", "[ledger](../swarm/ledger.md)\n")
        write(source / "skills" / "runtime-selection.md", "[policy](../../swarm/x.md)\n")
        report = self.plan_report(source)
        for name in ("workspace/AGENTS.md", "private/artifact-storage.md",
                     "overlay/runtime-selection.md"):
            self.assertIn(name, report["included"])

    def test_build_id_is_content_addressed(self):
        source = self.source()
        first = self.plan_report(source)["buildId"]
        self.assertRegex(first, r"^[0-9a-f]{12}$")
        self.assertEqual(first, self.plan_report(source)["buildId"])
        write(source / "swarm-orca" / "swarm" / "coordinator_launch.py", "changed\n")
        self.assertNotEqual(first, self.plan_report(source)["buildId"])


class SuperprojectDeclarationTests(Fixture):
    """A source root that is deliberately a plain directory must still publish as a pin.

    The public checkout keeps a commit; the private deploy inputs are bound by the content
    digest that already derives the buildId. Declaring `none` therefore changes what the pin
    names, it does not remove the pin.
    """

    COMMIT = "b" * 40

    def public_checkout(self, commit=COMMIT, status=""):
        def run(root, relative, *args):
            if relative != "swarm-orca":
                return None
            if args == ("rev-parse", "HEAD"):
                return commit
            if args == ("rev-parse", "--abbrev-ref", "HEAD"):
                return "main"
            if args and args[0] == "status":
                return status
            return None
        return run

    def test_auto_mode_reports_a_plain_directory_as_unpinned(self):
        with mock.patch.object(publisher, "git", return_value=None):
            state = publisher.source_state(Path("/plain-root"), "auto")
        self.assertTrue(state["unpinned"])
        self.assertIsNone(state["dirty"])
        self.assertNotIn("superproject", state)

    def test_none_mode_pins_swarm_orca_and_records_no_commit_for_the_root(self):
        with mock.patch.object(publisher, "git", side_effect=self.public_checkout()):
            state = publisher.source_state(Path("/plain-root"), "none")
        self.assertFalse(state["unpinned"])
        self.assertFalse(state["dirty"])
        self.assertIsNone(state["orcaSrcCommit"])
        self.assertIsNone(state["orcaSrcBranch"])
        self.assertEqual(state["swarmOrcaCommit"], self.COMMIT)
        self.assertEqual(state["superproject"], "none")
        self.assertEqual(state["superprojectNote"], "no-root-.git")
        self.assertEqual(state["privateInputs"], "content-digest")

    def test_none_mode_queries_the_root_only_to_prove_it_is_not_a_checkout(self):
        asked = []

        def run(root, relative, *args):
            asked.append((relative, args))
            if args == ("rev-parse", "HEAD"):
                return self.COMMIT if relative == "swarm-orca" else None
            return ""

        with mock.patch.object(publisher, "git", side_effect=run):
            publisher.source_state(Path("/plain-root"), "none")
        root_calls = [args for relative, args in asked if relative == "."]
        # One probe, and only the guard: no branch read, no status — the root is not described.
        self.assertEqual(root_calls, [("rev-parse", "HEAD")])
        self.assertIn("swarm-orca", {relative for relative, _ in asked})

    def test_none_mode_is_refused_on_a_root_that_can_be_described(self):
        with mock.patch.object(publisher, "git", return_value="a" * 40):
            with self.assertRaises(publisher.Failure) as caught:
                publisher.source_state(Path("/pinned-root"), "none")
        self.assertIn("source-superproject-present", str(caught.exception))

    def test_none_mode_still_reports_a_public_checkout_git_cannot_describe(self):
        with mock.patch.object(publisher, "git", return_value=None):
            state = publisher.source_state(Path("/plain-root"), "none")
        self.assertTrue(state["unpinned"])

    def test_none_mode_still_sees_a_dirty_public_checkout(self):
        def run(root, relative, *args):
            if args == ("rev-parse", "HEAD"):
                return None if relative == "." else self.COMMIT
            if args and args[0] == "status":
                return " M swarm/skills/swarm-orchestration/SKILL.md" if relative == "swarm-orca" \
                    else None
            return None

        with mock.patch.object(publisher, "git", side_effect=run):
            state = publisher.source_state(Path("/plain-root"), "none")
        self.assertTrue(state["dirty"])
        self.assertEqual(state["dirtyPaths"], [" M swarm/skills/swarm-orchestration/SKILL.md"])
        with self.assertRaises(publisher.Failure) as caught:
            publisher.require_publishable(state, allow_dirty=False, allow_unpinned=False)
        self.assertIn("source-dirty", str(caught.exception))

    def test_a_surviving_git_directory_is_recorded_not_hidden(self):
        root = self.temporary()
        (root / ".git").mkdir()
        with mock.patch.object(publisher, "git", return_value=None):
            state = publisher.source_state(root, "none")
        self.assertEqual(state["superprojectNote"], "root-.git-undescribable")

    def test_the_commit_shaped_provenance_is_unchanged(self):
        # Artifacts published before this rule must keep recomputing to their historical buildId,
        # so the legacy provenance shape is pinned here, not only in the docs.
        legacy = {"orcaSrcCommit": "a", "swarmOrcaCommit": "b", "dirty": False,
                  "unpinned": False}
        self.assertEqual(publisher.provenance(legacy),
                         {"orcaSrcCommit": "a", "swarmOrcaCommit": "b", "dirty": False,
                          "unpinned": False, "copyRuleVersion": publisher.COPY_RULE_VERSION})

    def test_none_mode_provenance_carries_how_the_pin_is_bound(self):
        with mock.patch.object(publisher, "git", side_effect=self.public_checkout()):
            state = publisher.source_state(Path("/plain-root"), "none")
        source = publisher.provenance(state)
        self.assertEqual(source["superproject"], "none")
        self.assertEqual(source["privateInputs"], "content-digest")
        self.assertIsNone(source["orcaSrcCommit"])

    def test_none_mode_publishes_an_artifact_that_verifies_as_a_pin(self):
        artifacts = self.temporary()
        source = self.source()
        with mock.patch.object(publisher, "git", side_effect=self.public_checkout()):
            self.assertEqual(publisher.main(["publish", "--source-root", str(source),
                                             "--artifact-root", str(artifacts),
                                             "--source-superproject", "none"]), 0)
        artifact = next(path for path in artifacts.iterdir()
                        if path.is_dir() and not path.is_symlink())
        identity = json.loads((artifact / publisher.IDENTITY).read_text(encoding="utf-8"))
        self.assertFalse(identity["source"]["unpinned"])
        self.assertFalse(identity["source"]["dirty"])
        self.assertIsNone(identity["source"]["orcaSrcCommit"])
        self.assertEqual(identity["source"]["superproject"], "none")
        self.assertEqual(identity["source"]["swarmOrcaCommit"], self.COMMIT)
        self.assertEqual(publisher.main(["verify", "--artifact", str(artifact)]), 0)
        self.assertEqual(publisher.inspect_artifact(artifact)["identityKind"], "provenance")

    def test_the_flag_needs_a_known_mode(self):
        with self.assertRaises(SystemExit) as caught:
            publisher.main(["plan", "--source-root", str(self.source()),
                            "--source-superproject", "sometimes"])
        self.assertEqual(caught.exception.code, 2)


class PublishTests(Fixture):
    def setUp(self):
        super().setUp()
        self.artifacts = self.temporary()

    def publish(self, source, *extra):
        return publisher.main(["publish", "--source-root", str(source),
                               "--artifact-root", str(self.artifacts)] + list(extra))

    def artifact_directories(self):
        return [path for path in self.artifacts.iterdir()
                if path.is_dir() and not path.is_symlink()]

    def test_publish_requires_an_artifact_root(self):
        with self.assertRaises(SystemExit) as caught:
            publisher.main(["publish", "--source-root", str(self.source())])
        self.assertEqual(caught.exception.code, 2)

    def test_unpinned_source_is_refused_until_allowed(self):
        source = self.source()
        self.assertEqual(self.publish(source), publisher.EXIT_PRECONDITION)
        self.assertEqual(list(self.artifacts.iterdir()), [])
        self.assertEqual(self.publish(source, "--allow-unpinned-source"), 0)

    def test_dirty_source_is_refused_until_allowed(self):
        state = {"sourceRoot": "s", "orcaSrcCommit": "a", "orcaSrcBranch": "b",
                 "swarmOrcaCommit": "c", "swarmOrcaBranch": "d",
                 "dirty": True, "dirtyPaths": ["M docs/README.md"], "unpinned": False}
        with mock.patch.object(publisher, "source_state", return_value=state):
            self.assertEqual(self.publish(self.source()), publisher.EXIT_PRECONDITION)
            self.assertEqual(list(self.artifacts.iterdir()), [])
            self.assertEqual(self.publish(self.source(), "--allow-dirty"), 0)

    def test_publish_writes_identity_and_manifest_and_switches_the_pointer(self):
        pointer = self.artifacts / "current"
        self.assertEqual(self.publish(self.source(), "--allow-unpinned-source",
                                      "--switch-pointer", str(pointer)), 0)
        artifact = self.artifact_directories()[0]
        identity = json.loads((artifact / publisher.IDENTITY).read_text(encoding="utf-8"))
        self.assertEqual(identity["artifact"], publisher.ARTIFACT)
        self.assertEqual(identity["installDir"], str(artifact.resolve()))
        self.assertTrue(identity["source"]["unpinned"])
        self.assertEqual(identity["copyRuleVersion"], 7)
        self.assertEqual(len((artifact / publisher.MANIFEST).read_text().splitlines()), 16)
        self.assertFalse((artifact / "code" / "tests").exists())
        self.assertEqual(pointer.resolve(), artifact.resolve())
        self.assertEqual(publisher.main(["verify", "--artifact", str(artifact)]), 0)

    def test_the_identity_binds_the_source_state(self):
        clean = {"sourceRoot": "s", "orcaSrcCommit": "a", "orcaSrcBranch": "b",
                 "swarmOrcaCommit": "c", "swarmOrcaBranch": "d",
                 "dirty": False, "dirtyPaths": [], "unpinned": False}
        dirty = dict(clean, dirty=True, dirtyPaths=["M docs/README.md"])
        source = self.source()
        with mock.patch.object(publisher, "source_state", return_value=clean):
            self.assertEqual(self.publish(source), 0)
        with mock.patch.object(publisher, "source_state", return_value=dirty):
            self.assertEqual(self.publish(source, "--allow-dirty"), 0,
                             "different provenance must not collide")
        names = sorted(path.name for path in self.artifact_directories())
        self.assertEqual(len(names), 2)
        self.assertNotEqual(names[0], names[1])

    def test_a_rewritten_dirty_flag_is_detected(self):
        self.assertEqual(self.publish(self.source(), "--allow-unpinned-source"), 0)
        artifact = self.artifact_directories()[0]
        path = artifact / publisher.IDENTITY
        identity = json.loads(path.read_text(encoding="utf-8"))
        self.assertIsNone(identity["source"]["dirty"])
        identity["source"]["dirty"] = True
        path.write_text(json.dumps(identity), encoding="utf-8")
        self.assertEqual(publisher.main(["verify", "--artifact", str(artifact)]),
                         publisher.EXIT_PRECONDITION)

    def test_a_legacy_content_only_identity_is_reported_not_trusted(self):
        self.assertEqual(self.publish(self.source(), "--allow-unpinned-source"), 0)
        artifact = self.artifact_directories()[0]
        manifest = publisher.read_manifest(artifact)
        legacy = publisher.legacy_build_id(manifest)
        renamed = artifact.with_name("%s-%s" % (publisher.ARTIFACT, legacy))
        artifact.rename(renamed)
        path = renamed / publisher.IDENTITY
        identity = json.loads(path.read_text(encoding="utf-8"))
        identity["buildId"] = legacy
        identity["copyRuleVersion"] = 2
        identity["installDir"] = str(renamed)
        path.write_text(json.dumps(identity), encoding="utf-8")
        self.assertEqual(publisher.main(["verify", "--artifact", str(renamed)]), 0)
        report = publisher.inspect_artifact(renamed)
        self.assertEqual(report["identityKind"], "legacy-content-only")

    def test_publish_refuses_an_existing_artifact(self):
        source = self.source()
        self.assertEqual(self.publish(source, "--allow-unpinned-source"), 0)
        self.assertEqual(self.publish(source, "--allow-unpinned-source"),
                         publisher.EXIT_PRECONDITION)

    def test_a_failure_after_copying_retains_the_staging_tree(self):
        source = self.source()
        self.assertEqual(self.publish(source, "--allow-unpinned-source"), 0)
        before = sorted(path.name for path in self.artifacts.iterdir())
        self.assertEqual(self.publish(source, "--allow-unpinned-source"),
                         publisher.EXIT_PRECONDITION)
        after = sorted(path.name for path in self.artifacts.iterdir())
        self.assertEqual(len(after), len(before) + 1)
        self.assertTrue(any(name.startswith(".%s-staging-" % publisher.ARTIFACT)
                            for name in after))

    def test_the_artifact_entry_documents_are_the_staged_originals(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "AGENTS.md", "# code layer\nbody\n")
        write(source / "swarm-orca" / "ARTIFACT.md", "# artifact\nbody\n")
        self.assertEqual(self.publish(source, "--allow-unpinned-source"), 0)
        artifact = self.artifact_directories()[0]
        self.assertEqual((artifact / "code" / "AGENTS.md").read_text(),
                         "# code layer\nbody\n")
        self.assertEqual((artifact / "README.md").read_text(), "# artifact\nbody\n")
        self.assertFalse((artifact / "AGENTS.md").exists())

    def test_publish_writes_nothing_when_a_document_links_into_the_source_layout(self):
        source = self.source()
        write(source / "swarm-orca" / "swarm" / "AGENTS.md", "[x](swarm/README.md)\n")
        self.assertEqual(self.publish(source, "--allow-unpinned-source"),
                         publisher.EXIT_PRECONDITION)
        self.assertEqual(list(self.artifacts.iterdir()), [])

    def test_a_symbolic_link_in_the_source_is_refused(self):
        source = self.source()
        outside = self.temporary() / "secret.txt"
        write(outside)
        (source / "swarm-orca" / "swarm" / "linked.py").symlink_to(outside)
        self.assertEqual(self.publish(source, "--allow-unpinned-source"),
                         publisher.EXIT_PRECONDITION)
        self.assertEqual(list(self.artifacts.iterdir()), [])

    def test_the_executable_bit_survives_the_copy(self):
        source = self.source()
        script = source / "swarm-orca" / "swarm" / "deploy-script.sh"
        write(script, "#!/bin/sh\n")
        script.chmod(0o755)
        self.assertEqual(self.publish(source, "--allow-unpinned-source"), 0)
        artifact = self.artifact_directories()[0]
        self.assertEqual((artifact / "code" / "deploy-script.sh").stat().st_mode & 0o777, 0o755)
        self.assertEqual((artifact / "code" / "coordinator_launch.py").stat().st_mode & 0o777, 0o644)

    def test_private_files_do_not_inherit_the_umask(self):
        self.assertEqual(self.publish(self.source(), "--allow-unpinned-source"), 0)
        artifact = self.artifact_directories()[0]
        self.assertEqual((artifact / "private" / "coordinator-model.json").stat().st_mode & 0o777,
                         0o640)
        self.assertEqual((artifact / "private").stat().st_mode & 0o777, 0o750)
        self.assertEqual((artifact / "code" / "coordinator_launch.py").stat().st_mode & 0o777,
                         0o644)
        self.assertEqual((artifact / publisher.MANIFEST).stat().st_mode & 0o777, 0o644)


class VerifyTests(Fixture):
    def setUp(self):
        super().setUp()
        self.artifacts = self.temporary()
        self.assertEqual(publisher.main(["publish", "--source-root", str(self.source()),
                                         "--artifact-root", str(self.artifacts),
                                         "--allow-unpinned-source"]), 0)
        self.artifact = next(path for path in self.artifacts.iterdir()
                             if path.is_dir() and not path.is_symlink())

    def verify(self, artifact=None):
        return publisher.main(["verify", "--artifact", str(artifact or self.artifact)])

    def verify_output(self, artifact=None):
        """(exit code, stderr) for one verify run, so a refusal reason can be asserted."""
        stream = io.StringIO()
        with redirect_stderr(stream):
            code = self.verify(artifact)
        return code, stream.getvalue()

    def test_verify_accepts_a_freshly_published_artifact(self):
        self.assertEqual(self.verify(), 0)

    def test_verify_rejects_a_changed_file(self):
        write(self.artifact / "code" / "coordinator_launch.py", "tampered\n")
        self.assertEqual(self.verify(), publisher.EXIT_PRECONDITION)

    def test_verify_rejects_a_missing_file(self):
        (self.artifact / "private" / "coordinator-model.json").unlink()
        self.assertEqual(self.verify(), publisher.EXIT_PRECONDITION)

    def test_verify_rejects_an_extra_file(self):
        write(self.artifact / "code" / "injected.py")
        self.assertEqual(self.verify(), publisher.EXIT_PRECONDITION)

    def test_verify_rejects_a_changed_identity_build_id(self):
        path = self.artifact / publisher.IDENTITY
        identity = json.loads(path.read_text(encoding="utf-8"))
        identity["buildId"] = "000000000000"
        path.write_text(json.dumps(identity), encoding="utf-8")
        self.assertEqual(self.verify(), publisher.EXIT_PRECONDITION)

    def test_verify_rejects_a_changed_included_list(self):
        path = self.artifact / publisher.IDENTITY
        identity = json.loads(path.read_text(encoding="utf-8"))
        identity["included"].append("code/not-copied.py")
        path.write_text(json.dumps(identity), encoding="utf-8")
        self.assertEqual(self.verify(), publisher.EXIT_PRECONDITION)

    def test_verify_rejects_a_symbolic_link_inside_the_artifact(self):
        (self.artifact / "code" / "linked.py").symlink_to("/etc/hostname")
        self.assertEqual(self.verify(), publisher.EXIT_PRECONDITION)

    def test_verify_ignores_run_time_byproducts_that_land_inside_the_artifact(self):
        # Exactly what issue #201 reports: an agent ran `python3 <artifact>/.../rpc.py` without
        # `-B`, so CPython wrote a `.pyc` next to the script. The artifact's own bytes did not
        # change, and neither may its identity.
        before = publisher.inspect_artifact(self.artifact)
        write(self.artifact / "code" / "skills" / "auto-evolve" / "scripts" / "__pycache__"
              / "launch_delivery.cpython-311.pyc", "bytecode\n")
        write(self.artifact / "code" / "foo.pyc", "bytecode\n")
        write(self.artifact / "code" / "foo.pyo", "bytecode\n")
        write(self.artifact / "private" / ".pytest_cache" / "CACHEDIR.TAG",
              "Signature: 8a477f597d28d172789f06886806bc55\n")
        write(self.artifact / ".mypy_cache" / "3.11" / "thing.json", "{}\n")
        write(self.artifact / ".ruff_cache" / "entry", "x\n")
        write(self.artifact / "code" / ".DS_Store", "byproduct\n")
        after = publisher.inspect_artifact(self.artifact)
        self.assertEqual(after["buildId"], before["buildId"])
        self.assertEqual(after["fileCount"], before["fileCount"])
        self.assertEqual(self.verify(), 0)

    def test_a_symbolic_link_inside_a_run_time_byproduct_is_not_the_artifact_identity(self):
        # The byproduct rule is judged before `symlink-in-artifact`, deliberately: a path the
        # publisher would never copy takes no part in identity. A `.pyc` directory is not worth
        # failing the whole artifact over — the refusal below is unchanged for everything else.
        link = self.artifact / "code" / "__pycache__" / "linked.pyc"
        link.parent.mkdir(parents=True)
        link.symlink_to("/etc/hostname")
        self.assertEqual(self.verify(), 0)

    def test_a_byproduct_does_not_mask_a_missing_manifest_entry(self):
        write(self.artifact / "code" / "foo.pyc", "bytecode\n")
        (self.artifact / "private" / "coordinator-model.json").unlink()
        code, output = self.verify_output()
        self.assertEqual(code, publisher.EXIT_PRECONDITION)
        self.assertIn("manifest-mismatch: missing=", output)
        self.assertIn("private/coordinator-model.json", output)

    def test_a_byproduct_does_not_mask_a_changed_manifest_entry(self):
        write(self.artifact / "code" / "foo.pyc", "bytecode\n")
        write(self.artifact / "code" / "coordinator_launch.py", "tampered\n")
        code, output = self.verify_output()
        self.assertEqual(code, publisher.EXIT_PRECONDITION)
        self.assertIn("changed=['code/coordinator_launch.py']", output)

    def test_an_extra_file_that_is_not_a_byproduct_is_still_refused(self):
        # The relaxation is a named byproduct rule, not general tolerance: `code/extra.txt` is
        # reported even with a `.pyc` beside it, so the ignore cannot swallow real additions.
        write(self.artifact / "code" / "extra.txt", "x\n")
        write(self.artifact / "code" / "foo.pyc", "bytecode\n")
        code, output = self.verify_output()
        self.assertEqual(code, publisher.EXIT_PRECONDITION)
        self.assertIn("missing=[] extra=['code/extra.txt'] changed=[]", output)

    def test_vcs_metadata_dropped_into_an_artifact_is_still_refused(self):
        # `.git` and `.gitignore` are copy-side exclusions, not run-time byproducts.
        write(self.artifact / "code" / ".git" / "HEAD", "ref: refs/heads/main\n")
        write(self.artifact / "code" / ".gitignore", "*.pyc\n")
        code, output = self.verify_output()
        self.assertEqual(code, publisher.EXIT_PRECONDITION)
        self.assertIn("manifest-mismatch: missing=[] extra=['code/.git/HEAD', 'code/.gitignore']",
                      output)

    def test_a_symbolic_link_inside_dot_git_is_still_refused(self):
        link = self.artifact / "code" / ".git" / "linked"
        link.parent.mkdir(parents=True)
        link.symlink_to("/etc/hostname")
        code, output = self.verify_output()
        self.assertEqual(code, publisher.EXIT_PRECONDITION)
        self.assertIn("symlink-in-artifact: code/.git/linked", output)

    def test_verify_rejects_a_renamed_artifact_directory(self):
        renamed = self.artifacts / "renamed"
        self.artifact.rename(renamed)
        self.assertEqual(self.verify(renamed), publisher.EXIT_PRECONDITION)

    def test_verify_rejects_a_relocated_artifact(self):
        moved = self.temporary() / "elsewhere"
        shutil.copytree(self.artifact, moved)
        self.assertEqual(self.verify(moved), publisher.EXIT_PRECONDITION)


class StandaloneAndPortabilityTests(Fixture):
    COMMIT = "d" * 40

    def standalone_source(self):
        root = self.temporary() / "swarm-orca"
        write(root / "orca" / "skills" / "orca-cli" / "SKILL.md", "---\nname: orca-cli\n---\n")
        write(root / "orca" / "skills" / "orchestration" / "SKILL.md", "---\nname: orchestration\n---\n")
        write(root / "LICENSE", "MIT License\n")
        write(root / "orca" / "LICENSE", "MIT License\n")
        write(root / "NOTICE.md")
        write(root / "MIGRATION_STATUS.md")
        write(root / "ARTIFACT.md", "# artifact\n")
        write(root / "swarm" / "AGENTS.md", "# code layer\n")
        write(root / "swarm" / "coordinator_launch.py")
        write(root / "swarm" / "coordinator-model.json", "{}\n")
        write(root / "swarm" / "worker-model-profiles.json", "{}\n")
        write(root / "swarm" / "tests" / "test_launch.py")
        write(root / "swarm" / "__pycache__" / "launch.pyc")
        return root

    def clean_git(self, commit=COMMIT):
        def run(root, relative, *args):
            if args == ("rev-parse", "HEAD"):
                return commit
            if args == ("rev-parse", "--abbrev-ref", "HEAD"):
                return "main"
            if args and args[0] == "status":
                return ""
            return None
        return run

    def test_standalone_plan_and_publish_without_private_workspace(self):
        source = self.standalone_source()
        artifacts = self.temporary()
        with mock.patch.object(publisher, "git", side_effect=self.clean_git()):
            self.assertEqual(
                publisher.main(["publish", "--layout", "standalone",
                                "--source-root", str(source),
                                "--artifact-root", str(artifacts)]),
                0,
            )
        artifact = next(p for p in artifacts.iterdir() if p.is_dir() and not p.is_symlink())
        identity = json.loads((artifact / publisher.IDENTITY).read_text(encoding="utf-8"))
        self.assertEqual(identity["source"]["layout"], "standalone")
        self.assertEqual(identity["source"]["configSource"], "public-baseline")
        self.assertIsNone(identity["source"]["orcaSrcCommit"])
        self.assertEqual(identity["source"]["swarmOrcaCommit"], self.COMMIT)
        self.assertFalse(identity["source"]["unpinned"])
        self.assertFalse(identity["source"]["dirty"])
        self.assertFalse((artifact / "private").exists())
        self.assertFalse((artifact / "overlay").exists())
        self.assertEqual(publisher.main(["verify", "--artifact", str(artifact)]), 0)
        self.assertEqual(publisher.inspect_artifact(artifact)["identityKind"], "provenance")

    def test_standalone_with_config_dir_ships_config_with_restricted_modes(self):
        source = self.standalone_source()
        cfg = self.temporary() / "local-config"
        write(cfg / "coordinator-model.json", '{"model": "local"}\n')
        write(cfg / "worker-model-profiles.json", '{"profiles": {}}\n')
        artifacts = self.temporary()
        with mock.patch.object(publisher, "git", side_effect=self.clean_git()):
            self.assertEqual(
                publisher.main(["publish", "--layout", "standalone",
                                "--source-root", str(source),
                                "--config-dir", str(cfg),
                                "--artifact-root", str(artifacts)]),
                0,
            )
        artifact = next(p for p in artifacts.iterdir() if p.is_dir() and not p.is_symlink())
        identity = json.loads((artifact / publisher.IDENTITY).read_text(encoding="utf-8"))
        self.assertEqual(identity["source"]["configSource"], "config-dir")
        self.assertIn("config/coordinator-model.json", identity["included"])
        self.assertEqual((artifact / "config").stat().st_mode & 0o777, 0o750)
        self.assertEqual((artifact / "config" / "coordinator-model.json").stat().st_mode & 0o777,
                         0o640)
        self.assertEqual(publisher.main(["verify", "--artifact", str(artifact)]), 0)

    def test_config_dir_is_refused_in_workspace_layout(self):
        cfg = self.temporary() / "cfg"
        cfg.mkdir()
        self.assertEqual(
            publisher.main(["plan", "--source-root", str(self.source()),
                            "--config-dir", str(cfg)]),
            publisher.EXIT_PRECONDITION,
        )

    def test_standalone_refuses_source_superproject_none(self):
        self.assertEqual(
            publisher.main(["plan", "--layout", "standalone",
                            "--source-root", str(self.standalone_source()),
                            "--source-superproject", "none"]),
            publisher.EXIT_PRECONDITION,
        )

    def test_tampering_layout_in_identity_is_detected(self):
        source = self.standalone_source()
        artifacts = self.temporary()
        with mock.patch.object(publisher, "git", side_effect=self.clean_git()):
            self.assertEqual(
                publisher.main(["publish", "--layout", "standalone",
                                "--source-root", str(source),
                                "--artifact-root", str(artifacts)]),
                0,
            )
        artifact = next(p for p in artifacts.iterdir() if p.is_dir() and not p.is_symlink())
        identity_path = artifact / publisher.IDENTITY
        identity = json.loads(identity_path.read_text(encoding="utf-8"))
        del identity["source"]["layout"]
        identity_path.write_text(json.dumps(identity), encoding="utf-8")
        self.assertEqual(publisher.main(["verify", "--artifact", str(artifact)]),
                         publisher.EXIT_PRECONDITION)

    def test_switch_pointer_through_symlinked_parent_produces_valid_relative_link(self):
        real_root = self.temporary() / "real-artifacts"
        real_root.mkdir()
        alias_root = self.temporary() / "alias-artifacts"
        alias_root.symlink_to(real_root, target_is_directory=True)
        pointer = alias_root / "current"
        self.assertEqual(
            publisher.main(["publish", "--source-root", str(self.source()),
                            "--artifact-root", str(alias_root),
                            "--allow-unpinned-source",
                            "--switch-pointer", str(pointer)]),
            0,
        )
        artifact = next(p for p in real_root.iterdir() if p.is_dir() and not p.is_symlink())
        self.assertEqual(pointer.resolve(), artifact.resolve())
        self.assertEqual(pointer.readlink().as_posix(), artifact.name)

    def test_historical_v6_workspace_artifact_still_verifies(self):
        artifacts = self.temporary()
        self.assertEqual(
            publisher.main(["publish", "--source-root", str(self.source()),
                            "--artifact-root", str(artifacts),
                            "--allow-unpinned-source"]),
            0,
        )
        artifact = next(p for p in artifacts.iterdir() if p.is_dir() and not p.is_symlink())
        manifest = publisher.read_manifest(artifact)
        identity_path = artifact / publisher.IDENTITY
        identity = json.loads(identity_path.read_text(encoding="utf-8"))
        v6_id = publisher.build_id(manifest, publisher.provenance(identity["source"], 6))
        v6_dir = artifacts / ("%s-%s" % (publisher.ARTIFACT, v6_id))
        artifact.rename(v6_dir)
        identity.update(buildId=v6_id, copyRuleVersion=6, installDir=str(v6_dir.resolve()))
        (v6_dir / publisher.IDENTITY).write_text(json.dumps(identity), encoding="utf-8")
        self.assertEqual(publisher.main(["verify", "--artifact", str(v6_dir)]), 0)


if __name__ == "__main__":
    unittest.main()
