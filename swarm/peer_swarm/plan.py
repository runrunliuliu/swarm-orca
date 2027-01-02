"""The fixed `peer-trial-v1` plan, read and re-verified by the Python Runner.

The bridge (`orchestration.peerLaunch`, issue #147) validates the same document before it writes
`plan.v1.json` (schemaVersion 1) or `plan.v2.json` (schemaVersion 2, the long-horizon contract)
and starts the supervised scheduler. The Runner re-reads it because it is the party
that will act on the contents: a plan that drifted between launch and read is a different plan, and
recomputing its hash here is what makes that visible instead of inheriting whatever file happens to
be there.

Two additions are Python-side, and deliberately not fields of the frozen plan:

* the **grant reference document** a `grantRef` points at is a `start_grant` submission record (the
  same document `start-grant-mint --record-file` takes), so the Runner can call `run-create
  --grant <grantId> --objective <objectiveText>` without inventing either value;
* group semantics — one group is one Run, and a Board-OFF member must be its own group because
  Board OFF means one Run per independent peer, not a shared Run with sharing switched off.

Nothing here is discovered from a parent directory, an environment variable or a default. Every
value is in the plan or the pinned grant record, and a missing one is a refusal before any effect.
"""

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from coordinator_io import canonical, digest

from .errors import refuse

SCHEMA_VERSION = 1
SCHEMA_VERSION_V2 = 2
PLAN_SCHEMA_VERSIONS = (SCHEMA_VERSION, SCHEMA_VERSION_V2)
GRANT_SCHEMA_VERSION = 1

_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_GIT_SHA = re.compile(r"^[0-9a-f]{40}$")

# `runtime` is the Worker launch pin, so each member is spelled the way the native CLI spells it:
# an Orca agent id (`--agent`), a provider model id (`--model`), a reasoning effort (`--effort`) and
# the Trae backend variant (`--backend-variant`). `profile` could name only one thing, and being
# passed as `--agent` it could never pin a model as well (#169).
#
# `model` is required, not optional: a Worker started without one runs whatever the host's own agent
# configuration says, which is default drift and not the plan the operator approved. An agent that
# cannot honour a launch-time model pin is therefore refused at dispatch by the native runtime (its
# catalog is the authority for that, not this document).
#
# The two optional options are capability-bound rather than agent-blind:
# * `backendVariant` is Trae's Max/standard switch, so it is refused for any other agent instead of
#   being sent as a flag that agent does not read;
# * `effort` is refused for Pi, whose thinking ladder the CLI deliberately does not rewrite into a
#   Trae effort value.
# Which agent/model/effort/variant *choices* exist (and Trae `gpt-5.4` requiring an explicit
# `standard` variant, or a model with no Max option) is a per-model catalog question answered by the
# native resolver at dispatch. That refusal is `worker_start_failed` and aborts the group; nothing
# here invents a default in its place.
_AGENT_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_MODEL_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:+@/-]{0,127}$")
_EFFORT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$")
_BACKEND_VARIANTS = ("max", "standard")
_BACKEND_VARIANT_AGENTS = ("trae",)
_EFFORT_EXEMPT_AGENTS = ("pi",)

_PLAN_FIELDS = ("schemaVersion", "trialId", "task", "runtime", "baseline", "members", "limits",
                "budget", "board", "evaluator", "selection")
_PLAN_FIELDS_V2 = _PLAN_FIELDS + ("lifecycle", "integration", "cluster")
_LIMIT_FIELDS = ("maxWorkers", "controllerLimit", "launchSkewMs", "startupTimeoutMs",
                 "perWorkerDurationMs", "trialDeadlineAt", "stopGraceMs", "evaluatorDrainMs")
_RUNTIME_FIELDS = ("cli", "agent", "model", "effort", "backendVariant")
_MEMBER_FIELDS = ("memberId", "group", "order", "grantRef")
_MEMBER_FIELDS_V2 = _MEMBER_FIELDS + ("role",)
_MEMBER_ROLES = ("builder", "tester")
_LIFECYCLE_FIELDS = ("mode", "perGenerationDurationMs", "maxGenerationsPerSlot",
                     "retireGraceMs", "respawnCooldownMs", "silenceTimeoutMs",
                     "coldStartContextMaxBytes")
_INTEGRATION_DISABLED_FIELDS = ("enabled",)
_INTEGRATION_ENABLED_FIELDS = ("enabled", "remoteUrl", "mainBranch", "branchPrefix",
                               "verifyCommand", "verifyTimeoutMs", "verifyLimits",
                               "mergeStrategy", "maxQueueDepth", "forgejo",
                               "github", "mode", "mergeTrain")
_INTEGRATION_MODES = ("local", "external")
_MERGE_TRAIN_FIELDS = ("batchSize", "maxSpeculativeBatches", "verifierConcurrency")
# Plan v2 multi-host extensions (multi-host-scaling §4, issue #662 / C0): every field is
# optional and absent means single-machine, so a pre-C0 plan validates byte-identically.
_BOARD_BACKENDS = ("local_orca", "remote_http")
_BOARD_V2_FIELDS = ("enabled", "backend", "remote")
_BOARD_REMOTE_FIELDS = ("endpoint", "tokenFile", "focusScopes", "snapshotMaxBytes")
_CLUSTER_FIELDS = ("enabled", "controlPlaneUrl", "nodeId", "nodeTokenFile",
                   "modelProxyUrl", "disableLocalQuotaRouting")
_HTTP_SCHEMES = ("https", "http")
# `integration.mode: "external"` points at the center Git/Merge Train service; `ssh://` and
# `git://` are as valid a remote as https there (design §4.1 requires a non-local URL).
_GIT_REMOTE_SCHEMES = ("https", "http", "ssh", "git")
# A URL must carry a literal non-empty authority in the raw string: `https:///path` would
# normalize into a host under JS `new URL`, so the check is on the text, not the parse.
_URL_HEAD = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://[^/?#\s]")
_INTEGRATION_FORGEJO_FIELDS = ("apiUrl", "repository")
_INTEGRATION_GITHUB_FIELDS = ("repository",)
_FORGEJO_API_URL = re.compile(r"^https?://\S+$")
_FORGEJO_REPOSITORY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*$")
_VERIFY_LIMIT_FIELDS = ("cpuSeconds", "memoryBytes")


def _object(value, *, code, field, keys, required=None):
    if not isinstance(value, dict):
        refuse(code, field=field, reason="object_required")
    unknown = sorted(set(value) - set(keys))
    if unknown:
        refuse(code, field=field, reason="unknown_field", fields=unknown)
    missing = sorted(set(keys if required is None else required) - set(value))
    if missing:
        refuse(code, field=field, reason="missing_field", fields=missing)
    return value


def _string(value, *, code, field, low=1, high=4096):
    if not isinstance(value, str) or not low <= len(value) <= high:
        refuse(code, field=field, low=low, high=high)
    return value


def _path_component(value, *, code, field):
    """A member id names a directory, so a separator or a dot entry would escape it."""
    _string(value, code=code, field=field, high=128)
    if value in (".", "..") or any(char in value for char in ("/", "\\", "\x00")):
        refuse(code, field=field, reason="path_component_required")
    return value


def _pattern(value, *, code, field, pattern, low=1, high=4096):
    _string(value, code=code, field=field, low=low, high=high)
    if not pattern.match(value):
        refuse(code, field=field, reason="identifier_required")
    return value


def _integer(value, *, code, field, low, high):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        refuse(code, field=field, low=low, high=high)
    return value


def _sha(value, *, code, field):
    if not isinstance(value, str) or not _SHA256.match(value):
        refuse(code, field=field, reason="sha256_hex_required")
    return value


def _absolute(value, *, code, field):
    if not isinstance(value, str) or not value or not value.startswith("/"):
        refuse(code, field=field, reason="absolute_path_required")
    return value


def _instant(value, *, code, field):
    if not isinstance(value, str):
        refuse(code, field=field, reason="instant_required")
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        refuse(code, field=field, reason="instant_required")
    if parsed.utcoffset() is None:
        refuse(code, field=field, reason="offset_required")
    return parsed


def plan_hash(plan):
    """sha256 over the canonical plan: key order is not identity, a value is."""
    return digest(canonical(plan))


def prompt_hash(prompt):
    return digest(prompt.encode("utf-8"))


def validate(raw, *, now=None, require_future_deadline=True):
    """Validate one `peer-trial-v1`/`peer-trial-v2` document and return it unmutated.

    Mirrors the frozen schema: unknown fields are refused rather than stripped, because a plan the
    Runner silently narrows is not the plan the caller hashed. Optional members such as
    `members[].role` and `integration` are validated when present but never defaulted into the
    returned document, so `plan_hash` still covers exactly the submitted bytes.
    """
    code = "peer_plan_invalid"
    if not isinstance(raw, dict):
        refuse(code, field="plan", reason="object_required")
    version = raw.get("schemaVersion")
    if version not in PLAN_SCHEMA_VERSIONS:
        refuse("peer_schema_unsupported", schemaVersion=version,
               supported=list(PLAN_SCHEMA_VERSIONS))
    is_v2 = version == SCHEMA_VERSION_V2
    fields = _PLAN_FIELDS_V2 if is_v2 else _PLAN_FIELDS
    required = [field for field in fields if field not in ("integration", "cluster")]
    plan = _object(raw, code=code, field="plan", keys=fields, required=required)
    _string(plan["trialId"], code=code, field="trialId", high=128)

    task = _object(plan["task"], code=code, field="task", keys=("prompt", "promptSha256"))
    _string(task["prompt"], code=code, field="task.prompt", high=65_536)
    _sha(task["promptSha256"], code=code, field="task.promptSha256")
    if prompt_hash(task["prompt"]) != task["promptSha256"]:
        refuse(code, field="task.promptSha256", reason="prompt_hash_mismatch")

    if isinstance(plan["runtime"], dict) and "profile" in plan["runtime"]:
        # Named instead of left to `unknown_field`: the old field was one string doing two jobs, and
        # an operator who keeps it must be told which two fields replaced it.
        refuse(code, field="runtime.profile", reason="profile_replaced",
               use=["runtime.agent", "runtime.model"])
    runtime = _object(plan["runtime"], code=code, field="runtime", keys=_RUNTIME_FIELDS,
                      required=("cli", "agent", "model"))
    _string(runtime["cli"], code=code, field="runtime.cli", high=64)
    _pattern(runtime["agent"], code=code, field="runtime.agent", pattern=_AGENT_ID, high=64)
    _pattern(runtime["model"], code=code, field="runtime.model", pattern=_MODEL_ID, high=128)
    if "effort" in runtime and runtime["agent"] in _EFFORT_EXEMPT_AGENTS:
        refuse(code, field="runtime.effort", reason="effort_agent_not_applicable",
               agent=runtime["agent"])
    if "effort" in runtime:
        _pattern(runtime["effort"], code=code, field="runtime.effort", pattern=_EFFORT_ID,
                 high=32)
    if "backendVariant" in runtime:
        if runtime["agent"] not in _BACKEND_VARIANT_AGENTS:
            refuse(code, field="runtime.backendVariant",
                   reason="backend_variant_agent_not_applicable", agent=runtime["agent"],
                   supportedAgents=list(_BACKEND_VARIANT_AGENTS))
        if runtime["backendVariant"] not in _BACKEND_VARIANTS:
            refuse(code, field="runtime.backendVariant", reason="backend_variant_unsupported",
                   supported=list(_BACKEND_VARIANTS))

    baseline = _object(plan["baseline"], code=code, field="baseline",
                       keys=("repo", "baseSha", "scaffoldSha"))
    _absolute(baseline["repo"], code=code, field="baseline.repo")
    for field in ("baseSha", "scaffoldSha"):
        if not isinstance(baseline[field], str) or not _GIT_SHA.match(baseline[field]):
            refuse(code, field="baseline." + field, reason="git_sha_required")

    members = plan["members"]
    if not isinstance(members, list) or not 1 <= len(members) <= 64:
        refuse(code, field="members", reason="count_out_of_range")
    member_fields = _MEMBER_FIELDS_V2 if is_v2 else _MEMBER_FIELDS
    seen_ids, seen_seats = set(), set()
    for index, raw_member in enumerate(members):
        member = _object(raw_member, code=code, field="members[%d]" % index,
                         keys=member_fields, required=_MEMBER_FIELDS)
        _path_component(member["memberId"], code=code,
                        field="members[%d].memberId" % index)
        _string(member["group"], code=code, field="members[%d].group" % index, high=128)
        _integer(member["order"], code=code, field="members[%d].order" % index, low=0, high=63)
        if is_v2 and "role" in member and member["role"] not in _MEMBER_ROLES:
            refuse(code, field="members[%d].role" % index, reason="member_role_unsupported",
                   supported=list(_MEMBER_ROLES))
        ref = _object(member["grantRef"], code=code, field="members[%d].grantRef" % index,
                      keys=("path", "sha256"))
        _absolute(ref["path"], code=code, field="members[%d].grantRef.path" % index)
        _sha(ref["sha256"], code=code, field="members[%d].grantRef.sha256" % index)
        if member["memberId"] in seen_ids:
            refuse(code, field="members", reason="duplicate_member_id",
                   memberId=member["memberId"])
        seen_ids.add(member["memberId"])
        seat = (member["group"], member["order"])
        if seat in seen_seats:
            refuse(code, field="members", reason="duplicate_seat",
                   group=member["group"], order=member["order"])
        seen_seats.add(seat)

    limits = _object(plan["limits"], code=code, field="limits", keys=_LIMIT_FIELDS)
    for field, low, high in (("maxWorkers", 1, 64), ("controllerLimit", 1, 64),
                             ("launchSkewMs", 0, 86_400_000),
                             ("startupTimeoutMs", 1_000, 3_600_000),
                             ("perWorkerDurationMs", 1_000, 604_800_000),
                             ("stopGraceMs", 0, 600_000),
                             ("evaluatorDrainMs", 0, 600_000)):
        _integer(limits[field], code=code, field="limits." + field, low=low, high=high)
    _instant(limits["trialDeadlineAt"], code=code, field="limits.trialDeadlineAt")

    # `maxCostUnits` is the provider-agnostic cost cap; Plan v2 adds `maxTokens`, the cumulative
    # token cap evaluated against `usage.tokens` (an `unknown` generation is a gap, never a zero).
    budget_keys = ("maxSubmissions", "maxCostUnits", "maxTokens") if is_v2 \
        else ("maxSubmissions", "maxCostUnits")
    budget = _object(plan["budget"], code=code, field="budget", keys=budget_keys,
                     required=("maxSubmissions",))
    _integer(budget["maxSubmissions"], code=code, field="budget.maxSubmissions",
             low=1, high=100_000)
    if "maxCostUnits" in budget:
        _integer(budget["maxCostUnits"], code=code, field="budget.maxCostUnits",
                 low=0, high=1_000_000_000)
    if is_v2 and "maxTokens" in budget:
        _integer(budget["maxTokens"], code=code, field="budget.maxTokens",
                 low=0, high=1_000_000_000)

    board = _object(plan["board"], code=code, field="board",
                   keys=_BOARD_V2_FIELDS if is_v2 else ("enabled",),
                   required=("enabled",))
    if not isinstance(board["enabled"], bool):
        refuse(code, field="board.enabled", reason="boolean_required")

    if is_v2:
        _validate_board(board, code=code)
        lifecycle = _object(plan["lifecycle"], code=code, field="lifecycle",
                            keys=_LIFECYCLE_FIELDS)
        if lifecycle["mode"] != "rolling_generation":
            refuse(code, field="lifecycle.mode", reason="lifecycle_mode_unsupported",
                   supported=["rolling_generation"])
        for field, low, high in (
                ("perGenerationDurationMs", 1_000, 604_800_000),
                ("maxGenerationsPerSlot", 1, 1_000),
                ("retireGraceMs", 0, 3_600_000),
                ("respawnCooldownMs", 0, 600_000),
                ("silenceTimeoutMs", 1_000, 604_800_000),
                ("coldStartContextMaxBytes", 1_024, 1_048_576)):
            _integer(lifecycle[field], code=code, field="lifecycle." + field,
                     low=low, high=high)
        if not plan["board"]["enabled"]:
            refuse(code, field="board.enabled", reason="rolling_generation_requires_board")
        if "integration" in plan:
            # Present-but-null is not "absent": the TS schema is `.optional()`, which refuses null.
            _validate_integration(plan["integration"], code=code)
        if "cluster" in plan:
            _validate_cluster(plan["cluster"], code=code)

    evaluator = plan["evaluator"]
    if evaluator is not None:
        evaluator = _object(evaluator, code=code, field="evaluator",
                            keys=("adapter", "version", "configSha256"))
        _string(evaluator["adapter"], code=code, field="evaluator.adapter", high=64)
        _integer(evaluator["version"], code=code, field="evaluator.version", low=1, high=1000)
        _sha(evaluator["configSha256"], code=code, field="evaluator.configSha256")

    selection = _object(plan["selection"], code=code, field="selection",
                        keys=("direction", "tieBreak"))
    if selection["direction"] not in ("minimize", "maximize"):
        refuse(code, field="selection.direction", reason="direction_required")
    if list(selection["tieBreak"]) != ["earliestAccepted", "candidateSha256"]:
        refuse(code, field="selection.tieBreak", reason="frozen_tie_break_required")

    now = now or datetime.now(timezone.utc)
    if require_future_deadline and _instant(limits["trialDeadlineAt"], code=code,
                                            field="limits.trialDeadlineAt") <= now:
        # A launch needs a future deadline; a restart after it must still be able to reconcile,
        # so only the admission read passes `require_future_deadline=True`.
        refuse(code, field="limits.trialDeadlineAt", reason="deadline_not_in_future")

    groups = group_members(plan, code=code)
    if plan["board"]["enabled"]:
        widest = max(len(group["members"]) for group in groups)
        if widest > limits["maxWorkers"]:
            # A team is admitted as a whole; serialising its members through fewer slots would
            # manufacture a team that never overlapped, which the design forbids.
            refuse(code, field="limits.maxWorkers", reason="team_must_fit_concurrently",
                   teamSize=widest, maxWorkers=limits["maxWorkers"])
    else:
        for group in groups:
            if len(group["members"]) != 1:
                refuse(code, field="members", reason="board_off_member_must_be_its_own_group",
                       group=group["group"])
    return plan


def _url_parts(value):
    """(scheme, hostname) for a URL with a literal non-empty authority, else None.

    The raw-string authority check keeps parity with the TS `new URL` boundary:
    `https:///path` must not normalize into a host on either side of the contract.
    """
    if not isinstance(value, str) or not _URL_HEAD.match(value):
        return None
    if any(char.isspace() for char in value):
        return None
    try:
        parts = urlsplit(value)
        hostname = parts.hostname
        # `.port` is the only accessor that validates: `host:bad` and out-of-range ports
        # raise ValueError here even though `.hostname` parses fine — the same refusal
        # `new URL` gives on the TS side.
        parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if not scheme or not hostname:
        return None
    return scheme, hostname


def _check_url(value, *, code, field, schemes):
    _string(value, code=code, field=field, high=4096)
    parts = _url_parts(value)
    if parts is None or parts[0] not in schemes:
        refuse(code, field=field, reason="url_with_host_required",
               schemes=sorted(schemes))


def _validate_board(board, *, code):
    """Plan v2 `board.backend`/`board.remote` (multi-host-scaling §4, fail-closed).

    `local_orca` is the default and the only backend with a client today; naming
    `board.remote` under it is refused so a plan cannot *look* remote while reading the
    local SQLite Board. `remote_http` requires the full remote block — a missing
    `endpoint`/`tokenFile` is a refusal, never a silent local fallback (design §4.1).
    """
    backend = board.get("backend", "local_orca")
    if backend not in _BOARD_BACKENDS:
        refuse(code, field="board.backend", reason="board_backend_unsupported",
               supported=list(_BOARD_BACKENDS))
    # Presence, not truthiness: `"remote": null` is a declared remote block the TS
    # `.optional()` already refuses — Python must not silently read it as absent.
    has_remote = "remote" in board
    if backend != "remote_http":
        if has_remote:
            refuse(code, field="board.remote",
                   reason="board_remote_requires_remote_backend")
        return
    if not has_remote:
        refuse(code, field="board.remote", reason="missing_field")
    section = _object(board["remote"], code=code, field="board.remote",
                      keys=_BOARD_REMOTE_FIELDS, required=("endpoint", "tokenFile"))
    _check_url(section["endpoint"], code=code, field="board.remote.endpoint",
               schemes=_HTTP_SCHEMES)
    _absolute(section["tokenFile"], code=code, field="board.remote.tokenFile")
    if "focusScopes" in section:
        scopes = section["focusScopes"]
        if not isinstance(scopes, list) or len(scopes) > 64:
            refuse(code, field="board.remote.focusScopes", reason="list_required")
        for index, scope in enumerate(scopes):
            _string(scope, code=code,
                    field="board.remote.focusScopes[%d]" % index, high=4096)
    if "snapshotMaxBytes" in section:
        _integer(section["snapshotMaxBytes"], code=code,
                 field="board.remote.snapshotMaxBytes", low=1024, high=1_048_576)


def _validate_cluster(cluster, *, code):
    """Plan v2 `cluster` (multi-host-scaling §3.2/§4): absent means single-machine.

    Every field beyond `enabled` is optional per the brief; the one fail-closed rule is
    the quota split — a node that routes model traffic through the center Proxy must not
    also run local quota routing, or the two limiters fight (design §1.3/§4.1).
    """
    section = _object(cluster, code=code, field="cluster", keys=_CLUSTER_FIELDS,
                      required=("enabled",))
    if not isinstance(section["enabled"], bool):
        refuse(code, field="cluster.enabled", reason="boolean_required")
    for field in ("controlPlaneUrl", "modelProxyUrl"):
        if field in section:
            _check_url(section[field], code=code, field="cluster." + field,
                       schemes=_HTTP_SCHEMES)
    if "nodeId" in section:
        _string(section["nodeId"], code=code, field="cluster.nodeId", high=128)
    if "nodeTokenFile" in section:
        _absolute(section["nodeTokenFile"], code=code, field="cluster.nodeTokenFile")
    if "disableLocalQuotaRouting" in section \
            and not isinstance(section["disableLocalQuotaRouting"], bool):
        refuse(code, field="cluster.disableLocalQuotaRouting",
               reason="boolean_required")
    if section["enabled"] is True and "modelProxyUrl" in section \
            and section.get("disableLocalQuotaRouting") is not True:
        refuse(code, field="cluster.disableLocalQuotaRouting",
               reason="model_proxy_requires_quota_routing_disabled")


def _validate_integration(integration, *, code):
    """Plan v2 `integration` (§4.2.1): disabled carries only `enabled`; enabled is fully pinned."""
    if integration is None:
        refuse(code, field="integration", reason="object_required")
    if not isinstance(integration, dict):
        refuse(code, field="integration", reason="object_required")
    enabled = integration.get("enabled")
    if enabled is False:
        _object(integration, code=code, field="integration",
                keys=_INTEGRATION_DISABLED_FIELDS, required=_INTEGRATION_DISABLED_FIELDS)
        return
    if enabled is not True:
        refuse(code, field="integration.enabled", reason="boolean_required")
    section = _object(integration, code=code, field="integration",
                      keys=_INTEGRATION_ENABLED_FIELDS,
                      required=[field for field in _INTEGRATION_ENABLED_FIELDS
                                if field not in ("forgejo", "github", "mode", "mergeTrain")])
    _string(section["remoteUrl"], code=code, field="integration.remoteUrl", high=4096)
    _string(section["mainBranch"], code=code, field="integration.mainBranch", high=256)
    _string(section["branchPrefix"], code=code, field="integration.branchPrefix", high=256)
    command = section["verifyCommand"]
    if not isinstance(command, list) or not 1 <= len(command) <= 64:
        refuse(code, field="integration.verifyCommand", reason="argv_required")
    for index, arg in enumerate(command):
        _string(arg, code=code, field="integration.verifyCommand[%d]" % index, high=4096)
    _integer(section["verifyTimeoutMs"], code=code, field="integration.verifyTimeoutMs",
             low=1, high=3_600_000)
    limits = _object(section["verifyLimits"], code=code, field="integration.verifyLimits",
                     keys=_VERIFY_LIMIT_FIELDS)
    _integer(limits["cpuSeconds"], code=code, field="integration.verifyLimits.cpuSeconds",
             low=0, high=86_400)
    _integer(limits["memoryBytes"], code=code, field="integration.verifyLimits.memoryBytes",
             low=0, high=1_099_511_627_776)
    if section["mergeStrategy"] != "rebase_ff_only":
        refuse(code, field="integration.mergeStrategy", reason="merge_strategy_unsupported",
               supported=["rebase_ff_only"])
    _integer(section["maxQueueDepth"], code=code, field="integration.maxQueueDepth",
             low=1, high=1024)
    if "forgejo" in section:
        _validate_integration_forgejo(section["forgejo"], code=code)
    if "github" in section:
        _validate_integration_github(section["github"], code=code)
    if "forgejo" in section and "github" in section:
        refuse(code, field="integration", reason="ambiguous_pr_provider",
               supported=["forgejo", "github"])
    mode = section.get("mode", "local")
    if mode not in _INTEGRATION_MODES:
        refuse(code, field="integration.mode", reason="integration_mode_unsupported",
               supported=list(_INTEGRATION_MODES))
    if "mergeTrain" in section:
        _validate_merge_train(section["mergeTrain"], code=code)
    if mode == "external":
        # The center Merge Train is a service, so the remote must be a real URL — a
        # filesystem path would mean the "external" integrator is still a local repo.
        _check_url(section["remoteUrl"], code=code, field="integration.remoteUrl",
                   schemes=_GIT_REMOTE_SCHEMES)


def _validate_merge_train(merge_train, *, code):
    """`integration.mergeTrain` (multi-host-scaling §3.3/§4): read by the center
    Integrator only — nodes validate the shape and otherwise ignore it."""
    section = _object(merge_train, code=code, field="integration.mergeTrain",
                      keys=_MERGE_TRAIN_FIELDS, required=_MERGE_TRAIN_FIELDS)
    for field, low, high in (("batchSize", 1, 64), ("maxSpeculativeBatches", 0, 16),
                             ("verifierConcurrency", 1, 64)):
        _integer(section[field], code=code,
                 field="integration.mergeTrain." + field, low=low, high=high)


def _validate_integration_forgejo(forgejo, *, code):
    """`integration.forgejo` (M3-ext, #612): the Forgejo API the integrator polls and merges.

    Carries no credential: the write token's file path lives in the pinned scheduler policy
    (`integrator.forgejo.bearerFile`), never in the hashed plan.
    """
    section = _object(forgejo, code=code, field="integration.forgejo",
                      keys=_INTEGRATION_FORGEJO_FIELDS,
                      required=_INTEGRATION_FORGEJO_FIELDS)
    _string(section["apiUrl"], code=code, field="integration.forgejo.apiUrl", high=512)
    if not _FORGEJO_API_URL.match(section["apiUrl"]):
        refuse(code, field="integration.forgejo.apiUrl", reason="http_url_required")
    _string(section["repository"], code=code, field="integration.forgejo.repository",
            high=256)
    if not _FORGEJO_REPOSITORY.match(section["repository"]):
        refuse(code, field="integration.forgejo.repository", reason="owner_repo_required")


def _validate_integration_github(github, *, code):
    """`integration.github` (issue #747): the host `gh` CLI is the provider client.

    Carries no credential and no API root: `gh api` reuses the operator's host
    authentication, so the plan only names the `owner/repo` the train may merge.
    """
    section = _object(github, code=code, field="integration.github",
                      keys=_INTEGRATION_GITHUB_FIELDS,
                      required=_INTEGRATION_GITHUB_FIELDS)
    _string(section["repository"], code=code, field="integration.github.repository",
            high=256)
    if not _FORGEJO_REPOSITORY.match(section["repository"]):
        refuse(code, field="integration.github.repository", reason="owner_repo_required")


def launch_config(plan):
    """The Worker launch pin as the native CLI takes it.

    `model` is always present because the plan requires it; `effort`/`backendVariant` are returned
    only when declared. Nothing is defaulted: an option the plan does not name is not silently set
    to the host's value.
    """
    runtime = plan["runtime"]
    config = {"agent": runtime["agent"]}
    for field in ("model", "effort", "backendVariant"):
        if field in runtime:
            config[field] = runtime[field]
    return config


def group_members(plan, *, code="peer_plan_invalid"):
    """Fold members into Runs, in plan order; the group is the Run, not a scheduling convenience."""
    groups = []
    index = {}
    for member in plan["members"]:
        group_name = member["group"]
        if group_name not in index:
            index[group_name] = len(groups)
            groups.append({"group": group_name, "members": []})
        groups[index[group_name]]["members"].append(member)
    for group in groups:
        group["members"].sort(key=lambda item: item["order"])
        refs = {(item["grantRef"]["path"], item["grantRef"]["sha256"])
                for item in group["members"]}
        if len(refs) != 1:
            # One Run has one grant. Two grants in one group would be two approvals wearing one
            # Run, and run-create binds exactly one of them.
            refuse(code, field="members", reason="group_needs_one_grant",
                   group=group["group"])
        path, sha = next(iter(refs))
        group["grantRef"] = {"path": path, "sha256": sha}
        group["runSlot"] = "%s-%s" % (plan["trialId"], group["group"])
    return groups


def member_role(member):
    """Plan v2 role read helper: absent means `builder`; the stored plan is never mutated."""
    return member.get("role") or "builder"


def resolved(plan):
    """The counts the bridge also reports, recomputed from the plan rather than trusted."""
    groups = group_members(plan)
    return {"peers": len(plan["members"]), "runs": len(groups),
            "worktrees": len(plan["members"]),
            "workerLimit": plan["limits"]["maxWorkers"],
            "controllerLimit": plan["limits"]["controllerLimit"],
            "controllerCapacity": min(plan["limits"]["controllerLimit"], len(groups))}


def read_pinned(path, sha256, *, what="authorization ref"):
    """Read one pinned document and require its current bytes to still hash to the pin."""
    target = Path(path)
    if not target.is_absolute():
        refuse("peer_plan_invalid", field=what, reason="absolute_path_required")
    try:
        info = target.stat()
    except OSError:
        refuse("peer_plan_invalid", field=what, reason="unreadable", path=str(target))
    if not target.is_file():
        refuse("peer_plan_invalid", field=what, reason="not_a_file", path=str(target))
    raw = target.read_bytes()
    actual = digest(raw)
    if actual != sha256:
        refuse("peer_plan_invalid", field=what, reason="pin_changed", path=str(target),
               expected=sha256, actual=actual)
    return raw, info


def read_grant_ref(ref, *, code="peer_plan_invalid"):
    """Read the pinned `start_grant` submission record a plan's `grantRef` names.

    It is the same document `start-grant-mint --record-file` accepts, so the two values the Runner
    needs — the grant id and the objective — cannot be typed twice and disagree.
    """
    raw, _ = read_pinned(ref["path"], ref["sha256"], what="grantRef")
    try:
        document = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        refuse(code, field="grantRef", reason="not_json", path=ref["path"])
    if not isinstance(document, dict):
        refuse(code, field="grantRef", reason="object_required")
    if document.get("schemaVersion") != GRANT_SCHEMA_VERSION:
        refuse("peer_schema_unsupported", field="grantRef",
               schemaVersion=document.get("schemaVersion"), supported=GRANT_SCHEMA_VERSION)
    if document.get("kind") != "start_grant":
        refuse(code, field="grantRef", reason="start_grant_required")
    grant_id = document.get("grantId")
    if not isinstance(grant_id, str) or not 1 <= len(grant_id) <= 128:
        refuse(code, field="grantRef.grantId")
    objective = document.get("objectiveText")
    if not isinstance(objective, str) or not 1 <= len(objective) <= 16_384:
        refuse(code, field="grantRef.objectiveText")
    return {"grantId": grant_id, "objectiveText": objective, "record": document,
            "sha256": ref["sha256"], "path": ref["path"]}


def resolve_directories(working_dir, archive_dir):
    """Two different, already existing absolute directories; neither may contain the other."""
    working = resolve_real_path(working_dir)
    archive = resolve_real_path(archive_dir)
    for field, value in (("workingDir", working), ("archiveDir", archive)):
        if not value.is_absolute():
            refuse("peer_plan_invalid", field=field, reason="absolute_path_required")
        if not value.is_dir():
            refuse("peer_plan_invalid", field=field, reason="directory_required", path=str(value))
    if working == archive:
        refuse("peer_plan_invalid", fields=["workingDir", "archiveDir"],
               reason="directories_must_differ")
    if _nested(working, archive) or _nested(archive, working):
        refuse("peer_plan_invalid", fields=["workingDir", "archiveDir"],
               reason="directories_must_not_nest")
    return working, archive


def resolve_real_path(value):
    """`readlink -f` for a path that may not exist yet (the bridge may create it after launch)."""
    target = Path(value)
    if not target.is_absolute():
        return target
    probe = target
    suffix = []
    while not probe.exists():
        parent = probe.parent
        if parent == probe:
            return target
        suffix.insert(0, probe.name)
        probe = parent
    resolved = probe.resolve()
    for name in suffix:
        resolved = resolved / name
    return resolved


def _nested(parent, child):
    try:
        child.relative_to(parent)
    except ValueError:
        return False
    return child != parent


