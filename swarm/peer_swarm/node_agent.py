"""Thin node agent for multi-host Peer Swarm trials (issue #666 / C3).

One process per host. It reads a pinned node config, registers with the Global
Control Plane, claims this node's slice of the trial as a local-only
`node-plan.v2.json`, proves the local `orcad` readiness command, launches the
same `peer_runner.py` a single-host trial would run, heartbeats a §4.2-clean
overview, turns a CP `stop` into the scheduler's own `stop.v1.json`, and uploads
the archived `trial-summary.json` / `generations.v1.json` plus a SHA256 manifest
after the local trial reaches `archived`.

The agent never re-plans after registration: a reconnect retries the same
heartbeat against the same materialized plan and the same `trialDeadlineAt`.
"""

import argparse
import copy
import hashlib
import json
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from coordinator_io import canonical, parse, publish_new, replace_json

from . import overview as overview_module
from . import plan as plan_module
from .board_remote import read_token_file
from .center_contract import assert_center_contract
from .errors import Refusal, refuse

SCHEMA_VERSION = 1
CONFIG_KIND = "peer_node_agent_config"
NODE_PLAN_FILE = "node-plan.v2.json"
STOP_FILE = "stop.v1.json"
RUNNER_LOG = "node-runner.log"
ARCHIVE_MANIFEST = "node-archive.v1.json"

_CONFIG_FIELDS = (
    "schemaVersion", "kind", "trialId", "controlPlaneUrl", "nodeId",
    "capacitySlots", "nodeTokenFile", "planFile", "stateDir", "archiveDir",
    "launchId", "heartbeatIntervalMs", "retryBackoffMs", "retryBackoffMaxMs",
    "readinessArgv", "readinessTimeoutMs", "runnerArgv", "runnerPollSeconds",
)
_REQUIRED = ("schemaVersion", "kind", "trialId", "controlPlaneUrl", "nodeId",
             "capacitySlots", "nodeTokenFile", "planFile", "stateDir",
             "archiveDir")

_ID_RE = __import__("re").compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SAFE_CODE_RE = __import__("re").compile(r"^[a-z0-9_]{1,64}$")
_SAFE_TOKEN_RE = __import__("re").compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_PEER_RUNNER = Path(__file__).resolve().parents[1] / "peer_runner.py"

DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000
DEFAULT_RETRY_BACKOFF_MS = 1_000
DEFAULT_RETRY_BACKOFF_MAX_MS = 30_000
DEFAULT_READINESS_TIMEOUT_MS = 10_000
DEFAULT_RUNNER_POLL_SECONDS = 1.0


class TransportUnavailable(Exception):
    """Connection-level failure: retry with backoff, never a plan change."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class NodeAgentTransport:
    """Stdlib HTTP client for the six node-facing CP endpoints."""

    def __init__(self, endpoint, token, trial_id, *, timeout=15.0,
                 opener=None):
        if not isinstance(endpoint, str) or not endpoint.strip():
            refuse("peer_node_agent_config_invalid", field="controlPlaneUrl",
                   reason="endpoint_required")
        endpoint = endpoint.strip().rstrip("/")
        parts = urllib.parse.urlsplit(endpoint)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            refuse("peer_node_agent_config_invalid", field="controlPlaneUrl",
                   reason="http_url_required")
        if not isinstance(token, str) or not token.strip():
            refuse("peer_node_agent_token_invalid", reason="token_empty")
        if not isinstance(trial_id, str) or not _ID_RE.match(trial_id):
            refuse("peer_node_agent_config_invalid", field="trialId",
                   reason="trial_id_invalid")
        self.endpoint = endpoint
        self._token = token.strip()
        self.trial_id = trial_id
        self._timeout = float(timeout)
        self._opener = opener or urllib.request.build_opener(_NoRedirect)

    def _request(self, method, path, *, body=None, raw=None, query=None):
        url = self.endpoint + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        data = raw if raw is not None else (
            canonical(body) + b"\n" if body is not None else None)
        headers = {"Authorization": "Bearer " + self._token,
                   "Accept": "application/json"}
        if raw is not None:
            headers["Content-Type"] = "application/octet-stream"
        elif body is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, data=data, method=method,
                                         headers=headers)
        try:
            with self._opener.open(request, timeout=self._timeout) as response:
                payload = response.read()
        except urllib.error.HTTPError as error:
            detail = b""
            try:
                detail = error.read()
            except OSError:
                detail = b""
            code = "peer_node_agent_http_error"
            details = {"status": error.code}
            try:
                document = json.loads(detail.decode("utf-8"))
                if isinstance(document, dict) and isinstance(
                        document.get("error"), str):
                    code = document["error"]
                inner = document.get("details") if isinstance(document, dict) else None
                if isinstance(inner, dict):
                    for key, value in inner.items():
                        if isinstance(value, (str, int, float, bool)) \
                                or value is None:
                            details[str(key)[:64]] = value
            except (UnicodeDecodeError, ValueError):
                pass
            raise Refusal(code, **details) from None
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise TransportUnavailable(
                getattr(error, "reason", error).__str__()[:200]) from None
        if not payload:
            return {}
        try:
            document = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise Refusal("peer_node_agent_response_invalid",
                          reason="not_json") from None
        if not isinstance(document, dict):
            raise Refusal("peer_node_agent_response_invalid",
                          reason="object_required")
        return document

    def register(self, node_id, capacity_slots, plan_sha256=None):
        body = {"capacitySlots": int(capacity_slots)}
        if plan_sha256:
            body["planSha256"] = plan_sha256
        return self._request(
            "POST", "/v1/trials/%s/nodes/%s/register" % (
                urllib.parse.quote(self.trial_id, safe=""),
                urllib.parse.quote(node_id, safe="")), body=body)

    def plan(self, node_id):
        return self._request(
            "GET", "/v1/trials/%s/nodes/%s/plan" % (
                urllib.parse.quote(self.trial_id, safe=""),
                urllib.parse.quote(node_id, safe="")))

    def heartbeat(self, node_id, overview):
        return self._request(
            "POST", "/v1/trials/%s/nodes/%s/heartbeat" % (
                urllib.parse.quote(self.trial_id, safe=""),
                urllib.parse.quote(node_id, safe="")), body=overview)

    def upload_file(self, node_id, name, sha256, data):
        return self._request(
            "PUT", "/v1/trials/%s/nodes/%s/archive" % (
                urllib.parse.quote(self.trial_id, safe=""),
                urllib.parse.quote(node_id, safe="")),
            raw=bytes(data),
            query={"path": name, "sha256": sha256})


def _iso_now():
    return datetime.now(timezone.utc).isoformat()


def _read_json(path):
    target = Path(path)
    try:
        info = target.stat()
    except OSError:
        refuse("peer_node_agent_input_unreadable", field=str(target),
               reason="not_found")
    if not target.is_file():
        refuse("peer_node_agent_input_unreadable", field=str(target),
               reason="not_a_file")
    try:
        return parse(target.read_bytes())
    except (UnicodeDecodeError, ValueError) as error:
        refuse("peer_node_agent_input_unreadable", field=str(target),
               reason="not_json", detail=str(error)[:120])


def _absolute(value, *, field):
    if not isinstance(value, str) or not value.startswith("/"):
        refuse("peer_node_agent_config_invalid", field=field,
               reason="absolute_path_required")
    return value


def _argv(value, *, field):
    if value is None:
        return None
    if not isinstance(value, list) or not value \
            or any(not isinstance(item, str) or not item for item in value):
        refuse("peer_node_agent_config_invalid", field=field,
               reason="argv_required")
    return list(value)


def read_config(path):
    """Read and validate `peer_node_agent_config` v1; unknown fields refuse."""
    document = _read_json(path)
    if not isinstance(document, dict):
        refuse("peer_node_agent_config_invalid", field="config",
               reason="object_required")
    unknown = sorted(set(document) - set(_CONFIG_FIELDS))
    if unknown:
        refuse("peer_node_agent_config_invalid", field="config",
               reason="unknown_field", fields=unknown)
    missing = sorted(set(_REQUIRED) - set(document))
    if missing:
        refuse("peer_node_agent_config_invalid", field="config",
               reason="missing_field", fields=missing)
    if document.get("schemaVersion") != SCHEMA_VERSION \
            or document.get("kind") != CONFIG_KIND:
        refuse("peer_node_agent_config_invalid", field="config",
               reason="unsupported_config")
    trial_id = document.get("trialId")
    node_id = document.get("nodeId")
    for field, value in (("trialId", trial_id), ("nodeId", node_id)):
        if not isinstance(value, str) or not _ID_RE.match(value):
            refuse("peer_node_agent_config_invalid", field=field,
                   reason="identifier_required")
    endpoint = document.get("controlPlaneUrl")
    parts = urllib.parse.urlsplit(endpoint if isinstance(endpoint, str) else "")
    if parts.scheme not in ("http", "https") or not parts.netloc:
        refuse("peer_node_agent_config_invalid", field="controlPlaneUrl",
               reason="http_url_required")
    capacity = document.get("capacitySlots")
    if isinstance(capacity, bool) or not isinstance(capacity, int) \
            or not 1 <= capacity <= 64:
        refuse("peer_node_agent_config_invalid", field="capacitySlots",
               reason="integer_out_of_range")
    for field in ("nodeTokenFile", "planFile", "stateDir", "archiveDir"):
        _absolute(document.get(field), field=field)
    heartbeat = document.get("heartbeatIntervalMs", DEFAULT_HEARTBEAT_INTERVAL_MS)
    if isinstance(heartbeat, bool) or not isinstance(heartbeat, int) \
            or not 1_000 <= heartbeat <= 300_000:
        refuse("peer_node_agent_config_invalid", field="heartbeatIntervalMs",
               reason="integer_out_of_range")
    backoff = document.get("retryBackoffMs", DEFAULT_RETRY_BACKOFF_MS)
    backoff_max = document.get("retryBackoffMaxMs", DEFAULT_RETRY_BACKOFF_MAX_MS)
    for field, value, low, high in (
            ("retryBackoffMs", backoff, 100, 300_000),
            ("retryBackoffMaxMs", backoff_max, 100, 3_600_000)):
        if isinstance(value, bool) or not isinstance(value, int) \
                or not low <= value <= high:
            refuse("peer_node_agent_config_invalid", field=field,
                   reason="integer_out_of_range")
    if backoff_max < backoff:
        refuse("peer_node_agent_config_invalid", field="retryBackoffMaxMs",
               reason="below_retryBackoffMs")
    timeout = document.get("readinessTimeoutMs", DEFAULT_READINESS_TIMEOUT_MS)
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) \
            or not 100 <= float(timeout) <= 120_000:
        refuse("peer_node_agent_config_invalid", field="readinessTimeoutMs",
               reason="milliseconds_out_of_range")
    poll = document.get("runnerPollSeconds", DEFAULT_RUNNER_POLL_SECONDS)
    if isinstance(poll, bool) or not isinstance(poll, (int, float)) \
            or not 0.05 <= float(poll) <= 60.0:
        refuse("peer_node_agent_config_invalid", field="runnerPollSeconds",
               reason="number_out_of_range")
    launch_id = document.get("launchId")
    if launch_id is not None and (not isinstance(launch_id, str)
                                  or not 1 <= len(launch_id) <= 128):
        refuse("peer_node_agent_config_invalid", field="launchId",
               reason="string_required")
    placeholders = {"trialId": trial_id, "nodeId": node_id,
                    "stateDir": document["stateDir"],
                    "archiveDir": document["archiveDir"],
                    "plan": str(Path(document["stateDir"]) / NODE_PLAN_FILE),
                    "launchId": launch_id or "%s-%s" % (trial_id, node_id),
                    "cli": "{cli}"}
    runner_argv = _argv(document.get("runnerArgv"), field="runnerArgv")
    readiness_argv = _argv(document.get("readinessArgv"),
                           field="readinessArgv")
    return {**document, "launchId": placeholders["launchId"],
            "heartbeatIntervalMs": int(heartbeat),
            "retryBackoffMs": int(backoff),
            "retryBackoffMaxMs": int(backoff_max),
            "readinessTimeoutMs": float(timeout),
            "runnerPollSeconds": float(poll),
            "runnerArgv": runner_argv, "readinessArgv": readiness_argv}


class SubprocessHandle:
    """Default runner handle: one supervised child, log to `stateDir`."""

    def __init__(self, argv, *, log_path):
        self.argv = list(argv)
        self.pid = None
        log = open(log_path, "ab")
        try:
            self._process = subprocess.Popen(
                self.argv, stdin=subprocess.DEVNULL, stdout=log,
                stderr=subprocess.STDOUT, start_new_session=True)
        finally:
            log.close()
        self.pid = self._process.pid

    def poll(self):
        return self._process.poll()

    def terminate(self):
        self._process.terminate()

    def wait(self, timeout=None):
        return self._process.wait(timeout=timeout)


class NodeAgent:
    def __init__(self, config, *, transport=None, runner_factory=None,
                 sleep=None, clock=None):
        self.config = config
        self.trial_id = config["trialId"]
        self.node_id = config["nodeId"]
        self.state_dir = Path(config["stateDir"])
        self.archive_dir = Path(config["archiveDir"])
        self.plan_path = self.state_dir / NODE_PLAN_FILE
        self.stop_path = self.state_dir / STOP_FILE
        self.launch_id = config["launchId"]
        self._transport = transport
        self._runner_factory = runner_factory
        self._sleep = sleep if sleep is not None else time.sleep
        self._clock = clock or time.time
        self._plan = None
        self.runner = None
        self.assignment = None

    # -- setup -----------------------------------------------------------------

    def _ensure_dirs(self):
        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.archive_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        working, archive = plan_module.resolve_directories(
            str(self.state_dir.parent), str(self.archive_dir))
        self.working_dir = Path(working)
        self.archive_root = Path(archive)

    def _transport_default(self):
        token = read_token_file(self.config["nodeTokenFile"])
        return NodeAgentTransport(self.config["controlPlaneUrl"], token,
                                  self.trial_id)

    @property
    def transport(self):
        if self._transport is None:
            self._transport = self._transport_default()
        return self._transport

    def _with_backoff(self, fn):
        delay = float(self.config["retryBackoffMs"]) / 1000.0
        maximum = float(self.config["retryBackoffMaxMs"]) / 1000.0
        while True:
            try:
                return fn()
            except TransportUnavailable:
                self._sleep(delay)
                delay = min(maximum, delay * 2.0)

    # -- plan materialization ----------------------------------------------------

    def _load_template(self):
        document = _read_json(self.config["planFile"])
        plan = plan_module.validate(document, require_future_deadline=False)
        if plan["trialId"] != self.trial_id:
            refuse("peer_node_agent_plan_mismatch", field="trialId",
                   reason="trial_id_mismatch")
        if plan.get("schemaVersion") != plan_module.SCHEMA_VERSION_V2:
            refuse("peer_node_agent_plan_mismatch", field="schemaVersion",
                   reason="plan_v2_required")
        return plan

    @staticmethod
    def _assignment_slots(assignment):
        slots = ((assignment or {}).get("assignment") or {}).get("slots") \
            or (assignment or {}).get("slots") or []
        indexes = []
        for slot in slots:
            if not isinstance(slot, dict):
                continue
            for item in slot.get("memberIndexes") or []:
                if isinstance(item, int) and not isinstance(item, bool):
                    indexes.append(item)
        return sorted(set(indexes))

    def _select_members(self, template, indexes):
        members = template["members"]
        if not indexes:
            refuse("peer_node_assignment_empty", reason="no_member_indexes")
        if any(index < 0 or index >= len(members) for index in indexes):
            refuse("peer_node_assignment_invalid", reason="member_index_range")
        selected = {index: members[index] for index in indexes}
        groups = {}
        for index, member in enumerate(members):
            groups.setdefault(member["group"], set()).add(index)
        for group, all_indexes in groups.items():
            chosen = [index for index in all_indexes if index in selected]
            if chosen and len(chosen) != len(all_indexes):
                refuse("peer_node_assignment_invalid", group=group,
                       reason="group_split_across_nodes")
        return [selected[index] for index in sorted(selected)]

    def materialize_plan(self, assignment):
        """Write the local-only `node-plan.v2.json`; the deadline is never touched."""
        template = self._load_template()
        indexes = self._assignment_slots(assignment)
        members = self._select_members(template, indexes)
        plan = copy.deepcopy(template)
        plan["members"] = members
        cluster = dict(plan.get("cluster") or {})
        cluster.update({
            "enabled": True,
            "controlPlaneUrl": self.config["controlPlaneUrl"],
            "nodeId": self.node_id,
            "nodeTokenFile": self.config["nodeTokenFile"],
        })
        plan["cluster"] = cluster
        plan = plan_module.validate(plan, require_future_deadline=False)
        replace_json(self.plan_path, plan)
        self._plan = plan
        return plan

    # -- local readiness and runner ---------------------------------------------

    def _substitute(self, argv, *, field="argv"):
        plan = self._plan or {}
        cli = (plan.get("runtime") or {}).get("cli") or ""
        placeholders = {
            "trialId": self.trial_id, "nodeId": self.node_id,
            "stateDir": str(self.state_dir), "archiveDir": str(self.archive_dir),
            "plan": str(self.plan_path), "launchId": self.launch_id,
            "cli": cli,
        }
        try:
            return [item.format_map(placeholders) for item in argv]
        except KeyError as error:
            refuse("peer_node_agent_config_invalid", field=field,
                   reason="unknown_placeholder", placeholder=str(error))

    def check_readiness(self):
        argv = self.config.get("readinessArgv")
        if argv:
            argv = self._substitute(argv, field="readinessArgv")
        else:
            cli = ((self._plan or {}).get("runtime") or {}).get("cli")
            if not cli:
                refuse("peer_node_orca_not_ready", reason="runtime_cli_missing")
            argv = [cli, "status", "--json"]
        try:
            completed = subprocess.run(
                argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=float(self.config["readinessTimeoutMs"]) / 1000.0,
                check=False)
        except (OSError, subprocess.SubprocessError) as error:
            refuse("peer_node_orca_not_ready", reason="readiness_spawn_failed",
                   detail=type(error).__name__)
        if completed.returncode != 0:
            refuse("peer_node_orca_not_ready", reason="readiness_exit",
                   exitCode=completed.returncode)
        try:
            document = json.loads(completed.stdout.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            document = None
        if isinstance(document, dict):
            if document.get("ok") is False:
                refuse("peer_node_orca_not_ready", reason="readiness_not_ok")
            runtime = ((document.get("result") or {}).get("runtime") or {})
            state = runtime.get("state")
            if state is not None and state != "ready":
                refuse("peer_node_orca_not_ready", reason="runtime_not_ready",
                       state=state)
        return {"argv": argv, "exitCode": completed.returncode}

    def runner_argv(self):
        argv = self.config.get("runnerArgv")
        if argv:
            return self._substitute(argv, field="runnerArgv")
        return [sys.executable, str(_PEER_RUNNER),
                "--launch-id", self.launch_id,
                "--plan", str(self.plan_path),
                "--state-dir", str(self.state_dir),
                "--native-control-plane",
                "--archive-dir", str(self.archive_dir)]

    def start_runner(self):
        argv = self.runner_argv()
        factory = self._runner_factory or (
            lambda command: SubprocessHandle(
                command, log_path=self.state_dir / RUNNER_LOG))
        self.runner = factory(argv)
        return self.runner

    # -- heartbeat overview -------------------------------------------------------

    @staticmethod
    def _safe_code(value):
        return value if isinstance(value, str) and _SAFE_CODE_RE.match(value) \
            else None

    @staticmethod
    def _safe_slot(value):
        return value if isinstance(value, str) and _SAFE_TOKEN_RE.match(value) \
            and not value.startswith("/") else None

    def _memory_bytes(self):
        try:
            for line in Path("/proc/meminfo").read_text().splitlines():
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) * 1024
        except (OSError, ValueError, IndexError):
            pass
        return None

    def collect_overview(self):
        members = overview_module.read(self.state_dir, overview_module.MEMBERS_FILE) or {}
        generations = overview_module.read(self.state_dir, overview_module.GENERATIONS_FILE) or {}
        member_rows = members.get("members") or []
        generation_rows = generations.get("generations") or []
        active = set()
        for row in member_rows:
            if not isinstance(row, dict):
                continue
            state = row.get("dispatchState")
            release = (row.get("release") or {}).get("state")
            if state in ("started", "dispatched", "running") \
                    or (state and release not in ("released", "none", None)):
                slot = self._safe_slot(row.get("slotId"))
                if slot:
                    active.add(slot)
        frozen = 0
        for row in generation_rows:
            if isinstance(row, dict) and row.get("exitReason") == "frozen":
                frozen += 1
        gaps = []
        for source in (members.get("gaps") or [], generations.get("gaps") or []):
            for gap in source:
                if not isinstance(gap, dict):
                    continue
                clean = {"code": self._safe_code(gap.get("code")) or "unknown"}
                slot = self._safe_slot(gap.get("slotId"))
                if slot:
                    clean["slotId"] = slot
                generation = gap.get("generation")
                if isinstance(generation, int) and not isinstance(generation, bool):
                    clean["generation"] = generation
                gaps.append(clean)
        slot_ids = sorted({self._safe_slot(row.get("slotId"))
                           for row in member_rows
                           if isinstance(row, dict)} - {None})
        try:
            disk_free = shutil.disk_usage(str(self.state_dir)).free
        except OSError:
            disk_free = None
        running = self.runner is not None and self.runner.poll() is None
        overview = {
            "nodeId": self.node_id,
            "state": "online" if running else ("starting" if self.runner is None else "exited"),
            "activeSlots": len(active),
            "totalGenerations": (len(generation_rows)
                                 if generations else None),
            "frozenSlots": frozen if generations else None,
            "slotIds": slot_ids,
            "memBytes": self._memory_bytes(),
            "diskFreeBytes": disk_free,
            "gaps": gaps[:64],
        }
        assert_center_contract(overview, field="overview")
        return overview

    def heartbeat_once(self):
        overview = self.collect_overview()
        response = self.transport.heartbeat(self.node_id, overview)
        stop = (response or {}).get("stop")
        if isinstance(stop, dict):
            self.write_stop(stop)
        return response

    def heartbeat_with_backoff(self):
        return self._with_backoff(self.heartbeat_once)

    # -- stop ---------------------------------------------------------------------

    def write_stop(self, stop):
        """Turn a CP stop into the scheduler's own `stop.v1.json`; never overwrite."""
        if self.stop_path.exists():
            return {"path": str(self.stop_path), "replayed": True}
        document = {
            "schemaVersion": 1,
            "reason": (stop.get("reason") if isinstance(stop, dict) else None)
                      or "control_plane_stop",
            "source": (stop.get("source") if isinstance(stop, dict) else None)
                      or "control_plane",
            "observedAt": _iso_now(),
        }
        if isinstance(stop, dict):
            for field in ("usedTokens", "maxTokens"):
                if isinstance(stop.get(field), (int, float)) \
                        and not isinstance(stop.get(field), bool):
                    document[field] = stop[field]
            if isinstance(stop.get("coverage"), str):
                document["coverage"] = stop["coverage"][:64]
        try:
            publish_new(self.stop_path, document)
        except FileExistsError:
            return {"path": str(self.stop_path), "replayed": True}
        except OSError as error:
            refuse("peer_node_stop_write_failed", reason=str(error)[:200])
        return {"path": str(self.stop_path), "replayed": False}

    # -- archive upload --------------------------------------------------------------

    def _find_archive(self):
        candidates = []
        try:
            for child in self.archive_dir.iterdir():
                if child.is_dir() and child.name.startswith(
                        "trial-%s-" % self.trial_id):
                    candidates.append(child)
        except OSError:
            return None
        if not candidates:
            return None
        return max(candidates, key=lambda item: item.stat().st_mtime)

    def _upload_one(self, name, path):
        data = Path(path).read_bytes()
        sha = hashlib.sha256(data).hexdigest()
        self.transport.upload_file(self.node_id, name, sha, data)
        return {"path": name, "sha256": sha, "bytes": len(data)}

    def upload_archive(self):
        archive = self._find_archive()
        summary_candidates = []
        if archive is not None:
            summary_candidates.append(archive / "capture" / "trial-summary.json")
        summary_candidates.append(self.state_dir / "captures" / "trial-summary.json")
        generations = self.state_dir / "generations.v1.json"
        files = []
        for name, candidate in (
                ("trial-summary.json", next((p for p in summary_candidates
                                             if p.is_file()), None)),
                ("generations.v1.json", generations if generations.is_file() else None)):
            if candidate is None:
                continue
            files.append(self._upload_one(name, candidate))
        manifest = {
            "schemaVersion": SCHEMA_VERSION,
            "kind": "peer_node_archive_manifest",
            "trialId": self.trial_id,
            "nodeId": self.node_id,
            "archive": {"name": archive.name if archive is not None else None},
            "files": files,
        }
        assert_center_contract(manifest, field="archiveManifest")
        payload = canonical(manifest) + b"\n"
        sha = hashlib.sha256(payload).hexdigest()
        self.transport.upload_file(self.node_id, ARCHIVE_MANIFEST, sha, payload)
        files.append({"path": ARCHIVE_MANIFEST, "sha256": sha,
                      "bytes": len(payload)})
        return {"files": files, "archive": archive.name if archive else None}

    def upload_archive_with_backoff(self):
        return self._with_backoff(self.upload_archive)

    # -- orchestration ---------------------------------------------------------------

    def register_with_backoff(self):
        plan_sha = None
        try:
            template = self._load_template()
            plan_sha = plan_module.plan_hash(template)
        except Refusal:
            plan_sha = None
        response = self._with_backoff(
            lambda: self.transport.register(self.node_id,
                                            self.config["capacitySlots"],
                                            plan_sha256=plan_sha))
        self.assignment = response
        return response

    def run(self):
        self._ensure_dirs()
        registration = self.register_with_backoff()
        stop = registration.get("stop")
        if isinstance(stop, dict):
            self.write_stop(stop)
            return {"state": "stopped_before_start", "stop": stop}
        self.assignment = registration
        self.materialize_plan(registration)
        self.check_readiness()
        self.start_runner()
        uploaded = False
        heartbeat_interval = float(self.config["heartbeatIntervalMs"]) / 1000.0
        next_heartbeat = self._clock()
        while True:
            exit_code = self.runner.poll()
            if exit_code is not None:
                if not uploaded:
                    try:
                        self.upload_archive_with_backoff()
                    except Refusal as refusal:
                        return {"state": "archive_upload_failed",
                                "detail": refusal.code,
                                "exitCode": exit_code}
                    uploaded = True
                return {"state": "exited", "exitCode": exit_code,
                        "launchId": self.launch_id, "nodeId": self.node_id,
                        "trialId": self.trial_id}
            now = self._clock()
            if now >= next_heartbeat:
                self.heartbeat_with_backoff()
                next_heartbeat = self._clock() + heartbeat_interval
            self._sleep(float(self.config["runnerPollSeconds"]))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True,
                        help="peer_node_agent_config JSON file")
    args = parser.parse_args(argv)
    try:
        config = read_config(args.config)
        agent = NodeAgent(config)
        result = agent.run()
    except Refusal as refusal:
        print(json.dumps(refusal.as_dict(), sort_keys=True))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0 if result.get("state") == "exited" and result.get("exitCode") == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
