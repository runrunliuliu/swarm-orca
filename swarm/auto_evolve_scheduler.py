"""Persistent single-writer scheduler, claim reconciliation and breakers (AE-07/08/11).

This module is the cross-task scheduling authority that the per-task lifecycle
ledger cannot provide. It keeps one SQLite database under
``<state-dir>/scheduler/state.sqlite3`` and answers three questions in one
transaction before any external call:

* which task may claim an issue (one active claim per task),
* which attempt holds an execution slot and quota reservation,
* how many starts this night's authorization has consumed.

Occupancy is written and committed *before* the injected launch adapter runs.
A timeout, lost receipt or unknown launch identity therefore leaves the claim,
slot and reservation held: the caller must reconcile against the original
workspace, terminal and delivery evidence instead of sending a second launch
with a new id.

The state machine and occupancy table are reused from
:mod:`auto_evolve_lifecycle` (``EDGES``, ``TERMINAL_STATES``,
``occupancy_for``). Candidate selection and admission reuse
:func:`auto_evolve_plan.build_plan` on a frozen snapshot; this module never
reads the network, starts an Agent or writes to the public repository.

The launch adapter is a callable ``launch(request) -> outcome``. ``request`` is
a plain dict (attempt id, issue, repo, provider identity, agent/profile/model/
pool, authorization version). ``outcome`` may be a normalised mapping with
``status`` in ``started / unconfirmed / unknown / failed / never_started`` or a
raw ``worktree.create`` receipt; :func:`normalize_launch_outcome` turns both
into the same shape. Tests inject a fake adapter; this module contains no RPC.
"""

import contextlib
import fcntl
import json
import os
import sqlite3
import uuid
from pathlib import Path
import auto_evolve_capacity as occupancy
import auto_evolve_emergency as emergency
import auto_evolve_goals as goals_module
import auto_evolve_lifecycle as lifecycle
import auto_evolve_plan as planner
import auto_evolve_recovery as recovery
import auto_evolve_scheduler_fault as scheduler_fault

from auto_evolve_scheduler_common import (
    AUTHORIZATION_MAX_MS,
    CANDIDATE_CHECK_MAX,
    CANDIDATE_COOLDOWN_BASE_MS,
    CANDIDATE_COOLDOWN_MAX_MS,
    CANDIDATE_ROUND_BUDGET_MS,
    CLOCK_SKEW_MS,
    COLLECT_SHORT_CIRCUIT_REASONS,
    CONSECUTIVE_FAILURE_LIMIT,
    DEFAULT_MAX_SNAPSHOT_AGE_MS,
    DEFAULT_MAX_STARTS,
    DEFAULT_MENTORED_FAILURE_THRESHOLD,
    DEFAULT_REQUIRED_WINDOWS,
    DEFAULT_RESERVE_PERCENT,
    DEFAULT_TICK_PERIOD_MS,
    DEPENDENCY_CACHE_TTL_MS,
    DEPENDENCY_STATES_CACHE_NAME,
    DEPENDENCY_STATES_SCHEMA_VERSION,
    DEPENDENCY_STATE_VALUES,
    FAILURE_STATES,
    HUMAN_BACKLOG_LIMIT,
    LAUNCH_MODES,
    LAUNCH_STATUSES,
    MAX_STARTS,
    MENTORED_DEGRADATION_REASONS,
    MENTORED_FALLBACK_REASON,
    POOL_STOP_CODES,
    RECONCILE_BLOCK_AFTER_MS,
    RECONCILE_STATES,
    RUNTIME_MISMATCH_STOP_REASON,
    SCHEMA_VERSION,
    STOP_CODES,
    STOP_SCOPES,
    STORE_RELATIVE,
    SUCCESS_STATES,
    SchedulerError,
    TRANSIENT_GLOBAL_STOP_CODES,
    TRANSIENT_POOL_STOP_CODES,
    TRUSTED_DEPENDENCY_SOURCES,
    UNKNOWN_RESULT_STOP_CODE,
    WRITER_BUSY_LOG_NAME,
    _GLOBAL_FAILURE_CODES,
    _HELD,
    _IDENTITY_OR_STORAGE_CODES,
    _LOCAL_BLOCK_CODES,
    _POOL_FAILURE_CODES,
    _TRANSIENT_DRIFT_CODES,
    _UNCERTAIN_STATES,
    _at,
    _backlog_count,
    _cooldown_ms,
    _emergency_issue_ok,
    _fsync_dir,
    _integer,
    _issue_evidence_digest,
    _json,
    _load,
    _local_budget_reasons,
    _max_snapshot_age,
    _mentored_failure_threshold,
    _normalize_scope,
    _normalize_scope_entry,
    _number,
    _plan_summary,
    _pool_scope,
    _pool_snapshot,
    _pool_windows,
    _private_dir,
    _provider_identity,
    _reservation_buffers,
    _resolve_window_rules,
    _text,
    _window_reasons,
    build_launch_request,
    classify_candidate_failure,
    normalize_launch_outcome,
    require,
    task_key_for,
)
from auto_evolve_scheduler_store import (
    _SCHEMA,
    _attempt_row,
    _authorization_row,
    _emergency_auth_row,
    _emergency_request_row,
    _empty_dependency_cache,
    _merge_dependency_observations,
    _permit_row,
    _read_dependency_entries,
    _stop_row,
    authorization_policy,
    backfill_dependency_states,
    dependency_states_path,
    dependency_terminal_observations,
    extract_snapshot_dependency_observations,
    load_dependency_states_cache,
    merge_dependency_states,
    plan_dependency_states,
    read_dependency_states,
    record_dependency_states,
    save_dependency_states_cache,
    seeded_dependency_states,
)
from auto_evolve_scheduler_store import _StoreMethods
from auto_evolve_scheduler_authorization import _AuthorizationMethods
from auto_evolve_scheduler_attempts import _AttemptMethods
from auto_evolve_scheduler_round import _RoundMethods
from auto_evolve_scheduler_emergency import _EmergencyMethods


class SchedulerStore(_StoreMethods, _AuthorizationMethods, _AttemptMethods,
                 _RoundMethods, _EmergencyMethods):
    """One private SQLite store; every mutating method is a single transaction."""


def record_writer_busy(directory, *, at=None):
    """Append one lock-free ``writer_busy`` observation line (issue #566).

    A refused tick never held the writer lease, so this record must not
    depend on ``writer.lock`` or a SQLite write: one O_APPEND JSONL line
    under the scheduler directory that an independent watchdog can tail
    while the writer is still busy. ``O_NOFOLLOW`` keeps a planted symlink
    from redirecting the append outside the state directory.
    """
    path = Path(directory) / WRITER_BUSY_LOG_NAME
    line = (_json({'at': at, 'kind': 'writer_busy'}) + '\n').encode('utf-8')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW,
                 0o600)
    try:
        view = memoryview(line)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)
    dir_fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)
    return path


def open_store(state_dir, *, clock=lifecycle.now_ms):
    """Open the private scheduler store; the directory must be absolute."""
    return SchedulerStore(state_dir, clock=clock)


