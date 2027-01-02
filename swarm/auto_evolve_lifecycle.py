"""Task, attempt and stage records for auto-evolve (AE-01).

One task is one repository issue; one attempt is one launch. The ledger is a
directory of immutable event files, so a crash leaves either the old state or a
complete new event. The issue claim is an O_EXCL file: two launchers cannot both
hold one issue, and a release is a receipt rather than a counter decrement.

Quota snapshots keep the host's field names (`usedPercent`, `windowMinutes`,
`resetsAt`, `isStale`). A missing value stays None: "unknown" is never written as
zero, and a window delta is recorded as a window change only, never as task cost.
"""

import contextlib
import copy
import fcntl
import hashlib
import json
import os
import re
import sqlite3
import time
from pathlib import Path

import auto_evolve_project_policy as project_policy

SCHEMA_VERSION = 1

STATES = (
    'Candidate', 'Eligible', 'Reserved', 'Starting', 'Running', 'Unconfirmed',
    'Reconciling', 'Validating', 'NeedsDecision', 'Blocked', 'ManualTakeover',
    'Cancelled', 'Failed', 'ReadyForReview', 'Accepted', 'Rejected',
)
TERMINAL_STATES = frozenset({'ManualTakeover', 'Cancelled', 'Failed', 'Accepted', 'Rejected'})
# Terminal states an operator may approve one retry for (issue #592).
# ManualTakeover hands the task to a human and Accepted/Rejected are review
# outcomes, so neither is retry-authorizable.
RETRY_AUTHORIZABLE_STATES = frozenset({'Failed', 'Cancelled'})
ENTRY_STATES = frozenset({'Candidate', 'Eligible'})

# Exactly the edges of development-plan.md M2. Unconfirmed has no direct
# Cancelled edge: termination or "never started" is established in Reconciling
# (or after new evidence in Blocked), and only then may the attempt be cancelled.
EDGES = {
    'Candidate': ('Eligible',),
    'Eligible': ('Reserved',),
    # Reserved -> Cancelled records a proven never-started reservation (AE-10);
    # the termination/proof guard below still applies.
    'Reserved': ('Starting', 'Cancelled'),
    'Starting': ('Running', 'Unconfirmed'),
    'Running': ('Unconfirmed', 'NeedsDecision', 'Validating', 'Failed',
                'ManualTakeover', 'Cancelled'),
    'Unconfirmed': ('Reconciling', 'ManualTakeover'),
    'Reconciling': ('Running', 'Validating', 'Blocked', 'ManualTakeover', 'Cancelled'),
    'Blocked': ('Reconciling', 'ManualTakeover', 'Cancelled'),
    'NeedsDecision': ('Running', 'Blocked', 'ManualTakeover', 'Cancelled'),
    'Validating': ('ReadyForReview', 'Failed'),
    'ReadyForReview': ('Accepted', 'Rejected'),
    'ManualTakeover': (),
    'Cancelled': (),
    'Failed': (),
    'Accepted': (),
    'Rejected': (),
}

EVENT_KINDS = frozenset({
    'attempt-opened', 'transition', 'delivery', 'identity', 'worktree', 'snapshot',
    'evidence', 'intervention', 'intervention-summary', 'retry-authorized',
    'task-record', 'delivery-queue', 'delivery-closeout',
})

# Task-level recovery/delivery records (issue #623): auditable facts appended
# beside the attempts they refer to. They never move an attempt state, so a
# terminal attempt keeps its original verdict while the task's displayed
# progress is derived from these records.
TASK_RECORD_TYPES = frozenset(
    {'reverify', 'task-review', 'delivery', 'mentor-fix'})
TASK_RECORD_LIMIT = 1024 * 1024

LAUNCH_MODES = frozenset({'single', 'mentored'})
LAUNCH_METADATA_KEYS = ('launchMode', 'workerPool', 'mentorPool',
                        'degradedToSingle', 'degradationReason',
                        'workerAgent', 'mentorAgent', 'mentorCandidateId',
                        'mentorProfile', 'mentorModelId')

EVIDENCE_KINDS = frozenset({'change', 'verification', 'review', 'merge'})
KNOWN_IDENTITY_STATUS = frozenset(
    {'verified', 'mismatch', 'unverified', 'pending', 'unknown_launch'})
# AE-15: an explicit-candidate launch is confirmed only when the host's
# verified identity echoes all five requested fields.
LAUNCH_IDENTITY_FIELDS = ('candidateId', 'agent', 'profile', 'modelId', 'poolId')
TASK_KEY = re.compile(r'[0-9a-f]{64}')
SHA = re.compile(r'[0-9a-f]{40}')
DELIVERY_STARTED = 'development_started'
# States that can only be reached after a confirmed launch; their presence in
# an attempt's history proves the attempt actually started.
PROVEN_STARTED_STATES = frozenset({
    'Running', 'Validating', 'ReadyForReview', 'NeedsDecision', 'Accepted', 'Rejected',
})


class LifecycleError(ValueError):
    """A refused ledger operation; `code` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise LifecycleError(code, detail)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'),
                      ensure_ascii=False, allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(value).hexdigest()


def _number(value):
    """A real number; bool is an int subclass and must stay non-numeric here."""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _numeric(value):
    return value if _number(value) else None


def now_ms():
    return int(time.time() * 1000)


def _at(value):
    return now_ms() if value is None else int(value)


def normalize_launch_metadata(value, *, authorization=None, recommendation=None,
                              worktree=None):
    """Launch-shape metadata with honest legacy defaults (issue #527).

    New attempts record launchMode/workerPool/mentorPool and whether the
    launch degraded to single. Older ledger events lack these keys: their
    launchMode falls back to the recorded authorization (or ``unknown`` when
    neither names a real mode) and pools fall back only to a recorded value,
    never a guess. A degraded mentor receipt from an older scheduler record
    still surfaces as a degradation.
    """
    value = value if isinstance(value, dict) else {}
    auth = authorization if isinstance(authorization, dict) else {}
    rec = recommendation if isinstance(recommendation, dict) else {}
    work = worktree if isinstance(worktree, dict) else {}
    mode = value.get('launchMode')
    if mode not in LAUNCH_MODES:
        mode = auth.get('launchMode')
    if mode not in LAUNCH_MODES:
        mode = 'unknown'

    def text_or_none(candidate):
        return candidate if isinstance(candidate, str) and candidate.strip() else None

    worker_pool = (text_or_none(value.get('workerPool'))
                   or text_or_none(rec.get('poolId')))
    mentor = work.get('mentor') if isinstance(work.get('mentor'), dict) else {}
    mentor_pool = (text_or_none(value.get('mentorPool'))
                   or text_or_none(mentor.get('mentorPoolId')))
    degraded = value.get('degradedToSingle')
    if not isinstance(degraded, bool):
        degraded = False
    reason = text_or_none(value.get('degradationReason'))
    if not degraded and mentor.get('status') == 'degraded':
        degraded = True
        reason = reason or text_or_none(mentor.get('reason')) or 'mentor_degraded'
    worker_agent = (text_or_none(value.get('workerAgent'))
                    or text_or_none(rec.get('agent')))
    mentor_agent = (text_or_none(value.get('mentorAgent'))
                    or text_or_none(mentor.get('mentorAgent')))
    return {
        'launchMode': mode,
        'workerPool': worker_pool,
        'mentorPool': mentor_pool,
        'degradedToSingle': degraded,
        'degradationReason': reason if degraded else None,
        'workerAgent': worker_agent,
        'mentorAgent': mentor_agent,
        'mentorCandidateId': (text_or_none(value.get('mentorCandidateId'))
                              or text_or_none(mentor.get('mentorCandidateId'))),
        'mentorProfile': (text_or_none(value.get('mentorProfile'))
                          or text_or_none(mentor.get('mentorProfile'))),
        'mentorModelId': (text_or_none(value.get('mentorModelId'))
                          or text_or_none(mentor.get('mentorModelId'))),
    }


def _fsync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _private_dir(path):
    path = Path(path)
    require(not path.is_symlink(), 'ledger_symlink_refused', str(path))
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def _write_new(path, value):
    """Expose one complete immutable file; a crash leaves no partial final name."""
    path = Path(path)
    temporary = path.parent / ('.%s.%d.%d.tmp' % (path.name, os.getpid(), time.monotonic_ns()))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(canonical(value) + b'\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.link(temporary, path)
        _fsync_dir(path.parent)
    finally:
        if temporary.exists():
            os.unlink(temporary)


def _read(path):
    return json.loads(Path(path).read_bytes())


LOCK_RETRY_SECONDS = 2.0
LOCK_RETRY_INTERVAL = 0.02


@contextlib.contextmanager
def _lock(task_dir):
    fd = os.open(Path(task_dir) / '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    deadline = time.monotonic() + LOCK_RETRY_SECONDS
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError as error:
                # A one-shot launcher may briefly overlap another writer; wait for the
                # short critical section, but never hang behind a stuck holder.
                if time.monotonic() >= deadline:
                    raise LifecycleError('ledger_locked', str(task_dir)) from error
                time.sleep(LOCK_RETRY_INTERVAL)
        yield
    finally:
        os.close(fd)


def task_key(repo, identity, issue):
    """Same key as rpc.py's per-issue intent, so both name one task."""
    key = json.dumps([repo, identity['host'].casefold(), identity['owner'].casefold(),
                      identity['repo'].casefold(), issue], separators=(',', ':'))
    return digest(key.encode())


def attempt_ref(params):
    identity = params['linkedTaskSourceContext']['providerIdentity']
    return {'taskKey': task_key(params['repo'], identity, params['linkedIssue']),
            'attemptId': params['clientMutationId']}


def task_record(params, *, authorization=None, baseline=None, at=None):
    identity = params['linkedTaskSourceContext']['providerIdentity']
    return {
        'schemaVersion': SCHEMA_VERSION,
        'taskKey': attempt_ref(params)['taskKey'],
        'repo': params['repo'],
        'issue': params['linkedIssue'],
        'issueUrl': params['linkedWorkItem']['url'],
        'title': params['linkedWorkItem']['title'],
        'projectId': params['linkedTaskSourceContext']['projectId'],
        'hostId': params['linkedTaskSourceContext']['hostId'],
        'providerIdentity': {key: identity[key] for key in ('provider', 'host', 'owner', 'repo')},
        'authorization': authorization or {'version': None, 'source': 'unknown',
                                          'launchMode': 'unknown', 'writeScope': 'worktree',
                                          'budget': None, 'deadline': None},
        'baseline': baseline or {'sha': params['baseBranch'], 'source': 'pinned_base'},
        'createdAt': _at(at),
    }


def occupancy_for(state, allow_auto_retry=None):
    """The three occupancy questions, settled by state (never by a counter)."""
    if state in ENTRY_STATES:
        return {'issueClaim': 'none', 'executionSlot': 'none', 'reservation': 'none',
                'allowAutoRetry': None}
    if state in {'Reserved', 'Starting', 'Running', 'Unconfirmed', 'Reconciling',
                 'Blocked', 'NeedsDecision', 'Validating'}:
        return {'issueClaim': 'held', 'executionSlot': 'held', 'reservation': 'held',
                'allowAutoRetry': None}
    if state in {'ReadyForReview', 'Accepted'}:
        return {'issueClaim': 'held', 'executionSlot': 'released', 'reservation': 'settled',
                'allowAutoRetry': None}
    if state == 'ManualTakeover':
        return {'issueClaim': 'manual', 'executionSlot': 'released', 'reservation': 'released',
                'allowAutoRetry': None}
    return {'issueClaim': 'released', 'executionSlot': 'released', 'reservation': 'released',
            'allowAutoRetry': bool(allow_auto_retry)}


def _events(task_dir):
    events_dir = Path(task_dir) / 'events'
    files = sorted(events_dir.glob('*.json'))
    events, previous = [], None
    for index, path in enumerate(files, 1):
        require(path.name.startswith('%06d-' % index), 'ledger_gap', path.name)
        raw = path.read_bytes()
        try:
            event = json.loads(raw)
        except ValueError as error:
            raise LifecycleError('ledger_corrupt', path.name) from error
        require(event.get('seq') == index, 'ledger_gap', path.name)
        require(path.name == '%06d-%s.json' % (index, event.get('kind')),
                'ledger_corrupt', path.name)
        require(event.get('prev') == previous, 'ledger_chain', path.name)
        require(event.get('kind') in EVENT_KINDS, 'ledger_unknown_event', path.name)
        events.append(event)
        previous = digest(raw)
    return events


def _append_event(task_dir, kind, value):
    events = _events(task_dir)
    seq = len(events) + 1
    previous = None
    if events:
        previous = digest((Path(task_dir) / 'events' / (
            '%06d-%s.json' % (seq - 1, events[-1]['kind']))).read_bytes())
    event = {'schemaVersion': SCHEMA_VERSION, 'seq': seq, 'kind': kind,
             'prev': previous, **value}
    _write_new(Path(task_dir) / 'events' / ('%06d-%s.json' % (seq, kind)), event)
    return event


def _attempt_state(events, attempt_id):
    state = None
    for event in events:
        if event.get('attemptId') != attempt_id or event.get('kind') != 'transition':
            continue
        require(event.get('from') in (None, state), 'ledger_transition_history', attempt_id)
        require(event.get('to') in EDGES, 'ledger_unknown_state', event.get('to'))
        state = event['to']
    return state


def _last(events, attempt_id, kind):
    found = None
    for event in events:
        if event.get('attemptId') == attempt_id and event.get('kind') == kind:
            found = event
    return found


def _task_dir(root, task_key_value):
    require(isinstance(task_key_value, str) and TASK_KEY.fullmatch(task_key_value),
            'invalid_task_key')
    return Path(root) / 'ledger' / 'tasks' / task_key_value


def _existing_task_dir(root, task_key_value):
    directory = _task_dir(root, task_key_value)
    require(directory.is_dir(), 'task_not_found', task_key_value)
    return directory


def _ensure_task(root, task):
    require(isinstance(task, dict) and TASK_KEY.fullmatch(str(task.get('taskKey'))),
            'invalid_task_record')
    directory = _task_dir(root, task['taskKey'])
    for parent in (directory.parent, directory.parent.parent):
        _private_dir(parent)
    _private_dir(directory)
    for child in ('events', 'releases', 'evidence', 'attempts'):
        _private_dir(directory / child)
    return directory


def _ensure_task_document(directory, task):
    """Write the task once; a concurrent first writer leaves one document."""
    path = directory / 'task.json'
    if path.exists():
        existing = _read(path)
        for field in ('repo', 'issue', 'hostId'):
            require(existing.get(field) == task.get(field), 'task_identity_conflict', field)
        if existing.get('projectId') is not None and task.get('projectId') is not None:
            require(existing.get('projectId') == task.get('projectId'),
                    'task_identity_conflict', 'projectId')
        require(existing.get('providerIdentity') == task.get('providerIdentity'),
                'task_identity_conflict', 'providerIdentity')
        return
    _write_new(path, task)
    for path in (directory, directory.parent, directory.parent.parent,
                 directory.parent.parent.parent):
        _fsync_dir(path)


def _release_claim_locked(task_dir, attempt_id, at, reason):
    claim_path = Path(task_dir) / 'claim.json'
    if not claim_path.exists():
        return {'released': False, 'reason': 'claim_absent'}
    holder = _read(claim_path)
    require(holder.get('attemptId') == attempt_id, 'claim_holder_mismatch', holder.get('attemptId'))
    receipt = Path(task_dir) / 'releases' / ('%s.json' % attempt_id)
    if not receipt.exists():
        _write_new(receipt, {'schemaVersion': SCHEMA_VERSION, 'taskKey': Path(task_dir).name,
                             'attemptId': attempt_id, 'at': _at(at), 'reason': reason})
    claim_path.unlink()
    _fsync_dir(task_dir)
    return {'released': True, 'receipt': str(receipt)}


def _manual_hold_locked(task_dir, attempt_id, at):
    path = Path(task_dir) / 'manual-hold.json'
    if path.exists():
        return _read(path)
    value = {'schemaVersion': SCHEMA_VERSION, 'taskKey': Path(task_dir).name,
             'attemptId': attempt_id, 'at': _at(at)}
    _write_new(path, value)
    return value


def acquire_claim(task_dir, attempt_id, at=None):
    """One active claim per task; a holder may re-enter its own claim."""
    hold = Path(task_dir) / 'manual-hold.json'
    if hold.exists():
        raise LifecycleError('manual_hold', _read(hold).get('attemptId'))
    claim_path = Path(task_dir) / 'claim.json'
    if claim_path.exists():
        holder = _read(claim_path)
        if holder.get('attemptId') == attempt_id:
            return {'acquired': False, 'already': True, 'holder': holder}
        raise LifecycleError('claim_held', holder.get('attemptId'))
    value = {'schemaVersion': SCHEMA_VERSION, 'taskKey': Path(task_dir).name,
             'attemptId': attempt_id, 'at': _at(at)}
    try:
        _write_new(claim_path, value)
    except FileExistsError:
        holder = _read(claim_path)
        if holder.get('attemptId') == attempt_id:
            return {'acquired': False, 'already': True, 'holder': holder}
        raise LifecycleError('claim_held', holder.get('attemptId'))
    return {'acquired': True, 'holder': value}


def _latest_terminal(events):
    last = None
    for event in events:
        if event.get('kind') == 'transition' and event.get('to') in TERMINAL_STATES:
            last = event
    return last


def _latest_attempt_id(events):
    """The attemptId owning the newest attempt-bearing event, or None."""
    found = None
    for event in events:
        attempt_id = event.get('attemptId')
        if not attempt_id:
            continue
        seq = event.get('seq') or 0
        if found is None or seq >= found[0]:
            found = (seq, attempt_id)
    return found[1] if found else None


def _normalize_archive_dir(value):
    if value is None:
        return None
    require(isinstance(value, (str, Path)) and str(value).strip()
            and Path(value).is_absolute(), 'absolute_archive_dir_required')
    return str(Path(value))


def reserve(root, ref, task, attempt, *, at=None, archive_dir=None):
    """Open the task, take the issue claim, then record Eligible -> Reserved."""
    at = _at(at)
    normalized_archive = _normalize_archive_dir(
        archive_dir if archive_dir is not None else attempt.get('archiveDir'))
    task_dir = _ensure_task(root, task)
    with _lock(task_dir):
        _ensure_task_document(task_dir, task)
        events = _events(task_dir)
        known = any(event.get('attemptId') == ref['attemptId']
                    and event.get('kind') == 'attempt-opened' for event in events)
        if (not known and not (task_dir / 'claim.json').exists()
                and not attempt.get('retryAuthorized', False)):
            previous = _latest_terminal(events)
            if previous is not None and (previous.get('occupancy') or {}).get(
                    'allowAutoRetry') is not True:
                # Operator-approved retry (issue #592): the scheduler row is
                # the authority, bound to this exact predecessor attempt and
                # limited to the states ``authorize_retry`` can flip. A
                # ledger 'retry-authorized' event is audit only — it must
                # never open admission without the scheduler flip, or a
                # ledger-only write could authorize an independent reserve
                # after a scheduler refusal. Newer scheduler rows for the
                # same task are expected here: the paired reserve creates
                # them before this ledger row opens.
                scheduler_row = _legacy_scheduler_attempt(
                    root, previous.get('attemptId'))
                ledger_authorized = any(
                    event.get('kind') == 'retry-authorized'
                    and event.get('attemptId') == previous.get('attemptId')
                    for event in events)
                if not (isinstance(scheduler_row, dict)
                        and scheduler_row.get('taskKey') == ref['taskKey']
                        and scheduler_row.get('state') in RETRY_AUTHORIZABLE_STATES
                        and scheduler_row.get('allowAutoRetry') is True
                        and ledger_authorized):
                    raise LifecycleError('retry_not_allowed',
                                         previous.get('attemptId'))
        claim = acquire_claim(task_dir, ref['attemptId'], at)
        if claim['acquired']:
            launch = normalize_launch_metadata(
                attempt, authorization=task.get('authorization'),
                recommendation=attempt.get('recommendation'))
            _append_event(task_dir, 'attempt-opened', {
                'attemptId': ref['attemptId'], 'at': at,
                'origin': attempt.get('origin', 'manual'),
                'runtimeId': attempt.get('runtimeId'),
                'authorization': task.get('authorization'),
                'baseline': task.get('baseline'),
                'recommendation': attempt.get('recommendation'),
                'explicitCandidate': attempt.get('explicitCandidate'),
                'taskTier': attempt.get('taskTier'),
                'admissionTaskTier': attempt.get('admissionTaskTier'),
                'archiveDir': normalized_archive,
                'quotaOpening': normalize_snapshot(attempt.get('quotaOpening')),
                **launch,
            })
            _append_event(task_dir, 'transition', {
                'attemptId': ref['attemptId'], 'at': at, 'from': None, 'to': 'Eligible',
                'reason': 'attempt_created', 'occupancy': occupancy_for('Eligible'),
            })
            _transition_locked(task_dir, _events(task_dir), ref, 'Reserved',
                               reason='claim_acquired', at=at)
        events = _events(task_dir)
        return {'taskKey': ref['taskKey'], 'attemptId': ref['attemptId'],
                'acquired': claim['acquired'], 'duplicate': claim.get('already', False),
                'state': _attempt_state(events, ref['attemptId'])}


def _event_proves_start(event):
    kind = event.get('kind')
    if kind == 'transition':
        return event.get('to') in PROVEN_STARTED_STATES
    if kind == 'delivery':
        return event.get('verdict') == DELIVERY_STARTED
    if kind == 'worktree':
        return bool(event.get('worktree'))
    if kind == 'identity':
        identity = event.get('identity') or {}
        return isinstance(identity, dict) and identity.get('status') == 'verified'
    return False


def _events_proven_started(events, attempt_id):
    return any(event.get('attemptId') == attempt_id and _event_proves_start(event)
               for event in events)


def attempt_proven_started(record):
    """True when a folded attempt's history proves the launch actually started."""
    if any((row or {}).get('to') in PROVEN_STARTED_STATES
           for row in record.get('transitions') or []):
        return True
    if (record.get('delivery') or {}).get('verdict') == DELIVERY_STARTED:
        return True
    if record.get('worktree'):
        return True
    identity = record.get('identity') or {}
    return isinstance(identity, dict) and identity.get('status') == 'verified'


def _guard(state, to, evidence, termination, reason):
    evidence = evidence or {}
    if to == 'Running' and state == 'Starting':
        require(evidence.get('delivery') == DELIVERY_STARTED, 'delivery_not_started')
        identity = evidence.get('identity') or {}
        require(identity.get('status') in ('verified', 'not_applicable'),
                'identity_not_verified', identity.get('status'))
    if to == 'Running' and state == 'Reconciling':
        require(isinstance(evidence.get('source'), str) and evidence['source'].strip(),
                'reconcile_evidence_required')
    if to == 'Validating':
        require(isinstance(evidence.get('changeSha'), str)
                and SHA.fullmatch(evidence['changeSha']), 'change_evidence_required')
        require(evidence.get('developmentCompleted') is True, 'development_not_completed')
    if to == 'ReadyForReview':
        require(evidence.get('verificationPassed') is True, 'verification_not_passed')
        require(evidence.get('changeSha') == evidence.get('verificationSha'),
                'verification_stale')
    if to == 'Accepted':
        require(evidence.get('verdict') == 'accepted', 'review_not_accepted')
        require(evidence.get('reviewedHeadSha') == evidence.get('changeSha'), 'review_stale')
        require(evidence.get('verificationPassed') is True, 'verification_not_passed')
    if to == 'Rejected':
        require(evidence.get('verdict') == 'rejected', 'review_not_rejected')
        require(evidence.get('reviewedHeadSha') == evidence.get('changeSha'), 'review_stale')
    if to == 'Cancelled':
        require(termination in ('exited', 'never_started'), 'termination_unproven', termination)
        require(isinstance(evidence.get('proof'), str) and evidence['proof'].strip(),
                'termination_proof_required')
        if state == 'Reserved':
            # A reservation that never reached Starting cannot have exited.
            require(termination == 'never_started', 'termination_contradicted', termination)
    if to in {'Unconfirmed', 'Blocked', 'Failed', 'Cancelled', 'Rejected'}:
        require(isinstance(reason, str) and reason.strip(), 'reason_required', to)


def _transition_locked(task_dir, events, ref, to, *, reason=None, detail=None,
                       evidence=None, at=None, allow_auto_retry=None, termination=None):
    state = _attempt_state(events, ref['attemptId'])
    require(state is not None, 'attempt_not_found', ref['attemptId'])
    if state == to:
        last = _last(events, ref['attemptId'], 'transition')
        if last is not None and last.get('reason') == reason:
            return {'state': state, 'duplicate': True, 'occupancy': last.get('occupancy')}
        raise LifecycleError('duplicate_transition_conflict', '%s->%s' % (state, to))
    require(to in EDGES.get(state, ()), 'transition_not_allowed', '%s->%s' % (state, to))
    _guard(state, to, evidence, termination, reason)
    if (to == 'Cancelled' and termination == 'never_started'
            and _events_proven_started(events, ref['attemptId'])):
        raise LifecycleError('started_cannot_be_never_started', ref['attemptId'])
    occupancy = occupancy_for(to, allow_auto_retry)
    event = _append_event(task_dir, 'transition', {
        'attemptId': ref['attemptId'], 'at': _at(at), 'from': state, 'to': to,
        'reason': reason, 'detail': detail, 'evidence': evidence or {},
        'termination': termination, 'occupancy': occupancy,
    })
    if occupancy['issueClaim'] == 'released':
        _release_claim_locked(task_dir, ref['attemptId'], at, reason or to)
    elif occupancy['issueClaim'] == 'manual':
        _manual_hold_locked(task_dir, ref['attemptId'], at)
    return {'state': to, 'occupancy': occupancy, 'event': event}


def transition(root, ref, to, *, reason=None, detail=None, evidence=None, at=None,
               allow_auto_retry=None, termination=None):
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        result = _transition_locked(task_dir, _events(task_dir), ref, to, reason=reason,
                                    detail=detail, evidence=evidence, at=at,
                                    allow_auto_retry=allow_auto_retry,
                                    termination=termination)
    if to == 'Accepted' and isinstance(result, dict) \
            and result.get('state') == 'Accepted' and not result.get('duplicate'):
        _notify_delivery_acceptance(root, ref['taskKey'], at=at)
    return result


def _notify_delivery_acceptance(root, task_key_value, *, at=None):
    """Best-effort AD3 listener: queue the acceptance fact when delivery is on.

    The execute-tick sweep is the authoritative backstop, so a queue failure
    here must never fail the already-committed transition; with no enabled
    ``deliveryPolicy`` the queue sync is itself a no-op.
    """
    try:
        import auto_evolve_delivery_queue as delivery_queue
        delivery_queue.sync_task(root, task_key_value, at=at)
    except Exception:
        pass


def starting(root, ref, *, at=None):
    return transition(root, ref, 'Starting', reason='intent_recorded', at=at)


def authorize_retry(root, ref, *, reason, actor='operator', at=None):
    """Append the audit event for an operator-approved single retry (#592).

    The event is audit only: ``reserve`` honors retry permission through the
    scheduler row, never through this record, so a ledger write can neither
    open admission by itself nor block a scheduler-authorized retry. The
    authorization binds the latest terminal attempt and only ``Failed`` /
    ``Cancelled`` states are authorizable; repeating the call is a duplicate.
    """
    at = _at(at)
    require(isinstance(reason, str) and reason.strip(), 'retry_reason_required')
    require(isinstance(actor, str) and actor.strip(), 'retry_actor_required')
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        events = _events(task_dir)
        previous = _latest_terminal(events)
        require(previous is not None
                and previous.get('attemptId') == ref['attemptId'],
                'retry_not_latest', ref['attemptId'])
        state = _attempt_state(events, ref['attemptId'])
        require(state in RETRY_AUTHORIZABLE_STATES,
                'retry_state_not_allowed', state)
        # Strict matching (issue #592): the approved attempt must still be
        # the ledger's latest attempt and no other attempt may hold the
        # issue claim. A newer active attempt makes this approval stale even
        # when the scheduler row has not caught up yet.
        require(_latest_attempt_id(events) == ref['attemptId'],
                'retry_not_latest', ref['attemptId'])
        claim_path = Path(task_dir) / 'claim.json'
        if claim_path.exists():
            raise LifecycleError('claim_held',
                                 _read(claim_path).get('attemptId'))
        if (previous.get('occupancy') or {}).get('allowAutoRetry') is True:
            return {'authorized': False, 'duplicate': True,
                    'reason': 'already_allowed', 'state': state}
        if any(event.get('kind') == 'retry-authorized'
               and event.get('attemptId') == ref['attemptId'] for event in events):
            return {'authorized': False, 'duplicate': True,
                    'reason': 'already_recorded', 'state': state}
        event = _append_event(task_dir, 'retry-authorized', {
            'attemptId': ref['attemptId'], 'at': at, 'state': state,
            'reason': reason.strip(), 'actor': actor.strip()})
        return {'authorized': True, 'duplicate': False, 'state': state,
                'event': event}


def normalize_identity(outcome):
    """The host's post-launch verdict, with no invented observed identity."""
    result = outcome.get('result') if isinstance(outcome, dict) else None
    record = {'source': 'agent.quota.launchOutcome'}
    if not isinstance(result, dict):
        return {**record, 'status': 'unknown_launch', 'observedStatus': None}
    status = result.get('status')
    record['observedStatus'] = status
    record['status'] = status if status in KNOWN_IDENTITY_STATUS else 'unrecognized'
    if status == 'verified':
        record['poolId'] = result.get('poolId')
        for key in ('candidateId', 'agent', 'profile', 'modelId'):
            if result.get(key) is not None:
                record[key] = result.get(key)
    elif status == 'mismatch':
        record['expectedPoolId'] = result.get('expectedPoolId')
        record['observedPoolId'] = result.get('observedPoolId')
    return record


def record_delivery(root, ref, receipt, *, at=None):
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        _append_event(task_dir, 'delivery', {
            'attemptId': ref['attemptId'], 'at': _at(at),
            'verdict': receipt.get('verdict'),
            'reason': (receipt.get('evidence') or {}).get('reason'),
            'evidence': receipt.get('evidence'),
        })
    return _advance(root, ref)


def record_identity(root, ref, outcome, *, at=None):
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        _append_event(task_dir, 'identity', {
            'attemptId': ref['attemptId'], 'at': _at(at),
            'identity': normalize_identity(outcome),
        })
    return _advance(root, ref)


def record_worktree(root, ref, response, *, at=None, launch=None):
    """Keep the created workspace reachable even when no development result arrives."""
    result = response.get('result') if isinstance(response, dict) else None
    if not isinstance(result, dict) or not isinstance(result.get('worktree'), dict):
        return None
    worktree = result['worktree']
    terminal = result.get('startupTerminal')
    handle = result.get('agentTerminalHandle')
    if not isinstance(handle, str) and isinstance(terminal, dict):
        handle = terminal.get('handle')
    association = {
        'worktreeId': worktree.get('id'),
        'path': worktree.get('path'),
        'branch': worktree.get('branch'),
        'head': worktree.get('head'),
        'createdWithAgent': worktree.get('createdWithAgent'),
        'terminalHandle': handle if isinstance(handle, str) and handle.strip() else None,
        'catalogVersion': result.get('catalogVersion'),
    }
    if isinstance(worktree.get('mentor'), dict):
        association['mentor'] = dict(worktree['mentor'])
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        events = _events(task_dir)
        opened = next((event for event in reversed(events)
                       if event.get('attemptId') == ref['attemptId']
                       and event.get('kind') == 'attempt-opened'), {})
        payload = {'attemptId': ref['attemptId'], 'at': _at(at),
                   'worktree': association}
        if launch is not None:
            payload.update(normalize_launch_metadata(
                launch, authorization=opened.get('authorization'),
                recommendation=opened.get('recommendation'),
                worktree=association))
        _append_event(task_dir, 'worktree', payload)
    return association


def record_launch_metadata(root, ref, metadata, *, at=None):
    """Append launch-shape metadata (degradation/dual-pool) without touching worktree.

    Kept as a ``worktree`` event with ``worktree: null`` so older readers
    validate the same event kind and the fold keeps the last association.
    """
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        events = _events(task_dir)
        opened = next((event for event in reversed(events)
                       if event.get('attemptId') == ref['attemptId']
                       and event.get('kind') == 'attempt-opened'), {})
        worktree = None
        for event in events:
            if (event.get('attemptId') == ref['attemptId']
                    and event.get('kind') == 'worktree'
                    and isinstance(event.get('worktree'), dict)):
                worktree = event['worktree']
        normalized = normalize_launch_metadata(
            metadata, authorization=opened.get('authorization'),
            recommendation=opened.get('recommendation'), worktree=worktree)
        event = _append_event(task_dir, 'worktree', {
            'attemptId': ref['attemptId'], 'at': _at(at), 'worktree': None,
            **normalized,
        })
        return {'recorded': True, 'event': event, 'launch': normalized}


def _advance(root, ref):
    """Move Starting to Running only when delivery and identity both prove it."""
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        events = _events(task_dir)
        state = _attempt_state(events, ref['attemptId'])
        if state != 'Starting':
            return {'state': state}
        delivery = _last(events, ref['attemptId'], 'delivery')
        identity = _last(events, ref['attemptId'], 'identity')
        opened = _last(events, ref['attemptId'], 'attempt-opened') or {}
        origin = opened.get('origin')
        recommendation = opened.get('recommendation')
        normalized = (identity or {}).get('identity')
        explicit = opened.get('explicitCandidate') is True
        mismatch = False
        detail = None
        if normalized is not None and normalized.get('status') == 'verified':
            if explicit:
                # An explicit candidate is confirmed only by a verified identity
                # echoing all five requested fields; a missing recommendation
                # or any absent/different field is a mismatch, not a pass.
                differing = [key for key in LAUNCH_IDENTITY_FIELDS
                             if not isinstance(recommendation, dict)
                             or not recommendation.get(key)
                             or normalized.get(key) != recommendation.get(key)]
                mismatch = bool(differing)
                if mismatch:
                    detail = 'identity differs from recommendation: ' \
                        + ','.join(differing)
            elif isinstance(recommendation, dict):
                mismatch = normalized.get('poolId') != recommendation.get('poolId')
                if mismatch:
                    detail = 'pool %s != %s' % (normalized.get('poolId'),
                                                recommendation.get('poolId'))
        if mismatch:
            _transition_locked(task_dir, events, ref, 'Unconfirmed',
                               reason='identity_mismatch',
                               detail=detail,
                               evidence={'delivery': (delivery or {}).get('verdict'),
                                         'identity': normalized})
            return {'state': 'Unconfirmed'}
        if normalized is not None and normalized.get('status') not in (
                'verified', 'not_applicable'):
            reason = ('identity_mismatch' if normalized.get('status') == 'mismatch'
                      else 'identity_unverified')
            _transition_locked(task_dir, events, ref, 'Unconfirmed', reason=reason,
                               detail=normalized.get('observedStatus'),
                               evidence={'delivery': (delivery or {}).get('verdict'),
                                         'identity': normalized})
            return {'state': 'Unconfirmed'}
        if delivery is None:
            return {'state': state}
        if delivery.get('verdict') != DELIVERY_STARTED:
            _transition_locked(task_dir, events, ref, 'Unconfirmed',
                               reason='launch_unconfirmed',
                               detail=delivery.get('reason'),
                               evidence={'delivery': delivery.get('verdict'),
                                         'identity': normalized})
            return {'state': 'Unconfirmed'}
        if (origin == 'auto_refill' or explicit) and normalized is None:
            # A launch bound to a host recommendation waits for its identity
            # before Running, whatever the origin: delivery is recorded before
            # the post-launch identity read, so moving on now would turn a later
            # mismatch into a settled Running instead of Unconfirmed.
            return {'state': state}
        if normalized is None:
            normalized = {'status': 'not_applicable'}
        _transition_locked(task_dir, events, ref, 'Running', reason='launch_confirmed',
                           evidence={'delivery': DELIVERY_STARTED, 'identity': normalized})
        return {'state': 'Running'}


def mark_unconfirmed(root, ref, reason, detail=None, *, at=None):
    try:
        return transition(root, ref, 'Unconfirmed', reason=reason, detail=detail, at=at)
    except LifecycleError as error:
        if error.code == 'transition_not_allowed':
            current = attempt_state(root, ref)
            if current in TERMINAL_STATES:
                return {'state': current, 'refused': True}
        raise


def attempt_state(root, ref):
    task_dir = _existing_task_dir(root, ref['taskKey'])
    return _attempt_state(_events(task_dir), ref['attemptId'])


def normalize_snapshot(snapshot):
    """Keep the host's fields; absent numbers stay None, never zero."""
    if not isinstance(snapshot, dict):
        return None
    windows = []
    for slot, name in (('primaryWindow', 'primary'), ('secondaryWindow', 'secondary')):
        window = snapshot.get(slot)
        if not isinstance(window, dict):
            continue
        resets_at = _numeric(window.get('resetsAt'))
        minutes = _numeric(window.get('windowMinutes'))
        start_at = (resets_at - minutes * 60000
                    if _number(resets_at) and _number(minutes)
                    else None)
        windows.append({
            'slot': name,
            'windowMinutes': minutes,
            'usedPercent': _numeric(window.get('usedPercent')),
            'observedAt': _numeric(window.get('observedAt')),
            'resetsAt': resets_at,
            'startAt': start_at,
            'endAt': resets_at,
            'provenance': window.get('provenance'),
        })
    return {
        'poolId': snapshot.get('poolId'),
        'observedAt': _numeric(snapshot.get('observedAt')),
        'source': snapshot.get('source'),
        'isStale': snapshot.get('isStale'),
        'observationIsAttributed': snapshot.get('observationIsAttributed'),
        'quotaError': snapshot.get('quotaError'),
        'activeInFlight': _numeric(snapshot.get('activeInFlight')),
        'admission': snapshot.get('admission'),
        'localBudgetUsedPercent': _numeric(snapshot.get('localBudgetUsedPercent')),
        'localBudgetCostSource': snapshot.get('localBudgetCostSource'),
        'cooldownUntil': _numeric(snapshot.get('cooldownUntil')),
        'cooldownReason': snapshot.get('cooldownReason'),
        'recentErrorCount': _numeric(snapshot.get('recentErrorCount')),
        'windows': windows,
        'windowsMissing': not windows,
    }


def ensure_task_attempt(root, ref, task, attempt, *, at=None):
    """Ensure task.json and an attempt-opened event exist without taking a claim.

    Used by the scheduler when persisting a pool snapshot for a quota-blocked
    round or a non-RPC launch adapter. Never creates ``claim.json`` and never
    appends state transitions, so ledger occupancy and retry gates stay
    untouched.
    """
    at = _at(at)
    task_dir = _ensure_task(root, task)
    with _lock(task_dir):
        _ensure_task_document(task_dir, task)
        events = _events(task_dir)
        known = any(event.get('attemptId') == ref['attemptId']
                    and event.get('kind') == 'attempt-opened' for event in events)
        if not known:
            launch = normalize_launch_metadata(
                attempt, authorization=task.get('authorization'),
                recommendation=attempt.get('recommendation'))
            _append_event(task_dir, 'attempt-opened', {
                'attemptId': ref['attemptId'], 'at': at,
                'origin': attempt.get('origin', 'auto_refill'),
                'runtimeId': attempt.get('runtimeId'),
                'authorization': task.get('authorization'),
                'baseline': task.get('baseline'),
                'recommendation': attempt.get('recommendation'),
                'explicitCandidate': attempt.get('explicitCandidate'),
                'archiveDir': None,
                'quotaOpening': None,
                **launch,
            })
        return {'taskKey': ref['taskKey'], 'attemptId': ref['attemptId'],
                'created': not known}


def record_snapshot(root, ref, phase, snapshot, *, at=None, if_absent=False):
    require(phase in ('opening', 'closing'), 'invalid_snapshot_phase')
    task_dir = _existing_task_dir(root, ref['taskKey'])
    normalized = normalize_snapshot(snapshot)
    with _lock(task_dir):
        events = _events(task_dir)
        for event in reversed(events):
            if (event.get('attemptId') == ref['attemptId']
                    and event.get('kind') == 'snapshot'
                    and event.get('phase') == phase):
                if if_absent or event.get('snapshot') == normalized:
                    return {'recorded': False, 'duplicate': True, 'event': event}
                break
        event = _append_event(task_dir, 'snapshot', {
            'attemptId': ref['attemptId'], 'at': _at(at), 'phase': phase,
            'snapshot': normalized,
        })
        return {'recorded': True, 'duplicate': False, 'event': event}


def compare_windows(opening, closing):
    """A window change is a window change, never a task cost."""
    task_cost = {'value': None, 'reason': 'window_delta_not_attributable'}
    if not opening or not closing or opening.get('windowsMissing') or closing.get('windowsMissing'):
        return {'status': 'unknown', 'windows': [], 'taskCost': task_cost}
    rows = []
    for before in opening.get('windows') or []:
        after = next((w for w in closing.get('windows') or []
                      if w.get('windowMinutes') == before.get('windowMinutes')), None)
        if after is None:
            rows.append({'windowMinutes': before.get('windowMinutes'), 'status': 'missing',
                         'change': None})
            continue
        if before.get('resetsAt') is None or after.get('resetsAt') is None:
            status = 'unknown'
        elif after['resetsAt'] != before['resetsAt']:
            status = 'reset'
        elif (after.get('observedAt') is not None
              and after['observedAt'] >= before['resetsAt']):
            status = 'reset'
        else:
            status = 'same'
        change = None
        if status == 'same' and _number(before.get('usedPercent')) \
                and _number(after.get('usedPercent')):
            change = {'deltaPercent': after['usedPercent'] - before['usedPercent'],
                      'interpretation': 'window_change_only',
                      'confounders': ['manual_activity', 'other_devices', 'observation_delay']}
        rows.append({'windowMinutes': before.get('windowMinutes'), 'status': status,
                     'change': change})
    overall = 'reset' if any(row['status'] == 'reset' for row in rows) else (
        'unknown' if any(row['status'] in ('unknown', 'missing') for row in rows) else 'same')
    return {'status': overall, 'windows': rows, 'taskCost': task_cost}


def store_evidence(root, ref, kind, value, summary, *, at=None):
    require(kind in EVIDENCE_KINDS, 'invalid_evidence_kind')
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        events = _events(task_dir)
        entries = [event for event in events
                   if event.get('attemptId') == ref['attemptId']
                   and event.get('kind') == 'evidence'
                   and event.get('evidenceKind') == kind]
        raw = canonical(value) + b'\n'
        sha = digest(raw)
        if entries and entries[-1].get('sha256') == sha:
            return {**entries[-1], 'duplicate': True}
        directory = _private_dir(task_dir / 'evidence' / ref['attemptId'] / kind)
        revision = len(list(directory.glob('*.json'))) + 1
        path = directory / ('%04d.json' % revision)
        _write_new(path, value)
        event = _append_event(task_dir, 'evidence', {
            'attemptId': ref['attemptId'], 'at': _at(at), 'evidenceKind': kind,
            'revision': revision, 'path': path.relative_to(task_dir).as_posix(),
            'sha256': sha, 'summary': summary,
        })
        return {**event, 'duplicate': False}


def store_merge_evidence(root, ref, value, *, at=None):
    """Append merge evidence under the task lock with anti-regression rules.

    Merge state is a fact with a legal progression, not a log: an unmerged
    record may advance to merged (carrying the recorded PR URL forward), the
    same outcome re-recorded is a no-op, and only a conflicting PR URL, a
    merged -> unmerged regression or a changed merge SHA is refused. Reading
    the prior summary and appending happen inside one `_lock` so two writers
    cannot both pass a stale check.
    """
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        events = _events(task_dir)
        require(_attempt_state(events, ref['attemptId']) == 'Accepted',
                'merge_state_not_allowed', _attempt_state(events, ref['attemptId']))
        prior = None
        for event in events:
            if (event.get('attemptId') == ref['attemptId']
                    and event.get('kind') == 'evidence'
                    and event.get('evidenceKind') == 'merge'):
                prior = event.get('summary') or {}
        normalized = dict(value)
        if prior is not None:
            prior_pr, new_pr = prior.get('prUrl'), normalized.get('prUrl')
            require(not (prior_pr and new_pr and prior_pr != new_pr),
                    'merge_pr_conflict')
            effective_pr = new_pr or prior_pr
            if effective_pr:
                normalized['prUrl'] = effective_pr
            if prior.get('merged') is True:
                require(normalized.get('merged') is True
                        and normalized.get('commit') == prior.get('commit'),
                        'merge_regression')
            same = all(normalized.get(key) == prior.get(key)
                       for key in ('merged', 'commit', 'prUrl'))
            if same:
                return {'duplicate': True, 'summary': prior}
        summary = {'merged': normalized['merged'], 'commit': normalized.get('commit')}
        if normalized.get('prUrl'):
            summary['prUrl'] = normalized['prUrl']
        raw = canonical(normalized) + b'\n'
        sha = digest(raw)
        entries = [event for event in events
                   if event.get('attemptId') == ref['attemptId']
                   and event.get('kind') == 'evidence'
                   and event.get('evidenceKind') == 'merge']
        if entries and entries[-1].get('sha256') == sha:
            return {**entries[-1], 'duplicate': True}
        directory = _private_dir(task_dir / 'evidence' / ref['attemptId'] / 'merge')
        revision = len(list(directory.glob('*.json'))) + 1
        path = directory / ('%04d.json' % revision)
        _write_new(path, normalized)
        event = _append_event(task_dir, 'evidence', {
            'attemptId': ref['attemptId'], 'at': _at(at), 'evidenceKind': 'merge',
            'revision': revision, 'path': path.relative_to(task_dir).as_posix(),
            'sha256': sha, 'summary': summary,
        })
        return {**event, 'duplicate': False}


def record_intervention(root, ref, entry, *, at=None):
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        _append_event(task_dir, 'intervention', {
            'attemptId': ref['attemptId'], 'at': _at(at), 'entry': entry,
        })


def record_intervention_none(root, ref, *, at=None):
    task_dir = _existing_task_dir(root, ref['taskKey'])
    with _lock(task_dir):
        _append_event(task_dir, 'intervention-summary', {
            'attemptId': ref['attemptId'], 'at': _at(at), 'count': 0,
            'source': 'recorded',
        })


def record_task_record(root, task_key_value, record, *, at=None):
    """Append one task-level recovery/delivery record (issue #623).

    The record is task-scoped audit data, not an attempt transition: the
    source attempt named inside it keeps its terminal state and occupancy.
    ``record`` is a dict carrying ``recordType`` in ``TASK_RECORD_TYPES``;
    ``at`` is stamped here, never taken from the caller. An identical record
    of the same type is a duplicate — repeated clicks, reconcile rounds and
    retries cannot append the same fact twice, while a genuinely new
    observation (different head, verdict or evidence) is a new record.
    """
    require(isinstance(record, dict), 'task_record_invalid')
    record_type = record.get('recordType')
    require(record_type in TASK_RECORD_TYPES, 'task_record_type_invalid',
            record_type)
    require('at' not in record, 'task_record_at_reserved')
    fields = {key: value for key, value in record.items() if key != 'recordType'}
    raw = canonical(fields)
    require(len(raw) <= TASK_RECORD_LIMIT, 'task_record_too_large')
    task_dir = _existing_task_dir(root, task_key_value)
    with _lock(task_dir):
        events = _events(task_dir)
        for event in events:
            if (event.get('kind') == 'task-record'
                    and event.get('recordType') == record_type
                    and event.get('record') == fields):
                return {'duplicate': True, 'event': event}
        return _append_event(task_dir, 'task-record', {
            'at': _at(at), 'recordType': record_type, 'record': fields})


def release_claim(root, task_key_value, reason, *, at=None):
    task_dir = _existing_task_dir(root, task_key_value)
    with _lock(task_dir):
        hold = task_dir / 'manual-hold.json'
        if hold.exists():
            hold.unlink()
            _fsync_dir(task_dir)
        claim_path = task_dir / 'claim.json'
        if not claim_path.exists():
            return {'released': False, 'reason': 'claim_absent'}
        holder = _read(claim_path)
        return _release_claim_locked(task_dir, holder['attemptId'], at, reason)


def _fold(task_dir, events, attempt_id):
    record = {
        'attemptId': attempt_id, 'state': None, 'origin': None, 'runtimeId': None,
        'authorization': None, 'baseline': None, 'recommendation': None,
        'explicitCandidate': None, 'taskTier': None, 'admissionTaskTier': None,
        'archiveDir': None,
        'launchMode': None, 'workerPool': None, 'mentorPool': None,
        'degradedToSingle': False, 'degradationReason': None,
        'workerAgent': None, 'mentorAgent': None,
        'mentorCandidateId': None, 'mentorProfile': None, 'mentorModelId': None,
        'delivery': None, 'identity': None, 'worktree': None, 'timeline': {},
        'occupancy': None, 'retryAuthorized': None,
        'failure': None, 'transitions': [],
        'quota': {'opening': None, 'closing': None},
        'evidence': {'change': None, 'verification': [], 'review': None, 'merge': None},
        'interventions': [], 'interventionSummary': None,
    }
    for event in events:
        if event.get('attemptId') != attempt_id:
            continue
        kind = event.get('kind')
        if kind == 'attempt-opened':
            record.update(origin=event.get('origin'), runtimeId=event.get('runtimeId'),
                          authorization=event.get('authorization'),
                          baseline=event.get('baseline'),
                          recommendation=event.get('recommendation'),
                          explicitCandidate=event.get('explicitCandidate'),
                          taskTier=event.get('taskTier'),
                          admissionTaskTier=event.get('admissionTaskTier'),
                          archiveDir=event.get('archiveDir'),
                          quota={**record['quota'], 'opening': event.get('quotaOpening')})
            if any(key in event for key in LAUNCH_METADATA_KEYS):
                record.update(normalize_launch_metadata(
                    event, authorization=event.get('authorization'),
                    recommendation=event.get('recommendation'),
                    worktree=record.get('worktree')))
            record['timeline']['createdAt'] = event.get('at')
        elif kind == 'transition':
            record['state'] = event.get('to')
            record['occupancy'] = event.get('occupancy')
            record['transitions'].append({key: event.get(key) for key in
                                          ('from', 'to', 'reason', 'detail', 'at',
                                           'termination')})
            state = event.get('to')
            if state == 'Starting':
                record['timeline']['startedAt'] = event.get('at')
            elif state == 'Validating':
                record['timeline']['developmentCompletedAt'] = event.get('at')
            elif state == 'ReadyForReview':
                record['timeline']['validatedAt'] = event.get('at')
            elif state in {'Accepted', 'Rejected'}:
                record['timeline']['reviewedAt'] = event.get('at')
            if state in TERMINAL_STATES:
                record['timeline']['endedAt'] = event.get('at')
            if state in {'Unconfirmed', 'Blocked', 'Failed', 'Cancelled', 'Rejected'}:
                record['failure'] = {'state': state, 'code': event.get('reason'),
                                     'detail': event.get('detail'), 'at': event.get('at')}
        elif kind == 'delivery':
            record['delivery'] = {'verdict': event.get('verdict'),
                                  'reason': event.get('reason'),
                                  'evidence': event.get('evidence'),
                                  'at': event.get('at')}
            record['timeline']['deliveredAt'] = event.get('at')
        elif kind == 'identity':
            record['identity'] = event.get('identity')
        elif kind == 'worktree':
            if event.get('worktree') is not None:
                record['worktree'] = event.get('worktree')
            if any(key in event for key in LAUNCH_METADATA_KEYS):
                merged = {key: event.get(key) for key in LAUNCH_METADATA_KEYS
                          if key in event}
                record.update(normalize_launch_metadata(
                    merged, authorization=record.get('authorization'),
                    recommendation=record.get('recommendation'),
                    worktree=record.get('worktree')))
        elif kind == 'snapshot' and event.get('phase') in ('opening', 'closing'):
            record['quota'][event['phase']] = event.get('snapshot')
        elif kind == 'evidence':
            entry = {'revision': event.get('revision'), 'path': event.get('path'),
                     'sha256': event.get('sha256'), 'summary': event.get('summary'),
                     'at': event.get('at')}
            evidence_kind = event.get('evidenceKind')
            if evidence_kind == 'verification':
                record['evidence']['verification'].append(entry)
            else:
                record['evidence'][evidence_kind] = entry
        elif kind == 'intervention':
            record['interventions'].append(event.get('entry'))
        elif kind == 'intervention-summary':
            record['interventionSummary'] = {'count': event.get('count'),
                                             'source': event.get('source'),
                                             'at': event.get('at')}
        elif kind == 'retry-authorized':
            record['retryAuthorized'] = {'at': event.get('at'),
                                         'reason': event.get('reason'),
                                         'actor': event.get('actor')}
    record.update(normalize_launch_metadata(
        record, authorization=record.get('authorization'),
        recommendation=record.get('recommendation'),
        worktree=record.get('worktree')))
    return record


def latest_verification_positions(records):
    """Positions of the newest verification record per ``(headSha, cwd, command)``.

    ``finishedAt`` decides recency and record order breaks ties, so appending an
    older record cannot hide a newer result and a rerun of the same command
    supersedes only its own earlier records.
    """
    best = {}
    order = []
    for index, record in enumerate(records):
        run = record if isinstance(record, dict) else {}
        key = (run.get('headSha'), run.get('cwd'), run.get('command'))
        finished = run.get('finishedAt')
        stamp = finished if _number(finished) else float('-inf')
        candidate = (stamp, index)
        current = best.get(key)
        if current is None:
            order.append(key)
            best[key] = (candidate, index)
        elif candidate >= current[0]:
            best[key] = (candidate, index)
    return [best[key][1] for key in order]


def verification_satisfied(docs_only, run, policy=None):
    """A passed run, or a docs-only change's not-applicable/empty-selection run."""
    if not isinstance(run, dict):
        return False
    if run.get('scope') == 'not-applicable':
        # Not-applicable is a claim about the change, not a test result: it
        # only holds when every changed path is documentation.
        return docs_only
    if run.get('passed'):
        return True
    if not docs_only:
        return False
    # The configured empty-selection probe's exit code means "nothing
    # applicable to run" only for a change with no code paths.
    return project_policy.empty_selection_matches(run, policy)


def _completion(record, policy=None):
    change = record['evidence']['change']
    change_sha = (change or {}).get('summary', {}).get('headSha')
    docs_only = bool((change or {}).get('summary', {}).get('docsOnly'))
    verifications = record['evidence']['verification']
    for_change = [entry for entry in verifications
                  if entry.get('summary', {}).get('headSha') == change_sha]
    if change_sha is None:
        verification = 'missing'
    elif for_change:
        positions = latest_verification_positions(
            [entry.get('summary') or {} for entry in for_change])
        effective = [for_change[position] for position in positions]
        verification = ('passed' if all(
            verification_satisfied(docs_only, entry['summary'], policy)
            for entry in effective) else 'failed')
    else:
        verification = 'stale' if verifications else 'missing'
    review = record['evidence']['review']
    review_state = (review or {}).get('summary', {}).get('verdict') or (
        'pending' if record['state'] == 'ReadyForReview' else 'missing')
    merge = record['evidence']['merge']
    return {'development': change is not None, 'verification': verification,
            'review': review_state,
            'merged': (merge or {}).get('summary', {}).get('merged') if merge else None}


def _human(record):
    entries = record['interventions']
    summary = record['interventionSummary']
    if not entries and summary is None:
        return {'count': None, 'durationSeconds': None, 'source': 'unknown', 'complete': False}
    if not entries:
        return {'count': 0, 'durationSeconds': 0.0, 'unknownEntries': 0, 'complete': True,
                'source': (summary or {}).get('source', 'recorded')}
    known = [entry.get('durationSeconds') for entry in entries
             if _number(entry.get('durationSeconds'))]
    unknown = [entry for entry in entries
               if not _number(entry.get('durationSeconds'))]
    source = 'estimated' if any(entry.get('source') == 'estimated' for entry in entries) \
        else 'recorded'
    return {'count': len(entries),
            'durationSeconds': sum(known) if known else None,
            'unknownEntries': len(unknown),
            'complete': not unknown,
            'source': source}


def _attempts(task_dir, events, policy):
    attempts = []
    for event in events:
        if event.get('kind') == 'attempt-opened':
            attempt_id = event.get('attemptId')
            if any(row['attemptId'] == attempt_id for row in attempts):
                continue
            record = _fold(task_dir, events, attempt_id)
            record['completion'] = _completion(record, policy)
            record['humanInterventions'] = _human(record)
            opening = record['quota']['opening']
            closing = record['quota']['closing']
            record['quota']['comparison'] = compare_windows(opening, closing)
            started = record['timeline'].get('startedAt')
            ended = record['timeline'].get('endedAt')
            record['timeline']['durationSeconds'] = (
                (ended - started) / 1000 if isinstance(started, int) and isinstance(ended, int)
                else None)
            attempts.append(record)
    return attempts


# AD3 (issue #698): the delivery queue folds ``delivery-queue`` events into one
# current state per task. Stage names follow automatic-delivery.md §3 plus the
# queue-only ``backlog``/``superseded`` markers; ``merged`` is a ledger fact
# reachable only through ``resolved``, and AD5 (issue #700) makes it a
# *pre-delivery* fact: the request still owes a closeout (evidence archive,
# report, workspace/session) before ``delivered``. ``delivered``/``failed``/
# ``cancelled`` are the holder's self-reported ``complete`` outcomes.
DELIVERY_QUEUE_REPLACEABLE = frozenset({'pending', 'backlog', 'blocked'})
DELIVERY_QUEUE_TERMINAL = frozenset(
    {'delivered', 'failed', 'cancelled', 'superseded'})
# Post-merge, pre-delivery: the merge fact is proven but closeout is unfinished.
DELIVERY_QUEUE_POST_MERGE = frozenset({'merged', 'closing'})
# ``pending_merge`` (issue #703 AD8) is deliberately absent: the request waits
# on the Merge Train, holds no agent slot, is never claimable and can never
# self-report a terminal outcome — only the fenced train write-back moves it.
DELIVERY_QUEUE_ACTIVE = frozenset(
    {'claimed', 'launching', 'running', 'verifying', 'closing'})


def _delivery_queue_post_merge(state):
    """Post-merge, pre-delivery: merge proven, closeout unfinished (issue #867).

    Single predicate shared by the fold (which counts closeout claims) and the
    queue read/write paths: ``stage`` in the post-merge set, or a ``blocked``
    request whose ``resolved.state`` stayed ``merged``.
    """
    if not isinstance(state, dict):
        return False
    if state.get('stage') == 'delivered':
        return False
    if state.get('stage') in DELIVERY_QUEUE_POST_MERGE:
        return True
    resolved = state.get('resolved')
    return isinstance(resolved, dict) and resolved.get('state') == 'merged'


def _empty_delivery_queue():
    return {'request': None, 'requestKey': None, 'stage': None, 'origin': None,
            'acceptedAt': None, 'generation': 0, 'claims': 0,
            'postMergeClaims': 0, 'lease': None,
            'lastError': None, 'nextCheckAt': None, 'resolved': None, 'ops': 0,
            'detail': None, 'lastStage': None, 'stageAt': None}


def _fold_delivery_queue(events):
    """Fold ``delivery-queue`` events into the task's current delivery state.

    Returns None when the task has no delivery-queue events. The fold trusts
    the write path's validation but still checks ``requestKey`` and
    ``generation`` so a stale or hand-appended op cannot resurrect an old
    claim or overwrite a newer request.
    """
    state = None
    for event in events:
        if event.get('kind') != 'delivery-queue':
            continue
        if state is None:
            state = _empty_delivery_queue()
        state['ops'] += 1
        op = event.get('op')
        key = event.get('requestKey')
        stage = state['stage']
        if op == 'request':
            if state['request'] is None or stage in (
                    DELIVERY_QUEUE_REPLACEABLE | DELIVERY_QUEUE_TERMINAL):
                origin = event.get('origin')
                state.update(
                    request=event.get('request'), requestKey=key,
                    stage='backlog' if origin == 'backlog' else 'pending',
                    origin=origin, acceptedAt=event.get('acceptedAt'),
                    generation=0, claims=0, postMergeClaims=0, lease=None,
                    lastError=None,
                    nextCheckAt=None, resolved=None, detail=None,
                    lastStage=None, stageAt=event.get('at'))
        elif op == 'claim':
            if key == state['requestKey'] and state['request'] is not None:
                prior = state['stage']
                # Issue #867: a claim taken while the merge is already proven
                # is a closeout attempt and counts against its own bounded
                # budget, never against the pre-merge delivery retries.
                post_merge = _delivery_queue_post_merge(state)
                state.update(generation=event.get('generation'),
                             claims=state['claims'] + 1,
                             postMergeClaims=state['postMergeClaims']
                             + (1 if post_merge else 0),
                             stage='claimed',
                             lease={'holder': event.get('holder'),
                                    'opKey': event.get('opKey'),
                                    'claimedAt': event.get('at'),
                                    'expiresAt': event.get('leaseExpiresAt')})
                if prior != 'claimed':
                    state['lastStage'] = prior
                    state['stageAt'] = event.get('at')
        elif op == 'advance':
            if (key == state['requestKey']
                    and event.get('generation') == state['generation']):
                prior = state['stage']
                state['stage'] = event.get('stage')
                if prior != state['stage']:
                    state['lastStage'] = prior
                    state['stageAt'] = event.get('at')
                state['nextCheckAt'] = event.get('nextCheckAt')
                # Issue #699: the launcher's persisted intent (phase, terminal
                # handle, send request id) must survive the fold so an
                # expired-lease takeover reconciles instead of relaunching.
                state['detail'] = event.get('detail')
                if event.get('stage') == 'blocked':
                    # A blocked request releases the mutex: the lease must not
                    # keep a same-or-other holder out once backoff elapses.
                    state['lease'] = None
                if event.get('error'):
                    state['lastError'] = {'code': event.get('error'),
                                          'at': event.get('at')}
        elif op == 'complete':
            if (key == state['requestKey']
                    and event.get('generation') == state['generation']):
                outcome = event.get('outcome') or {}
                prior = state['stage']
                state['stage'] = outcome.get('state')
                if prior != state['stage']:
                    state['lastStage'] = prior
                    state['stageAt'] = event.get('at')
                state['lease'] = None
                state['resolved'] = {'state': outcome.get('state'),
                                     'reason': outcome.get('reason'),
                                     'at': event.get('at'),
                                     'generation': event.get('generation')}
        elif op == 'resolved':
            if key == state['requestKey']:
                prior = state['stage']
                state['stage'] = event.get('stage')
                if prior != state['stage']:
                    state['lastStage'] = prior
                    state['stageAt'] = event.get('at')
                state['lease'] = None
                state['resolved'] = {'state': event.get('stage'),
                                     'reason': event.get('reason'),
                                     'headSha': event.get('headSha'),
                                     'commit': event.get('commit'),
                                     'prUrl': event.get('prUrl'),
                                     'at': event.get('at')}
        elif op == 'promote':
            if key == state['requestKey'] and stage == 'backlog':
                state['lastStage'] = 'backlog'
                state['stageAt'] = event.get('at')
                state['stage'] = 'pending'
        elif op == 'retry':
            # AD6 (issue #701): operator retry requeues the SAME request —
            # requestKey, generation and the claims budget are untouched.
            if key == state['requestKey'] and stage == 'blocked':
                state['lastStage'] = 'blocked'
                state['stageAt'] = event.get('at')
                state['stage'] = 'pending'
                state['nextCheckAt'] = None
    return state


def read_attempts(root, task_key_value, policy=None):
    task_dir = _existing_task_dir(root, task_key_value)
    return _attempts(task_dir, _events(task_dir), policy)


def status(root, task_key_value, policy=None):
    task_dir = _existing_task_dir(root, task_key_value)
    task = _read(task_dir / 'task.json')
    claim = _read(task_dir / 'claim.json') if (task_dir / 'claim.json').exists() else None
    hold = (_read(task_dir / 'manual-hold.json')
            if (task_dir / 'manual-hold.json').exists() else None)
    events = _events(task_dir)
    attempts = _attempts(task_dir, events, policy)
    diagnostics = []
    if claim is not None:
        holder = next((row for row in attempts if row['attemptId'] == claim.get('attemptId')),
                      None)
        if holder is None:
            diagnostics.append({'code': 'claim_orphaned', 'attemptId': claim.get('attemptId')})
        elif (holder.get('occupancy') or {}).get('issueClaim') == 'released':
            diagnostics.append({'code': 'claim_stale', 'attemptId': claim.get('attemptId')})
    records = [{'recordType': event.get('recordType'), 'at': event.get('at'),
                **(event.get('record') or {})}
               for event in events
               if event.get('kind') == 'task-record'
               and isinstance(event.get('record'), dict)]
    return {'schemaVersion': SCHEMA_VERSION, 'task': task, 'claim': claim,
            'manualHold': hold, 'attempts': attempts, 'records': records,
            'deliveryQueue': _fold_delivery_queue(events),
            'diagnostics': diagnostics}


# ------------------------------------------------- resident-process status cache

_STATUS_CACHE = {}
_STATUS_CACHE_LIMIT = 4096


def _task_fingerprint(task_dir):
    """Stat signature of every file ``status`` reads, or None.

    Ledger events are immutable append-only files, so (name, mtime_ns, size)
    per ``events/*.json`` plus the three top-level documents captures any
    append, rewrite or in-place corruption that could change the folded
    report — including a same-length edit, which a directory-level mtime
    would miss.
    """
    task_dir = Path(task_dir)
    parts = []
    for name in ('task.json', 'claim.json', 'manual-hold.json'):
        try:
            stat = os.stat(task_dir / name)
            parts.append((name, stat.st_mtime_ns, stat.st_size))
        except OSError:
            parts.append((name, None))
    events = []
    try:
        with os.scandir(task_dir / 'events') as listing:
            for entry in listing:
                if not entry.name.endswith('.json'):
                    continue
                stat = entry.stat()
                events.append((entry.name, stat.st_mtime_ns, stat.st_size))
    except OSError:
        return None
    parts.append(('events', tuple(sorted(events))))
    return tuple(parts)


_POLICY_UNCACHEABLE = object()


def _policy_key(policy):
    if policy is None:
        return None
    try:
        return digest(canonical(policy))
    except (TypeError, ValueError):
        return _POLICY_UNCACHEABLE


def status_cached(root, task_key_value, policy=None):
    """``status`` memoized on the task ledger's file fingerprint.

    Read paths that scan every task (``collect_status``, goals
    ``version_stats``) call this so an unchanged ledger is parsed once per
    resident process instead of once per poll. The fingerprint stats every
    file ``status`` reads, so any ledger write invalidates the entry and a
    miss behaves exactly like ``status``. Cached reports are deep-copied on
    the way out: callers own their result and may not poison the cache.
    """
    task_dir = _task_dir(root, task_key_value)
    if not task_dir.is_dir():
        return status(root, task_key_value, policy=policy)
    fingerprint = _task_fingerprint(task_dir)
    policy_key = _policy_key(policy)
    if policy_key is _POLICY_UNCACHEABLE:
        return status(root, task_key_value, policy=policy)
    cache_key = (str(Path(root)), task_key_value, policy_key)
    entry = _STATUS_CACHE.get(cache_key)
    if entry is not None and entry[0] == fingerprint:
        return copy.deepcopy(entry[1])
    result = status(root, task_key_value, policy=policy)
    if fingerprint is not None:
        if len(_STATUS_CACHE) >= _STATUS_CACHE_LIMIT:
            _STATUS_CACHE.clear()
        _STATUS_CACHE[cache_key] = (fingerprint, copy.deepcopy(result))
    return result


# ------------------------------------------------- per-attempt evidence (v3)

ATTEMPT_EVIDENCE_NAMES = ('intent', 'request', 'response', 'delivery', 'identity')


def _attempt_dir_name(attempt_id):
    if isinstance(attempt_id, str) and re.fullmatch(
            r'[A-Za-z0-9][A-Za-z0-9._-]{0,120}', attempt_id):
        return attempt_id
    return 'sha256-' + digest(str(attempt_id).encode())[:32]


def attempt_evidence_dir(root, ref):
    """The immutable per-attemptId evidence directory inside the task ledger."""
    task_dir = _existing_task_dir(root, ref['taskKey'])
    return Path(task_dir) / 'attempts' / _attempt_dir_name(ref.get('attemptId'))


def record_attempt_evidence(root, ref, name, value):
    """Write one immutable per-attempt evidence file; identical rewrites dedupe."""
    require(name in ATTEMPT_EVIDENCE_NAMES, 'invalid_attempt_evidence', name)
    directory = attempt_evidence_dir(root, ref)
    _private_dir(directory)
    path = directory / (name + '.json')
    try:
        _write_new(path, value)
    except FileExistsError:
        if _read(path) == value:
            return {'recorded': False, 'duplicate': True, 'path': str(path)}
        raise LifecycleError('attempt_evidence_conflict', name)
    return {'recorded': True, 'duplicate': False, 'path': str(path)}


def read_attempt_evidence(root, ref, name):
    """Read one per-attempt evidence file; absent or unreadable returns None."""
    require(name in ATTEMPT_EVIDENCE_NAMES, 'invalid_attempt_evidence', name)
    path = attempt_evidence_dir(root, ref) / (name + '.json')
    if not path.exists():
        return None
    try:
        return _read(path)
    except (OSError, ValueError):
        return None


def legacy_intent_state(state_dir, params):
    """Read-only classification of the pre-v3 per-issue intent files.

    Old writers stored ``<task_key>.json`` (plus ``.response``/``.delivery``/
    ``.identity`` siblings) at the state-dir root, keyed by
    issue. Those files are evidence only now: they are never rewritten or
    deleted, and a new attempt may proceed only when the bound attempt is
    ledger-terminal. The binding is repo+identity+issue (the taskKey) — a
    retry legitimately carries a new ``clientMutationId``, so the bound
    attempt is looked up under the *old* id, never the new one.
    """
    try:
        ref = attempt_ref(params)
    except (KeyError, TypeError):
        return {'state': 'ambiguous', 'reason': 'intent_binding_unreadable'}
    base = Path(state_dir) / (ref['taskKey'] + '.json')
    paths = [base.with_name(ref['taskKey'] + suffix)
             for suffix in ('.json', '.response.json', '.delivery.json',
                            '.identity.json')]
    present = [path for path in paths if path.exists()]
    if not present:
        return {'state': 'absent'}
    record = {'state': 'present', 'files': [path.name for path in present]}
    # Every sibling that exists must parse as JSON; a corrupt or ambiguous
    # receipt is reconcile-only evidence, never a silent pass.
    for path in present:
        try:
            json.loads(path.read_bytes())
        except (OSError, ValueError):
            record.update(state='ambiguous', reason='legacy_evidence_corrupt',
                          file=path.name)
            return record
    try:
        intent = json.loads(base.read_bytes())
    except (OSError, ValueError):
        record.update(state='ambiguous', reason='intent_unreadable')
        return record
    bound = intent.get('params') if isinstance(intent, dict) else None
    attempt_id = bound.get('clientMutationId') if isinstance(bound, dict) else None
    record['attemptId'] = attempt_id
    try:
        same = (isinstance(bound, dict)
                and task_key(bound['repo'],
                             bound['linkedTaskSourceContext']['providerIdentity'],
                             bound['linkedIssue']) == ref['taskKey'])
    except (KeyError, TypeError):
        same = False
    if not same or not isinstance(attempt_id, str) or not attempt_id:
        record.update(state='ambiguous', reason='intent_binding_mismatch')
        return record
    try:
        rows = read_attempts(Path(state_dir), ref['taskKey'])
    except LifecycleError:
        rows = None
    row = next((item for item in (rows or [])
                if item.get('attemptId') == attempt_id), None)
    if rows is None or row is None:
        record.update(state='ambiguous', reason='ledger_attempt_missing')
        return record
    record['ledgerState'] = row.get('state')
    record['allowAutoRetry'] = (row.get('occupancy') or {}).get('allowAutoRetry')
    record['schedulerState'] = None
    record['schedulerAllowAutoRetry'] = None
    # The scheduler store is the authority for scheduler-managed attempts; a
    # standalone rpc.py attempt has no row there and falls back to the ledger
    # occupancy. Read-only: this never migrates or writes the database.
    scheduler = _legacy_scheduler_attempt(state_dir, attempt_id)
    if scheduler is not None:
        record['schedulerState'] = scheduler.get('state')
        record['schedulerAllowAutoRetry'] = scheduler.get('allowAutoRetry')
        if scheduler.get('state') not in TERMINAL_STATES:
            # The authoritative scheduler row is still live: this is
            # reconcile-only evidence, never an explicit exclusion.
            record['retryable'] = False
            record['excluded'] = False
            return record
        allowed = scheduler.get('allowAutoRetry')
        if _scheduler_disposition_pending(scheduler):
            record['dispositionPending'] = True
    else:
        allowed = record['allowAutoRetry']
        if _ledger_attempt_sent(row):
            # No scheduler row records the workspace disposition, so a sent
            # standalone attempt can never prove archived-or-removed here.
            record['dispositionPending'] = True
    terminal = record['ledgerState'] in TERMINAL_STATES
    denied = (record['ledgerState'] == 'ManualTakeover' or allowed is not True)
    pending_disposition = record.get('dispositionPending') is True
    record['retryable'] = bool(terminal and not denied and not pending_disposition)
    # A bound attempt that ended without retry permission is an explicit
    # exclusion, not reconcile-only evidence: the candidate must not launch.
    # A merely unproven disposition stays reconcile-only — fresh observations
    # may still satisfy it.
    record['excluded'] = bool(terminal and denied)
    if record['excluded']:
        record['excludedReason'] = ('manual_takeover'
                                    if record['ledgerState'] == 'ManualTakeover'
                                    else 'retry_not_allowed')
    return record


def _ledger_attempt_sent(row):
    """Whether the folded ledger record proves the attempt ever launched."""
    if row.get('worktree'):
        return True
    for transition in row.get('transitions') or []:
        if transition.get('to') in ('Running', 'Validating', 'ReadyForReview'):
            return True
    return (row.get('delivery') or {}).get('verdict') == DELIVERY_STARTED


def _scheduler_disposition_pending(scheduler_row):
    """True when a sent scheduler attempt lacks exited+archived/removed proof.

    Only recorded evidence counts: ``termination``/``retryEvidence.process``
    for the process and ``retryEvidence.workspace`` for the disposition.
    Handle expiry, a missing workspace row, timeouts and file age prove
    nothing (issue #565).
    """
    worktree = scheduler_row.get('worktree') or {}
    sent = (scheduler_row.get('everStarted') or bool(worktree.get('id'))
            or scheduler_row.get('termination') == 'exited')
    if not sent:
        return False
    evidence = worktree.get('retryEvidence') or {}
    process = evidence.get('process') or {}
    if not (scheduler_row.get('termination') == 'exited'
            or process.get('state') == 'exited'):
        return True
    workspace = evidence.get('workspace') or {}
    return not (workspace.get('disposition') in ('archived', 'removed')
                and str(workspace.get('proof') or '').strip())


def _legacy_scheduler_attempt(state_dir, attempt_id):
    """Read the scheduler row bound to a legacy intent's attempt, if any."""
    database = Path(state_dir) / 'scheduler' / 'state.sqlite3'
    if not database.exists():
        return None
    try:
        connection = sqlite3.connect(database.as_uri() + '?mode=ro', uri=True,
                                     timeout=2.0)
    except sqlite3.Error:
        return None
    try:
        tables = {item[0] for item in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
        if 'attempts' not in tables:
            return None
        row = connection.execute(
            'SELECT task_key, state, allow_auto_retry, ever_started, termination, '
            'worktree FROM attempts WHERE attempt_id = ?', (attempt_id,)).fetchone()
    except sqlite3.Error:
        return None
    finally:
        connection.close()
    if row is None:
        return None
    worktree = None
    if row[5]:
        try:
            worktree = json.loads(row[5])
        except ValueError:
            worktree = None
    return {'taskKey': row[0], 'state': row[1],
            'allowAutoRetry': (None if row[2] is None else bool(row[2])),
            'everStarted': bool(row[3]), 'termination': row[4],
            'worktree': worktree if isinstance(worktree, dict) else None}
