"""peer_bench.multi_host: sanitized templates, fail-closed config, dry-run plan."""

import json
import tempfile
import unittest
from pathlib import Path

from peer_bench import multi_host
from peer_swarm import node_agent
from peer_swarm.errors import Refusal

EXAMPLES = Path(__file__).resolve().parents[2] / "examples" / \
    "peer-multi-host-stress"
TEMPLATES = (
    "stage0-single-host-stub.json",
    "stage1-two-host-32.json",
    "stage2-four-host-128.json",
    "stage3-sixteen-host-512.json",
)


class MultiHostConfigTest(unittest.TestCase):
    def test_templates_validate_and_expand_expected_topology(self):
        expected = {
            "stage0_single_host_stub": (4, 64, 512),
            "stage1_two_host_32": (2, 16, 32),
            "stage2_four_host_128": (4, 32, 128),
            "stage3_sixteen_host_512": (16, 32, 512),
        }
        for name in TEMPLATES:
            with self.subTest(template=name):
                document = multi_host.load_config(EXAMPLES / name)
                count, capacity, load = expected[document["stage"]]
                self.assertEqual(document["nodes"]["count"], count)
                self.assertEqual(document["nodes"]["capacitySlots"], capacity)
                self.assertEqual(document["load"]["concurrency"], load)
                with tempfile.TemporaryDirectory() as root:
                    resolved = multi_host.resolve_config(
                        document, run_dir=Path(root) / "run",
                        bench_dir=Path(root) / "bench")
                self.assertEqual(len(resolved["nodes"]), count)
                self.assertTrue(all(node["capacitySlots"] == capacity
                                    for node in resolved["nodes"]))
                self.assertEqual(len({node["stateDir"] for node in
                                      resolved["nodes"]}), count)
                self.assertEqual(len({node["nodeTokenFile"] for node in
                                      resolved["nodes"]}), count)

    def test_templates_are_sanitized(self):
        for name in TEMPLATES:
            text = (EXAMPLES / name).read_text(encoding="utf-8")
            self.assertNotIn("/Users/", text)
            self.assertNotIn("BEGIN", text)
            self.assertNotIn("password", text.lower())
            self.assertNotIn("@", text)
            if "stage0" not in name:
                self.assertIn("example.invalid", text)

    def test_config_refuses_unknown_fields_and_bad_stage(self):
        document = json.loads((EXAMPLES / "stage1-two-host-32.json")
                              .read_text())
        bad = dict(document, extra=True)
        with self.assertRaises(Refusal) as raised:
            multi_host.validate_config(bad)
        self.assertEqual(raised.exception.details.get("reason"),
                         "unknown_field")
        bad_stage = dict(document, stage="stage3_sixteen_host_512")
        with self.assertRaises(Refusal):
            multi_host.validate_config(bad_stage)

    def test_config_refuses_url_credentials(self):
        document = json.loads((EXAMPLES / "stage1-two-host-32.json")
                              .read_text())
        document["centers"]["remoteBoard"]["url"] = \
            "https://user:pass@board.example.invalid/v1"
        with self.assertRaises(Refusal) as raised:
            multi_host.validate_config(document)
        self.assertEqual(raised.exception.details.get("reason"),
                         "url_credentials_refused")


class MultiHostPlanTest(unittest.TestCase):
    def test_plan_is_dry_run_with_isolated_nodes_and_gates(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            run_dir, bench_dir, out = root / "run", root / "bench", root / "plan"
            result = multi_host.write_plan_outputs(
                EXAMPLES / "stage0-single-host-stub.json", out,
                run_dir=run_dir, bench_dir=bench_dir)
            self.assertEqual(result["nodes"], 4)
            plan = json.loads((out / multi_host.PLAN_NAME).read_text())
            self.assertEqual(plan["kind"], multi_host.PLAN_KIND)
            self.assertEqual([phase["name"] for phase in plan["phases"]],
                             ["preflight", "centers", "nodes", "load",
                              "collect", "replay", "report", "teardown"])
            self.assertEqual(plan["ladder"]["next"], "stage1_two_host_32")
            load = next(phase for phase in plan["phases"]
                        if phase["name"] == "load")
            self.assertEqual(load["status"], "unavailable")
            replay = next(phase for phase in plan["phases"]
                          if phase["name"] == "replay")
            self.assertEqual(len(replay["steps"]), 1)
            self.assertIn("peer_bench.replay",
                          " ".join(replay["steps"][0].get("argv", [])))
            stop = {row["id"]: row for row in plan["stopConditions"]}
            self.assertEqual(stop["gate_minMergesPerHour"]["comparator"], "<")
            self.assertEqual(stop["gate_maxConflictRate"]["comparator"], ">")
            self.assertEqual(
                stop["gate_maxSnapshotSuccessRateMin"]["comparator"], "<")
            nodes_phase = next(phase for phase in plan["phases"]
                               if phase["name"] == "nodes")
            self.assertEqual(len(nodes_phase["nodes"]), 4)
            run_resolved = run_dir.resolve()
            ports = [node["stubPort"] for node in nodes_phase["nodes"]]
            self.assertEqual(ports, [18100, 18101, 18102, 18103])
            for node in nodes_phase["nodes"]:
                self.assertTrue(node["stateDir"].startswith(str(run_resolved)))
                self.assertTrue(node["archiveDir"].startswith(str(run_resolved)))
                self.assertTrue(node["nodeTokenFile"].startswith(str(run_resolved)))
            run_steps = [step for step in nodes_phase["steps"]
                         if step["id"].startswith("run_")]
            self.assertTrue(all("-m" in step["argv"]
                                and "peer_swarm.node_agent" in step["argv"]
                                for step in run_steps))
            self.assertTrue(all(str(out / "nodes") in step["argv"][-1]
                                for step in run_steps))
            for path in result["nodeConfigs"]:
                config = node_agent.read_config(path)
                self.assertEqual(config["kind"], "peer_node_agent_config")
                self.assertTrue(config["stateDir"].startswith(str(run_resolved)))

    def test_stage3_plan_has_no_next_stage(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            result = multi_host.write_plan_outputs(
                EXAMPLES / "stage3-sixteen-host-512.json", root / "plan",
                run_dir=root / "run", bench_dir=root / "bench")
            self.assertEqual(result["nodes"], 16)
            plan = json.loads((root / "plan" / multi_host.PLAN_NAME)
                              .read_text())
            self.assertIsNone(plan["ladder"]["next"])

    def test_node_paths_must_be_isolated(self):
        document = json.loads((EXAMPLES / "stage0-single-host-stub.json")
                              .read_text())
        document["nodes"]["stateDir"] = "{nodeStateRoot}/shared-state"
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaises(Refusal) as raised:
                multi_host.resolve_config(
                    document, run_dir=Path(root) / "run",
                    bench_dir=Path(root) / "bench")
        self.assertEqual(raised.exception.details.get("reason"),
                         "node_path_collision")

    def test_stub_ports_are_offset_and_bounded(self):
        document = json.loads((EXAMPLES / "stage0-single-host-stub.json")
                              .read_text())
        with tempfile.TemporaryDirectory() as root:
            resolved = multi_host.resolve_config(
                document, run_dir=Path(root) / "run",
                bench_dir=Path(root) / "bench")
        self.assertEqual([node["stubPort"] for node in resolved["nodes"]],
                         [18100, 18101, 18102, 18103])
        document["load"]["stubPortBase"] = 65534
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaises(Refusal) as raised:
                multi_host.resolve_config(
                    document, run_dir=Path(root) / "run",
                    bench_dir=Path(root) / "bench")
        self.assertEqual(raised.exception.details.get("reason"),
                         "stub_port_range_exceeded")

    def test_multi_arm_replay_requires_distinct_frozen_inputs(self):
        document = json.loads((EXAMPLES / "stage0-single-host-stub.json")
                              .read_text())
        document["replay"]["arms"] = ["A1", "A2"]
        with self.assertRaises(Refusal) as raised:
            multi_host.validate_config(document)
        self.assertEqual(raised.exception.details.get("reason"),
                         "per_arm_frozen_inputs_required")
        document["replay"]["armInputs"] = {
            "A1": {"repo": "{benchDir}/frozen/A1/repo.git",
                   "hiddenEval": "{benchDir}/frozen/A1/hidden_eval",
                   "planFile": "{benchDir}/frozen/A1/plan.json",
                   "integratorJsonl": "{benchDir}/frozen/A1/integrator.jsonl"},
            "A2": {"repo": "{benchDir}/frozen/A2/repo.git",
                   "hiddenEval": "{benchDir}/frozen/A2/hidden_eval",
                   "planFile": "{benchDir}/frozen/A2/plan.json",
                   "integratorJsonl": "{benchDir}/frozen/A2/integrator.jsonl"},
        }
        multi_host.validate_config(document)
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            config_path = root / "multi.json"
            config_path.write_text(json.dumps(document))
            result = multi_host.write_plan_outputs(
                config_path, root / "plan", run_dir=root / "run",
                bench_dir=root / "bench")
            self.assertEqual(result["nodes"], 4)
            plan = json.loads((root / "plan" / multi_host.PLAN_NAME).read_text())
            replay = next(phase for phase in plan["phases"]
                          if phase["name"] == "replay")
            self.assertEqual(len(replay["steps"]), 2)
            repos = [step["argv"][step["argv"].index("--repo") + 1]
                     for step in replay["steps"]]
            self.assertEqual(len(set(repos)), 2)
            journals = [step["argv"][step["argv"].index("--integrator-jsonl") + 1]
                        for step in replay["steps"]]
            self.assertEqual(len(set(journals)), 2)
            shared = json.loads(json.dumps(document))
            shared["replay"]["armInputs"]["A2"]["integratorJsonl"] = \
                shared["replay"]["armInputs"]["A1"]["integratorJsonl"]
            shared_path = root / "shared.json"
            shared_path.write_text(json.dumps(shared))
            with self.assertRaises(Refusal) as raised:
                multi_host.write_plan_outputs(
                    shared_path, root / "plan2", run_dir=root / "run",
                    bench_dir=root / "bench")
            self.assertEqual(raised.exception.code,
                             "peer_multi_host_replay_journals_not_distinct")
            alias = json.loads(json.dumps(document))
            alias["replay"]["armInputs"]["A2"]["integratorJsonl"] = \
                "{benchDir}/frozen/../frozen/A1/integrator.jsonl"
            alias_path = root / "alias.json"
            alias_path.write_text(json.dumps(alias))
            with self.assertRaises(Refusal) as raised:
                multi_host.write_plan_outputs(
                    alias_path, root / "plan4", run_dir=root / "run",
                    bench_dir=root / "bench")
            self.assertEqual(raised.exception.code,
                             "peer_multi_host_replay_journals_not_distinct")
            missing = json.loads(json.dumps(document))
            del missing["replay"]["armInputs"]["A2"]["integratorJsonl"]
            missing_path = root / "missing.json"
            missing_path.write_text(json.dumps(missing))
            with self.assertRaises(Refusal) as raised:
                multi_host.write_plan_outputs(
                    missing_path, root / "plan3", run_dir=root / "run",
                    bench_dir=root / "bench")
            self.assertEqual(raised.exception.code,
                             "peer_multi_host_replay_journals_not_distinct")


if __name__ == "__main__":
    unittest.main()
