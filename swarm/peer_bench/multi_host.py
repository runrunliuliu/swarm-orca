"""Multi-host Peer Swarm stress scaffold: config, templates and dry-run plans.

Issue #667 / C4 (`docs/design/peer-long-horizon/multi-host-scaling.md` §5-§6).
This module is deliberately offline: it validates sanitized
`peer_multi_host_stress_config` documents, expands the node matrix and emits a
`peer_multi_host_stress_plan` dry-run orchestration sequence. It never starts a
service, never reads a token value and never claims an I/L-level run happened.
"""

import argparse
import json
import os
import re
import sys
import urllib.parse
from pathlib import Path

from coordinator_io import replace_json

from peer_swarm.errors import Refusal, refuse

from .replay import ARMS as REPLAY_ARMS

SCHEMA_VERSION = 1
CONFIG_KIND = "peer_multi_host_stress_config"
PLAN_KIND = "peer_multi_host_stress_plan"
PLAN_NAME = "multi-host-plan.json"
NODE_CONFIG_KIND = "peer_node_agent_config"

_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$")
_PLACEHOLDER_RE = re.compile(r"\{([^{}]+)\}")
_LOOPBACK = {"127.0.0.1", "localhost", "::1"}

STAGES = {
    "stage0_single_host_stub": {
        "deployment": "single_host", "minNodes": 2, "maxNodes": 4,
        "slotsPerNodeMax": 64, "targetLoad": 512,
    },
    "stage1_two_host_32": {
        "deployment": "multi_host", "nodes": 2, "slotsPerNode": 16,
        "targetLoad": 32,
    },
    "stage2_four_host_128": {
        "deployment": "multi_host", "nodes": 4, "slotsPerNode": 32,
        "targetLoad": 128,
    },
    "stage3_sixteen_host_512": {
        "deployment": "multi_host", "nodes": 16, "slotsPerNode": 32,
        "targetLoad": 512,
    },
}
LADDER = ("stage1_two_host_32", "stage2_four_host_128", "stage3_sixteen_host_512")

_TOP_FIELDS = {
    "schemaVersion", "kind", "trialId", "stage", "nodeStateRoot", "secretsDir",
    "centers", "nodes", "load", "gates", "replay", "report",
}
_CENTER_FIELDS = {"remoteBoard", "controlPlane", "modelProxy", "mergeTrain"}
_SERVICE_FIELDS = {"url", "kind", "local", "meteringFile", "budget"}
_LOCAL_BOARD_FIELDS = {"bind", "port", "db", "bodyMaxBytes", "titleMaxBytes"}
_LOCAL_CP_FIELDS = {"bind", "port", "db", "archiveDir", "leaseTimeoutMs",
                    "heartbeatIntervalMs"}
_PROXY_KINDS = ("stub_metering", "remote")
_BUDGET_FIELDS = {"maxTokens", "coverage"}
_MERGE_FIELDS = {
    "stateDir", "remoteUrl", "mainBranch", "planFile", "scopePolicyFile",
    "runIds", "bearerFile", "batchSize", "maxSpeculativeBatches",
    "verifierConcurrency", "pollIntervalSeconds",
}
_NODE_FIELDS = {
    "count", "capacitySlots", "nodeIdPrefix", "hostLabelPrefix", "stateDir",
    "archiveDir", "nodeTokenFile", "boardTokenFile", "planFile",
    "heartbeatIntervalMs", "retryBackoffMs", "retryBackoffMaxMs",
    "readinessTimeoutMs", "runnerPollSeconds",
}
_LOAD_FIELDS = {"kind", "concurrency", "durationSeconds", "warmupSeconds",
                "seed", "mix", "stubPortBase"}
_LOAD_MIX_FIELDS = {"boardPosts", "boardReads", "boardSnapshots",
                    "cpHeartbeats", "proxyRequests", "gitFetches"}
_GATE_FIELDS = {
    "minMergesPerHour", "maxConflictRate", "maxScopeRejectionRate",
    "maxBoardNoiseRatio", "maxSnapshotP95Ms", "maxSnapshotSuccessRateMin",
    "maxUnknownTokenRatio", "maxLostNodes", "maxJournalGaps",
}
_RATE_GATES = {"maxConflictRate", "maxScopeRejectionRate", "maxBoardNoiseRatio",
               "maxUnknownTokenRatio"}
_REPLAY_FIELDS = {"enabled", "repo", "hiddenEval", "planFile", "baselineSha",
                  "baselineObservedAt", "arms", "armInputs", "outDir",
                  "keepWorkdirs", "integratorJsonl"}
_ARM_INPUT_FIELDS = {"repo", "hiddenEval", "planFile", "baselineSha",
                     "baselineObservedAt", "outDir", "integratorJsonl"}
_REPORT_FIELDS = {"outDir", "input"}


def _invalid(field, reason, **details):
    refuse("peer_multi_host_config_invalid", field=field, reason=reason,
           **details)


def _read_json(path, *, field):
    try:
        raw = Path(path).read_bytes()
    except OSError as error:
        raise Refusal("peer_multi_host_config_unreadable", field=field,
                      path=str(path), reason=type(error).__name__) from None
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise Refusal("peer_multi_host_config_invalid", field=field,
                      reason="not_json") from None


def _keys(document, allowed, field):
    if not isinstance(document, dict):
        _invalid(field, "object_required")
    unknown = sorted(set(document) - set(allowed))
    if unknown:
        _invalid(field, "unknown_field", fields=unknown)


def _str(value, field, *, required=True):
    if value is None and not required:
        return None
    if not isinstance(value, str) or not value.strip():
        _invalid(field, "string_required")
    return value.strip()


def _int(value, field, *, low=None, high=None, required=True):
    if value is None and not required:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        _invalid(field, "integer_required")
    if low is not None and value < low:
        _invalid(field, "integer_out_of_range", minimum=low)
    if high is not None and value > high:
        _invalid(field, "integer_out_of_range", maximum=high)
    return value


def _number(value, field, *, low=None, high=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        _invalid(field, "number_required")
    if low is not None and value < low:
        _invalid(field, "number_out_of_range", minimum=low)
    if high is not None and value > high:
        _invalid(field, "number_out_of_range", maximum=high)
    return value


def _bool(value, field):
    if not isinstance(value, bool):
        _invalid(field, "boolean_required")
    return value


def _path(value, field, *, concrete=False):
    text = _str(value, field)
    if concrete:
        if not text.startswith("/"):
            _invalid(field, "absolute_path_required")
        if ".." in Path(text).parts:
            _invalid(field, "path_traversal_refused")
    if _PLACEHOLDER_RE.search(text) and concrete:
        _invalid(field, "unresolved_placeholder")
    if any(ord(ch) < 32 for ch in text):
        _invalid(field, "control_character")
    return text


def _url(value, field):
    text = _str(value, field)
    if _PLACEHOLDER_RE.search(text):
        _invalid(field, "url_placeholder_refused")
    parts = urllib.parse.urlsplit(text)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        _invalid(field, "http_url_required")
    if parts.username is not None or parts.password is not None:
        _invalid(field, "url_credentials_refused")
    return text


def _check_url_set(document, stage, field):
    spec = STAGES[stage]
    for name in ("remoteBoard", "controlPlane", "modelProxy"):
        service = document["centers"][name]
        url = _url(service.get("url"), "centers.%s.url" % name)
        if spec["deployment"] == "single_host":
            host = urllib.parse.urlsplit(url).hostname
            if host not in _LOOPBACK:
                _invalid("centers.%s.url" % name, "stage0_loopback_required",
                         host=host)


def _validate_service(name, service):
    field = "centers.%s" % name
    _keys(service, _SERVICE_FIELDS, field)
    _url(service.get("url"), field + ".url")
    if "kind" in service and service["kind"] is not None:
        if service["kind"] not in _PROXY_KINDS and name == "modelProxy":
            _invalid(field + ".kind", "kind_invalid", allowed=list(_PROXY_KINDS))
    if "meteringFile" in service and service["meteringFile"] is not None:
        _path(service["meteringFile"], field + ".meteringFile")
    if "budget" in service and service["budget"] is not None:
        _keys(service["budget"], _BUDGET_FIELDS, field + ".budget")
        budget = service["budget"]
        if "maxTokens" in budget:
            _int(budget["maxTokens"], field + ".budget.maxTokens", low=1)
        if "coverage" in budget:
            if budget["coverage"] not in ("exact", "partial", "unknown"):
                _invalid(field + ".budget.coverage", "coverage_invalid")
    local = service.get("local")
    if local is not None:
        if name == "remoteBoard":
            _keys(local, _LOCAL_BOARD_FIELDS, field + ".local")
            _str(local.get("bind"), field + ".local.bind")
            _int(local.get("port"), field + ".local.port", low=1, high=65535)
            _path(local.get("db"), field + ".local.db")
        elif name == "controlPlane":
            _keys(local, _LOCAL_CP_FIELDS, field + ".local")
            _str(local.get("bind"), field + ".local.bind")
            _int(local.get("port"), field + ".local.port", low=1, high=65535)
            _path(local.get("db"), field + ".local.db")
            _path(local.get("archiveDir"), field + ".local.archiveDir")
        else:
            _invalid(field + ".local", "local_not_supported")


def _validate_merge_train(merge):
    field = "centers.mergeTrain"
    _keys(merge, _MERGE_FIELDS, field)
    for key in ("stateDir", "planFile", "scopePolicyFile"):
        _path(merge.get(key), field + "." + key)
    remote = _str(merge.get("remoteUrl"), field + ".remoteUrl")
    if not _PLACEHOLDER_RE.search(remote):
        parts = urllib.parse.urlsplit(remote)
        if parts.scheme in ("http", "https"):
            if not parts.netloc or parts.username is not None \
                    or parts.password is not None:
                _invalid(field + ".remoteUrl", "url_credentials_refused")
        elif not remote.startswith("/"):
            _invalid(field + ".remoteUrl", "git_remote_invalid")
    run_ids = merge.get("runIds")
    if not isinstance(run_ids, list) or not run_ids:
        _invalid(field + ".runIds", "run_ids_required")
    for run_id in run_ids:
        if not isinstance(run_id, str) or not run_id.strip():
            _invalid(field + ".runIds", "run_ids_required")
        if not _PLACEHOLDER_RE.search(run_id) and not _ID_RE.match(run_id):
            _invalid(field + ".runIds", "identifier_required")
    if "bearerFile" in merge and merge["bearerFile"] is not None:
        _path(merge["bearerFile"], field + ".bearerFile")
    for key, low, high in (("batchSize", 1, 64),
                           ("maxSpeculativeBatches", 0, 8),
                           ("verifierConcurrency", 1, 32)):
        if key in merge:
            _int(merge[key], field + "." + key, low=low, high=high)
    if "pollIntervalSeconds" in merge:
        _number(merge["pollIntervalSeconds"], field + ".pollIntervalSeconds",
                 low=0.1, high=3600)


def _validate_nodes(nodes, stage):
    field = "nodes"
    _keys(nodes, _NODE_FIELDS, field)
    count = _int(nodes.get("count"), field + ".count", low=1, high=64)
    capacity = _int(nodes.get("capacitySlots"), field + ".capacitySlots",
                    low=1, high=64)
    spec = STAGES[stage]
    if spec["deployment"] == "single_host":
        if not spec["minNodes"] <= count <= spec["maxNodes"]:
            _invalid(field + ".count", "stage0_node_count", minimum=spec["minNodes"],
                     maximum=spec["maxNodes"])
        if capacity > spec["slotsPerNodeMax"]:
            _invalid(field + ".capacitySlots", "stage0_slots_per_node",
                     maximum=spec["slotsPerNodeMax"])
    else:
        if count != spec["nodes"]:
            _invalid(field + ".count", "stage_node_count", expected=spec["nodes"])
        if capacity != spec["slotsPerNode"]:
            _invalid(field + ".capacitySlots", "stage_slots_per_node",
                     expected=spec["slotsPerNode"])
    for key in ("nodeIdPrefix", "hostLabelPrefix"):
        value = _str(nodes.get(key), field + "." + key)
        if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$", value):
            _invalid(field + "." + key, "prefix_invalid")
    for key in ("stateDir", "archiveDir", "nodeTokenFile", "boardTokenFile",
                "planFile"):
        _path(nodes.get(key), field + "." + key)
    for key, low, high in (("heartbeatIntervalMs", 1_000, 300_000),
                           ("retryBackoffMs", 100, 300_000),
                           ("retryBackoffMaxMs", 100, 3_600_000)):
        if key in nodes:
            _int(nodes[key], field + "." + key, low=low, high=high)
    for key, low, high in (("readinessTimeoutMs", 100, 120_000),
                           ("runnerPollSeconds", 0.05, 60.0)):
        if key in nodes:
            _number(nodes[key], field + "." + key, low=low, high=high)


def _validate_load(load, stage):
    field = "load"
    _keys(load, _LOAD_FIELDS, field)
    if load.get("kind") != "stub_http":
        _invalid(field + ".kind", "kind_invalid", expected="stub_http")
    concurrency = _int(load.get("concurrency"), field + ".concurrency",
                       low=1, high=4096)
    if concurrency != STAGES[stage]["targetLoad"]:
        _invalid(field + ".concurrency", "stage_target_load",
                 expected=STAGES[stage]["targetLoad"])
    _int(load.get("durationSeconds"), field + ".durationSeconds", low=1,
         high=86_400)
    if "warmupSeconds" in load:
        _int(load["warmupSeconds"], field + ".warmupSeconds", low=0,
             high=86_400)
    if "seed" in load:
        _int(load["seed"], field + ".seed", low=0, high=2**31 - 1)
    if "stubPortBase" in load:
        _int(load["stubPortBase"], field + ".stubPortBase", low=1, high=65535)
    mix = load.get("mix") or {}
    _keys(mix, _LOAD_MIX_FIELDS, field + ".mix")
    for key, value in mix.items():
        _int(value, field + ".mix." + key, low=0, high=1_000_000)


def _validate_gates(gates):
    field = "gates"
    if gates is None:
        return
    _keys(gates, _GATE_FIELDS, field)
    for key, value in gates.items():
        if key in _RATE_GATES or key in ("minMergesPerHour",
                                         "maxSnapshotP95Ms",
                                         "maxSnapshotSuccessRateMin"):
            _number(value, field + "." + key, low=0)
            if key in _RATE_GATES and value > 1:
                _invalid(field + "." + key, "rate_out_of_range", maximum=1)
        else:
            _int(value, field + "." + key, low=0)


def _validate_replay(replay):
    field = "replay"
    if replay is None:
        return
    _keys(replay, _REPLAY_FIELDS, field)
    enabled = _bool(replay.get("enabled", True), field + ".enabled")
    if not enabled:
        return
    for key in ("repo", "hiddenEval", "planFile"):
        _path(replay.get(key), field + "." + key)
    if replay.get("integratorJsonl") is not None:
        _path(replay["integratorJsonl"], field + ".integratorJsonl")
    arms = replay.get("arms")
    if not isinstance(arms, list) or not arms \
            or any(not isinstance(arm, str) or arm not in REPLAY_ARMS
                   for arm in arms) \
            or len(set(arms)) != len(arms):
        _invalid(field + ".arms", "arms_invalid", allowed=list(REPLAY_ARMS))
    arm_inputs = replay.get("armInputs")
    if arm_inputs is not None:
        if not isinstance(arm_inputs, dict):
            _invalid(field + ".armInputs", "object_required")
        unknown = sorted(set(arm_inputs) - set(arms))
        if unknown:
            _invalid(field + ".armInputs", "unknown_arm", arms=unknown)
        for arm, override in arm_inputs.items():
            _keys(override, _ARM_INPUT_FIELDS, field + ".armInputs." + arm)
            for key in ("repo", "hiddenEval", "planFile", "outDir",
                        "integratorJsonl"):
                if key in override and override[key] is not None:
                    _path(override[key], field + ".armInputs." + arm + "." + key)
            for key in ("baselineSha", "baselineObservedAt"):
                if key in override and override[key] is not None:
                    _str(override[key], field + ".armInputs." + arm + "." + key)
    if len(arms) > 1 and set(arm_inputs or {}) != set(arms):
        _invalid(field + ".armInputs", "per_arm_frozen_inputs_required",
                 arms=list(arms))
    if "baselineSha" in replay and replay["baselineSha"] is not None:
        _str(replay["baselineSha"], field + ".baselineSha")
    if "baselineObservedAt" in replay and replay["baselineObservedAt"] is not None:
        _str(replay["baselineObservedAt"], field + ".baselineObservedAt")
    if "outDir" in replay:
        _path(replay["outDir"], field + ".outDir")
    if "keepWorkdirs" in replay:
        _bool(replay["keepWorkdirs"], field + ".keepWorkdirs")


def _validate_report(report):
    if report is None:
        return
    field = "report"
    _keys(report, _REPORT_FIELDS, field)
    for key in ("outDir", "input"):
        if key in report:
            _path(report[key], field + "." + key)


def validate_config(document):
    """Fail-closed shape/stage validation; placeholders may remain unresolved."""
    _keys(document, _TOP_FIELDS, "config")
    if document.get("schemaVersion") != SCHEMA_VERSION \
            or document.get("kind") != CONFIG_KIND:
        _invalid("config", "unsupported_config")
    trial_id = _str(document.get("trialId"), "trialId")
    if not _ID_RE.match(trial_id):
        _invalid("trialId", "identifier_required")
    stage = _str(document.get("stage"), "stage")
    if stage not in STAGES:
        _invalid("stage", "stage_invalid", allowed=sorted(STAGES))
    _path(document.get("nodeStateRoot"), "nodeStateRoot")
    _path(document.get("secretsDir"), "secretsDir")
    centers = document.get("centers")
    _keys(centers, _CENTER_FIELDS, "centers")
    for name in ("remoteBoard", "controlPlane", "modelProxy"):
        _validate_service(name, centers.get(name))
    _validate_merge_train(centers.get("mergeTrain"))
    _check_url_set(document, stage, "centers")
    _validate_nodes(document.get("nodes"), stage)
    _validate_load(document.get("load"), stage)
    _validate_gates(document.get("gates"))
    _validate_replay(document.get("replay"))
    _validate_report(document.get("report"))
    return document


def load_config(path):
    return validate_config(_read_json(path, field="config"))


def _render(value, mapping):
    if isinstance(value, str):
        def replace(match):
            key = match.group(1)
            if key not in mapping:
                _invalid("template", "unknown_placeholder", placeholder=key)
            return str(mapping[key])
        return _PLACEHOLDER_RE.sub(replace, value)
    if isinstance(value, list):
        return [_render(item, mapping) for item in value]
    if isinstance(value, dict):
        return {key: _render(item, mapping) for key, item in value.items()}
    return value


def _node_id(spec, index):
    return "%s%02d" % (spec["nodeIdPrefix"], index + 1)


def _host_label(spec, index):
    return "%s%02d" % (spec["hostLabelPrefix"], index + 1)


def resolve_config(document, *, run_dir, bench_dir):
    """Render `{runDir}`/`{benchDir}`/node placeholders into concrete paths."""
    run_dir = str(Path(run_dir).resolve())
    bench_dir = str(Path(bench_dir).resolve())
    base = {"runDir": run_dir, "benchDir": bench_dir,
            "trialId": document["trialId"], "stage": document["stage"]}
    rendered = _render({key: value for key, value in document.items()
                        if key != "nodes"}, base)
    rendered["nodes"] = document["nodes"]
    spec = rendered["nodes"]
    node_state_root = rendered["nodeStateRoot"]
    secrets_dir = rendered["secretsDir"]
    nodes = []
    for index in range(int(spec["count"])):
        node_id = _node_id(spec, index)
        mapping = dict(base)
        mapping.update({
            "nodeId": node_id, "nodeIndex": str(index),
            "nodeStateRoot": node_state_root, "secretsDir": secrets_dir,
        })
        node = {"nodeId": node_id, "hostLabel": _host_label(spec, index),
                "index": index}
        for key in sorted(set(spec) - {"count", "capacitySlots",
                                       "nodeIdPrefix", "hostLabelPrefix"}):
            node[key] = _render(spec[key], mapping)
        node["capacitySlots"] = int(spec["capacitySlots"])
        for key in ("stateDir", "archiveDir", "nodeTokenFile", "boardTokenFile",
                    "planFile"):
            value = node[key]
            if not isinstance(value, str) or not value.startswith("/"):
                _invalid("nodes." + key, "absolute_path_required")
            if ".." in Path(value).parts:
                _invalid("nodes." + key, "path_traversal_refused")
        nodes.append(node)
    isolated = [node[key] for node in nodes
                for key in ("stateDir", "archiveDir", "nodeTokenFile",
                            "boardTokenFile", "planFile")]
    if len(set(isolated)) != len(isolated):
        _invalid("nodes", "node_path_collision")
    stub_base = rendered.get("load", {}).get("stubPortBase")
    if stub_base is not None:
        if int(stub_base) + len(nodes) - 1 > 65535:
            _invalid("load.stubPortBase", "stub_port_range_exceeded",
                     maximum=65535 - len(nodes) + 1)
        for index, node in enumerate(nodes):
            node["stubPort"] = int(stub_base) + index
    return {"config": rendered, "nodes": nodes, "runDir": run_dir,
            "benchDir": bench_dir}


def _step(step_id, *, argv=None, status="planned", runtime="local",
          authorization=None, reason=None, cwd=None):
    step = {"id": step_id, "status": status, "runtime": runtime}
    if argv is not None:
        step["argv"] = [str(item) for item in argv]
    if cwd is not None:
        step["cwd"] = str(cwd)
    if authorization is not None:
        step["authorization"] = authorization
    if reason is not None:
        step["reason"] = reason
    return step


def _service_steps(centers, stage, swarm_root, python):
    steps = []
    board = centers["remoteBoard"]
    if board.get("local"):
        local = board["local"]
        steps.append(_step(
            "remote_board_serve",
            argv=[python, str(swarm_root / "remote_board_server.py"), "serve",
                  "--db", local["db"], "--bind", local.get("bind", "127.0.0.1"),
                  "--port", str(local["port"])], cwd=swarm_root))
        steps.append(_step(
            "remote_board_mint_tokens", status="manual",
            runtime="local", reason="token_values_are_written_once_by_mint-token",
            argv=[python, str(swarm_root / "remote_board_server.py"),
                  "mint-token", "--db", local["db"], "--trial",
                  "{trialId}", "--node", "{nodeId}", "--slot", "{slotId}",
                  "--generation", "1", "--scopes", "worker,observer,service",
                  "--out", "{tokenFile}"]))
    else:
        steps.append(_step("remote_board_service", status="manual",
                           runtime="remote",
                           reason="provisioned_remote_board_required"))
    cp = centers["controlPlane"]
    if cp.get("local"):
        local = cp["local"]
        steps.append(_step(
            "control_plane_serve",
            argv=[python, str(swarm_root / "control_plane_server.py"), "serve",
                  "--db", local["db"], "--archive-dir", local["archiveDir"],
                  "--bind", local.get("bind", "127.0.0.1"),
                  "--port", str(local["port"])], cwd=swarm_root))
        steps.append(_step(
            "control_plane_mint_tokens", status="manual", runtime="local",
            reason="token_values_are_written_once_by_mint-token",
            argv=[python, str(swarm_root / "control_plane_server.py"),
                  "mint-token", "--db", local["db"], "--trial", "{trialId}",
                  "--node", "{nodeId}", "--scopes", "node", "--out",
                  "{nodeTokenFile}"]))
    else:
        steps.append(_step("control_plane_service", status="manual",
                           runtime="remote",
                           reason="provisioned_control_plane_required"))
    proxy = centers["modelProxy"]
    if proxy.get("kind") == "stub_metering" or proxy.get("meteringFile"):
        steps.append(_step(
            "model_proxy_metering", status="unavailable", runtime="local",
            reason="model_proxy_implementation_not_in_d6_scope",
            argv=None))
    else:
        steps.append(_step("model_proxy_service", status="manual",
                           runtime="remote",
                           reason="provisioned_model_proxy_required"))
    merge = centers["mergeTrain"]
    argv = [python, "-m", "peer_swarm.merge_train",
            "--state-dir", merge["stateDir"], "--plan", merge["planFile"],
            "--scope-policy", merge["scopePolicyFile"]]
    for run_id in merge["runIds"]:
        argv += ["--run-id", run_id]
    if merge.get("bearerFile"):
        argv += ["--bearer-file", merge["bearerFile"]]
    argv += ["--poll-interval",
             str(merge.get("pollIntervalSeconds", 5.0))]
    runtime = "local" if STAGES[stage]["deployment"] == "single_host" \
        else "center_host"
    steps.append(_step("merge_train_loop", argv=argv, runtime=runtime,
                       cwd=swarm_root))
    return steps


def _ladder(current_stage):
    order = ["stage0_single_host_stub"] + list(LADDER)
    rows = []
    for stage in order:
        spec = STAGES[stage]
        rows.append({"stage": stage, "deployment": spec["deployment"],
                     "targetLoad": spec["targetLoad"],
                     "nodes": spec.get("nodes"),
                     "slotsPerNode": spec.get("slotsPerNode")})
    index = order.index(current_stage)
    return {"order": order, "current": current_stage,
            "next": order[index + 1] if index + 1 < len(order) else None,
            "stages": rows}


def build_plan(config_path, document, *, run_dir, bench_dir, swarm_root=None,
               python=None, node_config_dir=None):
    """Return the dry-run orchestration plan; performs no I/O beyond reads."""
    swarm_root = Path(swarm_root or Path(__file__).resolve().parents[1])
    node_config_dir = (Path(node_config_dir) if node_config_dir is not None
                       else None)
    python = python or sys.executable
    resolved = resolve_config(document, run_dir=run_dir, bench_dir=bench_dir)
    config = dict(resolved["config"])
    config["_stage"] = config["stage"]
    centers = config["centers"]
    nodes = resolved["nodes"]
    run_dir = resolved["runDir"]
    bench_dir = resolved["benchDir"]
    gates = config.get("gates") or {}
    stop_conditions = [
        {"id": "budget_exhausted", "source": "model_proxy/control_plane",
         "action": "stop"},
        {"id": "node_lost", "metric": "lostNodes",
         "comparator": ">", "threshold": int(gates.get("maxLostNodes", 0)),
         "action": "stop"},
        {"id": "journal_gap", "metric": "journalGaps", "comparator": ">",
         "threshold": int(gates.get("maxJournalGaps", 0)), "action": "stop"},
    ]
    for key, gate_key in (("minMergesPerHour", "mergesPerHour"),
                          ("maxConflictRate", "conflictRate"),
                          ("maxScopeRejectionRate", "scopeRejectionRate"),
                          ("maxBoardNoiseRatio", "boardNoiseRatio"),
                          ("maxSnapshotP95Ms", "snapshotLatencyMsP95"),
                          ("maxSnapshotSuccessRateMin", "snapshotSuccessRate"),
                          ("maxUnknownTokenRatio", "unknownTokenRatio")):
        if key not in gates:
            continue
        comparator = "<" if key.startswith("min") \
            or key == "maxSnapshotSuccessRateMin" else ">"
        stop_conditions.append({"id": "gate_" + key, "metric": gate_key,
                                "comparator": comparator,
                                "threshold": gates[key], "action": "hold_stage"})
    phases = []
    preflight = [
        _step("validate_config",
              argv=[python, "-m", "peer_bench.multi_host_stress", "validate",
                    "--config", str(config_path), "--run-dir", run_dir,
                    "--bench-dir", bench_dir], cwd=swarm_root),
    ]
    for name, service in (("remoteBoard", centers["remoteBoard"]),
                          ("controlPlane", centers["controlPlane"]),
                          ("modelProxy", centers["modelProxy"])):
        preflight.append(_step(
            "probe_" + name, status="manual",
            runtime="remote" if service.get("local") is None else "local",
            reason="healthz_probe_at_execution_time", argv=None))
    phases.append({"name": "preflight", "status": "planned",
                   "steps": preflight})
    phases.append({"name": "centers", "status": "planned",
                   "steps": _service_steps(centers, config["stage"],
                                           swarm_root, python)})
    node_steps = []
    for node in nodes:
        agent_config = {
            "schemaVersion": 1, "kind": NODE_CONFIG_KIND,
            "trialId": config["trialId"], "nodeId": node["nodeId"],
            "capacitySlots": node["capacitySlots"],
            "controlPlaneUrl": centers["controlPlane"]["url"],
            "nodeTokenFile": node["nodeTokenFile"],
            "planFile": node["planFile"], "stateDir": node["stateDir"],
            "archiveDir": node["archiveDir"],
            "launchId": "%s-%s" % (config["trialId"], node["nodeId"]),
            "heartbeatIntervalMs": int(node.get("heartbeatIntervalMs", 20_000)),
            "retryBackoffMs": int(node.get("retryBackoffMs", 1_000)),
            "retryBackoffMaxMs": int(node.get("retryBackoffMaxMs", 30_000)),
            "readinessTimeoutMs": float(node.get("readinessTimeoutMs", 10_000)),
            "runnerPollSeconds": float(node.get("runnerPollSeconds", 1.0)),
            "readinessArgv": [python, "-c", "pass"],
            "runnerArgv": [python, "-c", "import time; time.sleep(3600)"],
        }
        node["agentConfig"] = agent_config
        node_steps.append(_step(
            "prepare_" + node["nodeId"], runtime="node_host",
            authorization="stage_runtime_authorization",
            status="manual",
            reason="copy_plan_template_and_mint_tokens_at_execution_time",
            argv=[python, "-c",
                  "import shutil,sys; from pathlib import Path; "
                  "dst=Path(sys.argv[2]); dst.parent.mkdir(parents=True,"
                  "exist_ok=True); shutil.copyfile(sys.argv[1],dst)",
                  centers["mergeTrain"]["planFile"], node["planFile"]]))
        agent_config_path = ((node_config_dir / ("%s.agent.json" % node["nodeId"]))
                             if node_config_dir is not None
                             else Path("nodes") / ("%s.agent.json" % node["nodeId"]))
        node_steps.append(_step(
            "run_" + node["nodeId"], status="unavailable",
            runtime="node_host", authorization="stage0_i_level_or_l_level",
            reason="node_agent_stub_runner_not_implemented_in_d6",
            argv=[python, "-m", "peer_swarm.node_agent",
                  "--config", str(agent_config_path)],
            cwd=swarm_root))
    phases.append({"name": "nodes", "status": "planned",
                   "isolation": "per-node stateDir/archiveDir/tokenFile/planFile",
                   "nodes": nodes, "steps": node_steps})
    load = config["load"]
    phases.append({"name": "load", "status": "unavailable",
                   "reason": "requires_separately_authorized_stage_run",
                   "spec": load,
                   "steps": [_step(
                       "stub_load", status="unavailable", runtime="load_host",
                       authorization="stage0_i_level_or_l_level",
                       reason="stub_worker_runner_not_implemented_in_d6")]})
    phases.append({"name": "collect", "status": "unavailable",
                   "reason": "requires_completed_stage_run",
                   "steps": [_step(
                       "collect_metrics_input", status="unavailable",
                       runtime="offline",
                       reason="collector_is_a_later_authorized_step")]})
    replay = config.get("replay") or {"enabled": False}
    replay_steps = []
    if replay.get("enabled"):
        default_integrator = str(Path(centers["mergeTrain"]["stateDir"])
                                 / "integrator.jsonl")
        arm_inputs = replay.get("armInputs") or {}
        seen_inputs = set()
        journals = []
        for arm in replay.get("arms", []):
            arm_cfg = dict(replay)
            arm_cfg.update(arm_inputs.get(arm) or {})
            journal = arm_cfg.get("integratorJsonl") or default_integrator
            journal_norm = os.path.normcase(os.path.normpath(journal))
            input_key = (arm_cfg.get("repo"), arm_cfg.get("hiddenEval"),
                         arm_cfg.get("planFile"), arm_cfg.get("baselineSha"),
                         arm_cfg.get("baselineObservedAt"), journal_norm)
            if input_key in seen_inputs:
                refuse("peer_multi_host_replay_arms_not_distinct", arm=arm)
            seen_inputs.add(input_key)
            journals.append(journal_norm)
            argv = [python, "-m", "peer_bench.replay",
                    "--repo", arm_cfg["repo"],
                    "--integrator-jsonl", journal,
                    "--hidden-eval", arm_cfg["hiddenEval"],
                    "--arm", arm, "--plan", arm_cfg["planFile"],
                    "--out", str(Path(arm_cfg.get(
                        "outDir", str(Path(run_dir) / "replay"))) / arm)]
            if arm_cfg.get("baselineSha"):
                argv += ["--baseline-sha", arm_cfg["baselineSha"]]
                if arm_cfg.get("baselineObservedAt"):
                    argv += ["--baseline-observed-at",
                             arm_cfg["baselineObservedAt"]]
            if arm_cfg.get("keepWorkdirs"):
                argv += ["--keep-workdirs"]
            replay_steps.append(_step(
                "replay_" + arm, argv=argv, status="planned",
                runtime="offline", authorization="post_run_offline", cwd=swarm_root))
        arms = replay.get("arms", [])
        if len(arms) > 1:
            explicit = all(isinstance(arm_inputs.get(arm), dict)
                           and arm_inputs[arm].get("integratorJsonl")
                           for arm in arms)
            if not explicit or len(set(journals)) != len(journals):
                refuse("peer_multi_host_replay_journals_not_distinct",
                       arms=list(arms))
    phases.append({"name": "replay", "status": "planned" if replay_steps else "skipped",
                   "steps": replay_steps})
    report_cfg = config.get("report") or {}
    report_argv = [python, "-m", "peer_bench.multi_host_stress", "report",
                   "--config", str(config_path),
                   "--input", report_cfg.get("input", str(Path(run_dir) / "metrics-input.json")),
                   "--out", report_cfg.get("outDir", str(Path(run_dir) / "report"))]
    phases.append({"name": "report", "status": "planned",
                   "steps": [_step("multi_host_metrics_report", argv=report_argv,
                                   status="planned", runtime="offline",
                                   authorization="post_collect_offline",
                                   cwd=swarm_root)]})
    phases.append({"name": "teardown", "status": "manual",
                   "reason": "stop_broadcast_archive_and_release_are_runtime_actions",
                   "steps": []})
    plan = {
        "schemaVersion": SCHEMA_VERSION, "kind": PLAN_KIND,
        "trialId": config["trialId"], "stage": config["stage"],
        "runDir": run_dir, "benchDir": bench_dir,
        "configSha256Pending": True,
        "ladder": _ladder(config["stage"]),
        "gates": gates, "stopConditions": stop_conditions,
        "phases": phases,
        "unavailableInThisChange": [
            "live_service_start", "stub_worker_load", "node_agent_stub_runner",
            "metrics_input_collection", "multi_host_execution",
        ],
    }
    return plan, resolved


def agent_configs(resolved):
    """Per-node `peer_node_agent_config` documents from a resolved plan input."""
    configs = []
    for node in resolved["nodes"]:
        config = node.get("agentConfig")
        if config:
            configs.append((node["nodeId"], config))
    return configs


def write_plan_outputs(config_path, out_dir, *, run_dir, bench_dir,
                       swarm_root=None, python=None):
    """Write `multi-host-plan.json` plus isolated per-node agent configs."""
    document = load_config(config_path)
    nodes_dir = Path(out_dir) / "nodes"
    plan, resolved = build_plan(config_path, document, run_dir=run_dir,
                                bench_dir=bench_dir, swarm_root=swarm_root,
                                python=python, node_config_dir=nodes_dir)
    out = Path(out_dir)
    nodes_dir.mkdir(parents=True, exist_ok=True)
    out.mkdir(parents=True, exist_ok=True)
    replace_json(out / PLAN_NAME, plan)
    written = []
    for node_id, agent_config in agent_configs(resolved):
        path = nodes_dir / ("%s.agent.json" % node_id)
        replace_json(path, agent_config)
        written.append(str(path))
    return {"plan": str(out / PLAN_NAME), "nodeConfigs": written,
            "nodes": len(written)}


def _parser():
    parser = argparse.ArgumentParser(prog="peer_bench.multi_host_stress")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("validate", "plan"):
        command = sub.add_parser(name)
        command.add_argument("--config", required=True)
        command.add_argument("--run-dir", default=None)
        command.add_argument("--bench-dir", default=None)
        if name == "plan":
            command.add_argument("--out", required=True)
    report = sub.add_parser("report")
    report.add_argument("--config", required=True)
    report.add_argument("--input", required=True)
    report.add_argument("--out", required=True)
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        if args.command == "validate":
            document = load_config(args.config)
            summary = {"ok": True, "stage": document["stage"],
                       "trialId": document["trialId"],
                       "load": document["load"]["concurrency"]}
            if args.run_dir and args.bench_dir:
                resolved = resolve_config(document, run_dir=args.run_dir,
                                          bench_dir=args.bench_dir)
                summary["nodes"] = len(resolved["nodes"])
            print(json.dumps(summary, sort_keys=True))
            return 0
        if args.command == "plan":
            if not args.run_dir or not args.bench_dir:
                raise Refusal("peer_multi_host_plan_usage",
                              missing=["--run-dir", "--bench-dir"])
            result = write_plan_outputs(args.config, args.out,
                                        run_dir=args.run_dir,
                                        bench_dir=args.bench_dir)
            print(json.dumps({"ok": True, **result}, sort_keys=True))
            return 0
        raise Refusal("peer_multi_host_stress_usage", command=args.command)
    except Refusal as refusal:
        print(json.dumps(refusal.as_dict(), sort_keys=True))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
