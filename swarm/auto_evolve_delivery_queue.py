"""Persistent Auto Evolve delivery queue and mutex claim (issue #698, AD3).

One ``delivery-queue`` ledger event stream per task, folded by
``lifecycle._fold_delivery_queue`` and mutated only inside the per-task
``.lock``: acceptance facts become durable requests, claims carry a lease,
a generation and an operation key, and every write-back re-validates both so
a crashed holder's stale generation can never commit a result.

The enablement watermark lives at the state root (``delivery-queue/
state.json`` under its own flock), not per task: acceptances at or before the
latest disabled->enabled edge are ``backlog`` and only an explicit
``promote_delivery`` makes them claimable, so pre-enable history never floods
the queue. Read paths (``delivery_state``, ``lifecycle.status``) never write;
with no enabled ``deliveryPolicy`` every sync is a no-op.
"""

import contextlib
import fcntl
import json
import os
import tempfile
from pathlib import Path

import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_lifecycle as lifecycle

POLICY_FILE_NAME = 'delivery-policy.json'
STATE_DIR_NAME = 'delivery-queue'
DEFAULT_LEASE_MS = 15 * 60 * 1000

# Stage edges for holder write-backs; terminal stages are reached only through
# ``complete`` (self-reported outcome) or ``resolved`` (ledger fact).
QUEUE_EDGES = {
    # 'claimed' -> 'running' (issue #699): the manual entry collapses
    # create+send into the renderer launch, so a claimed request whose holder
    # proves the session went out advances straight to running.
    # 'claimed' -> 'closing' (issue #700 AD5): a post-merge claim runs the
    # closeout, not a launch.
    'claimed': ('launching', 'running', 'closing', 'blocked'),
    # 'launching' -> 'launching' (issue #699): the launcher persists its
    # intent, then the created handle, as two write-backs before the send.
    'launching': ('launching', 'running', 'blocked'),
    'running': ('verifying', 'blocked'),
    'verifying': ('pending_merge', 'blocked'),
    'pending_merge': ('closing', 'blocked'),
    # 'merged' (issue #700 AD5): the proven merge fact, still owed a closeout.
    'merged': ('closing', 'blocked'),
    'closing': ('blocked',),
    'blocked': (),
}
COMPLETE_STATES = frozenset({'delivered', 'failed', 'cancelled'})

# Isolation codes a Merge Train sets on a blocked request. "Rerun verification"
# re-enters `pending_merge` for these without a new claim or a delivery relaunch
# (verification-only, #717 AD9); it is not `retry_delivery`.
VERIFICATION_RETRY_CODES = frozenset({
    'merge_conflict', 'merge_train_failed', 'pr_closed_unmerged'})


class DeliveryQueueError(ValueError):
    """A refused queue operation; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise DeliveryQueueError(code, detail)


# ------------------------------------------------------------- policy/root


def _document(path):
    config_path = Path(path)
    if not config_path.is_file():
        return None
    try:
        document = json.loads(config_path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise delivery_policy.DeliveryPolicyError(
            'delivery_policy_unreadable', type(error).__name__) from error
    return document if isinstance(document, dict) else None


def resolve_policy(state_dir, launch_file=None, host_config=None):
    """Project delivery policy: state file -> launch file -> scoped host config.

    ``<stateDir>/delivery-policy.json`` is the AD2 document; a launch file or
    host config only counts when it carries a ``deliveryPolicy`` member, and a
    host config must declare this state dir as its ``stateDir``.
    """
    root = Path(state_dir)
    state_file = root / POLICY_FILE_NAME
    if state_file.is_file():
        return delivery_policy.load_file(state_file)
    for path in (launch_file,):
        document = _document(path) if path else None
        if document is not None and 'deliveryPolicy' in document:
            return delivery_policy.from_document(document)
    document = _document(host_config) if host_config else None
    if document is not None and 'deliveryPolicy' in document:
        owner = document.get('stateDir')
        if isinstance(owner, str) and owner.strip():
            try:
                same = Path(owner).resolve() == root.resolve()
            except OSError:
                same = False
            if same:
                return delivery_policy.from_document(document)
    return delivery_policy.default_policy()


def _policy(policy, root):
    if policy is None:
        return resolve_policy(root)
    return delivery_policy.normalize_policy(policy)


def _queue_root(root):
    return Path(root) / STATE_DIR_NAME


def _fsync_dir(path):
    fd = os.open(str(path), os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write_replace(path, value):
    """Atomically replace one JSON document; fsync file then parent dir."""
    path = Path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix='.delivery-queue-', suffix='.tmp',
                                    dir=str(path.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(json.dumps(value, ensure_ascii=False,
                                    sort_keys=True) + '\n')
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
        _fsync_dir(path.parent)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


@contextlib.contextmanager
def _root_lock(root):
    directory = _queue_root(root)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(directory / '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,
                 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _read_watermark(root):
    path = _queue_root(root) / 'state.json'
    if not path.is_file():
        return {'enabled': False, 'revision': 0, 'enabledAt': None}
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {'enabled': False, 'revision': 0, 'enabledAt': None}
    if not isinstance(value, dict):
        return {'enabled': False, 'revision': 0, 'enabledAt': None}
    enabled_at = value.get('enabledAt')
    return {'enabled': value.get('enabled') is True,
            'revision': value.get('revision')
            if type(value.get('revision')) is int else 0,
            'enabledAt': enabled_at if type(enabled_at) is int else None}


def ensure_watermark(root, policy, at):
    """Record the latest disabled->enabled edge; returns the watermark.

    ``enabledAt`` moves only on an enable edge (first observation counts), so
    acceptances during a disabled gap fall on the backlog side after re-enable.
    The disabled edge is stamped only when a live watermark already exists —
    a project that never enabled must not grow the queue directory as a side
    effect of a read.
    """
    if not policy['enabled']:
        existing = _read_watermark(root)
        if not existing['enabled']:
            return {'enabled': False, 'revision': policy['revision'],
                    'enabledAt': existing['enabledAt']}
        with _root_lock(root):
            state = _read_watermark(root)
            if state['enabled']:
                _write_replace(_queue_root(root) / 'state.json', {
                    'enabled': False, 'revision': policy['revision'],
                    'enabledAt': state['enabledAt']})
            return {'enabled': False, 'revision': policy['revision'],
                    'enabledAt': state['enabledAt']}
    with _root_lock(root):
        state = _read_watermark(root)
        enabled_at = state['enabledAt']
        if not state['enabled'] or enabled_at is None:
            enabled_at = at
        if (state['enabled'] != True or state['revision'] != policy['revision']
                or state['enabledAt'] != enabled_at):
            _write_replace(_queue_root(root) / 'state.json', {
                'enabled': True, 'revision': policy['revision'],
                'enabledAt': enabled_at})
        return {'enabled': True, 'revision': policy['revision'],
                'enabledAt': enabled_at}


# ------------------------------------------------------------- fold inputs


def _task_state(root, task_key):
    task_dir = lifecycle._existing_task_dir(root, task_key)
    return task_dir, lifecycle._events(task_dir)


def _latest_attempt(events):
    attempt_id = lifecycle._latest_attempt_id(events)
    if attempt_id is None:
        return None, None
    return attempt_id, lifecycle._attempt_state(events, attempt_id)


def _worktree_path(events, attempt_id):
    path = None
    for event in events:
        if (event.get('attemptId') == attempt_id
                and event.get('kind') == 'worktree'
                and isinstance(event.get('worktree'), dict)):
            path = event['worktree'].get('path')
    return path if isinstance(path, str) and path else None


def _task_review_accepted(events, attempt_id):
    """Newest accepted task-review record scoped to ``attempt_id``."""
    found = None
    for event in events:
        if event.get('kind') != 'task-record':
            continue
        record = event.get('record') or {}
        if (event.get('recordType') != 'task-review'
                or record.get('verdict') != 'accepted'):
            continue
        if record.get('sourceAttemptId') not in (None, attempt_id):
            continue
        found = (event, record)
    return found


def _acceptance_fact(events):
    """The newest acceptance fact for the latest attempt, or None.

    An ``Accepted`` attempt transition is the primary fact; a ``Failed``
    attempt's accepted task review is the recovery-path fact. Older attempts
    never produce facts — their deliveries are superseded, not queued.
    """
    attempt_id, state = _latest_attempt(events)
    if attempt_id is None:
        return None
    if state == 'Accepted':
        for event in reversed(events):
            if (event.get('kind') == 'transition'
                    and event.get('attemptId') == attempt_id
                    and event.get('to') == 'Accepted'):
                evidence = event.get('evidence') or {}
                head = evidence.get('reviewedHeadSha') or evidence.get('changeSha')
                if isinstance(head, str) and lifecycle.SHA.fullmatch(head):
                    return {'attemptId': attempt_id, 'reviewedHead': head,
                            'at': event.get('at'), 'kind': 'attempt',
                            'targetBranch': None}
        return None
    found = _task_review_accepted(events, attempt_id)
    if found is None:
        return None
    event, record = found
    head = record.get('headSha')
    if not (isinstance(head, str) and lifecycle.SHA.fullmatch(head)):
        return None
    return {'attemptId': record.get('sourceAttemptId') or attempt_id,
            'reviewedHead': head, 'at': event.get('at'), 'kind': 'task-review',
            'targetBranch': record.get('targetBranch')}


def _merged_delivery(events):
    """The newest merged ``delivery`` task record, or None."""
    found = None
    for event in events:
        if event.get('kind') != 'task-record':
            continue
        record = event.get('record') or {}
        if event.get('recordType') == 'delivery' and record.get('merged') is True:
            found = (event, record)
    return found


def _merged_covers(events, fact):
    found = _merged_delivery(events)
    if found is None:
        return False
    _event, record = found
    return (record.get('sourceAttemptId') == fact.get('attemptId')
            or record.get('headSha') == fact.get('reviewedHead'))


def _request_key(task, task_key, fact, policy):
    target = policy.get('target') or {}
    payload = [task.get('repo'), task_key, fact.get('attemptId'),
               fact.get('reviewedHead'), target.get('remote'),
               target.get('branch')]
    return 'dr-' + lifecycle.digest(lifecycle.canonical(payload))[:32]


def _build_request(task_dir, events, task, task_key, fact, policy, key):
    target = policy.get('target') or {}
    repo = task.get('repo')
    repo_id = repo[3:] if isinstance(repo, str) and repo.startswith('id:') else repo
    worktree = _worktree_path(events, fact.get('attemptId'))
    selector = ('id:%s::%s' % (repo_id, worktree)
                if isinstance(repo_id, str) and repo_id and worktree else None)
    return {
        'requestKey': key,
        'attemptId': fact.get('attemptId'),
        'reviewedHead': fact.get('reviewedHead'),
        'repo': repo_id if isinstance(repo_id, str) else repo,
        'worktree': selector,
        'target': {'remote': target.get('remote'), 'branch': target.get('branch')},
        'actions': [name for name in delivery_policy.ALLOW_KEYS
                    if (policy.get('allow') or {}).get(name)],
        'agent': policy.get('agent'),
        'model': policy.get('model'),
        'integration': policy.get('integration'),
        'policyRevision': policy.get('revision'),
        'acceptedAt': fact.get('at'),
        'targetBranch': fact.get('targetBranch'),
    }


def _append_queue(task_dir, op, payload):
    return lifecycle._append_event(
        task_dir, 'delivery-queue', {'op': op, 'at': payload.pop('at', None),
                                     **payload})


# ------------------------------------------------------------------ sync


def _post_merge(state):
    """The request has a proven merge but is not yet delivered (issue #700).

    A closeout that blocked after the merge keeps ``stage='blocked'`` while
    ``resolved.state`` stays ``merged``, so routing and reuse checks read both.
    The fold counts ``postMergeClaims`` with the same predicate (issue #867).
    """
    return lifecycle._delivery_queue_post_merge(state)


def _resolve_merged_locked(task_dir, events, state, at):
    """Append ``resolved`` when a merged delivery fact covers the request."""
    if state is None or state.get('request') is None:
        return events, state, False
    if state.get('stage') in lifecycle.DELIVERY_QUEUE_TERMINAL:
        return events, state, False
    # Already resolved (``merged`` -> closeout pending/blocked): do not
    # re-append, which would overwrite ``closing``/``blocked`` back to merged.
    if _post_merge(state):
        return events, state, False
    request = state['request']
    fact = {'attemptId': request.get('attemptId'),
            'reviewedHead': request.get('reviewedHead')}
    found = _merged_delivery(events)
    if found is None:
        return events, state, False
    _event, record = found
    if not (record.get('sourceAttemptId') == request.get('attemptId')
            or record.get('headSha') == request.get('reviewedHead')):
        return events, state, False
    _append_queue(task_dir, 'resolved', {
        'at': at, 'requestKey': state['requestKey'], 'stage': 'merged',
        'reason': 'delivery_merged', 'headSha': record.get('headSha'),
        'commit': record.get('commit'), 'prUrl': record.get('prUrl')})
    events = lifecycle._events(task_dir)
    return events, lifecycle._fold_delivery_queue(events), True


def sync_task(root, task_key, *, policy=None, at=None):
    """Materialize/repair one task's delivery queue entry. Idempotent.

    Disabled policy is a pure read. Enabled policy first refreshes the root
    watermark, then inside the task lock: supersedes requests whose attempt
    was replaced, resolves requests a merged fact already covers, and enqueues
    the latest acceptance fact exactly once per stable request key.
    """
    at = lifecycle._at(at)
    normalized = _policy(policy, root)
    task_dir, events = _task_state(root, task_key)
    if not normalized['enabled']:
        # Disabled is a read for the task, but the root watermark still needs
        # the disabled edge stamped when a live one exists — and only then.
        ensure_watermark(root, normalized, at)
        return {'taskKey': task_key, 'enabled': False,
                'deliveryQueue': lifecycle._fold_delivery_queue(events)}
    watermark = ensure_watermark(root, normalized, at)
    result = {'taskKey': task_key, 'enabled': True, 'queued': False,
              'duplicate': False, 'resolved': False}
    with lifecycle._lock(task_dir):
        events = lifecycle._events(task_dir)
        state = lifecycle._fold_delivery_queue(events)
        request = (state or {}).get('request')
        if (request is not None
                and state.get('stage') not in lifecycle.DELIVERY_QUEUE_TERMINAL):
            latest_id, _latest_state = _latest_attempt(events)
            if request.get('attemptId') != latest_id:
                _append_queue(task_dir, 'resolved', {
                    'at': at, 'requestKey': state['requestKey'],
                    'stage': 'superseded', 'reason': 'attempt_superseded'})
                events = lifecycle._events(task_dir)
                state = lifecycle._fold_delivery_queue(events)
                result['resolved'] = True
        events, state, merged = _resolve_merged_locked(
            task_dir, events, state, at)
        result['resolved'] = result['resolved'] or merged

        open_request = (state or {}).get('request')
        stage = (state or {}).get('stage')
        if open_request is None or stage in lifecycle.DELIVERY_QUEUE_TERMINAL:
            fact = _acceptance_fact(events)
            if fact is not None and not _merged_covers(events, fact):
                if not isinstance(normalized.get('target'), dict):
                    result['reason'] = 'delivery_target_missing'
                else:
                    task = lifecycle._read(task_dir / 'task.json')
                    repo = task.get('repo')
                    repo_id = (repo[3:] if isinstance(repo, str)
                               and repo.startswith('id:') else repo)
                    if repo_id != (normalized.get('target') or {}).get('repo'):
                        result['reason'] = 'delivery_repo_mismatch'
                    else:
                        key = _request_key(task, task_key, fact, normalized)
                        if state is not None \
                                and state.get('requestKey') == key:
                            result['duplicate'] = True
                        else:
                            accepted_at = fact.get('at')
                            origin = ('backlog' if accepted_at is None
                                      or accepted_at <= watermark['enabledAt']
                                      else 'accepted')
                            _append_queue(task_dir, 'request', {
                                'at': at, 'requestKey': key,
                                'request': _build_request(
                                    task_dir, events, task, task_key, fact,
                                    normalized, key),
                                'origin': origin, 'acceptedAt': accepted_at,
                                'supersedes': (state or {}).get('requestKey')})
                            result['queued'] = True
                            result['origin'] = origin
        result['deliveryQueue'] = lifecycle._fold_delivery_queue(
            lifecycle._events(task_dir))
        return result


def _needs_sync(path, events, state, policy):
    """Advisory read only. sync_task rechecks mutations under the task lock."""
    request = (state or {}).get('request')
    if (request is not None
            and state.get('stage') not in lifecycle.DELIVERY_QUEUE_TERMINAL):
        return (request.get('attemptId') != lifecycle._latest_attempt_id(events)
                or (not _post_merge(state) and _merged_covers(events, request)))

    # A terminal request can be followed by a new acceptance or target.
    fact = _acceptance_fact(events)
    if fact is None or _merged_covers(events, fact):
        return False
    if request is None:
        return True
    task = lifecycle._read(path / 'task.json')
    return state.get('requestKey') != _request_key(task, path.name, fact, policy)


def sync_pending(root, *, policy=None, at=None, actor='system:tick',
                 limit=None, lease_ms=DEFAULT_LEASE_MS, holder=None,
                 claim=True, allow_launch=True, skip_launch_tasks=None):
    """Sync every task, then claim at most ``limit`` pending requests.

    Claims stop at ``policy.maxConcurrent`` live leases counted across the
    scanned tasks; ``backlog`` requests are never claimed here — only an
    explicit ``promote_delivery`` makes them pending. When ``allow_launch`` is
    False (or a task key is in ``skip_launch_tasks``), only post-merge
    closeout claims are eligible; new launches and pre-merge retries are
    skipped.
    """
    at = lifecycle._at(at)
    normalized = _policy(policy, root)
    out = {'enabled': bool(normalized['enabled']), 'scanned': 0, 'queued': [],
           'claimed': [], 'resolved': [], 'pending': {}}
    # Stamps the disabled edge too when a live watermark exists; a no-op
    # read otherwise.
    ensure_watermark(root, normalized, at)
    tasks_root = Path(root) / 'ledger' / 'tasks'
    if not tasks_root.is_dir():
        return out
    states = {}
    for path in sorted(tasks_root.iterdir()):
        if not (path.is_dir() and lifecycle.TASK_KEY.fullmatch(path.name)):
            continue
        key = path.name
        out['scanned'] += 1
        try:
            events = lifecycle._events(path)
            if not normalized['enabled']:
                continue
            state = lifecycle._fold_delivery_queue(events)
            if not _needs_sync(path, events, state, normalized):
                if (state and state.get('stage')
                        not in lifecycle.DELIVERY_QUEUE_TERMINAL):
                    states[key] = state
                continue
            result = sync_task(root, key, policy=normalized, at=at)
        except (lifecycle.LifecycleError, DeliveryQueueError, OSError,
                ValueError) as error:
            out['pending'][key] = getattr(error, 'code', None) \
                or type(error).__name__
            continue
        states[key] = result.get('deliveryQueue')
        if result.get('queued'):
            out['queued'].append(key)
        if result.get('resolved'):
            out['resolved'].append(key)
    if not (claim and normalized['enabled']
            and isinstance(normalized.get('target'), dict)):
        return out
    active = sum(
        1 for state in states.values()
        if isinstance(state, dict)
        and state.get('stage') in lifecycle.DELIVERY_QUEUE_ACTIVE
        and type((state.get('lease') or {}).get('expiresAt')) is int
        and state['lease']['expiresAt'] > at)
    skip_launch = frozenset(skip_launch_tasks or ())

    def claimable(key, state):
        stage = state.get('stage')
        if not _post_merge(state) and (not allow_launch or key in skip_launch):
            return False
        if stage == 'pending':
            return True
        if stage == 'merged':
            # A proven merge still owes the closeout (issue #700 AD5).
            return not _lease_live(state, at)
        if stage == 'blocked':
            nxt = state.get('nextCheckAt')
            return not _lease_live(state, at) \
                and (nxt is None or nxt <= at)
        if stage in lifecycle.DELIVERY_QUEUE_ACTIVE:
            # Expired lease: crash recovery and backoff retries re-enter
            # through the same mutex, never around it.
            return not _lease_live(state, at)
        return False

    candidates = sorted(
        (key for key, state in states.items()
         if isinstance(state, dict) and claimable(key, state)),
        key=lambda key: ((states[key].get('acceptedAt') or 0), key))
    for key in candidates:
        if limit is not None and len(out['claimed']) >= limit:
            break
        if active >= normalized['maxConcurrent']:
            break
        try:
            claimed = claim_delivery(
                root, key, holder=holder or actor, lease_ms=lease_ms, at=at,
                max_retries=normalized['maxRetries'])
        except (lifecycle.LifecycleError, DeliveryQueueError) as error:
            out['pending'][key] = error.code
            continue
        out['claimed'].append({
            'taskKey': key, 'generation': claimed.get('generation'),
            'opKey': claimed.get('opKey'),
            'already': bool(claimed.get('already')),
            'takeover': bool(claimed.get('takeover')),
            'fromStage': claimed.get('fromStage'),
            'postMerge': bool(claimed.get('postMerge'))})
        if claimed.get('claimed'):
            active += 1
    return out


# ------------------------------------------------------------------ claim


def _lease_live(state, at):
    lease = state.get('lease') or {}
    return type(lease.get('expiresAt')) is int and lease['expiresAt'] > at


def claim_delivery(root, task_key, *, holder, lease_ms=DEFAULT_LEASE_MS,
                   at=None, max_retries=None, allow_expired_takeover=True,
                   refuse_unresolved=False):
    """Take the task's delivery mutex: one live claim per request.

    Claimable stages are ``pending``, a ``blocked`` request whose backoff
    elapsed, and an ACTIVE request whose lease expired (takeover reconcile —
    the new generation invalidates the old holder's write-backs). A live lease
    held by the same holder is an idempotent re-entry, never a second claim.
    ``refuse_unresolved`` (the manual entry, issue #699) additionally refuses
    any takeover of a request carrying an unresolved ``detail.launch`` —
    expired running, blocked-uncertain, manual or tick — because only the
    reconcile path may resolve that intent, never a fresh claim.
    """
    at = lifecycle._at(at)
    require(isinstance(holder, str) and holder.strip(), 'delivery_holder_required')
    holder = holder.strip()
    require(type(lease_ms) is int and lease_ms > 0, 'delivery_lease_invalid')
    task_dir, events = _task_state(root, task_key)
    with lifecycle._lock(task_dir):
        events = lifecycle._events(task_dir)
        state = lifecycle._fold_delivery_queue(events)
        require(state is not None and state.get('request') is not None,
                'delivery_request_absent')
        stage = state['stage']
        lease = state.get('lease') or {}
        if _lease_live(state, at):
            if lease.get('holder') == holder:
                return {'claimed': False, 'already': True,
                        'generation': state['generation'],
                        'opKey': lease.get('opKey'), 'stage': stage,
                        'request': state['request']}
            raise DeliveryQueueError('delivery_lease_held', lease.get('holder'))
        if refuse_unresolved:
            detail = state.get('detail')
            launch = detail.get('launch') \
                if isinstance(detail, dict) else None
            # ``pending`` counts too (issue #701): an operator retry can
            # requeue a blocked request that still carries its launch intent,
            # and the manual entry must not claim around that reconcile.
            if isinstance(launch, dict) and stage not in (
                    lifecycle.DELIVERY_QUEUE_TERMINAL | {'backlog'}):
                raise DeliveryQueueError('delivery_launch_unresolved', stage)
        require(stage not in lifecycle.DELIVERY_QUEUE_TERMINAL,
                'delivery_resolved', stage)
        claimable = stage == 'pending'
        if not claimable and stage == 'merged':
            # A proven merge still owes its closeout (issue #700 AD5); it has
            # no lease, so it is claimable for the closeout holder.
            claimable = True
        if not claimable and stage == 'blocked':
            claimable = state.get('nextCheckAt') is None \
                or state['nextCheckAt'] <= at
        if not claimable and allow_expired_takeover \
                and stage in lifecycle.DELIVERY_QUEUE_ACTIVE:
            claimable = True
        require(claimable, 'delivery_not_claimable', stage)
        latest_id, _latest_state = _latest_attempt(events)
        require(state['request'].get('attemptId') == latest_id,
                'delivery_attempt_stale', latest_id)
        # A merged fact that arrived after the last sync resolves first; the
        # claim then refuses instead of racing the recorded delivery.
        events, state, _merged = _resolve_merged_locked(task_dir, events, state, at)
        if _merged:
            raise DeliveryQueueError('delivery_already_merged')
        stage = state['stage']
        # Capture the pre-claim stage and whether this is a post-merge claim:
        # the caller routes a closeout claim (not a launch) from these, and a
        # blocked-after-merge request keeps ``resolved.state == 'merged'``.
        from_stage = stage
        post_merge = _post_merge(state)
        require(stage in ('pending', 'blocked', 'merged')
                or stage in lifecycle.DELIVERY_QUEUE_ACTIVE,
                'delivery_not_claimable', stage)
        retries = delivery_policy.default_policy()['maxRetries'] \
            if max_retries is None else max_retries
        # Issue #867: post-merge closeout claims spend their own bounded
        # budget — a request that exhausted pre-merge retries before the merge
        # fact landed must still be able to finish its closeout.
        used = state.get('postMergeClaims', 0) if post_merge \
            else state['claims']
        require(used < retries + 1, 'delivery_retries_exhausted', used)
        generation = state['generation'] + 1
        op_key = 'dq-' + lifecycle.digest(lifecycle.canonical([
            task_key, state['requestKey'], generation, holder]))[:32]
        takeover = stage in lifecycle.DELIVERY_QUEUE_ACTIVE
        _append_queue(task_dir, 'claim', {
            'at': at, 'requestKey': state['requestKey'], 'holder': holder,
            'generation': generation, 'opKey': op_key,
            'leaseExpiresAt': at + lease_ms,
            'retry': state['claims'] + 1, 'takeover': takeover})
        return {'claimed': True, 'already': False, 'generation': generation,
                'opKey': op_key, 'stage': 'claimed', 'takeover': takeover,
                'fromStage': from_stage, 'postMerge': post_merge,
                'request': state['request']}


def claim_for_launch(root, task_key, *, holder, at=None, policy=None,
                     lease_ms=DEFAULT_LEASE_MS, expect=None):
    """Manual-entry claim (issue #699 AD4): materialize the pending request
    when the delivery policy is enabled, then take the same mutex the tick's
    launcher uses — but never over an unresolved launch intent and never
    against a request that does not match the accepted attempt the caller
    believes it is delivering.

    ``expect`` optionally pins ``{'attemptId', 'reviewedHead'}`` from the
    accepted delivery the operator confirmed; a mismatch refuses before any
    claim is taken. Disabled policy or no acceptance fact leaves
    ``delivery_request_absent`` — the caller proceeds unqueued — while an
    enabled policy that still has no request fails closed as
    ``delivery_request_missing``.
    """
    at = lifecycle._at(at)
    normalized = _policy(policy, root)
    if normalized['enabled']:
        sync_task(root, task_key, policy=policy, at=at)
    state = delivery_state(root, task_key)
    request = (state or {}).get('request')
    if normalized['enabled'] and request is None:
        raise DeliveryQueueError('delivery_request_missing')
    # A post-merge request owes a closeout, never a relaunch (issue #700 AD5).
    if _post_merge(state):
        raise DeliveryQueueError('delivery_already_merged',
                                 (state or {}).get('stage'))
    if expect is not None and request is not None:
        for key in ('attemptId', 'reviewedHead'):
            wanted = expect.get(key)
            if wanted is not None and request.get(key) != wanted:
                raise DeliveryQueueError('delivery_request_mismatch', key)
    claim = claim_delivery(root, task_key, holder=holder, lease_ms=lease_ms,
                           at=at, refuse_unresolved=True)
    if claim.get('already'):
        # A same-holder re-entry is idempotent for the sweep's own retries,
        # never a second manual launch right.
        raise DeliveryQueueError('delivery_already_claimed')
    return claim


def _check_expect(state, expect):
    """Fence a queue op to the requestKey the caller displayed (issue #701).

    The Center item id does not hash delivery-queue ops, so a stale click
    could otherwise promote or retry a request that was replaced since the
    snapshot was taken.
    """
    if expect is None:
        return
    request_key = expect.get('requestKey')
    if request_key is not None and request_key != state.get('requestKey'):
        raise DeliveryQueueError('delivery_request_mismatch', 'requestKey')
    # The requestKey survives a requeue/retry, so a write that must not act on
    # a newer generation also fences the generation it displayed (#717 AD9).
    generation = expect.get('generation')
    if generation is not None and generation != state.get('generation'):
        raise DeliveryQueueError('delivery_generation_stale', generation)


def promote_delivery(root, task_key, *, at=None, expect=None):
    """Explicit per-item resend: ``backlog`` -> ``pending`` (never automatic)."""
    at = lifecycle._at(at)
    task_dir, events = _task_state(root, task_key)
    with lifecycle._lock(task_dir):
        events = lifecycle._events(task_dir)
        state = lifecycle._fold_delivery_queue(events)
        require(state is not None and state.get('request') is not None,
                'delivery_request_absent')
        _check_expect(state, expect)
        require(state['stage'] == 'backlog', 'delivery_not_backlog',
                state['stage'])
        _append_queue(task_dir, 'promote', {
            'at': at, 'requestKey': state['requestKey']})
        return {'promoted': True, 'stage': 'pending',
                'requestKey': state['requestKey']}


def retry_delivery(root, task_key, *, at=None, max_retries=None, expect=None):
    """Operator retry of a blocked request: ``blocked`` -> ``pending``.

    The SAME requestKey is requeued — no new request is minted and the
    claims budget is unchanged, so ``maxRetries`` still bounds total attempts.
    A request whose ``detail.launch`` intent is unresolved stays retryable:
    the next claim reconciles it (``launch_claimed``), while the manual entry
    refuses through ``refuse_unresolved`` — the tick path owns the intent.
    """
    at = lifecycle._at(at)
    task_dir, events = _task_state(root, task_key)
    with lifecycle._lock(task_dir):
        events = lifecycle._events(task_dir)
        state = lifecycle._fold_delivery_queue(events)
        require(state is not None and state.get('request') is not None,
                'delivery_request_absent')
        _check_expect(state, expect)
        require(state['stage'] == 'blocked', 'delivery_not_blocked',
                state['stage'])
        retries = delivery_policy.default_policy()['maxRetries'] \
            if max_retries is None else max_retries
        # Issue #867: a blocked-after-merge retry requeues a closeout claim,
        # so it is bounded by the post-merge budget, not pre-merge claims.
        used = state.get('postMergeClaims', 0) if _post_merge(state) \
            else state['claims']
        require(used < retries + 1, 'delivery_retries_exhausted', used)
        _append_queue(task_dir, 'retry', {
            'at': at, 'requestKey': state['requestKey']})
        return {'retried': True, 'stage': 'pending',
                'requestKey': state['requestKey']}


def requeue_verification(root, task_key, *, expect=None, at=None):
    """Verification-only re-entry: ``blocked`` -> ``pending_merge`` (#717 AD9).

    Deliberately NOT ``retry_delivery``: no new claim is minted and no delivery
    agent is relaunched. Only requests blocked by a train isolation code are
    eligible; the SAME requestKey/generation is kept and the existing
    ``detail.mergeTrain`` (postId/PR identity) is preserved so the train can
    re-attempt. The fold still validates the generation.
    """
    at = lifecycle._at(at)
    task_dir, events = _task_state(root, task_key)
    with lifecycle._lock(task_dir):
        events = lifecycle._events(task_dir)
        state = lifecycle._fold_delivery_queue(events)
        require(state is not None and state.get('request') is not None,
                'delivery_request_absent')
        _check_expect(state, expect)
        require(state['stage'] == 'blocked', 'delivery_not_blocked',
                state['stage'])
        code = (state.get('lastError') or {}).get('code')
        require(code in VERIFICATION_RETRY_CODES,
                'delivery_not_verification_retryable', code)
        detail = state.get('detail') if isinstance(state.get('detail'), dict) else {}
        # Issue a NEW postId: the train skips already-journaled IDs and the
        # settlement matches by postId, so reusing the failed id would never
        # re-verify. A fresh id makes this a real new verification attempt
        # without a claim/launch.
        train = detail.get('mergeTrain')
        if isinstance(train, dict):
            old = train.get('postId')
            base = old if isinstance(old, str) and old else \
                'auto-evolve:%s:%s' % (task_key, state['requestKey'])
            detail = {**detail,
                      'mergeTrain': {**train, 'postId': '%s:rerun:%s' % (base, at)}}
        _append_queue(task_dir, 'advance', {
            'at': at, 'requestKey': state['requestKey'],
            'generation': state['generation'],
            'opKey': (state.get('lease') or {}).get('opKey'),
            'stage': 'pending_merge', 'detail': detail, 'error': None,
            'nextCheckAt': None})
        return {'requeued': True, 'stage': 'pending_merge',
                'requestKey': state['requestKey'],
                'postId': (detail.get('mergeTrain') or {}).get('postId')
                if isinstance(detail.get('mergeTrain'), dict) else None}


def cancel_delivery(root, task_key, *, expect=None, at=None,
                    code='merge_train_removed'):
    """Remove a queued-for-merge request: ``pending_merge`` -> ``blocked``.

    ``pending_merge`` is not claimable and holds no delivery holder, so this
    uses the requestKey/stage fence rather than a holder lease (a rerun may have
    already cleared the lease). The worktree and session are untouched; the
    train candidate is retired separately by the caller.
    """
    at = lifecycle._at(at)
    task_dir, events = _task_state(root, task_key)
    with lifecycle._lock(task_dir):
        events = lifecycle._events(task_dir)
        state = lifecycle._fold_delivery_queue(events)
        require(state is not None and state.get('request') is not None,
                'delivery_request_absent')
        _check_expect(state, expect)
        require(state['stage'] == 'pending_merge', 'delivery_not_pending_merge',
                state['stage'])
        _append_queue(task_dir, 'advance', {
            'at': at, 'requestKey': state['requestKey'],
            'generation': state['generation'], 'opKey': None,
            'stage': 'blocked', 'detail': state.get('detail'),
            'error': code, 'nextCheckAt': None})
        return {'cancelled': True, 'stage': 'blocked',
                'requestKey': state['requestKey']}


def _writeback_locked(task_dir, events, task_key, *, generation, op_key, at):
    state = lifecycle._fold_delivery_queue(events)
    require(state is not None and state.get('request') is not None,
            'delivery_request_absent')
    require(state['stage'] not in lifecycle.DELIVERY_QUEUE_TERMINAL,
            'delivery_resolved', state['stage'])
    require(generation == state['generation'], 'delivery_generation_stale',
            {'current': state['generation'], 'presented': generation})
    lease = state.get('lease') or {}
    require(op_key == lease.get('opKey'), 'delivery_opkey_mismatch')
    return state


def advance_delivery(root, task_key, *, generation, op_key, stage,
                     detail=None, error=None, next_check_at=None, at=None):
    """Holder stage write-back; refused for stale generations or bad edges."""
    at = lifecycle._at(at)
    task_dir, events = _task_state(root, task_key)
    with lifecycle._lock(task_dir):
        events = lifecycle._events(task_dir)
        state = _writeback_locked(task_dir, events, task_key,
                                  generation=generation, op_key=op_key, at=at)
        require(stage in QUEUE_EDGES.get(state['stage'], ()),
                'delivery_transition_not_allowed',
                '%s->%s' % (state['stage'], stage))
        _append_queue(task_dir, 'advance', {
            'at': at, 'requestKey': state['requestKey'],
            'generation': generation, 'opKey': op_key, 'stage': stage,
            'detail': detail, 'error': error, 'nextCheckAt': next_check_at})
        return {'advanced': True, 'stage': stage,
                'requestKey': state['requestKey']}


def complete_delivery(root, task_key, *, generation, op_key, outcome, at=None):
    """Holder terminal write-back; ``outcome.state`` is self-reported and only
    ever reaches ``delivered``/``failed``/``cancelled`` — merge facts arrive
    through ``resolved``, never through this path."""
    at = lifecycle._at(at)
    require(isinstance(outcome, dict), 'delivery_outcome_invalid')
    state_name = outcome.get('state')
    require(state_name in COMPLETE_STATES, 'delivery_outcome_invalid', state_name)
    task_dir, events = _task_state(root, task_key)
    with lifecycle._lock(task_dir):
        events = lifecycle._events(task_dir)
        state = _writeback_locked(task_dir, events, task_key,
                                  generation=generation, op_key=op_key, at=at)
        require(state['stage'] in lifecycle.DELIVERY_QUEUE_ACTIVE
                or state['stage'] == 'blocked', 'delivery_transition_not_allowed',
                state['stage'])
        _append_queue(task_dir, 'complete', {
            'at': at, 'requestKey': state['requestKey'],
            'generation': generation, 'opKey': op_key,
            'outcome': {'state': state_name,
                        'reason': outcome.get('reason'),
                        'result': outcome.get('result')}})
        return {'completed': True, 'stage': state_name,
                'requestKey': state['requestKey']}


# ------------------------------------------------------------------ reads


def delivery_state(root, task_key):
    """Read-only fold of the task's delivery queue; None when absent/error."""
    try:
        _task_dir, events = _task_state(root, task_key)
    except (lifecycle.LifecycleError, OSError, ValueError):
        return None
    return lifecycle._fold_delivery_queue(events)


# ------------------------------------------------- wire projection (AD6, #701)
#
# ``delivery_view`` is the sanitized read model the Auto Evolve Center renders:
# stage buckets the UI groups by, the request's agent/model/actions/target,
# PR and last-error facts, the lease liveness, the operations the server will
# actually accept right now, and whether the block needs a human. The raw
# ``request.worktree`` selector (an absolute host path) never leaves the
# process — the renderer already resolves worktrees by ``delivery.worktreeId``.

DELIVERY_STAGE_BUCKETS = {
    'pending': 'queued',
    'backlog': 'queued',
    'claimed': 'executing',
    'launching': 'executing',
    'running': 'executing',
    'verifying': 'executing',
    'pending_merge': 'pending_merge',
    'closing': 'closing',
    'merged': 'delivered',
    'delivered': 'delivered',
    'blocked': 'blocked',
    'failed': 'blocked',
    'cancelled': 'blocked',
    'superseded': 'blocked',
}

# Blocked reasons a retry cannot fix by itself: policy/credential drift,
# agent or model the host no longer offers, and archive/verification facts
# the operator must locate. Everything else (head drift, preflight, send or
# session uncertainty, PR unverifiable) stays an auto-retry backoff.
HUMAN_DELIVERY_CODES = frozenset({
    'delivery_disabled',
    'delivery_policy_invalid',
    'delivery_policy_unreadable',
    'delivery_policy_unknown_version',
    'delivery_target_missing',
    'delivery_target_mismatch',
    'delivery_repo_mismatch',
    'delivery_worktree_mismatch',
    'delivery_worktree_invalid',
    'delivery_worktree_selector_invalid',
    'delivery_agent_mismatch',
    'delivery_model_mismatch',
    'delivery_model_agent_mismatch',
    'delivery_not_authorized',
    'delivery_request_invalid',
    'delivery_unknown_version',
    'delivery_agent_unconfigured',
    'delivery_archive_dir_missing',
    'delivery_verification_unverifiable',
})


def _view_launch(detail):
    launch = detail.get('launch') if isinstance(detail, dict) else None
    if not isinstance(launch, dict):
        return None
    pr = launch.get('existingPullRequest')
    view = {'phase': launch.get('phase'),
            'manual': launch.get('manual') is True}
    if isinstance(pr, dict):
        view['existingPullRequest'] = {
            'number': pr.get('number'), 'url': pr.get('url')}
    return view


def delivery_view(state, *, at=None, max_retries=None):
    """Sanitized projection of one task's delivery queue state, or None.

    ``operations`` names only what the server accepts right now: ``promote``
    for backlog, ``retry`` for a blocked request with claim budget left.
    ``humanNeeded``/``attention`` mark blocked reasons only a human can fix;
    transient backoff never alerts.
    """
    if not isinstance(state, dict) or state.get('request') is None:
        return None
    at = lifecycle._at(at)
    stage = state.get('stage')
    request = state.get('request') or {}
    lease = state.get('lease') or {}
    lease_live = type(lease.get('expiresAt')) is int \
        and lease['expiresAt'] > at
    target = request.get('target') or {}
    resolved = state.get('resolved') or {}
    last_error = state.get('lastError') or {}
    attention = last_error.get('code') \
        if stage == 'blocked' and last_error.get('code') in HUMAN_DELIVERY_CODES \
        else None
    retries = delivery_policy.default_policy()['maxRetries'] \
        if max_retries is None else max_retries
    # Issue #867: the retry operation requeues whatever the next claim would
    # spend — the post-merge closeout budget for a proven merge, else claims.
    used = state.get('postMergeClaims', 0) if _post_merge(state) \
        else state.get('claims', 0)
    operations = []
    if stage == 'backlog':
        operations.append('promote')
    if stage == 'blocked' and used < retries + 1:
        operations.append('retry')
    return {
        'requestKey': state.get('requestKey'),
        'stage': stage,
        'bucket': DELIVERY_STAGE_BUCKETS.get(stage, 'blocked'),
        'origin': state.get('origin'),
        'acceptedAt': state.get('acceptedAt'),
        'attemptId': request.get('attemptId'),
        'reviewedHead': request.get('reviewedHead'),
        'repo': request.get('repo'),
        'agent': request.get('agent'),
        'model': request.get('model'),
        'actions': list(request.get('actions') or []),
        'target': {'remote': target.get('remote'),
                   'branch': target.get('branch')},
        'claims': state.get('claims', 0),
        'postMergeClaims': state.get('postMergeClaims', 0),
        'lease': ({'holder': lease.get('holder'),
                   'claimedAt': lease.get('claimedAt'),
                   'expiresAt': lease.get('expiresAt'),
                   'live': lease_live}
                  if lease else None),
        'nextCheckAt': state.get('nextCheckAt'),
        'lastError': ({'code': last_error.get('code'),
                       'at': last_error.get('at')}
                      if last_error.get('code') else None),
        'lastStage': state.get('lastStage'),
        'stageAt': state.get('stageAt'),
        'launch': _view_launch(state.get('detail')),
        'resolved': ({'state': resolved.get('state'),
                      'reason': resolved.get('reason'),
                      'headSha': resolved.get('headSha'),
                      'commit': resolved.get('commit'),
                      'prUrl': resolved.get('prUrl'),
                      'at': resolved.get('at')}
                     if resolved else None),
        'operations': operations,
        'humanNeeded': attention is not None,
        'attention': attention,
    }
