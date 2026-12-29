"""Executor-agnostic center wire contract (multi-host-scaling §4.2, issue #662 / C0).

The four center services (Global Control Plane, Remote Board, Merge Train, Model
Proxy) must stay reusable when the executor fleet evolves from route A (`orcad`
host nodes) to route B (headless container sandboxes): their request/response
contracts and persisted shapes may name only *logical* identifiers. This module
freezes that vocabulary and provides the static gate C1+ contract tests run:

* `CENTRAL_LOGICAL_IDS` — the six allowed identity fields: `trialId`, `nodeId`,
  `slotId`, `generation`, `branch`, `headSha`.
* `assert_center_contract(payload)` — recursively refuses a payload that carries
  executor-private fields (`terminalHandle`, `worktreeId`, anything `orcad`), an
  identifier-looking key outside the six-name allowlist (unknown IDs fail closed),
  or a host-local absolute path (POSIX `/…`, UNC `\\\\…`, `X:\…`) as a string value.

Nothing here is wired into a runtime path yet — there is no center service to guard.
The gate exists so C1's schemas and contract tests have one deterministic check to
call instead of re-growing the rule per endpoint.
"""

import re

from .errors import refuse

CENTRAL_LOGICAL_IDS = ("trialId", "nodeId", "slotId", "generation", "branch", "headSha")

# Executor-private names, matched case-insensitively on the whole key. `worktreeId`
# would also trip the identifier allowlist; it is named anyway so the refusal reason
# stays `executor_private_field` rather than the generic unknown-id one.
_PRIVATE_KEYS = frozenset({"terminalhandle", "worktreeid"})
_PRIVATE_KEY_PARTS = ("orcad",)

# An identifier-looking key is exactly `id`, ends in `_id`, or ends in camel `Id`/`ID`.
# Lowercase `id` alone is not enough — `valid`, `grid`, `hybrid` are ordinary words, not
# identity fields. Anything that looks like an identity but is not one of the six logical
# ids is refused: an unknown id field is exactly how `dispatchId`/`postId`-style executor
# handles would leak into a center contract.
_IDENTIFIER_KEY = re.compile(r"(?:^id$|_id$|Id$|ID$)")

_ABSOLUTE_PATH = re.compile(r"^(?:/|\\\\|[A-Za-z]:[\\/])")


def _is_identifier_key(key):
    return bool(_IDENTIFIER_KEY.search(key))


def _is_absolute_path(value):
    return bool(_ABSOLUTE_PATH.match(value))


def assert_center_contract(payload, *, field="payload"):
    """Return `payload` unchanged, or refuse the first contract violation found.

    The walk is depth-first over dicts and lists; every string *value* is checked for
    a host-absolute path (keys are identifiers, not paths). A payload that passes is
    safe to hand to any center service regardless of which executor produced it.
    """
    _walk(payload, field)
    return payload


def _walk(value, field):
    if isinstance(value, dict):
        for key, item in value.items():
            key_field = "%s.%s" % (field, key)
            if not isinstance(key, str) or not key:
                refuse("peer_center_contract_violation", field=field,
                       reason="contract_key_required")
            if _is_absolute_path(key):
                # A path-shaped key is a host-local address smuggled into the map itself —
                # path-keyed records (`{"/srv/x": …}`) are exactly how a remote path leaks.
                refuse("peer_center_contract_violation", field=key_field,
                       reason="host_absolute_path")
            lowered = key.lower()
            if lowered in _PRIVATE_KEYS or any(part in lowered
                                               for part in _PRIVATE_KEY_PARTS):
                refuse("peer_center_contract_violation", field=key_field,
                       reason="executor_private_field", key=key)
            if _is_identifier_key(key) and key not in CENTRAL_LOGICAL_IDS:
                refuse("peer_center_contract_violation", field=key_field,
                       reason="unknown_logical_id", key=key,
                       allowed=list(CENTRAL_LOGICAL_IDS))
            _walk(item, key_field)
    elif isinstance(value, (list, tuple)):
        for index, item in enumerate(value):
            _walk(item, "%s[%d]" % (field, index))
    elif isinstance(value, str):
        if _is_absolute_path(value):
            refuse("peer_center_contract_violation", field=field,
                   reason="host_absolute_path")
