"""The Python Runner's `peer-trial-v1` reading: frozen schema, group semantics, pinned refs."""

import json
import os
from pathlib import Path
import tempfile
import unittest

from peer_swarm import plan as plan_module
from peer_swarm.errors import Refusal


def member(member_id, group, order=0, ref=None):
    return {"memberId": member_id, "group": group, "order": order,
            "grantRef": ref or {"path": "/srv/grant.json", "sha256": "c" * 64}}


def plan_document(members=None, *, board=False, max_workers=4, controller_limit=2,
                  deadline="2999-01-01T00:00:00+00:00"):
    return {
        "schemaVersion": 1,
        "trialId": "trial-alpha",
        "task": {"prompt": "Summarise the repository.", "promptSha256": plan_module.prompt_hash(
            "Summarise the repository.")},
        "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
        "baseline": {"repo": "/srv/scaffold", "baseSha": "a" * 40, "scaffoldSha": "b" * 40},
        "members": members if members is not None else [member("peer-1", "team-a")],
        "limits": {"maxWorkers": max_workers, "controllerLimit": controller_limit,
                   "launchSkewMs": 30_000, "startupTimeoutMs": 120_000,
                   "perWorkerDurationMs": 900_000, "trialDeadlineAt": deadline,
                   "stopGraceMs": 30_000, "evaluatorDrainMs": 60_000},
        "budget": {"maxSubmissions": 12},
        "board": {"enabled": board},
        "evaluator": None,
        "selection": {"direction": "maximize",
                      "tieBreak": ["earliestAccepted", "candidateSha256"]},
    }


class PlanTest(unittest.TestCase):
    def test_valid_plan_resolves_one_run_per_group(self):
        plan = plan_module.validate(plan_document(
            [member("peer-1", "team-a", 0), member("peer-2", "team-a", 1),
             member("peer-3", "team-b", 0)], board=True))
        resolved = plan_module.resolved(plan)
        self.assertEqual(resolved, {"peers": 3, "runs": 2, "worktrees": 3,
                                    "workerLimit": 4, "controllerLimit": 2,
                                    "controllerCapacity": 2})

    def test_plan_hash_ignores_key_order_and_detects_a_value(self):
        first = plan_document([member("peer-1", "team-a")])
        second = json.loads(json.dumps(first, sort_keys=True))
        self.assertEqual(plan_module.plan_hash(first), plan_module.plan_hash(second))
        second["trialId"] = "trial-beta"
        self.assertNotEqual(plan_module.plan_hash(first), plan_module.plan_hash(second))

    def test_optional_max_cost_units_is_accepted(self):
        document = plan_document([member("peer-1", "team-a")])
        document["budget"] = {"maxSubmissions": 12, "maxCostUnits": 25}
        self.assertEqual(plan_module.validate(document)["budget"]["maxCostUnits"], 25)

    def test_board_off_member_must_be_its_own_group(self):
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(plan_document(
                [member("peer-1", "team-a", 0), member("peer-2", "team-a", 1)]))
        self.assertEqual(raised.exception.code, "peer_plan_invalid")
        self.assertEqual(raised.exception.details.get("reason"),
                         "board_off_member_must_be_its_own_group")

    def test_board_on_team_must_fit_concurrently(self):
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(plan_document(
                [member("peer-1", "team-a", 0), member("peer-2", "team-a", 1)],
                board=True, max_workers=1))
        self.assertEqual(raised.exception.details.get("reason"),
                         "team_must_fit_concurrently")

    def test_group_needs_one_grant(self):
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(plan_document(
                [member("peer-1", "team-a", 0),
                 member("peer-2", "team-a", 1,
                        ref={"path": "/srv/other.json", "sha256": "d" * 64})]))
        self.assertEqual(raised.exception.details.get("reason"), "group_needs_one_grant")

    def test_unknown_field_is_refused_not_stripped(self):
        document = plan_document([member("peer-1", "team-a")])
        document["token"] = "never"
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(document)
        self.assertEqual(raised.exception.details.get("fields"), ["token"])

    def test_unknown_schema_version_is_refused_by_name(self):
        document = plan_document([member("peer-1", "team-a")])
        document["schemaVersion"] = 2
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(document)
        self.assertEqual(raised.exception.code, "peer_schema_unsupported")

    def test_prompt_hash_and_deadline_are_checked(self):
        document = plan_document([member("peer-1", "team-a")])
        document["task"]["promptSha256"] = "0" * 64
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(document)
        self.assertEqual(raised.exception.details.get("reason"), "prompt_hash_mismatch")
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(plan_document([member("peer-1", "team-a")],
                                               deadline="2000-01-01T00:00:00+00:00"))
        self.assertEqual(raised.exception.details.get("reason"), "deadline_not_in_future")

    def test_a_restart_read_can_read_a_plan_whose_deadline_has_passed(self):
        document = plan_document([member("peer-1", "team-a")],
                                 deadline="2000-01-01T00:00:00+00:00")
        with self.assertRaises(Refusal):
            plan_module.validate(document)
        # The Runner restarts *after* its own deadline in the normal teardown case; refusing to
        # read the plan there would make a crashed trial unrecoverable.
        self.assertEqual(plan_module.validate(document, require_future_deadline=False)["trialId"],
                         "trial-alpha")

    def test_duplicate_member_and_seat_are_refused(self):
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(plan_document(
                [member("peer-1", "team-a", 0), member("peer-1", "team-b", 0)], board=True))
        self.assertEqual(raised.exception.details.get("reason"), "duplicate_member_id")
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(plan_document(
                [member("peer-1", "team-a", 0), member("peer-2", "team-a", 0)], board=True))
        self.assertEqual(raised.exception.details.get("reason"), "duplicate_seat")

    def runtime_document(self, **runtime):
        document = plan_document([member("peer-1", "team-a")])
        document["runtime"] = runtime
        return document

    def test_runtime_pins_the_agent_model_and_optional_launch_options(self):
        # #169: one string used to serve as `--agent`, so a plan could not pin an agent and a model.
        document = self.runtime_document(cli="orca", agent="trae", model="gpt-5.6-sol",
                                         effort="high", backendVariant="max")
        validated = plan_module.validate(document)
        self.assertEqual(plan_module.launch_config(validated),
                         {"agent": "trae", "model": "gpt-5.6-sol", "effort": "high",
                          "backendVariant": "max"})

    def test_an_unpinned_option_stays_absent_instead_of_becoming_a_default(self):
        # The model itself is never optional: only an option the plan deliberately omits is absent.
        validated = plan_module.validate(
            self.runtime_document(cli="orca", agent="codex", model="gpt-5.3-codex"))
        self.assertEqual(plan_module.launch_config(validated),
                         {"agent": "codex", "model": "gpt-5.3-codex"})

    def test_the_old_profile_field_is_refused_by_name(self):
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(self.runtime_document(cli="orca", profile="trae"))
        self.assertEqual(raised.exception.code, "peer_plan_invalid")
        self.assertEqual(raised.exception.details.get("reason"), "profile_replaced")
        self.assertEqual(raised.exception.details.get("field"), "runtime.profile")

    def test_runtime_requires_an_agent_and_a_model(self):
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(self.runtime_document(cli="orca"))
        self.assertEqual(raised.exception.details.get("reason"), "missing_field")
        self.assertEqual(raised.exception.details.get("fields"), ["agent", "model"])
        # A Worker without a pinned model runs the host's own agent configuration; #169's
        # acceptance is that this is refused instead of reported as an unpinned success.
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(self.runtime_document(cli="orca", agent="codex"))
        self.assertEqual(raised.exception.details.get("reason"), "missing_field")
        self.assertEqual(raised.exception.details.get("fields"), ["model"])

    def test_launch_values_are_fail_closed(self):
        cases = [
            ({"agent": "Trae", "model": "gpt-5.6-sol"}, "runtime.agent", "identifier_required"),
            ({"agent": "trae", "model": "gpt 5.6"}, "runtime.model", "identifier_required"),
            ({"agent": "trae", "model": "gpt-5.6-sol", "effort": "very-high!"},
             "runtime.effort", "identifier_required"),
            ({"agent": "trae", "model": "gpt-5.6-sol", "backendVariant": "Max"},
             "runtime.backendVariant", "backend_variant_unsupported"),
        ]
        for runtime, field, reason in cases:
            with self.subTest(runtime=runtime):
                with self.assertRaises(Refusal) as raised:
                    plan_module.validate(self.runtime_document(cli="orca", **runtime))
                self.assertEqual(raised.exception.details.get("field"), field)
                self.assertEqual(raised.exception.details.get("reason"), reason)

    def test_an_option_the_agent_cannot_carry_is_not_applicable(self):
        # `backendVariant` is Trae's Max/standard switch; another agent must not be handed it.
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(self.runtime_document(
                cli="orca", agent="codex", model="gpt-5.3-codex", backendVariant="max"))
        self.assertEqual(raised.exception.details.get("field"), "runtime.backendVariant")
        self.assertEqual(raised.exception.details.get("reason"),
                         "backend_variant_agent_not_applicable")
        # Pi's thinking ladder is not a Trae effort value, so the CLI refuses it; the plan does too.
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(self.runtime_document(
                cli="orca", agent="pi", model="provider/model", effort="high"))
        self.assertEqual(raised.exception.details.get("field"), "runtime.effort")
        self.assertEqual(raised.exception.details.get("reason"),
                         "effort_agent_not_applicable")

    def test_plan_accepts_every_well_formed_pin_shape(self):
        # The plan checks shape only; whether a combination is offered is the runtime catalog's
        # answer at dispatch (see test_peer_launch_pin_integration), so "accepted here" is not
        # "supported by every agent".
        combinations = [
            {"agent": "trae", "model": "gpt-5.6-sol", "effort": "high", "backendVariant": "max"},
            {"agent": "trae", "model": "gpt-5.4", "backendVariant": "standard"},
            {"agent": "trae", "model": "DeepSeek-V4-Flash", "effort": "medium"},
            {"agent": "codex", "model": "gpt-5.3-codex", "effort": "high"},
            {"agent": "pi", "model": "provider/model"},
        ]
        for runtime in combinations:
            with self.subTest(runtime=runtime):
                validated = plan_module.validate(self.runtime_document(cli="orca", **runtime))
                self.assertEqual(plan_module.launch_config(validated), runtime)

    def test_an_unknown_launch_option_is_refused_not_ignored(self):
        with self.assertRaises(Refusal) as raised:
            plan_module.validate(self.runtime_document(cli="orca", agent="trae",
                                                       model="gpt-5.6-sol",
                                                       temperature=0.2))
        self.assertEqual(raised.exception.details.get("reason"), "unknown_field")
        self.assertEqual(raised.exception.details.get("fields"), ["temperature"])


class PinnedInputTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.work = self.root / "work"
        self.archive = self.root / "archive"
        self.work.mkdir(mode=0o700)
        self.archive.mkdir(mode=0o700)

    def write(self, name, value):
        target = self.root / name
        target.write_text(json.dumps(value) + "\n", encoding="utf-8")
        os.chmod(target, 0o600)
        return target

    def test_grant_ref_reads_the_pinned_start_grant_record(self):
        record = {"schemaVersion": 1, "kind": "start_grant", "grantId": "g-1",
                  "objectiveText": "optimise the kernel"}
        target = self.write("grant.json", record)
        ref = {"path": str(target), "sha256": plan_module.digest(target.read_bytes())}
        grant = plan_module.read_grant_ref(ref)
        self.assertEqual(grant["grantId"], "g-1")
        self.assertEqual(grant["objectiveText"], "optimise the kernel")

    def test_a_changed_grant_record_is_refused(self):
        target = self.write("grant.json", {"schemaVersion": 1, "kind": "start_grant",
                                           "grantId": "g-1", "objectiveText": "x"})
        ref = {"path": str(target), "sha256": "0" * 64}
        with self.assertRaises(Refusal) as raised:
            plan_module.read_grant_ref(ref)
        self.assertEqual(raised.exception.details.get("reason"), "pin_changed")

    def test_grant_document_must_be_a_start_grant(self):
        target = self.write("grant.json", {"schemaVersion": 1, "kind": "other"})
        ref = {"path": str(target), "sha256": plan_module.digest(target.read_bytes())}
        with self.assertRaises(Refusal) as raised:
            plan_module.read_grant_ref(ref)
        self.assertEqual(raised.exception.details.get("reason"), "start_grant_required")

    def test_directories_must_be_distinct_and_not_nested(self):
        working, archive = plan_module.resolve_directories(str(self.work), str(self.archive))
        self.assertEqual(working, self.work)
        self.assertEqual(archive, self.archive)
        with self.assertRaises(Refusal) as raised:
            plan_module.resolve_directories(str(self.work), str(self.work))
        self.assertEqual(raised.exception.details.get("reason"), "directories_must_differ")
        nested = self.work / "nested"
        nested.mkdir()
        with self.assertRaises(Refusal) as raised:
            plan_module.resolve_directories(str(self.work), str(nested))
        self.assertEqual(raised.exception.details.get("reason"), "directories_must_not_nest")

    def test_a_member_id_cannot_escape_its_directory(self):
        # The member id is used as a directory name under the state directory, so a separator or a
        # dot entry would let a plan write outside it.
        for bad in ("../peer", "peer/one", "..", "a\\b"):
            with self.assertRaises(Refusal) as raised:
                plan_module.validate(plan_document([member(bad, "team-a")]))
            self.assertEqual(raised.exception.code, "peer_plan_invalid")
            self.assertEqual(raised.exception.details.get("reason"), "path_component_required")


class SharedFixtureTest(unittest.TestCase):
    """The one `peer-trial-v1` fixture both this file and orca's peer-plan.test.ts assert.

    Pinned for #597/M0 so the optional config sections cannot drift between the TS bridge and the
    Python Runner: the same valid documents must be accepted and resolve to the same counts, and the
    same invalid documents must be refused by both sides.
    """

    FIXTURE = (Path(__file__).resolve().parents[3] / "orca" / "src" / "main" / "runtime"
               / "rpc" / "methods" / "orchestration" / "peer" / "__fixtures__"
               / "peer-trial-plan-cases.v1.json")

    def document(self):
        return json.loads(self.FIXTURE.read_text(encoding="utf-8"))

    def plan(self, document, case):
        # Same reduction as the TS consumer: an override replaces that whole top-level section.
        return {**document["base"], **case.get("overrides", {})}

    def test_every_valid_case_resolves_the_pinned_counts(self):
        document = self.document()
        valid = [case for case in document["cases"] if case["kind"] == "valid"]
        self.assertTrue(valid)
        for case in valid:
            with self.subTest(case=case["id"]):
                plan = plan_module.validate(self.plan(document, case))
                self.assertEqual(plan_module.resolved(plan), case["resolved"])

    def test_every_invalid_case_is_refused(self):
        document = self.document()
        invalid = [case for case in document["cases"] if case["kind"] == "invalid"]
        self.assertTrue(invalid)
        for case in invalid:
            with self.subTest(case=case["id"]):
                with self.assertRaises(Refusal):
                    plan_module.validate(self.plan(document, case))


if __name__ == "__main__":
    unittest.main()
