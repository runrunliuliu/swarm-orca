"""Persistent scheduler storage: schema, migrations, row shapes and the dependency-state cache."""
import contextlib
import json
import os
import sqlite3
from pathlib import Path
import auto_evolve_lifecycle as lifecycle
import auto_evolve_plan as planner
from auto_evolve_scheduler_common import (
    CLOCK_SKEW_MS,
    DEPENDENCY_CACHE_TTL_MS,
    DEPENDENCY_STATES_CACHE_NAME,
    DEPENDENCY_STATES_SCHEMA_VERSION,
    DEPENDENCY_STATE_VALUES,
    SCHEMA_VERSION,
    STORE_RELATIVE,
    TRUSTED_DEPENDENCY_SOURCES,
    _HELD,
    _at,
    _fsync_dir,
    _json,
    _load,
    _private_dir,
    require,
)

def dependency_states_path(state_dir):
    return Path(state_dir) / DEPENDENCY_STATES_CACHE_NAME


def _empty_dependency_cache():
    return {'schemaVersion': DEPENDENCY_STATES_SCHEMA_VERSION, 'repos': {}}


def load_dependency_states_cache(state_dir):
    """Load the persisted dependency-states cache; corrupt or missing degrades to empty."""
    if not state_dir:
        return _empty_dependency_cache()
    root = Path(state_dir)
    if root.is_symlink() or not root.is_dir():
        return _empty_dependency_cache()
    path = dependency_states_path(root)
    if path.is_symlink() or not path.is_file():
        return _empty_dependency_cache()
    try:
        value = json.loads(path.read_text())
    except (OSError, ValueError, TypeError, RecursionError):
        return _empty_dependency_cache()
    if (not isinstance(value, dict)
            or value.get('schemaVersion') != DEPENDENCY_STATES_SCHEMA_VERSION
            or not isinstance(value.get('repos'), dict)):
        return _empty_dependency_cache()
    return value


def save_dependency_states_cache(state_dir, document):
    """Atomically persist the dependency-states cache inside the private state dir."""
    root = Path(state_dir)
    require(not root.is_symlink() and root.is_dir(), 'state_dir_missing', str(root))
    path = dependency_states_path(root)
    require(not path.is_symlink(), 'scheduler_symlink_refused', str(path))
    temporary = root / ('.%s.%s.%s.tmp' % (path.name, os.getpid(), os.urandom(8).hex()))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(json.dumps(document, ensure_ascii=False, indent=2,
                                    sort_keys=True) + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            temporary.unlink()
        except OSError:
            pass
        raise
    _fsync_dir(root)


def _merge_dependency_observations(entries, observations, at=None):
    """Merge validated observations into ``entries`` in place; returns changed."""
    changed = False
    for item in observations or ():
        if not isinstance(item, dict):
            continue
        issue = item.get('issue')
        state = item.get('state')
        source = item.get('source')
        observed_at = item.get('observedAt', at)
        if (type(issue) is not int or issue < 1
                or not isinstance(state, str) or not state.strip()
                or not isinstance(source, str) or source not in TRUSTED_DEPENDENCY_SOURCES
                or type(observed_at) is not int or observed_at < 0):
            continue
        lowered = state.strip().casefold()
        if lowered not in DEPENDENCY_STATE_VALUES:
            continue
        key = str(issue)
        previous = entries.get(key)
        if isinstance(previous, dict):
            prev_at = previous.get('observedAt')
            prev_state = previous.get('state')
            if type(prev_at) is int and prev_at > observed_at:
                continue
            if (lowered == 'unknown' and isinstance(prev_state, str)
                    and prev_state in DEPENDENCY_STATE_VALUES and prev_state != 'unknown'):
                continue
        record = {'state': lowered, 'source': source, 'observedAt': observed_at}
        detail = item.get('detail')
        if isinstance(detail, str) and detail.strip():
            record['detail'] = detail.strip()
        if entries.get(key) != record:
            entries[key] = record
            changed = True
    return changed


def record_dependency_states(state_dir, repo, observations, *, at=None):
    """Append/merge provable dependency-state observations for ``repo``."""
    if not state_dir or not (isinstance(repo, str) and repo.strip()):
        return {}
    document = load_dependency_states_cache(state_dir)
    repos = document.setdefault('repos', {})
    existing_repo = repos.get(repo)
    entries = dict(existing_repo) if isinstance(existing_repo, dict) else {}
    if _merge_dependency_observations(entries, observations, at=at):
        repos[repo] = entries
        save_dependency_states_cache(state_dir, document)
    return entries


def _read_dependency_entries(entries, now, *, max_age_ms):
    """Filter raw cache entries to unexpired, trusted ``{issue: state}``."""
    result = {}
    for key, entry in entries.items():
        if not isinstance(entry, dict):
            continue
        try:
            number = int(key)
        except (TypeError, ValueError):
            continue
        if number < 1:
            continue
        state = entry.get('state')
        source = entry.get('source')
        observed_at = entry.get('observedAt')
        if (not isinstance(state, str) or not state.strip()
                or not isinstance(source, str) or source not in TRUSTED_DEPENDENCY_SOURCES
                or type(observed_at) is not int or observed_at < 0):
            continue
        lowered = state.strip().casefold()
        if lowered not in DEPENDENCY_STATE_VALUES or lowered == 'unknown':
            continue
        if observed_at > now + CLOCK_SKEW_MS:
            continue
        if max_age_ms is not None and now - observed_at > max_age_ms:
            continue
        result[str(number)] = lowered
    return result


def read_dependency_states(state_dir, repo, *, now, max_age_ms=DEPENDENCY_CACHE_TTL_MS):
    """Return unexpired, trusted ``{issue_str: state}`` observations for ``repo``."""
    if not (isinstance(repo, str) and repo.strip()) or type(now) is not int or now < 0:
        return {}
    document = load_dependency_states_cache(state_dir)
    entries = document.get('repos', {}).get(repo)
    if not isinstance(entries, dict):
        return {}
    return _read_dependency_entries(entries, now, max_age_ms=max_age_ms)


def dependency_terminal_observations(state_dir, repo):
    """Provable terminal issue states from this state dir's local ledger.

    Only an ``Accepted`` attempt whose merge evidence records ``merged``
    counts: review acceptance alone is not proof the issue closed, and an
    explicitly unmerged record is not either. The observation time is the
    merge event's own timestamp, so the usual cache TTL still applies, and
    a corrupt or unrelated task directory never blocks the scan — missing
    evidence simply stays unverified.
    """
    observations = []
    if not (isinstance(repo, str) and repo.strip()):
        return observations
    root = Path(state_dir)
    tasks_root = root / 'ledger' / 'tasks'
    if tasks_root.is_symlink() or not tasks_root.is_dir():
        return observations
    try:
        task_dirs = sorted(tasks_root.iterdir())
    except OSError:
        return observations
    for task_dir in task_dirs:
        if (not task_dir.is_dir() or task_dir.is_symlink()
                or not lifecycle.TASK_KEY.fullmatch(task_dir.name)):
            continue
        task_file = task_dir / 'task.json'
        if task_file.is_symlink() or not task_file.is_file():
            continue
        try:
            task = json.loads(task_file.read_bytes())
        except (OSError, ValueError, TypeError, RecursionError):
            continue
        if not isinstance(task, dict) or task.get('repo') != repo:
            continue
        issue = task.get('issue')
        if type(issue) is not int or issue < 1:
            continue
        try:
            attempts = lifecycle.read_attempts(root, task_dir.name)
        except Exception:
            # Ledger bytes are untrusted: folding a semantically malformed
            # event can raise shape errors (e.g. AttributeError on a list
            # quota window) beyond the parse/validation tuple. One bad task
            # must never abort the whole cold-start scan.
            continue
        latest = None
        for attempt in attempts:
            if attempt.get('state') != 'Accepted':
                continue
            merge = (attempt.get('evidence') or {}).get('merge') or {}
            summary = merge.get('summary')
            observed_at = merge.get('at')
            if (not isinstance(summary, dict) or summary.get('merged') is not True
                    or type(observed_at) is not int or observed_at < 0):
                continue
            if latest is None or observed_at > latest['observedAt']:
                latest = {'issue': issue, 'state': 'merged',
                          'source': 'ledger_merge', 'observedAt': observed_at,
                          'detail': attempt.get('attemptId')}
        # Issue #623: task-level delivery records prove merges the attempt
        # ledger cannot (Failed tasks recovered by manual merge). Only the
        # latest attempt's generation counts — an older generation's merged
        # record must not mark a newer, still-running generation delivered.
        latest_attempt_id = attempts[-1].get('attemptId') if attempts else None
        try:
            records = (lifecycle.status(root, task_dir.name) or {}).get('records') or []
        except Exception:
            records = []
        for record in records:
            if (record.get('recordType') != 'delivery'
                    or record.get('merged') is not True
                    or record.get('sourceAttemptId') not in (None, latest_attempt_id)):
                continue
            observed_at = record.get('at')
            if type(observed_at) is not int or observed_at < 0:
                continue
            if latest is None or observed_at > latest['observedAt']:
                latest = {'issue': issue, 'state': 'merged',
                          'source': 'ledger_task_delivery',
                          'observedAt': observed_at,
                          'detail': record.get('commit') or task_dir.name}
        if latest is not None:
            observations.append(latest)
    return observations


def backfill_dependency_states(state_dir, repo, *, now=None):
    """Seed the dependency-state cache once per repo from local evidence.

    Cold start: the first read for a repo scans ``<state-dir>/ledger`` for
    ``Accepted`` attempts with proven merge records and merges them through
    the same trusted-source rules as live observations, then records a
    ``backfill`` marker so later reads do not rescan. Existing entries are
    never rolled back — an observation only lands when its own
    ``observedAt`` is not older than what the cache already holds, so a
    live ``open`` always wins over stale local history. When the scan finds
    no provable evidence and no cache file exists yet, nothing is written:
    read-only callers keep a clean state dir, and evidence that lands later
    can still seed the cache on the next read.
    """
    if not state_dir or not (isinstance(repo, str) and repo.strip()):
        return {}
    root = Path(state_dir)
    if root.is_symlink() or not root.is_dir():
        return {}
    moment = _at(now, lifecycle.now_ms)
    path = dependency_states_path(root)
    existed = not path.is_symlink() and path.is_file()
    document = load_dependency_states_cache(root)
    backfill = document.get('backfill')
    if not isinstance(backfill, dict):
        backfill = {}
        document['backfill'] = backfill
    if repo in backfill:
        entries = document.get('repos', {}).get(repo)
        return dict(entries) if isinstance(entries, dict) else {}
    observations = dependency_terminal_observations(root, repo)
    repos = document.setdefault('repos', {})
    existing_repo = repos.get(repo)
    entries = dict(existing_repo) if isinstance(existing_repo, dict) else {}
    changed = _merge_dependency_observations(entries, observations, at=moment)
    if changed:
        repos[repo] = entries
    if not changed and not existed:
        return entries
    backfill[repo] = moment
    save_dependency_states_cache(root, document)
    return entries


def seeded_dependency_states(state_dir, repo, *, now,
                             max_age_ms=DEPENDENCY_CACHE_TTL_MS, persist=True):
    """Read dependency states after the one-time local-evidence cold start.

    ``persist=True`` (tick/execute paths) writes the seeded cache and its
    per-repo marker. ``persist=False`` (read-only previews) merges the same
    local evidence in memory without touching ``dependency-states.json``:
    the answer is identical, only the cache file stays untouched.
    """
    if persist:
        backfill_dependency_states(state_dir, repo, now=now)
        return read_dependency_states(state_dir, repo, now=now,
                                      max_age_ms=max_age_ms)
    if not (isinstance(repo, str) and repo.strip()) or type(now) is not int or now < 0:
        return {}
    root = Path(state_dir)
    if root.is_symlink() or not root.is_dir():
        return {}
    document = load_dependency_states_cache(root)
    backfill = document.get('backfill')
    if isinstance(backfill, dict) and repo in backfill:
        entries = document.get('repos', {}).get(repo)
        if isinstance(entries, dict):
            return _read_dependency_entries(entries, now, max_age_ms=max_age_ms)
        return {}
    entries = document.get('repos', {}).get(repo)
    merged = dict(entries) if isinstance(entries, dict) else {}
    _merge_dependency_observations(
        merged, dependency_terminal_observations(root, repo))
    return _read_dependency_entries(merged, now, max_age_ms=max_age_ms)


def plan_dependency_states(cached_states, issues):
    """Cached dependency states safe to inject into a plan snapshot.

    Issue #534: entries for issues visible as ``open`` in the snapshot are
    dropped (the snapshot itself is the fresher observation), and every
    surviving entry names an issue absent from the open listing — so a
    cached ``open`` there is unverifiable residue of the 7-day TTL and must
    not be injected as authoritative. It falls back to
    ``dependency_unverified`` (or the fresh ``dependencyStates`` the collect
    round verified via ``github.workItem``) instead of reporting
    ``dependency_open`` until expiry. Resolved states keep their long TTL.
    """
    if not isinstance(cached_states, dict) or not cached_states:
        return {}
    merged = dict(cached_states)
    for item in issues or []:
        if (isinstance(item, dict) and type(item.get('number')) is int
                and isinstance(item.get('state'), str)
                and item['state'].casefold() == 'open'):
            merged.pop(str(item['number']), None)
    return {key: state for key, state in merged.items()
            if state in planner.RESOLVED_DEPENDENCY_STATES}


def merge_dependency_states(auth_states, cached_states):
    """Merge dependency states: authorization explicit > scheduler cache > unknown."""
    if auth_states is not None and not isinstance(auth_states, dict):
        return auth_states
    merged = {}
    if isinstance(cached_states, dict):
        for key, state in cached_states.items():
            try:
                number = int(key)
            except (TypeError, ValueError):
                continue
            if number > 0 and isinstance(state, str) and state.strip():
                lowered = state.strip().casefold()
                if lowered in DEPENDENCY_STATE_VALUES and lowered != 'unknown':
                    merged[str(number)] = lowered
    if isinstance(auth_states, dict):
        for key, state in auth_states.items():
            try:
                canonical_key = str(int(key))
            except (TypeError, ValueError):
                canonical_key = key
            merged[canonical_key] = state
    return merged


def extract_snapshot_dependency_observations(snapshot, *, at=None):
    """Extract provable issue-state observations from a frozen plan snapshot."""
    if not isinstance(snapshot, dict):
        return []
    observed_at = at if type(at) is int and at >= 0 else snapshot.get('at')
    if type(observed_at) is not int or observed_at < 0:
        return []
    observations = []
    open_issues = set()
    for issue in snapshot.get('issues') or []:
        if not isinstance(issue, dict):
            continue
        number = issue.get('number')
        state = issue.get('state')
        if type(number) is not int or number < 1 or not isinstance(state, str):
            continue
        lowered = state.strip().casefold()
        if lowered not in ('open', 'closed'):
            continue
        if lowered == 'open':
            open_issues.add(number)
        observations.append({
            'issue': number, 'state': lowered,
            'source': 'snapshot_issue', 'observedAt': observed_at,
        })
    for pr in snapshot.get('pullRequests') or []:
        if not isinstance(pr, dict):
            continue
        state = pr.get('state')
        if not isinstance(state, str) or state.strip().casefold() != 'merged':
            continue
        pr_number = pr.get('number')
        detail = 'pr#%d' % pr_number if type(pr_number) is int and pr_number > 0 else None
        for issue_number in pr.get('linkedIssues') or []:
            if type(issue_number) is not int or issue_number < 1 or issue_number in open_issues:
                continue
            observations.append({
                'issue': issue_number, 'state': 'merged',
                'source': 'snapshot_timeline_pr', 'observedAt': observed_at,
                **({'detail': detail} if detail else {}),
            })
    return observations


def authorization_policy(snapshot_auth, attempt_rows, *, repo,
                        retry_authorized=False):
    """Combine authorization exclusions with attempt-derived issue exclusions."""
    latest = {row['issue']: row for row in attempt_rows if row['repo'] == repo}
    excluded = set(snapshot_auth.get('excludeIssues', []))
    excluded.update(number for number, row in latest.items()
                    if row['claim'] != 'released' or
                    not (row['allowAutoRetry'] or retry_authorized))
    return {**snapshot_auth, 'excludeIssues': sorted(excluded)}


def _authorization_row(row):
    return {
        'authId': row['auth_id'], 'version': row['version'], 'source': row['source'],
        'repo': row['repo'], 'providerIdentity': _load(row['provider_identity']),
        'runtimeId': row['runtime_id'],
        'launchMode': row['launch_mode'], 'writeScope': row['write_scope'],
        'budget': _load(row['budget']), 'grantedAt': row['granted_at'],
        'deadlineAt': row['deadline_at'], 'maxStarts': row['max_starts'],
        'startsUsed': row['starts_used'], 'status': row['status'],
        'scope': _load(row['scope']),
    }


def _stop_row(row):
    return {
        'stopId': row['stop_id'], 'scope': row['scope'], 'target': row['target'],
        'code': row['code'], 'reason': row['reason'], 'evidence': _load(row['evidence']),
        'recoveryBasis': row['recovery_basis'], 'active': bool(row['active']),
        'triggeredAt': row['triggered_at'], 'clearedAt': row['cleared_at'],
        'clearedBy': row['cleared_by'], 'clearReason': row['clear_reason'],
        'clearEvidence': _load(row['clear_evidence']),
    }


def _attempt_row(row):
    return {
        'attemptId': row['attempt_id'], 'authId': row['auth_id'],
        'taskKey': row['task_key'], 'issue': row['issue'], 'repo': row['repo'],
        'origin': row['origin'], 'state': row['state'], 'claim': row['claim'],
        'slot': row['slot'], 'reservation': row['reservation'],
        'slotNumber': row['slot_number'] if 'slot_number' in row.keys() else None,
        'generation': row['generation'] if 'generation' in row.keys() else None,
        'allowAutoRetry': (None if row['allow_auto_retry'] is None
                           else bool(row['allow_auto_retry'])),
        'counted': bool(row['counted']), 'refunded': bool(row['refunded']),
        'everStarted': bool(row['ever_started']), 'termination': row['termination'],
        'identityStatus': row['identity_status'], 'launchReason': row['launch_reason'],
        'lastReason': row['last_reason'], 'poolId': row['pool_id'],
        'worktree': _load(row['worktree']),
        'request': _load(row['request']), 'createdAt': row['created_at'],
        'updatedAt': row['updated_at'],
    }


def _emergency_auth_row(row):
    return {
        'emergencyAuthId': row['emergency_auth_id'],
        'version': row['version'],
        'authId': row['auth_id'], 'authVersion': row['auth_version'],
        'githubRepo': row['github_repo'],
        'allowedPaths': _load(row['allowed_paths']),
        'autoTriage': bool(row['auto_triage']),
        'rescueSlot': bool(row['rescue_slot']),
        'deadlineAt': row['deadline_at'],
        'maxDispatches': row['max_dispatches'],
        'dispatchesUsed': row['dispatches_used'],
        'budget': _load(row['budget']),
        'costMsUsed': row['cost_ms_used'], 'status': row['status'],
        'actor': row['actor'], 'reason': row['reason'],
        'createdAt': row['created_at'], 'updatedAt': row['updated_at'],
    }


def _permit_row(row):
    return {
        'permitId': row['permit_id'],
        'emergencyAuthId': row['emergency_auth_id'],
        'repo': row['repo'], 'issue': row['issue'],
        'bodyDigest': row['body_digest'],
        'faultFingerprint': row['fault_fingerprint'],
        'baselineSha': row['baseline_sha'],
        'permissionVersion': row['permission_version'],
        'reviewFingerprint': row['review_fingerprint'],
        'reviewDigest': row['review_digest'],
        'evidenceVersion': row['evidence_version'],
        'issuedAt': row['issued_at'], 'expiresAt': row['expires_at'],
        'status': row['status'], 'consumedBy': row['consumed_by'],
        'revokedReason': row['revoked_reason'],
        'createdAt': row['created_at'], 'updatedAt': row['updated_at'],
    }


def _emergency_request_row(row):
    return {
        'requestId': row['request_id'], 'eventKey': row['event_key'],
        'domain': row['domain'], 'repo': row['repo'], 'issue': row['issue'],
        'taskKey': row['task_key'],
        'faultFingerprint': row['fault_fingerprint'],
        'triagePermitId': row['triage_permit_id'],
        'emergencyAuthId': row['emergency_auth_id'],
        'issueKind': row['issue_kind'], 'severity': row['severity'],
        'status': row['status'], 'requestedAt': row['requested_at'],
        'expiresAt': row['expires_at'], 'dispatchedAt': row['dispatched_at'],
        'attemptId': row['attempt_id'], 'dispatchCount': row['dispatch_count'],
        'costMs': row['cost_ms'],
        'declaredPaths': _load(row['declared_paths']),
        'detail': _load(row['detail']),
        'createdAt': row['created_at'], 'updatedAt': row['updated_at'],
    }


_SCHEMA = '''
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS authorizations (
    auth_id TEXT PRIMARY KEY,
    version TEXT,
    source TEXT NOT NULL,
    repo TEXT NOT NULL,
    provider_identity TEXT NOT NULL,
    runtime_id TEXT NOT NULL,
    launch_mode TEXT NOT NULL,
    write_scope TEXT NOT NULL,
    budget TEXT,
    granted_at INTEGER NOT NULL,
    deadline_at INTEGER NOT NULL,
    max_starts INTEGER NOT NULL,
    starts_used INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    scope TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_authorization
    ON authorizations(status) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS attempts (
    attempt_id TEXT PRIMARY KEY,
    auth_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    issue INTEGER NOT NULL,
    repo TEXT NOT NULL,
    origin TEXT NOT NULL,
    state TEXT NOT NULL,
    claim TEXT NOT NULL,
    slot TEXT NOT NULL,
    reservation TEXT NOT NULL,
    allow_auto_retry INTEGER,
    counted INTEGER NOT NULL DEFAULT 0,
    refunded INTEGER NOT NULL DEFAULT 0,
    ever_started INTEGER NOT NULL DEFAULT 0,
    termination TEXT,
    identity_status TEXT,
    launch_reason TEXT,
    last_reason TEXT,
    pool_id TEXT,
    worktree TEXT,
    slot_number INTEGER,
    generation INTEGER,
    request TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (auth_id) REFERENCES authorizations(auth_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_claim_per_task
    ON attempts(task_key) WHERE claim IN ('held', 'manual');

CREATE TABLE IF NOT EXISTS issue_generations (
    task_key TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    current_attempt_id TEXT,
    intent_digest TEXT,
    send_status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS issue_retries (
    retry_id TEXT PRIMARY KEY,
    task_key TEXT NOT NULL,
    prev_attempt_id TEXT NOT NULL,
    target_generation INTEGER NOT NULL,
    authorization_id TEXT NOT NULL,
    authorization_version TEXT,
    evidence_digest TEXT NOT NULL,
    status TEXT NOT NULL,
    claimed_attempt_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    consumed_at INTEGER,
    UNIQUE (task_key, target_generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_retry_per_previous
    ON issue_retries(task_key, prev_attempt_id)
    WHERE status IN ('claimed', 'consumed');

CREATE TABLE IF NOT EXISTS stops (
    stop_id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    code TEXT NOT NULL,
    reason TEXT NOT NULL,
    evidence TEXT,
    recovery_basis TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    triggered_at INTEGER NOT NULL,
    cleared_at INTEGER,
    cleared_by TEXT,
    clear_reason TEXT,
    clear_evidence TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_stop
    ON stops(scope, target) WHERE active = 1;

CREATE TABLE IF NOT EXISTS candidate_checks (
    task_key TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    category TEXT NOT NULL,
    reason TEXT NOT NULL,
    next_check_at INTEGER NOT NULL,
    skip_count INTEGER NOT NULL DEFAULT 0,
    first_blocked_at INTEGER NOT NULL,
    evidence_digest TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    attempt_id TEXT,
    detail TEXT NOT NULL
);

-- Issue #569: the emergency channel keeps its own authorization, one-shot
-- triage permits and per-event requests in the same store so dispatch shares
-- the writer transaction, the unique claim and the occupancy accounting with
-- ordinary scheduling. ``authorizations`` keeps its single-active constraint;
-- emergency authorizations bind a normal authorization version instead.
CREATE TABLE IF NOT EXISTS emergency_authorizations (
    emergency_auth_id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    auth_id TEXT NOT NULL,
    auth_version TEXT,
    github_repo TEXT NOT NULL,
    allowed_paths TEXT NOT NULL,
    auto_triage INTEGER NOT NULL DEFAULT 0,
    rescue_slot INTEGER NOT NULL DEFAULT 0,
    deadline_at INTEGER NOT NULL,
    max_dispatches INTEGER NOT NULL,
    dispatches_used INTEGER NOT NULL DEFAULT 0,
    budget TEXT,
    cost_ms_used INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    actor TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_emergency_authorization
    ON emergency_authorizations(status) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS triage_permits (
    permit_id TEXT PRIMARY KEY,
    emergency_auth_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    body_digest TEXT NOT NULL,
    fault_fingerprint TEXT NOT NULL,
    baseline_sha TEXT NOT NULL,
    permission_version TEXT NOT NULL,
    review_fingerprint TEXT,
    review_digest TEXT,
    evidence_version TEXT,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    consumed_by TEXT,
    revoked_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS triage_permits_issue ON triage_permits(repo, issue);

CREATE TABLE IF NOT EXISTS emergency_requests (
    request_id TEXT PRIMARY KEY,
    event_key TEXT NOT NULL UNIQUE,
    domain TEXT NOT NULL,
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    task_key TEXT,
    fault_fingerprint TEXT NOT NULL,
    triage_permit_id TEXT,
    emergency_auth_id TEXT,
    issue_kind TEXT NOT NULL,
    severity INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    attempt_id TEXT,
    dispatch_count INTEGER NOT NULL DEFAULT 0,
    cost_ms INTEGER,
    declared_paths TEXT,
    detail TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS emergency_requests_status
    ON emergency_requests(status, requested_at);
'''


class _StoreMethods:
    """SchedulerStore methods for the persistent scheduler storage layer."""

    def __init__(self, state_dir, *, clock=lifecycle.now_ms, read_only=False):
        self.state_dir = Path(state_dir)
        require(self.state_dir.is_absolute(), 'absolute_state_dir_required')
        self.state_dir = self.state_dir.resolve()
        self.clock = clock
        self.read_only = read_only
        self.directory = self.state_dir / STORE_RELATIVE.parent
        require(not self.directory.is_symlink(), 'scheduler_symlink_refused')
        if not read_only:
            _private_dir(self.directory)
        self.path = self.directory / STORE_RELATIVE.name
        require(not self.path.is_symlink(), 'scheduler_symlink_refused', str(self.path))
        if not read_only:
            self._initialize()

    def _connect(self):
        target = self.path.as_uri() + '?mode=ro' if self.read_only else str(self.path)
        connection = sqlite3.connect(target, uri=self.read_only, timeout=2.0, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute('PRAGMA busy_timeout = 2000')
        connection.execute('PRAGMA foreign_keys = ON')
        connection.execute('PRAGMA synchronous = FULL')
        return connection

    def _check_existing_schema_ro(self):
        """Read-only schemaVersion gate before any DDL or write transaction."""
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
                require(row['value'] in ('1', '2', '3', str(SCHEMA_VERSION)),
                        'scheduler_schema_unsupported', row['value'])
        finally:
            conn.close()

    def _initialize(self):
        existed = self.path.exists()
        if existed:
            self._check_existing_schema_ro()
        with self._transaction(write=True) as connection:
            # Execute the DDL in the same transaction as the backfill and index swap.
            for statement in _SCHEMA.split(';'):
                if statement.strip():
                    connection.execute(statement)
            row = connection.execute(
                'SELECT value FROM meta WHERE key = ?', ('schemaVersion',)).fetchone()
            version = row['value'] if row is not None else None
            if version == '1':
                connection.execute('ALTER TABLE attempts ADD COLUMN slot_number INTEGER')
                # A v1 store could represent only one occupied attempt. A split
                # slot/reservation is contradictory and fails the unique backfill.
                connection.execute(
                    f'UPDATE attempts SET slot_number = 1 WHERE {_HELD}')
                connection.execute('DROP INDEX one_held_slot')
                connection.execute('DROP INDEX one_held_reservation')
                version = '2'
            if version == '2':
                # v3 makes each attempt's generation authoritative and adds the
                # single-use retry license. Existing rows keep their history:
                # generations are backfilled in (created_at, attempt_id) order
                # and unresolved sends are marked for reconciliation, never
                # silently retried.
                columns = {item[1] for item in connection.execute(
                    'PRAGMA table_info(attempts)')}
                if 'generation' not in columns:
                    connection.execute(
                        'ALTER TABLE attempts ADD COLUMN generation INTEGER')
                connection.execute(
                    '''UPDATE attempts SET generation = (
                        SELECT COUNT(*) FROM attempts older
                        WHERE older.task_key = attempts.task_key
                          AND (older.created_at < attempts.created_at
                               OR (older.created_at = attempts.created_at
                                   AND older.attempt_id <= attempts.attempt_id)))''')
                now = self.clock()
                for task_key_value, in connection.execute(
                        'SELECT DISTINCT task_key FROM attempts').fetchall():
                    latest = connection.execute(
                        '''SELECT attempt_id, state, repo, issue, request,
                                  created_at FROM attempts
                           WHERE task_key = ?
                           ORDER BY created_at DESC, attempt_id DESC LIMIT 1''',
                        (task_key_value,)).fetchone()
                    generation = connection.execute(
                        'SELECT MAX(generation) FROM attempts WHERE task_key = ?',
                        (task_key_value,)).fetchone()[0]
                    terminal = latest['state'] in lifecycle.TERMINAL_STATES
                    connection.execute(
                        '''INSERT INTO issue_generations(
                               task_key, repo, issue, generation, current_attempt_id,
                               intent_digest, send_status, created_at, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                        (task_key_value, latest['repo'], latest['issue'],
                         generation, latest['attempt_id'],
                         lifecycle.digest(lifecycle.canonical(_load(latest['request']))),
                         'reconciled' if terminal else 'pending_reconcile',
                         latest['created_at'], now))
                version = '3'
            if version == '3':
                # v4 adds per-issue candidate-check cooldown/fairness state
                # (issue #566). Existing stores start with an empty table:
                # no candidate is cooled until a real check records a skip.
                connection.execute(
                    '''CREATE TABLE IF NOT EXISTS candidate_checks (
                           task_key TEXT PRIMARY KEY,
                           repo TEXT NOT NULL,
                           issue INTEGER NOT NULL,
                           category TEXT NOT NULL,
                           reason TEXT NOT NULL,
                           next_check_at INTEGER NOT NULL,
                           skip_count INTEGER NOT NULL DEFAULT 0,
                           first_blocked_at INTEGER NOT NULL,
                           evidence_digest TEXT,
                           updated_at INTEGER NOT NULL)''')
                version = '4'
            if version is None:
                connection.execute('INSERT INTO meta(key, value) VALUES (?, ?)',
                                   ('schemaVersion', str(SCHEMA_VERSION)))
            else:
                require(version == str(SCHEMA_VERSION),
                        'scheduler_schema_unsupported', version)
                if row['value'] != str(SCHEMA_VERSION):
                    connection.execute(
                        "UPDATE meta SET value = ? WHERE key = 'schemaVersion'",
                        (str(SCHEMA_VERSION),))
            connection.execute(
                f'CREATE UNIQUE INDEX IF NOT EXISTS occupied_slot_number '
                f'ON attempts(slot_number) WHERE {_HELD}')
            for action in ('INSERT', 'UPDATE'):
                connection.execute(
                    f"""CREATE TRIGGER IF NOT EXISTS occupied_slot_required_{action.lower()}
                    BEFORE {action} ON attempts
                    WHEN (NEW.slot = 'held' OR NEW.reservation = 'held')
                        AND (typeof(NEW.slot_number) != 'integer' OR NEW.slot_number < 1)
                    BEGIN SELECT RAISE(ABORT, 'occupied slot number required'); END""")
        if not existed:
            _fsync_dir(self.directory)
            _fsync_dir(self.directory.parent)

    @contextlib.contextmanager
    def _transaction(self, write=False):
        connection = self._connect()
        try:
            connection.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
            try:
                yield connection
            except BaseException:
                connection.execute('ROLLBACK')
                raise
            connection.execute('COMMIT')
        finally:
            connection.close()

    def _event(self, connection, kind, *, attempt_id=None, at=None, **detail):
        connection.execute(
            'INSERT INTO events(at, kind, attempt_id, detail) VALUES (?, ?, ?, ?)',
            (_at(at, self.clock), kind, attempt_id, _json(detail)))

    def _attempt_locked(self, connection, attempt_id):
        row = connection.execute('SELECT * FROM attempts WHERE attempt_id = ?',
                                 (attempt_id,)).fetchone()
        require(row is not None, 'attempt_not_found', attempt_id)
        return row

    def _latest_terminal_locked(self, connection, task_key):
        placeholders = ','.join('?' for _ in lifecycle.TERMINAL_STATES)
        return connection.execute(
            'SELECT * FROM attempts WHERE task_key = ? AND state IN (%s) '
            'ORDER BY rowid DESC LIMIT 1' % placeholders,
            (task_key, *sorted(lifecycle.TERMINAL_STATES))).fetchone()

    def _held_locked(self, connection):
        return [_attempt_row(row) for row in connection.execute(
            f'SELECT * FROM attempts WHERE {_HELD} ORDER BY attempt_id')]

    def record_dependency_states(self, repo, observations, *, at=None):
        """Persist observed issue dependency states under this store's state_dir."""
        return record_dependency_states(
            self.state_dir, repo, observations, at=_at(at, self.clock))

    def dependency_states(self, repo, *, now=None, max_age_ms=DEPENDENCY_CACHE_TTL_MS):
        """Read unexpired, trusted dependency states for ``repo``.

        The first read for a repo seeds the cache from local terminal
        delivery evidence (see :func:`backfill_dependency_states`); every
        later read is a pure cache lookup.
        """
        return seeded_dependency_states(
            self.state_dir, repo,
            now=_at(now, self.clock), max_age_ms=max_age_ms)

