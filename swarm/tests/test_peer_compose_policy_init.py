"""Tests for deploy/peer_compose_policy_init.py (issue #187).

The subject is a generator, so most assertions are about refusal: a placeholder, a relative path, a
missing archive directory, a digest of the wrong length, a scheduler that still speaks
`inputSchema: 1`, a preset with no pinned model, a grant record that no longer hashes to its pin.
Each one asserts the exit class *and* the field path, because "invalid" without a field is exactly
the `policy_invalid` experience the tool exists to replace.
"""

import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from deploy import peer_compose_policy_init as tool

DOC = Path(__file__).resolve().parent.parent / "docs/design/peer-task-launch/m0-contracts.md"

OBJECTIVE = "让 kernel 的调度器在 4 个 Worker 下最快收敛"
GRANT_ID = "6f0a4e2c-2c4b-4a1f-9d3c-1b2a3c4d5e6f"

PRESET = {
    "presetId": "kernel-default",
    "label": "kernel default",
    "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
    "peers": {"max": 4, "suggested": 2},
    "boardSuggested": True,
    "durationMinutes": {"suggested": 60, "max": 240},
    "limits": {"controllerLimit": 2, "launchSkewMs": 30000, "startupTimeoutMs": 120000,
               "stopGraceMs": 30000, "evaluatorDrainMs": 60000},
    "budget": {"maxSubmissions": 12, "maxCostUnits": None},
    "evaluator": None,
    "selection": {"direction": "maximize",
                  "tieBreak": ["earliestAccepted", "candidateSha256"]},
}


def run(*argv):
    """Invoke the CLI in process; return (exit code, stdout, stderr)."""
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = tool.main([str(value) for value in argv])
    return code, out.getvalue(), err.getvalue()


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def git(directory, *args):
    completed = subprocess.run(["git", "-C", str(directory), *args],
                               capture_output=True, text=True)
    if completed.returncode != 0:
        raise AssertionError(completed.stderr)
    return completed.stdout.strip()


class Fixture(unittest.TestCase):
    """One host-shaped directory: a git checkout, a persistent archive root, a pinned scheduler."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="peer-compose-policy-")).resolve()
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.workspace = self.root / "workspaces"
        self.archive = self.root / "archive"
        self.repo = self.root / "repo"
        for directory in (self.workspace, self.archive, self.repo):
            directory.mkdir(parents=True)
        git(self.repo, "init", "-q", "-b", "main")
        git(self.repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
            "commit", "-q", "--allow-empty", "-m", "base")
        self.head = git(self.repo, "rev-parse", "HEAD")

        self.scheduler = self.root / "scheduler-policy.json"
        self.write_json(self.scheduler, {
            "schemaVersion": 1,
            "peerTrialScheduler": {"command": "/bin/true", "args": [], "inputSchema": 2},
            "controlPlane": {"url": "http://127.0.0.1:9/",
                             "bearerFile": str(self.root / "bearer")},
        })
        (self.root / "bearer").write_text("not-a-real-bearer\n", encoding="utf-8")

        self.preset = self.root / "preset.json"
        self.write_json(self.preset, PRESET)

        self.grant = self.root / "grant-record.json"
        self.write_json(self.grant, {
            "schemaVersion": 1,
            "kind": "start_grant",
            "grantId": GRANT_ID,
            "objectiveText": OBJECTIVE,
            "objectiveHash": tool.objective_hash(OBJECTIVE),
            "taskSource": {"path": str(self.root / "task.json"), "sha256": "d" * 64},
            "authorizationRefs": [],
            "maxWorkers": 4,
            "repos": [{"repoId": "repo-a", "worktreeIds": None}],
            "writableRoots": ["/tmp"],
            "spend": {"kind": "none"},
            "deadline": "2999-01-01T00:00:00+00:00",
            "mintedAt": "2026-01-01T00:00:00+00:00",
            "executionAuthorized": False,
        })

    def write_json(self, path, document):
        path.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n",
                        encoding="utf-8")

    def policy(self, **overrides):
        """A structurally complete policy that these tests mutate one field at a time."""
        document = {
            "schemaVersion": 1,
            "policyId": "host-a",
            "archiveRoot": str(self.archive),
            "schedulerPolicies": [{"path": str(self.scheduler),
                                   "sha256": sha256(self.scheduler)}],
            "repos": [{"repoId": "repo-a", "repoPath": str(self.repo),
                       "workspaceRoot": str(self.workspace), "scaffoldSha": self.head}],
            "presets": [PRESET],
            "approvedGrants": [{"grantId": GRANT_ID,
                                "record": {"path": str(self.grant),
                                           "sha256": sha256(self.grant)}}],
        }
        document.update(overrides)
        return document

    def candidates(self, *entries):
        path = self.root / "candidates.json"
        self.write_json(path, list(entries))
        return path

    def check(self, document, *extra):
        path = self.root / "policy.json"
        self.write_json(path, document)
        return run("--check", path, *extra)

    def generate(self, *extra, output=None):
        argv = ["--policy-id", "host-a",
                "--archive-root", self.archive,
                "--scheduler-policy", self.scheduler,
                "--repo", f"repo-a={self.repo}"]
        argv.extend(extra)
        if output is not None:
            argv.extend(["--output", output])
        return run(*argv)


class ObjectiveHashTest(unittest.TestCase):
    def test_matches_the_mint_side_rule(self):
        from start_grant import objective_hash as mint_side

        for text in ("plain", OBJECTIVE, 'quote " and \\ backslash', ""):
            self.assertEqual(tool.objective_hash(text), mint_side(text))


class GenerationTest(Fixture):
    def test_minimal_policy_is_what_its_own_check_accepts(self):
        code, out, err = self.generate()
        self.assertEqual(code, 0, err)
        document = json.loads(out)
        self.assertEqual(document["schemaVersion"], 1)
        self.assertEqual(document["archiveRoot"], str(self.archive))
        # #188 has landed: the default omits the two host-derived paths.
        self.assertEqual(document["repos"], [{"repoId": "repo-a", "scaffoldSha": None}])
        self.assertEqual(document["presets"], [])
        self.assertEqual(document["approvedGrants"], [])
        self.assertIn("repo_registry_unavailable", err)
        self.assertIn("scaffold_missing", err)
        self.assertIn("preset_unknown", err)
        self.assertIn("grant_missing", err)
        # The digest is computed, not hand-written.
        self.assertEqual(document["schedulerPolicies"][0]["sha256"],
                         sha256(self.scheduler))

        path = self.root / "written.json"
        code, _, err = self.generate("--write", output=path)
        self.assertEqual(code, 0, err)
        code, out, err = run("--check", path)
        self.assertEqual(code, 0, out + err)
        self.assertIn("verdict: usable", out)

    def test_dry_run_is_byte_identical(self):
        first = self.generate()
        second = self.generate()
        self.assertEqual(first[0], 0, first[2])
        self.assertEqual(first[1], second[1])
        self.assertFalse((self.root / "written.json").exists())
        self.assertIn("dry run", first[2])

    def test_write_is_idempotent_and_refuses_a_different_file(self):
        path = self.root / "written.json"
        code, _, err = self.generate("--write", output=path)
        self.assertEqual(code, 0, err)
        before = path.read_bytes()
        code, _, err = self.generate("--write", output=path)
        self.assertEqual(code, 0, err)
        self.assertIn("left untouched", err)
        self.assertEqual(path.read_bytes(), before)

        code, out, err = self.generate("--pin-paths", "--workspace-dir", self.workspace,
                                       "--write", output=path)
        self.assertEqual(code, tool.EXIT_PATH, out + err)
        self.assertIn("--force", out + err)
        self.assertEqual(path.read_bytes(), before)

        code, _, err = self.generate("--pin-paths", "--workspace-dir", self.workspace,
                                     "--write", "--force", output=path)
        self.assertEqual(code, 0, err)
        pinned = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(pinned["repos"][0]["repoPath"], str(self.repo))
        self.assertEqual(pinned["repos"][0]["workspaceRoot"], str(self.workspace))

    def test_pin_paths_derives_a_repo_relative_workspace_dir(self):
        code, out, err = self.generate("--pin-paths", "--workspace-dir", "checkouts")
        self.assertEqual(code, 0, err)
        document = json.loads(out)
        self.assertEqual(document["repos"][0]["repoPath"], str(self.repo))
        self.assertEqual(document["repos"][0]["workspaceRoot"], f"{self.repo}/checkouts")

    def test_pin_paths_without_a_workspace_dir_refuses_to_guess(self):
        code, out, err = self.generate("--pin-paths")
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("repos[repo-a].workspaceRoot", out + err)
        self.assertIn("--workspace-dir", out + err)
        self.assertIn("drop --pin-paths", out + err)

    def test_scaffold_must_be_a_reachable_commit_or_null(self):
        code, out, err = self.generate("--scaffold", f"repo-a={self.head}")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["repos"][0]["scaffoldSha"], self.head)

        code, out, err = self.generate("--scaffold", f"repo-a={'a' * 40}")
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("not reachable", out + err)

        code, out, err = self.generate("--scaffold", "repo-a=abc")
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("repos[repo-a].scaffoldSha", out + err)

    def test_preset_without_a_model_is_refused(self):
        broken = json.loads(json.dumps(PRESET))
        del broken["runtime"]["model"]
        self.write_json(self.preset, broken)
        code, out, err = self.generate("--preset", self.preset)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("presets[0].runtime.model", out + err)
        self.assertIn("default drift", out + err)

    def test_a_preset_that_is_a_placeholder_is_refused(self):
        broken = json.loads(json.dumps(PRESET))
        broken["label"] = "…"
        self.write_json(self.preset, broken)
        code, out, err = self.generate("--preset", self.preset)
        self.assertEqual(code, tool.EXIT_PLACEHOLDER, out + err)
        self.assertIn("ellipsis", out + err)

    def test_grant_is_pinned_by_bytes_and_never_minted(self):
        before = self.grant.read_bytes()
        files_before = sorted(path.name for path in self.root.iterdir())
        code, out, err = self.generate("--grant", f"{GRANT_ID}={self.grant}")
        self.assertEqual(code, 0, err)
        document = json.loads(out)
        self.assertEqual(document["approvedGrants"][0]["record"]["sha256"],
                         hashlib.sha256(before).hexdigest())
        self.assertEqual(self.grant.read_bytes(), before)
        self.assertEqual(sorted(path.name for path in self.root.iterdir()), files_before)
        self.assertIn("never mints", err)

    def test_grant_record_with_a_broken_objective_hash_is_refused(self):
        record = json.loads(self.grant.read_text(encoding="utf-8"))
        record["objectiveText"] = "a different objective"
        self.write_json(self.grant, record)
        path = self.root / "policy.json"
        code, out, err = self.generate("--grant", f"{GRANT_ID}={self.grant}", output=path)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("objectiveHash", out + err)
        self.assertFalse(path.exists())

    def test_environment_is_not_touched(self):
        before = dict(os.environ)
        code, _, err = self.generate("--write", output=self.root / "written.json")
        self.assertEqual(code, 0, err)
        self.assertEqual(dict(os.environ), before)
        self.assertNotIn("PEER_COMPOSE_HOST_POLICY", os.environ)
        self.assertIn("PEER_COMPOSE_HOST_POLICY", err)


class CheckTest(Fixture):
    def test_accepts_both_repo_shapes(self):
        code, out, err = self.check(self.policy())
        self.assertEqual(code, 0, out + err)
        omitted = self.policy(repos=[{"repoId": "repo-a", "scaffoldSha": self.head}])
        code, out, err = self.check(omitted)
        self.assertEqual(code, 0, out + err)
        self.assertIn("repo_registry_unavailable", out)

    def test_notes_a_repo_path_that_disagrees_with_git(self):
        subdirectory = self.repo / "sub"
        subdirectory.mkdir()
        document = self.policy()
        document["repos"][0]["repoPath"] = str(subdirectory)
        document["repos"][0]["scaffoldSha"] = None
        code, out, err = self.check(document)
        self.assertEqual(code, 0, out + err)
        self.assertIn("git's top level", out)

    def test_notes_a_workspace_root_that_disagrees_with_compute_workspace_root(self):
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        code, out, err = run("--check", self.write_policy(self.policy()),
                             "--workspace-dir", elsewhere)
        self.assertEqual(code, 0, out + err)
        self.assertIn("computeWorkspaceRoot", out)

    def write_policy(self, document):
        path = self.root / "policy.json"
        self.write_json(path, document)
        return path

    def test_rejects_a_placeholder(self):
        document = self.policy()
        document["schedulerPolicies"][0]["sha256"] = "<64 hex>"
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_PLACEHOLDER, out + err)
        self.assertIn("placeholder", out)
        self.assertIn("angle-bracket", out)
        self.assertIn("fix:", out)

    def test_judges_the_design_skeleton_as_containing_placeholders(self):
        """m0-contracts §3 is a shape to copy, not a usable document."""
        text = DOC.read_text(encoding="utf-8")
        start = text.index("## 3. 主机策略")
        block = text[text.index("```jsonc", start) + len("```jsonc"):]
        skeleton = block[:block.index("```")]
        path = self.root / "skeleton.json"
        path.write_text(skeleton, encoding="utf-8")
        code, out, err = run("--check", path)
        self.assertEqual(code, tool.EXIT_PLACEHOLDER, out + err)
        self.assertIn("verdict: not usable", out)
        self.assertNotIn("verdict: usable", out)

    def test_rejects_a_relative_path(self):
        document = self.policy(archiveRoot="archive")
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_PATH, out + err)
        self.assertIn("archiveRoot", out)
        self.assertIn("absolute path", out)

    def test_rejects_a_missing_archive_directory(self):
        document = self.policy(archiveRoot=str(self.root / "missing-archive"))
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_PATH, out + err)
        self.assertIn("does not exist", out)

    def test_rejects_an_archive_root_inside_the_workspace_root(self):
        document = self.policy()
        document["repos"][0]["workspaceRoot"] = str(self.archive)
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_PATH, out + err)
        self.assertIn("archive_overlaps_working_dir", out)

    def test_rejects_a_hash_of_the_wrong_length(self):
        document = self.policy()
        document["schedulerPolicies"][0]["sha256"] = "abc"
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("schedulerPolicies[0].sha256", out)
        self.assertIn("64-character", out)

    def test_rejects_a_scaffold_sha_of_the_wrong_length(self):
        document = self.policy()
        document["repos"][0]["scaffoldSha"] = "not-a-sha"
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("repos[0].scaffoldSha", out)

    def test_rejects_input_schema_one(self):
        self.write_json(self.scheduler, {
            "schemaVersion": 1,
            "peerTrialScheduler": {"command": "/bin/true", "args": [], "inputSchema": 1},
            "controlPlane": {"url": "http://127.0.0.1:9/",
                             "bearerFile": str(self.root / "bearer")},
        })
        code, out, err = self.check(self.policy())
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("scheduler_handoff_unsupported", out)
        self.assertIn("inputSchema", out)

    def test_rejects_a_scheduler_file_that_changed_after_being_pinned(self):
        document = self.policy()
        self.write_json(self.scheduler, {
            "schemaVersion": 1,
            "peerTrialScheduler": {"command": "/bin/false", "args": [], "inputSchema": 2},
            "controlPlane": {"url": "http://127.0.0.1:9/",
                             "bearerFile": str(self.root / "bearer")},
        })
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("now hashes to", out)

    def test_rejects_a_duplicate_or_unsafe_preset_id(self):
        duplicate = self.policy(presets=[PRESET, PRESET])
        code, out, err = self.check(duplicate)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("appears more than once", out)

        unsafe = json.loads(json.dumps(PRESET))
        unsafe["presetId"] = "a/b"
        code, out, err = self.check(self.policy(presets=[unsafe]))
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("path-safe", out)

    def test_rejects_a_grant_record_that_changed_after_being_pinned(self):
        document = self.policy()
        self.grant.write_text(self.grant.read_text(encoding="utf-8") + "\n", encoding="utf-8")
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("approvedGrants[0].record.sha256", out)

    def test_rejects_an_unknown_top_level_field(self):
        document = self.policy(extra="ignored?")
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("unknown top-level field", out)

    def test_rejects_a_missing_required_field(self):
        document = self.policy()
        del document["archiveRoot"]
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("archiveRoot: required field is missing", out)

    def test_rejects_a_null_required_array(self):
        # A present null is not an omission: the host schema requires these four arrays.
        for name in ("schedulerPolicies", "repos", "presets", "approvedGrants"):
            document = self.policy(**{name: None})
            code, out, err = self.check(document)
            self.assertEqual(code, tool.EXIT_STRUCTURE, name + out + err)
            self.assertIn(f"{name}: must be an array", out)

    def test_rejects_a_null_required_scalar(self):
        for name in ("schemaVersion", "policyId", "archiveRoot"):
            document = self.policy(**{name: None})
            code, out, err = self.check(document)
            self.assertEqual(code, tool.EXIT_STRUCTURE, name + out + err)
            self.assertIn(name, out)

    def test_rejects_a_null_repo_path(self):
        # repoPath/workspaceRoot are optional but not nullable: omit them to derive (#188).
        document = self.policy()
        document["repos"][0]["repoPath"] = None
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("repos[0].repoPath", out)

    def test_rejects_a_non_utf8_document_without_a_traceback(self):
        path = self.root / "policy.json"
        path.write_bytes(b'{"policyId": "\xff\xfe"}')
        code, out, err = run("--check", path)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("not UTF-8", out)

    def test_rejects_a_non_json_document_without_placeholders(self):
        path = self.root / "policy.json"
        path.write_text(json.dumps(self.policy()).replace('"schemaVersion": 1', '"schemaVersion": 1, // note', 1),
                        encoding="utf-8")
        code, out, err = run("--check", path)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("is not JSON", out)
        self.assertIn("JSON.parse", out)

    def test_notes_scaffold_absence_and_empty_presets(self):
        document = self.policy(presets=[], approvedGrants=[])
        document["repos"][0]["scaffoldSha"] = None
        code, out, err = self.check(document)
        self.assertEqual(code, 0, out + err)
        self.assertIn("scaffold_missing", out)
        self.assertIn("preset_unknown", out)
        self.assertIn("grant_missing", out)

    def test_a_local_policy_may_start_with_no_approved_repo(self):
        # The desktop's local setup creates a policy before a repo is chosen for the first draft.
        # That is only legal for the local policy id; a deployment policy still needs its whitelist.
        document = self.policy(policyId="orca-local-peer", repos=[], approvedGrants=[])
        code, out, err = self.check(document)
        self.assertEqual(code, 0, out + err)

    def test_an_empty_repo_list_is_still_refused_for_a_deployment_policy(self):
        document = self.policy(repos=[])
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("must approve at least one repo", out)

    def test_check_is_read_only(self):
        path = self.write_policy(self.policy())
        before = path.read_bytes()
        code, _, err = run("--check", path)
        self.assertEqual(code, 0, err)
        self.assertEqual(path.read_bytes(), before)


class EvaluatorConfigTest(Fixture):
    """The preset's `configSha256` is a content hash too, so it is computed, not typed."""

    def preset_with_evaluator(self, digest):
        preset = json.loads(json.dumps(PRESET))
        preset["evaluator"] = {"adapter": "swarm", "version": 1, "configSha256": digest}
        path = self.root / "preset-evaluator.json"
        self.write_json(path, preset)
        return path

    def config(self, text="{}\n"):
        path = self.root / "evaluator-config.json"
        path.write_text(text, encoding="utf-8")
        return path

    def test_generation_replaces_a_hand_written_digest(self):
        config = self.config()
        preset = self.preset_with_evaluator("0" * 64)
        code, out, err = self.generate("--preset", preset,
                                       "--evaluator-config", f"kernel-default={config}")
        self.assertEqual(code, 0, err)
        document = json.loads(out)
        self.assertEqual(document["presets"][0]["evaluator"]["configSha256"], sha256(config))
        self.assertIn("replaced", err)

    def test_check_catches_a_hand_written_digest(self):
        config = self.config()
        preset = json.loads(json.dumps(PRESET))
        preset["evaluator"] = {"adapter": "swarm", "version": 1, "configSha256": "0" * 64}
        document = self.policy(presets=[preset])
        code, out, err = self.check(document,
                                    "--evaluator-config", f"kernel-default={config}")
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("presets[0].evaluator.configSha256", out)
        self.assertIn("hashes to", out)

    def test_check_without_the_config_says_it_was_not_recomputed(self):
        preset = json.loads(json.dumps(PRESET))
        preset["evaluator"] = {"adapter": "swarm", "version": 1, "configSha256": "0" * 64}
        code, out, err = self.check(self.policy(presets=[preset]))
        self.assertEqual(code, 0, out + err)
        self.assertIn("not recomputed", out)

    def test_a_preset_without_an_evaluator_refuses_a_config(self):
        config = self.config()
        code, out, err = self.generate("--preset", self.preset,
                                       "--evaluator-config", f"kernel-default={config}")
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("no evaluator config to hash", out + err)


class ScaffoldCandidatesTest(Fixture):
    """Issue #190: several prepared candidates, exactly one default, copied never produced."""

    def candidate(self, scaffold_id, sha=None, default=False, **extra):
        entry = {"scaffoldId": scaffold_id, "label": f"clean {scaffold_id}",
                 "sha": sha or self.head, "default": default}
        entry.update(extra)
        return entry

    def candidate_policy(self, entries):
        document = self.policy()
        document["repos"][0].pop("scaffoldSha")
        document["repos"][0]["scaffolds"] = entries
        return document

    def test_check_accepts_the_candidate_spelling(self):
        document = self.candidate_policy([
            self.candidate("s-a", default=True),
            self.candidate("s-b"),
        ])
        code, out, err = self.check(document)
        self.assertEqual(code, 0, out + err)
        self.assertIn("2 prepared candidate", out)
        self.assertIn("prepares no candidate", out)

    def test_check_rejects_both_spellings(self):
        document = self.candidate_policy([self.candidate("s-a", default=True)])
        document["repos"][0]["scaffoldSha"] = self.head
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("both present", out)

    def test_check_rejects_neither_spelling(self):
        document = self.policy()
        document["repos"][0].pop("scaffoldSha")
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("repos[0].scaffolds", out)
        self.assertIn("baseSha", out)

    def test_check_rejects_duplicate_ids_and_a_missing_default(self):
        document = self.candidate_policy([
            self.candidate("s-a"),
            self.candidate("s-a"),
        ])
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("appears more than once", out)
        self.assertIn("marks 0", out)

    def test_check_rejects_two_defaults(self):
        document = self.candidate_policy([
            self.candidate("s-a", default=True),
            self.candidate("s-b", default=True),
        ])
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("marks 2", out)

    def test_check_rejects_an_unreachable_candidate(self):
        document = self.candidate_policy([
            self.candidate("s-a", sha="b" * 40, default=True),
        ])
        code, out, err = self.check(document)
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("not reachable", out)

    def test_generation_copies_candidates_and_keeps_their_order(self):
        path = self.candidates(self.candidate("s-b"), self.candidate("s-a", default=True))
        before = path.read_bytes()
        code, out, err = self.generate("--scaffolds", f"repo-a={path}")
        self.assertEqual(code, 0, err)
        document = json.loads(out)
        self.assertNotIn("scaffoldSha", document["repos"][0])
        self.assertEqual([entry["scaffoldId"] for entry in document["repos"][0]["scaffolds"]],
                         ["s-b", "s-a"])
        self.assertEqual(path.read_bytes(), before)

    def test_generation_refuses_both_spellings_for_one_repo(self):
        path = self.candidates(self.candidate("s-a", default=True))
        code, out, err = self.generate("--scaffold", f"repo-a={self.head}",
                                       "--scaffolds", f"repo-a={path}")
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("--scaffold and --scaffolds", out + err)

    def test_generation_refuses_a_candidate_file_that_is_not_a_list(self):
        path = self.root / "candidates.json"
        self.write_json(path, self.candidate("s-a", default=True))
        code, out, err = self.generate("--scaffolds", f"repo-a={path}")
        self.assertEqual(code, tool.EXIT_STRUCTURE, out + err)
        self.assertIn("array", out + err)

    def test_a_placeholder_label_in_a_candidate_is_refused(self):
        path = self.candidates(self.candidate("s-a", default=True, label="…"))
        code, out, err = self.generate("--scaffolds", f"repo-a={path}")
        self.assertEqual(code, tool.EXIT_PLACEHOLDER, out + err)


class UsageTest(Fixture):
    def test_write_needs_an_output(self):
        code, _, err = self.generate("--write")
        self.assertEqual(code, tool.EXIT_USAGE)
        self.assertIn("--write needs --output", err)

    def test_check_rejects_generation_flags(self):
        path = self.root / "policy.json"
        self.write_json(path, self.policy())
        code, _, err = run("--check", path, "--write", "--output", path)
        self.assertEqual(code, tool.EXIT_USAGE)
        self.assertIn("read-only", err)

    def test_generation_needs_the_required_inputs(self):
        for argv, expected in (
            (["--archive-root", self.archive], "--policy-id"),
            (["--policy-id", "x"], "--archive-root"),
            (["--policy-id", "x", "--archive-root", self.archive], "--scheduler-policy"),
            (["--policy-id", "x", "--archive-root", self.archive,
              "--scheduler-policy", self.scheduler], "--repo"),
        ):
            code, _, err = run(*argv)
            self.assertEqual(code, tool.EXIT_USAGE, argv)
            self.assertIn(expected, err)


if __name__ == "__main__":
    unittest.main()
