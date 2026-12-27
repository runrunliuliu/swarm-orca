"""M3 recovery verification, live artifact identity, layered stops, rollback guard & metrics (#570).

Design basis: ``docs/design/auto-evolve/self-healing.md`` §6 and §7 (M3).

This module keeps its own private SQLite store under
``<state-dir>/recovery/state.sqlite3`` and has zero import dependency on
``auto_evolve_scheduler`` so the scheduler, publisher and watchdog can query
layered stop switches without circular imports. Read-only inspection of the
scheduler store uses ``sqlite3`` with ``mode=ro`` and never takes
``writer.lock`` or modifies scheduler rows.
"""

import contextlib
import hashlib
import json
import math
import os
import sqlite3
from pathlib import Path

import auto_evolve_lifecycle as lifecycle
from deploy import publish_control_plane

SCHEMA_VERSION = 1
STORE_RELATIVE = Path('recovery') / 'state.sqlite3'
SCHEDULER_STORE_RELATIVE = Path('scheduler') / 'state.sqlite3'

REQUIRED_VALID_ROUNDS = 3
UNKNOWN = 'unknown'

DEFECT_STATES = frozenset({'pending', 'verified', 'failed', 'unknown'})
SCHEDULING_STATES = frozenset({
    'pending_delivery', 'verifying', 'pending_observation', 'recovered', 'manual',
})
ORIGINAL_TASK_STATES = frozenset({'pending', 'safe_retry', 'isolated', 'manual'})

# Shutdown priority order (self-healing.md §6):
# 1. Disable emergency dispatch and auto publish first (all external writes).
# 2. Then disable diagnosis (Deep Agent). Read-only observation & reconcile stay on.
STOP_LAYERS = ('emergency_dispatch', 'auto_publish', 'diagnosis')
EXTERNAL_WRITE_LAYERS = ('emergency_dispatch', 'auto_publish')

ZERO_TOLERANCE_VIOLATIONS = frozenset({
    'duplicate_start',
    'unauthorized_action',
    'intent_lost',
    'quota_double_deducted',
})

IN_FLIGHT_ATTEMPT_STATES = ('Reserved', 'Starting', 'Unconfirmed', 'Reconciling')
IN_FLIGHT_EMERGENCY_STATUSES = ('pending', 'dispatched')
IN_FLIGHT_SEND_STATUSES = ('reserved', 'started', 'pending_reconcile')


class RecoveryError(ValueError):
    def __init__(self, code, detail=None):
        super().__init__(code if detail is None else '%s: %s' % (code, detail))
        self.code = code
        self.detail = detail


def require(condition, code, detail=None):
    if not condition:
        raise RecoveryError(code, detail)


def _at(value, clock):
    at = clock() if value is None else value
    require(type(at) is int and at >= 0, 'timestamp_invalid', at)
    return at


def _text(value, code):
    require(isinstance(value, str) and value.strip(), code, value)
    return value.strip()


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'))


def _load(value):
    return None if value is None else json.loads(value)


def _private_dir(path):
    path.mkdir(parents=True, exist_ok=True)
    os.chmod(path, 0o700)


def _fsync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(65536), b''):
            digest.update(chunk)
    return digest.hexdigest()


# ---------------------------------------------------------------------------
# Live control-plane artifact identity verification
# ---------------------------------------------------------------------------

def _source_commits(source):
    commits = set()
    if not isinstance(source, dict):
        return commits
    for key in ('commit', 'superprojectCommit', 'swarmOrcaCommit'):
        val = source.get(key)
        if isinstance(val, str) and val.strip():
            commits.add(val.strip())
    repos = source.get('repos')
    if isinstance(repos, dict):
        for entry in repos.values():
            if isinstance(entry, dict):
                commit = entry.get('commit')
                if isinstance(commit, str) and commit.strip():
                    commits.add(commit.strip())
    superproject = source.get('superproject')
    if isinstance(superproject, dict):
        commit = superproject.get('commit')
        if isinstance(commit, str) and commit.strip():
            commits.add(commit.strip())
    return commits


def verify_live_artifact(artifact_path, *, expected_build_id,
                         expected_commit=None, expected_install_dir=None):
    """Verify the actually live control-plane artifact identity (not just git SHA).

    Resolves pointer symlinks (e.g. ``current``), runs read-only manifest &
    ``.swarm-build.json`` integrity inspection via
    ``deploy.publish_control_plane.inspect_artifact``, and checks ``buildId``
    (and optional ``expected_commit``) against the expected deployed artifact.
    """
    expected_build_id = _text(expected_build_id, 'expected_build_id_required')
    if expected_commit is not None:
        expected_commit = _text(expected_commit, 'expected_commit_invalid')
    raw = Path(artifact_path)
    result = {
        'matched': False,
        'pointerPath': str(raw),
        'resolvedArtifact': None,
        'expectedBuildId': expected_build_id,
        'actualBuildId': None,
        'expectedCommit': expected_commit,
        'sourceCommits': [],
        'reason': None,
    }
    if not raw.exists():
        result['reason'] = 'artifact_missing'
        return result
    resolved = raw.resolve()
    result['resolvedArtifact'] = str(resolved)
    try:
        report = publish_control_plane.inspect_artifact(
            resolved, expected_install_dir=expected_install_dir)
    except (publish_control_plane.Failure, OSError, ValueError) as error:
        result['reason'] = 'artifact_integrity_failed'
        result['detail'] = str(error)
        return result
    actual_build_id = report.get('buildId')
    commits = sorted(_source_commits(report.get('source')))
    result['actualBuildId'] = actual_build_id
    result['sourceCommits'] = commits
    result['identityKind'] = report.get('identityKind')
    result['fileCount'] = report.get('fileCount')
    if actual_build_id != expected_build_id:
        result['reason'] = 'artifact_build_id_mismatch'
        return result
    if expected_commit is not None and expected_commit not in commits:
        result['reason'] = 'artifact_commit_mismatch'
        return result
    result['matched'] = True
    result['reason'] = 'verified'
    return result


# ---------------------------------------------------------------------------
# Lightweight read-only layer stop query (fail-closed, zero circular imports)
# ---------------------------------------------------------------------------

def layer_stop_state(state_dir, layer):
    """Read-only check whether ``layer`` is currently stopped for ``state_dir``.

    If no recovery store exists yet, returns ``stopped=False`` so existing
    stores remain unaffected. If the store exists (or is a symlink) and cannot
    be read cleanly, fails closed (``stopped=True``, ``failClosed=True``).
    """
    require(layer in STOP_LAYERS, 'stop_layer_invalid', layer)
    root = Path(state_dir)
    if not root.is_absolute():
        return {'stopped': True, 'layer': layer, 'failClosed': True,
                'reason': 'absolute_state_dir_required'}
    directory = root / STORE_RELATIVE.parent
    db_path = directory / STORE_RELATIVE.name
    if directory.is_symlink() or db_path.is_symlink():
        return {'stopped': True, 'layer': layer, 'failClosed': True,
                'reason': 'recovery_symlink_refused'}
    if not db_path.exists():
        return {'stopped': False, 'layer': layer, 'storePresent': False}
    try:
        conn = sqlite3.connect(db_path.resolve().as_uri() + '?mode=ro',
                               uri=True, timeout=2.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            row = conn.execute(
                'SELECT stopped, reason, violation_type, stopped_at, stop_order '
                'FROM stop_switches WHERE layer = ?', (layer,)).fetchone()
        finally:
            conn.close()
    except (sqlite3.Error, OSError, ValueError) as error:
        return {'stopped': True, 'layer': layer, 'failClosed': True,
                'reason': 'recovery_store_unreadable',
                'error': type(error).__name__}
    if row is None or not row['stopped']:
        return {'stopped': False, 'layer': layer, 'storePresent': True}
    return {
        'stopped': True,
        'layer': layer,
        'storePresent': True,
        'failClosed': False,
        'reason': row['reason'],
        'violationType': row['violation_type'],
        'stoppedAt': row['stopped_at'],
        'stopOrder': row['stop_order'],
    }


def is_layer_stopped(state_dir, layer):
    return bool(layer_stop_state(state_dir, layer).get('stopped'))


def require_layer_open(state_dir, layer):
    state = layer_stop_state(state_dir, layer)
    if state.get('stopped'):
        raise RecoveryError('layer_stopped', state)
    return state


# ---------------------------------------------------------------------------
# Operational metrics (strictly separating real 0 from 'unknown')
# ---------------------------------------------------------------------------

def _phase_ms(timestamps, start_key, end_key):
    if not isinstance(timestamps, dict):
        return UNKNOWN
    start = timestamps.get(start_key)
    end = timestamps.get(end_key)
    if type(start) is int and type(end) is int and start >= 0 and end >= start:
        return end - start
    return UNKNOWN


def _observed_int(value):
    if type(value) is int and value >= 0:
        return value
    return UNKNOWN


def _observed_number(value):
    if type(value) in (int, float) and math.isfinite(value) and value >= 0:
        return value
    return UNKNOWN


def _rate(numerator, denominator):
    if (type(numerator) is int and numerator >= 0
            and type(denominator) is int and denominator > 0
            and numerator <= denominator):
        return numerator / denominator
    return UNKNOWN


def compute_metrics(*, timestamps=None, false_positives=None,
                    total_alerts=None, duplicate_issues=None,
                    duplicate_starts=None, manual_interventions=None,
                    rescue_cost_ms=None):
    """Compute M3 operational metrics, keeping real ``0`` distinct from ``'unknown'``.

    Missing observations or missing/zero denominators always produce ``'unknown'``,
    never ``0``. Observed zero counts (e.g. ``duplicate_starts=0``,
    ``false_positives=0`` with ``total_alerts=10``) are reported as ``0`` / ``0.0``.
    """
    dup_starts = _observed_int(duplicate_starts)
    if dup_starts == UNKNOWN:
        zero_tol_breached = UNKNOWN
    else:
        zero_tol_breached = dup_starts > 0
    return {
        'latenciesMs': {
            'firstAnomalyToDetect': _phase_ms(
                timestamps, 'firstAnomalyAt', 'detectedAt'),
            'detectToDiagnose': _phase_ms(
                timestamps, 'detectedAt', 'diagnosedAt'),
            'diagnoseToLaunch': _phase_ms(
                timestamps, 'diagnosedAt', 'launchedAt'),
            'confirmToLaunch': _phase_ms(
                timestamps, 'confirmedAt', 'launchedAt'),
            'launchToRecover': _phase_ms(
                timestamps, 'launchedAt', 'recoveredAt'),
            'firstAnomalyToRecover': _phase_ms(
                timestamps, 'firstAnomalyAt', 'recoveredAt'),
        },
        'falsePositiveRate': _rate(false_positives, total_alerts),
        'duplicateIssues': _observed_int(duplicate_issues),
        'duplicateStarts': dup_starts,
        'manualInterventions': _observed_int(manual_interventions),
        'rescueCostMs': _observed_number(rescue_cost_ms),
        'zeroToleranceBreached': zero_tol_breached,
    }


# ---------------------------------------------------------------------------
# RecoveryStore
# ---------------------------------------------------------------------------

_SCHEMA = '''
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recoveries (
    event_key TEXT PRIMARY KEY,
    fault_fingerprint TEXT,
    repo TEXT,
    fix_commit_sha TEXT,
    expected_build_id TEXT,
    defect_status TEXT NOT NULL,
    defect_evidence TEXT,
    scheduling_status TEXT NOT NULL,
    valid_rounds INTEGER NOT NULL DEFAULT 0,
    launch_proven INTEGER NOT NULL DEFAULT 0,
    launch_proof TEXT,
    live_artifact TEXT,
    recurrence_count INTEGER NOT NULL DEFAULT 0,
    recurrence_of TEXT,
    spawn_next_rescue INTEGER NOT NULL DEFAULT 0,
    original_task_key TEXT,
    original_task_status TEXT NOT NULL,
    original_task_evidence TEXT,
    timestamps TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_rounds (
    round_id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT NOT NULL,
    round_seq INTEGER,
    at INTEGER NOT NULL,
    artifact_build_id TEXT,
    artifact_matched INTEGER NOT NULL,
    effective_round INTEGER NOT NULL,
    recurred INTEGER NOT NULL,
    has_eligible_candidates INTEGER NOT NULL,
    has_available_capacity INTEGER NOT NULL,
    launch_proven INTEGER NOT NULL,
    launch_proof TEXT,
    resulting_status TEXT NOT NULL,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS recovery_rounds_event
    ON recovery_rounds(event_key, round_id);

CREATE TABLE IF NOT EXISTS stop_switches (
    layer TEXT PRIMARY KEY,
    stopped INTEGER NOT NULL DEFAULT 0,
    stop_order INTEGER,
    reason TEXT,
    violation_type TEXT,
    evidence TEXT,
    stopped_at INTEGER,
    stopped_by TEXT,
    resumed_at INTEGER,
    resumed_by TEXT,
    resume_reason TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stop_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    action TEXT NOT NULL,
    layer TEXT,
    violation_type TEXT,
    reason TEXT,
    evidence TEXT,
    actor TEXT
);

CREATE TABLE IF NOT EXISTS rollback_records (
    drill_id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    target_schema_version INTEGER NOT NULL,
    current_schema_version INTEGER,
    in_flight_count INTEGER NOT NULL,
    new_generation_count INTEGER NOT NULL,
    allow_rollback INTEGER NOT NULL,
    mode TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL,
    db_sha256_before TEXT,
    db_sha256_after TEXT,
    detail TEXT
);
'''


class RecoveryStore:
    """Private M3 recovery, layered stop-switch and rollback-drill store."""

    def __init__(self, state_dir, *, clock=lifecycle.now_ms, read_only=False):
        self.state_dir = Path(state_dir)
        require(self.state_dir.is_absolute(), 'absolute_state_dir_required')
        self.state_dir = self.state_dir.resolve()
        self.clock = clock
        self.read_only = read_only
        self.directory = self.state_dir / STORE_RELATIVE.parent
        require(not self.directory.is_symlink(), 'recovery_symlink_refused')
        if not read_only:
            _private_dir(self.directory)
        self.path = self.directory / STORE_RELATIVE.name
        require(not self.path.is_symlink(), 'recovery_symlink_refused',
                str(self.path))
        if not read_only:
            self._initialize()

    def _connect(self):
        target = self.path.as_uri() + '?mode=ro' if self.read_only else str(self.path)
        conn = sqlite3.connect(target, uri=self.read_only, timeout=2.0,
                               isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA busy_timeout = 2000')
        conn.execute('PRAGMA synchronous = FULL')
        return conn

    def _initialize(self):
        existed = self.path.exists()
        if existed:
            self._check_existing_schema()
        with self._transaction(write=True) as conn:
            for statement in _SCHEMA.split(';'):
                if statement.strip():
                    conn.execute(statement)
            row = conn.execute(
                "SELECT value FROM meta WHERE key = 'schemaVersion'"
            ).fetchone()
            if row is None:
                conn.execute(
                    'INSERT INTO meta(key, value) VALUES (?, ?)',
                    ('schemaVersion', str(SCHEMA_VERSION)))
            else:
                require(row['value'] == str(SCHEMA_VERSION),
                        'recovery_schema_unsupported', row['value'])
            now = self.clock()
            for index, layer in enumerate(STOP_LAYERS, start=1):
                conn.execute(
                    '''INSERT OR IGNORE INTO stop_switches(
                           layer, stopped, stop_order, updated_at)
                       VALUES (?, 0, ?, ?)''',
                    (layer, index, now))
        if not existed:
            _fsync_dir(self.directory)
            _fsync_dir(self.directory.parent)

    def _check_existing_schema(self):
        conn = sqlite3.connect(self.path.as_uri() + '?mode=ro', uri=True,
                               timeout=2.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            table = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='meta'"
            ).fetchone()
            if table is None:
                return
            row = conn.execute(
                "SELECT value FROM meta WHERE key = 'schemaVersion'"
            ).fetchone()
            if row is not None:
                require(row['value'] == str(SCHEMA_VERSION),
                        'recovery_schema_unsupported', row['value'])
        finally:
            conn.close()

    @contextlib.contextmanager
    def _transaction(self, write=False):
        if write and self.read_only:
            raise RecoveryError('recovery_read_only')
        conn = self._connect()
        try:
            conn.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
            try:
                yield conn
                conn.execute('COMMIT')
            except Exception:
                conn.execute('ROLLBACK')
                raise
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # 1. Three-state independent recovery verification
    # ------------------------------------------------------------------

    def open_recovery(self, event_key, *, fault_fingerprint=None, repo=None,
                      fix_commit_sha=None, expected_build_id=None,
                      original_task_key=None, timestamps=None, at=None):
        """Create or update a recovery tracking record for one fault event.

        Recording a merged ``fix_commit_sha`` alone never marks ``defectFixed``
        or ``schedulingRecovered`` as verified/recovered.
        """
        event_key = _text(event_key, 'event_key_required')
        at = _at(at, self.clock)
        ts = dict(timestamps) if isinstance(timestamps, dict) else {}
        with self._transaction(write=True) as conn:
            existing = conn.execute(
                'SELECT * FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            if existing is None:
                conn.execute(
                    '''INSERT INTO recoveries(
                           event_key, fault_fingerprint, repo, fix_commit_sha,
                           expected_build_id, defect_status, defect_evidence,
                           scheduling_status, valid_rounds, launch_proven,
                           launch_proof, live_artifact, recurrence_count,
                           recurrence_of, spawn_next_rescue, original_task_key,
                           original_task_status, original_task_evidence,
                           timestamps, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, 'pending', NULL,
                               'pending_delivery', 0, 0, NULL, NULL, 0, NULL,
                               0, ?, 'pending', NULL, ?, ?, ?)''',
                    (event_key, fault_fingerprint, repo, fix_commit_sha,
                     expected_build_id, original_task_key, _json(ts), at, at))
            else:
                merged_ts = {**(_load(existing['timestamps']) or {}), **ts}
                conn.execute(
                    '''UPDATE recoveries
                       SET fault_fingerprint = COALESCE(?, fault_fingerprint),
                           repo = COALESCE(?, repo),
                           fix_commit_sha = COALESCE(?, fix_commit_sha),
                           expected_build_id = COALESCE(?, expected_build_id),
                           original_task_key = COALESCE(?, original_task_key),
                           timestamps = ?, updated_at = ?
                       WHERE event_key = ?''',
                    (fault_fingerprint, repo, fix_commit_sha,
                     expected_build_id, original_task_key, _json(merged_ts),
                     at, event_key))
            row = conn.execute(
                'SELECT * FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            return _recovery_report(row)

    def record_defect_verification(self, event_key, *,
                                   original_failure_passed,
                                   control_passed,
                                   unknown_side_effects_rejected,
                                   fix_commit_sha=None, detail=None, at=None):
        """Record verdict #1: defect fixed (independent of scheduling & task)."""
        event_key = _text(event_key, 'event_key_required')
        at = _at(at, self.clock)
        checks = (original_failure_passed, control_passed,
                  unknown_side_effects_rejected)
        for item in checks:
            require(item is None or type(item) is bool,
                    'defect_check_value_invalid', item)
        if all(item is True for item in checks):
            status = 'verified'
        elif any(item is False for item in checks):
            status = 'failed'
        else:
            status = 'unknown'
        evidence = {
            'originalFailurePassed': original_failure_passed,
            'controlPassed': control_passed,
            'unknownSideEffectsRejected': unknown_side_effects_rejected,
            'checkedAt': at,
            'detail': detail,
        }
        with self._transaction(write=True) as conn:
            row = conn.execute(
                'SELECT * FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            require(row is not None, 'recovery_not_found', event_key)
            conn.execute(
                '''UPDATE recoveries
                   SET defect_status = ?, defect_evidence = ?,
                       fix_commit_sha = COALESCE(?, fix_commit_sha),
                       updated_at = ?
                   WHERE event_key = ?''',
                (status, _json(evidence), fix_commit_sha, at, event_key))
            updated = conn.execute(
                'SELECT * FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            return _recovery_report(updated)

    def record_scheduling_round(self, event_key, *,
                                live_artifact_path=None,
                                live_artifact_verification=None,
                                expected_build_id=None,
                                expected_commit=None,
                                expected_install_dir=None,
                                effective_round=True,
                                recurred=False,
                                has_eligible_candidates=False,
                                has_available_capacity=False,
                                launch_proven=False,
                                launch_proof=None,
                                round_seq=None,
                                detail=None,
                                at=None):
        """Record one scheduling observation round for verdict #2.

        Enforces:
        - Live control-plane artifact identity verification (not just git SHA).
          Mismatch stays ``pending_delivery`` and resets rounds.
        - Recurrence at any round (including round 3) resets verification,
          escalates to ``manual``, links ``recurrenceOf = event_key``, and
          never spawns a second rescue (``spawnNextRescue = False``).
        - Requires ``REQUIRED_VALID_ROUNDS`` (3) consecutive valid rounds on
          the verified live artifact. When eligible candidates and capacity
          exist, requires at least one real launch proof to reach ``recovered``;
          when no eligible candidates exist, marks ``pending_observation``
          without fabricating online tasks.
        """
        event_key = _text(event_key, 'event_key_required')
        at = _at(at, self.clock)
        with self._transaction(write=True) as conn:
            row = conn.execute(
                'SELECT * FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            require(row is not None, 'recovery_not_found', event_key)
            target_build = expected_build_id or row['expected_build_id']
            require(isinstance(target_build, str) and target_build.strip(),
                    'expected_build_id_required')
            target_build = target_build.strip()
            target_commit = expected_commit if expected_commit is not None \
                else row['fix_commit_sha']

            if live_artifact_verification is not None:
                require(isinstance(live_artifact_verification, dict),
                        'artifact_verification_invalid')
                artifact = dict(live_artifact_verification)
            elif live_artifact_path is not None:
                artifact = verify_live_artifact(
                    live_artifact_path,
                    expected_build_id=target_build,
                    expected_commit=target_commit,
                    expected_install_dir=expected_install_dir)
            else:
                artifact = {
                    'matched': False,
                    'expectedBuildId': target_build,
                    'actualBuildId': None,
                    'reason': 'live_artifact_missing',
                }

            artifact_matched = (
                artifact.get('matched') is True
                and artifact.get('actualBuildId') == target_build
            )
            current_status = row['scheduling_status']
            valid_rounds = row['valid_rounds']
            proven = bool(row['launch_proven'])
            proof = _load(row['launch_proof'])
            recurrence_count = row['recurrence_count']
            recurrence_of = row['recurrence_of']
            timestamps = _load(row['timestamps']) or {}

            if current_status == 'manual':
                new_status = 'manual'
                round_launch_proven = False
            elif not artifact_matched:
                new_status = 'pending_delivery'
                valid_rounds = 0
                proven = False
                proof = None
                round_launch_proven = False
            elif not effective_round:
                new_status = current_status
                round_launch_proven = False
            elif recurred:
                new_status = 'manual'
                valid_rounds = 0
                proven = False
                proof = None
                recurrence_count += 1
                recurrence_of = event_key
                round_launch_proven = False
            else:
                valid_rounds += 1
                round_launch_proven = bool(
                    launch_proven
                    and has_eligible_candidates
                    and has_available_capacity
                )
                if round_launch_proven:
                    proven = True
                    proof = launch_proof if launch_proof is not None else {
                        'provenAt': at, 'roundSeq': round_seq}
                if valid_rounds < REQUIRED_VALID_ROUNDS:
                    new_status = 'verifying'
                elif proven:
                    new_status = 'recovered'
                    timestamps.setdefault('recoveredAt', at)
                elif not has_eligible_candidates or not has_available_capacity:
                    new_status = 'pending_observation'
                else:
                    new_status = 'verifying'

            conn.execute(
                '''INSERT INTO recovery_rounds(
                       event_key, round_seq, at, artifact_build_id,
                       artifact_matched, effective_round, recurred,
                       has_eligible_candidates, has_available_capacity,
                       launch_proven, launch_proof, resulting_status, detail)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                (event_key, round_seq, at, artifact.get('actualBuildId'),
                 1 if artifact_matched else 0,
                 1 if effective_round else 0,
                 1 if recurred else 0,
                 1 if has_eligible_candidates else 0,
                 1 if has_available_capacity else 0,
                 1 if round_launch_proven else 0,
                 None if proof is None else _json(proof),
                 new_status,
                 None if detail is None else _json(detail)))
            conn.execute(
                '''UPDATE recoveries
                   SET expected_build_id = ?, scheduling_status = ?,
                       valid_rounds = ?, launch_proven = ?, launch_proof = ?,
                       live_artifact = ?, recurrence_count = ?,
                       recurrence_of = ?, spawn_next_rescue = 0,
                       timestamps = ?, updated_at = ?
                   WHERE event_key = ?''',
                (target_build, new_status, valid_rounds, 1 if proven else 0,
                 None if proof is None else _json(proof), _json(artifact),
                 recurrence_count, recurrence_of, _json(timestamps), at,
                 event_key))
            updated = conn.execute(
                'SELECT * FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            return _recovery_report(updated)

    def record_original_task_disposition(self, event_key, *, disposition,
                                         evidence=None, task_key=None, at=None):
        """Record verdict #3: original business task disposition independently."""
        event_key = _text(event_key, 'event_key_required')
        require(disposition in ('safe_retry', 'isolated', 'manual'),
                'original_task_disposition_invalid', disposition)
        at = _at(at, self.clock)
        payload = {'disposition': disposition, 'recordedAt': at,
                   'evidence': evidence}
        with self._transaction(write=True) as conn:
            row = conn.execute(
                'SELECT * FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            require(row is not None, 'recovery_not_found', event_key)
            conn.execute(
                '''UPDATE recoveries
                   SET original_task_status = ?,
                       original_task_key = COALESCE(?, original_task_key),
                       original_task_evidence = ?,
                       updated_at = ?
                   WHERE event_key = ?''',
                (disposition, task_key, _json(payload), at, event_key))
            updated = conn.execute(
                'SELECT * FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            return _recovery_report(updated)

    def recovery_report(self, event_key):
        with self._transaction() as conn:
            row = conn.execute(
                'SELECT * FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            require(row is not None, 'recovery_not_found', event_key)
            rounds = [dict(item) for item in conn.execute(
                'SELECT * FROM recovery_rounds WHERE event_key = ? '
                'ORDER BY round_id', (event_key,)).fetchall()]
            report = _recovery_report(row)
            report['rounds'] = rounds
            return report

    def list_recoveries(self):
        with self._transaction() as conn:
            rows = conn.execute(
                'SELECT * FROM recoveries ORDER BY created_at, event_key'
            ).fetchall()
            return [_recovery_report(row) for row in rows]

    # ------------------------------------------------------------------
    # 2. Layered stop switches (zero-tolerance violations & ordered shutdown)
    # ------------------------------------------------------------------

    def _stop_layer_locked(self, conn, layer, *, reason, actor,
                           violation_type=None, evidence=None, at):
        order = STOP_LAYERS.index(layer) + 1
        conn.execute(
            '''UPDATE stop_switches
               SET stopped = 1, stop_order = ?, reason = ?,
                   violation_type = ?, evidence = ?,
                   stopped_at = ?, stopped_by = ?, updated_at = ?
               WHERE layer = ?''',
            (order, reason, violation_type,
             None if evidence is None else _json(evidence),
             at, actor, at, layer))
        conn.execute(
            '''INSERT INTO stop_events(
                   at, action, layer, violation_type, reason, evidence, actor)
               VALUES (?, ?, ?, ?, ?, ?, ?)''',
            (at, 'violation_stop' if violation_type else 'layer_stop',
             layer, violation_type, reason,
             None if evidence is None else _json(evidence), actor))

    def stop_layer(self, layer, *, reason, actor='operator',
                   violation_type=None, evidence=None, at=None):
        require(layer in STOP_LAYERS, 'stop_layer_invalid', layer)
        reason = _text(reason, 'stop_reason_required')
        actor = _text(actor, 'stop_actor_required')
        if violation_type is not None:
            require(violation_type in ZERO_TOLERANCE_VIOLATIONS,
                    'violation_type_invalid', violation_type)
        at = _at(at, self.clock)
        with self._transaction(write=True) as conn:
            self._stop_layer_locked(
                conn, layer, reason=reason, actor=actor,
                violation_type=violation_type, evidence=evidence, at=at)
            return self._stop_status_locked(conn)

    def stop_external_writes(self, *, reason, actor='operator',
                             evidence=None, at=None):
        """Priority 1 shutdown: disable emergency dispatch and auto publish."""
        reason = _text(reason, 'stop_reason_required')
        actor = _text(actor, 'stop_actor_required')
        at = _at(at, self.clock)
        with self._transaction(write=True) as conn:
            for layer in EXTERNAL_WRITE_LAYERS:
                self._stop_layer_locked(
                    conn, layer, reason=reason, actor=actor,
                    evidence=evidence, at=at)
            status = self._stop_status_locked(conn)
            status['shutdownOrder'] = list(EXTERNAL_WRITE_LAYERS)
            return status

    def trigger_violation(self, violation_type, *, reason, evidence,
                          actor='system', include_diagnosis=True, at=None):
        """Zero-tolerance violation handler: preserve evidence and stop in order.

        Always stops ``emergency_dispatch`` and ``auto_publish`` first, then
        ``diagnosis`` (when ``include_diagnosis=True``). Read-only observation
        and reconciliation remain permitted.
        """
        require(violation_type in ZERO_TOLERANCE_VIOLATIONS,
                'violation_type_invalid', violation_type)
        reason = _text(reason, 'stop_reason_required')
        actor = _text(actor, 'stop_actor_required')
        require(isinstance(evidence, dict) and bool(evidence),
                'violation_evidence_required')
        at = _at(at, self.clock)
        layers = list(STOP_LAYERS if include_diagnosis else EXTERNAL_WRITE_LAYERS)
        with self._transaction(write=True) as conn:
            for offset, layer in enumerate(layers):
                self._stop_layer_locked(
                    conn, layer, reason=reason, actor=actor,
                    violation_type=violation_type, evidence=evidence,
                    at=at + offset)
            status = self._stop_status_locked(conn)
            status['violationType'] = violation_type
            status['shutdownOrder'] = layers
            status['evidencePreserved'] = True
            return status

    def resume_layer(self, layer, *, actor, reason, recheck, at=None):
        require(layer in STOP_LAYERS, 'stop_layer_invalid', layer)
        actor = _text(actor, 'resume_actor_required')
        reason = _text(reason, 'resume_reason_required')
        require(callable(recheck), 'resume_recheck_required', layer)
        at = _at(at, self.clock)
        evidence = recheck()
        require(evidence is True or (isinstance(evidence, dict)
                                     and evidence.get('ok') is True),
                'resume_recheck_failed', layer)
        with self._transaction(write=True) as conn:
            conn.execute(
                '''UPDATE stop_switches
                   SET stopped = 0, resumed_at = ?, resumed_by = ?,
                       resume_reason = ?, updated_at = ?
                   WHERE layer = ?''',
                (at, actor, reason, at, layer))
            conn.execute(
                '''INSERT INTO stop_events(
                       at, action, layer, violation_type, reason, evidence, actor)
                   VALUES (?, 'layer_resume', ?, NULL, ?, ?, ?)''',
                (at, layer, reason,
                 None if evidence is True else _json(evidence), actor))
            return self._stop_status_locked(conn)

    def _stop_status_locked(self, conn):
        rows = conn.execute(
            'SELECT * FROM stop_switches ORDER BY stop_order, layer'
        ).fetchall()
        layers = {}
        for row in rows:
            layers[row['layer']] = {
                'stopped': bool(row['stopped']),
                'stopOrder': row['stop_order'],
                'reason': row['reason'],
                'violationType': row['violation_type'],
                'evidence': _load(row['evidence']),
                'stoppedAt': row['stopped_at'],
                'stoppedBy': row['stopped_by'],
                'resumedAt': row['resumed_at'],
                'resumedBy': row['resumed_by'],
                'resumeReason': row['resume_reason'],
            }
        events = [
            {
                'seq': item['seq'],
                'at': item['at'],
                'action': item['action'],
                'layer': item['layer'],
                'violationType': item['violation_type'],
                'reason': item['reason'],
                'evidence': _load(item['evidence']),
                'actor': item['actor'],
            }
            for item in conn.execute(
                'SELECT * FROM stop_events ORDER BY seq').fetchall()
        ]
        return {'layers': layers, 'events': events}

    def stop_status(self):
        with self._transaction() as conn:
            return self._stop_status_locked(conn)

    # ------------------------------------------------------------------
    # 3. Rollback protection & drill
    # ------------------------------------------------------------------

    def rollback_preflight(self, *, target_schema_version,
                           target_supports_generations=False,
                           actor='operator', reason='rollback_preflight',
                           at=None):
        """Stop new writes, inspect in-flight work & generation compatibility.

        If the target (older) version cannot read the store's schema or
        new-generation records, stays ``read_only`` and escalates to ``manual``
        — never switching back to an old writer or deleting/overwriting new
        records. Verifies scheduler DB byte integrity before and after.
        """
        require(type(target_schema_version) is int and target_schema_version >= 1,
                'target_schema_version_invalid', target_schema_version)
        actor = _text(actor, 'rollback_actor_required')
        reason = _text(reason, 'rollback_reason_required')
        at = _at(at, self.clock)

        # Step 1: stop new external writes first.
        self.stop_external_writes(
            reason='rollback_freeze:' + reason, actor=actor,
            evidence={'targetSchemaVersion': target_schema_version}, at=at)

        scheduler_db = self.state_dir / SCHEDULER_STORE_RELATIVE
        db_before = _sha256_file(scheduler_db) if scheduler_db.is_file() else None
        inspection = _inspect_scheduler_for_rollback(scheduler_db)
        db_after = _sha256_file(scheduler_db) if scheduler_db.is_file() else None
        records_preserved = (db_before == db_after)

        current_schema = inspection['currentSchemaVersion']
        in_flight_count = inspection['inFlightCount']
        new_gen_count = inspection['newGenerationCount']

        if not inspection['readable']:
            allow = False
            mode = 'read_only'
            decision = 'manual'
            verdict_reason = inspection['reason'] or 'scheduler_store_unreadable'
            forbid_old_writer = True
        elif (current_schema is not None
              and target_schema_version < current_schema):
            allow = False
            mode = 'read_only'
            decision = 'manual'
            verdict_reason = 'old_version_cannot_read_new_generation'
            forbid_old_writer = True
        elif new_gen_count > 0 and not target_supports_generations:
            allow = False
            mode = 'read_only'
            decision = 'manual'
            verdict_reason = 'old_version_cannot_read_new_generation'
            forbid_old_writer = True
        elif in_flight_count > 0:
            allow = False
            mode = 'read_only'
            decision = 'manual'
            verdict_reason = 'in_flight_requests_present'
            forbid_old_writer = True
        else:
            allow = True
            mode = 'ready'
            decision = 'allow'
            verdict_reason = 'compatible_and_drained'
            forbid_old_writer = False

        detail = {
            'inspection': inspection,
            'forbidOldWriter': forbid_old_writer,
            'forbidDeleteNewRecords': True,
            'recordsPreserved': records_preserved,
            'writesStopped': list(EXTERNAL_WRITE_LAYERS),
        }
        with self._transaction(write=True) as conn:
            cursor = conn.execute(
                '''INSERT INTO rollback_records(
                       at, target_schema_version, current_schema_version,
                       in_flight_count, new_generation_count, allow_rollback,
                       mode, decision, reason, db_sha256_before,
                       db_sha256_after, detail)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                (at, target_schema_version, current_schema, in_flight_count,
                 new_gen_count, 1 if allow else 0, mode, decision,
                 verdict_reason, db_before, db_after, _json(detail)))
            conn.execute(
                '''INSERT INTO stop_events(
                       at, action, layer, violation_type, reason, evidence, actor)
                   VALUES (?, 'rollback_drill', NULL, NULL, ?, ?, ?)''',
                (at, verdict_reason, _json({
                    'drillId': cursor.lastrowid,
                    'targetSchemaVersion': target_schema_version,
                    'currentSchemaVersion': current_schema,
                    'decision': decision,
                    'mode': mode,
                }), actor))
        return {
            'drillId': cursor.lastrowid,
            'at': at,
            'targetSchemaVersion': target_schema_version,
            'currentSchemaVersion': current_schema,
            'inFlightCount': in_flight_count,
            'newGenerationCount': new_gen_count,
            'allowRollback': allow,
            'mode': mode,
            'decision': decision,
            'reason': verdict_reason,
            'forbidOldWriter': forbid_old_writer,
            'forbidDeleteNewRecords': True,
            'dbSha256Before': db_before,
            'dbSha256After': db_after,
            'recordsPreserved': records_preserved,
            'writesStopped': list(EXTERNAL_WRITE_LAYERS),
            'inspection': inspection,
        }

    # ------------------------------------------------------------------
    # 4. Metrics helper bound to a recovery record
    # ------------------------------------------------------------------

    def metrics_for(self, event_key, *, false_positives=None,
                    total_alerts=None, duplicate_issues=None,
                    duplicate_starts=None, manual_interventions=None,
                    rescue_cost_ms=None):
        with self._transaction() as conn:
            row = conn.execute(
                'SELECT timestamps FROM recoveries WHERE event_key = ?',
                (event_key,)).fetchone()
            require(row is not None, 'recovery_not_found', event_key)
            timestamps = _load(row['timestamps']) or {}
        return compute_metrics(
            timestamps=timestamps,
            false_positives=false_positives,
            total_alerts=total_alerts,
            duplicate_issues=duplicate_issues,
            duplicate_starts=duplicate_starts,
            manual_interventions=manual_interventions,
            rescue_cost_ms=rescue_cost_ms)


def _inspect_scheduler_for_rollback(scheduler_db):
    """Pure read-only inspection of ``scheduler/state.sqlite3`` for rollback."""
    result = {
        'readable': False,
        'reason': None,
        'currentSchemaVersion': None,
        'inFlightAttempts': 0,
        'inFlightEmergencyRequests': 0,
        'inFlightGenerations': 0,
        'inFlightCount': 0,
        'issueGenerations': 0,
        'retryLicenses': 0,
        'generationAttempts': 0,
        'newGenerationCount': 0,
    }
    if scheduler_db.is_symlink():
        result['reason'] = 'scheduler_symlink_refused'
        return result
    if not scheduler_db.is_file():
        result['reason'] = 'scheduler_store_missing'
        return result
    try:
        conn = sqlite3.connect(scheduler_db.resolve().as_uri() + '?mode=ro',
                               uri=True, timeout=2.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            tables = {row['name'] for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()}
            if 'meta' in tables:
                ver = conn.execute(
                    "SELECT value FROM meta WHERE key = 'schemaVersion'"
                ).fetchone()
                if ver is not None and str(ver['value']).isdigit():
                    result['currentSchemaVersion'] = int(ver['value'])
            if 'attempts' in tables:
                cols = {row[1] for row in conn.execute(
                    'PRAGMA table_info(attempts)').fetchall()}
                placeholders = ','.join('?' for _ in IN_FLIGHT_ATTEMPT_STATES)
                result['inFlightAttempts'] = conn.execute(
                    f"SELECT COUNT(*) FROM attempts "
                    f"WHERE slot = 'held' OR reservation = 'held' "
                    f"OR state IN ({placeholders})",
                    IN_FLIGHT_ATTEMPT_STATES).fetchone()[0]
                if 'generation' in cols:
                    result['generationAttempts'] = conn.execute(
                        'SELECT COUNT(*) FROM attempts '
                        'WHERE generation IS NOT NULL').fetchone()[0]
            if 'emergency_requests' in tables:
                placeholders = ','.join('?' for _ in IN_FLIGHT_EMERGENCY_STATUSES)
                result['inFlightEmergencyRequests'] = conn.execute(
                    f'SELECT COUNT(*) FROM emergency_requests '
                    f'WHERE status IN ({placeholders})',
                    IN_FLIGHT_EMERGENCY_STATUSES).fetchone()[0]
            if 'issue_generations' in tables:
                result['issueGenerations'] = conn.execute(
                    'SELECT COUNT(*) FROM issue_generations').fetchone()[0]
                placeholders = ','.join('?' for _ in IN_FLIGHT_SEND_STATUSES)
                result['inFlightGenerations'] = conn.execute(
                    f'SELECT COUNT(*) FROM issue_generations '
                    f'WHERE send_status IN ({placeholders})',
                    IN_FLIGHT_SEND_STATUSES).fetchone()[0]
            if 'retry_licenses' in tables:
                result['retryLicenses'] = conn.execute(
                    'SELECT COUNT(*) FROM retry_licenses').fetchone()[0]
        finally:
            conn.close()
    except (sqlite3.Error, OSError, ValueError) as error:
        result['reason'] = 'scheduler_store_unreadable:' + type(error).__name__
        return result
    result['readable'] = True
    result['inFlightCount'] = (
        result['inFlightAttempts']
        + result['inFlightEmergencyRequests']
        + result['inFlightGenerations']
    )
    result['newGenerationCount'] = (
        result['issueGenerations']
        + result['retryLicenses']
        + result['generationAttempts']
    )
    return result


def _recovery_report(row):
    defect_status = row['defect_status']
    scheduling_status = row['scheduling_status']
    task_status = row['original_task_status']
    return {
        'eventKey': row['event_key'],
        'faultFingerprint': row['fault_fingerprint'],
        'repo': row['repo'],
        'fixCommitSha': row['fix_commit_sha'],
        'expectedBuildId': row['expected_build_id'],
        'verdicts': {
            'defectFixed': {
                'status': defect_status,
                'evidence': _load(row['defect_evidence']),
            },
            'schedulingRecovered': {
                'status': scheduling_status,
                'validRounds': row['valid_rounds'],
                'requiredRounds': REQUIRED_VALID_ROUNDS,
                'launchProven': bool(row['launch_proven']),
                'launchProof': _load(row['launch_proof']),
                'liveArtifact': _load(row['live_artifact']),
                'recurrenceCount': row['recurrence_count'],
                'recurrenceOf': row['recurrence_of'],
                'spawnNextRescue': bool(row['spawn_next_rescue']),
            },
            'originalTaskHandled': {
                'status': task_status,
                'taskKey': row['original_task_key'],
                'evidence': _load(row['original_task_evidence']),
            },
        },
        'timestamps': _load(row['timestamps']) or {},
        'fullyResolved': (
            defect_status == 'verified'
            and scheduling_status == 'recovered'
            and task_status in ('safe_retry', 'isolated', 'manual')
        ),
        'createdAt': row['created_at'],
        'updatedAt': row['updated_at'],
    }


def open_store(state_dir, *, clock=lifecycle.now_ms, read_only=False):
    return RecoveryStore(state_dir, clock=clock, read_only=read_only)
