"""Issue #700 (AD5): close out a proven merge and write back delivery facts.

After the queue records a merge fact, the delivery is not finished: the
evidence must still be archived and read back, the workspace and session
decisions recorded, and only then does the request become ``delivered``. This
module is that deterministic tail, compiled out of ``worktree-delivery`` §4-5.

It reuses, and never re-implements, the existing pieces:

  * the proven ``delivery`` task record (written by ``sync_task_delivery`` /
    ``record-merge``) supplies the PR URL and the remote merge SHA;
  * ``delivery_closeout.closeout`` / ``delivery_archive.create`` perform the
    evidence archive and its SHA256 read-back;
  * the delivery queue supplies the mutex claim and the stage write-backs.

Facts are recorded in one append-only ``delivery-closeout`` stream per task,
section by section (``pr``, ``merge``, ``verification``, ``evidence``,
``report``, ``workspace``, ``session``). A section is appended at most once, so
a crash — even right after the merge — resumes by filling only the missing
sections: the merge and PR facts are read from the ledger and are never
rewritten or rolled back.

Ordering and failure rules (``automatic-delivery.md`` §4.4-5):

  * report first, then the *evidence* archive. The evidence archive is required
    for ``delivered``: a missing archive root or a read-back mismatch blocks the
    request (backoff, resumable) and never fabricates success.
  * ``allow.archiveAfter`` is the separate, non-destructive *workspace* archive
    (``worktree.archive``; it flips ``isArchived`` and never deletes). It runs
    once after the report; a failure is a recorded warning and does not revert
    the proven merge or the delivered evidence.
  * the session is recorded ``retained`` — physical deletion is out of scope,
    and Mentor collection is deferred until the closeout completes.

No merge is ever performed here: a request without a proven merge fact returns
``pending_merge`` unchanged, which is exactly the PR-only boundary.
"""

import contextlib
import io
import json
from types import SimpleNamespace

import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_lifecycle as lifecycle
import delivery_closeout as delivery_closeout_tool

BACKOFF_MS = 10 * 60 * 1000

# Sections in write order. ``report`` precedes ``evidence`` because the archive
# includes the report; ``session`` (retained) is recorded before archiving so a
# failed archive still leaves a recoverable session; ``workspace`` is the
# optional ``archiveAfter`` step.
SECTIONS = ('pr', 'merge', 'verification', 'report', 'session', 'evidence',
            'workspace')
REQUIRED_FOR_DELIVERED = ('report', 'evidence', 'session')


class CloseoutError(ValueError):
    """A refused or failed closeout step; ``code`` is the stable name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise CloseoutError(code, detail)


# --------------------------------------------------------------- state folds


def is_post_merge(state):
    """True when this request has a recorded merge but is not yet delivered.

    A request that blocked after the merge keeps ``stage='blocked'`` yet its
    ``resolved.state`` stays ``merged`` — routing and Mentor-recycle decisions
    must read this, not only the stage.
    """
    if not isinstance(state, dict):
        return False
    if state.get('stage') == 'delivered':
        return False
    if state.get('stage') in ('merged', 'closing'):
        return True
    resolved = state.get('resolved')
    return isinstance(resolved, dict) and resolved.get('state') == 'merged'


def _fold(events):
    state = None
    for event in events:
        if event.get('kind') != 'delivery-closeout':
            continue
        if state is None:
            state = {'requestRef': None, 'sections': {},
                     'state': 'pending', 'lastError': None, 'ops': 0}
        state['ops'] += 1
        op = event.get('op')
        key = event.get('requestKey')
        if state['requestRef'] is None:
            state['requestRef'] = key
        elif key is not None and key != state['requestRef']:
            # A newer request owns the closeout; stale sections must not leak.
            state = {'requestRef': key, 'sections': {},
                     'state': 'pending', 'lastError': None, 'ops': 1}
        if op == 'mark':
            section = event.get('section')
            if section in SECTIONS and section not in state['sections']:
                state['sections'][section] = event.get('value')
        elif op == 'result':
            state['state'] = event.get('state')
            state['lastError'] = event.get('error')
    return state


def closeout_state(root, task_key):
    try:
        _task_dir, events = delivery_queue._task_state(root, task_key)
    except (lifecycle.LifecycleError, OSError, ValueError):
        return None
    return _fold(events)


def closeout_delivered(root, task_key):
    state = closeout_state(root, task_key)
    return bool(state and state.get('state') == 'delivered')


def _append(task_dir, op, payload):
    return lifecycle._append_event(task_dir, 'delivery-closeout',
                                   {'op': op, **payload})


# ------------------------------------------------------------------- facts


def _merged_record(events):
    found = delivery_queue._merged_delivery(events)
    return found[1] if found else None


def _merge_evidence(events, attempt_id):
    """Newest recorded merge evidence summary for this attempt (may be unmerged)."""
    found = {}
    for event in events:
        if (event.get('attemptId') == attempt_id
                and event.get('kind') == 'evidence'
                and event.get('evidenceKind') == 'merge'
                and isinstance(event.get('summary'), dict)):
            found = event['summary']
    return found


def _pr_url(record, events, attempt_id, state):
    if isinstance(record, dict) and isinstance(record.get('prUrl'), str) \
            and record['prUrl']:
        return record['prUrl']
    merge = _merge_evidence(events, attempt_id)
    if isinstance(merge.get('prUrl'), str) and merge['prUrl']:
        return merge['prUrl']
    detail = state.get('detail')
    launch = detail.get('launch') if isinstance(detail, dict) else None
    if isinstance(launch, dict) and isinstance(launch.get('existingPullRequest'), dict):
        url = launch['existingPullRequest'].get('url')
        if isinstance(url, str) and url:
            return url
    # Issue #703 (AD8): a merge-train staged delivery records the PR at
    # enqueue time; the journal write-back probe intentionally carries only
    # the merge commit, so the closeout falls back to the staged PR URL.
    train = detail.get('mergeTrain') if isinstance(detail, dict) else None
    if isinstance(train, dict):
        url = train.get('prUrl')
        if isinstance(url, str) and url:
            return url
    # Queue `advance` write-backs replace the folded `detail`, so by closeout
    # time neither `launch` nor `mergeTrain` survives the fold. Recover the
    # newest advance that carried either fact instead of trusting the fold.
    request_key = state.get('requestKey')
    for event in reversed(events):
        if event.get('kind') != 'delivery-queue' \
                or event.get('op') != 'advance':
            continue
        # A superseded request's PR must never leak into the new one's
        # closeout: only advances of the live requestKey carry its facts.
        if request_key is not None \
                and event.get('requestKey') != request_key:
            continue
        carried = event.get('detail')
        if not isinstance(carried, dict):
            continue
        staged = carried.get('mergeTrain')
        if isinstance(staged, dict):
            url = staged.get('prUrl')
            if isinstance(url, str) and url:
                return url
        staged_launch = carried.get('launch')
        if isinstance(staged_launch, dict) \
                and isinstance(staged_launch.get('existingPullRequest'), dict):
            url = staged_launch['existingPullRequest'].get('url')
            if isinstance(url, str) and url:
                return url
    return None


# ---------------------------------------------------------------- archive


class FileEvidenceArchive:
    """Default evidence archive: ``delivery_closeout.closeout`` + read-back.

    A thin adapter shaped like the launcher's ``_Closeout`` — the tool prints a
    JSON envelope and returns an exit code, so stdout is captured and decoded.
    Supplying the deployment's archive root, issue and title makes the archive
    real; without them the caller must inject its own provider, and the default
    refuses ``archive_root_missing`` rather than fabricate an archive.
    """

    def __init__(self, root, issue, title, worktree, repo, report, verification):
        self.args = SimpleNamespace(
            root=str(root), issue=issue, title=title, worktree=worktree,
            repo=str(repo), report=str(report),
            verification=[str(path) for path in verification],
            file=[], dry_run=False)

    def __call__(self, request, record, report):
        buffer = io.StringIO()
        # ``closeout`` raises Blocked/ValueError directly; only ``main`` turns
        # them into envelopes. Translate so real archive failures block cleanly
        # instead of escaping the settlement as an uncaught exception.
        try:
            with contextlib.redirect_stdout(buffer):
                delivery_closeout_tool.closeout(self.args)
        except delivery_closeout_tool.Blocked as error:
            raise CloseoutError(error.code, error.detail)
        except (ValueError, OSError) as error:
            raise CloseoutError('archive_failed', str(error))
        text = buffer.getvalue().strip()
        envelope = json.loads(text) if text else {}
        if envelope.get('ok') is not True:
            errors = envelope.get('errors') or [{}]
            raise CloseoutError(
                errors[0].get('code') or 'archive_failed',
                errors[0].get('detail'))
        data = envelope.get('data') or {}
        archive = data.get('archive') or {}
        return {'state': 'archived', 'name': archive.get('name'),
                'path': archive.get('path'),
                'manifest_sha256': archive.get('manifest_sha256'),
                'comment': archive.get('comment'),
                'readback': data.get('readback')}


def _archive_evidence(archive, request, record, report):
    if archive is None:
        raise CloseoutError('archive_root_missing',
                            'no evidence archive root is configured')
    result = archive(request, record, report)
    require(isinstance(result, dict) and result.get('state') == 'archived',
            'archive_unverified', result)
    return result


# --------------------------------------------------------------- settlement


def settle_claimed(root, task_key, claim, *, policy=None, at=None, archive=None,
                   workspace_archive=None, report=None):
    """Settle one claimed post-merge request; returns a small result dict.

    ``claim`` is the dict the queue claim produced (``generation``/``opKey``).
    ``archive``/``workspace_archive`` are injectable callables; the evidence
    archive is required, the workspace archive is the optional ``archiveAfter``
    step. A request with no proven merge fact returns ``pending_merge`` — this
    function never invents a merge.
    """
    at = lifecycle._at(at)
    state = delivery_queue.delivery_state(root, task_key)
    require(state is not None and state.get('request') is not None,
            'delivery_request_absent')
    request = state['request']
    task_dir, events = delivery_queue._task_state(root, task_key)

    if not is_post_merge(state):
        return {'state': 'pending_merge', 'taskKey': task_key,
                'reason': 'merge_not_proven'}
    record = _merged_record(events)
    if record is None:
        return {'state': 'pending_merge', 'taskKey': task_key,
                'reason': 'merge_not_proven'}
    require(type(claim.get('generation')) is int and claim.get('generation') > 0
            and isinstance(claim.get('opKey'), str) and claim.get('opKey'),
            'closeout_claim_invalid')
    if state.get('stage') == 'claimed':
        try:
            delivery_queue.advance_delivery(
                root, task_key, generation=claim['generation'],
                op_key=claim['opKey'], stage='closing',
                detail={'closeout': {'requestKey': state.get('requestKey')}},
                at=at)
        except delivery_queue.DeliveryQueueError as error:
            return {'state': 'stale', 'taskKey': task_key, 'reason': error.code}
    state = delivery_queue.delivery_state(root, task_key)
    require(state is not None and state.get('stage') in ('closing', 'claimed'),
            'closeout_stage_invalid', (state or {}).get('stage'))

    key = state.get('requestKey')
    attempt_id = request.get('attemptId')
    report_path = str(report) if report else None

    def guarded(mutate):
        """Append under the task lock after proving the claim is still ours.

        ``_writeback_locked`` re-folds the queue and raises on a stale
        generation or a lease owned by another holder, so a taken-over claim
        can never append closeout sections.
        """
        with lifecycle._lock(task_dir):
            events_now = lifecycle._events(task_dir)
            delivery_queue._writeback_locked(
                task_dir, events_now, task_key,
                generation=claim['generation'], op_key=claim['opKey'], at=at)
            folded_now = _fold(events_now) or {'sections': {}}
            sections_now = dict(folded_now.get('sections') or {})
            appended_now = []
            mutate(sections_now, appended_now)
            return sections_now, appended_now

    def mark(sections_now, appended_now, name, value):
        if name in sections_now:
            return
        _append(task_dir, 'mark', {'at': at, 'requestKey': key,
                                   'section': name, 'value': value})
        sections_now[name] = value
        appended_now.append(name)

    # Phase A: fact sections (no external I/O, safe under the lock).
    def phase_a(sections_now, appended_now):
        # merge + pr: copy of the proven facts, never recomputed or reverted.
        mark(sections_now, appended_now, 'merge', {
            'merged': True, 'commit': record.get('commit'),
            'headSha': record.get('headSha'),
            'targetBranch': record.get('targetBranch'),
            'sourceAttemptId': record.get('sourceAttemptId')})
        pr_url = _pr_url(record, events, attempt_id, state)
        mark(sections_now, appended_now, 'pr', {
            'url': pr_url, 'state': 'recorded' if pr_url else 'unknown'})
        mark(sections_now, appended_now, 'verification', {
            'headSha': request.get('reviewedHead'),
            'source': 'delivery_request'})
        # report first; the session decision precedes archiving so a failed
        # archive still leaves a recoverable, retained session.
        mark(sections_now, appended_now, 'report', {
            'state': 'written', 'path': report_path})
        mark(sections_now, appended_now, 'session', {
            'state': 'retained', 'reason': 'closeout',
            'deferredMentorRecycle': True})

    try:
        sections, appended = guarded(phase_a)
    except delivery_queue.DeliveryQueueError as error:
        return {'state': 'stale', 'taskKey': task_key, 'reason': error.code}

    # Evidence archive: required for delivered. External I/O runs outside the
    # lock; a failure blocks (resumable) and never fabricates success.
    evidence_result = None
    if 'evidence' not in sections:
        try:
            evidence_result = _archive_evidence(archive, request, record,
                                                report_path)
        except CloseoutError as error:
            try:
                guarded(lambda now, _a: _append(task_dir, 'result', {
                    'at': at, 'requestKey': key, 'state': 'blocked',
                    'error': error.code}))
                delivery_queue.advance_delivery(
                    root, task_key, generation=claim['generation'],
                    op_key=claim['opKey'], stage='blocked', error=error.code,
                    next_check_at=at + BACKOFF_MS,
                    detail={'closeout': {'blocked': error.code}}, at=at)
            except delivery_queue.DeliveryQueueError as stale:
                return {'state': 'stale', 'taskKey': task_key,
                        'reason': stale.code}
            return {'state': 'blocked', 'taskKey': task_key,
                    'reason': error.code}

    # Workspace archiveAfter: intersect the *live* allow with the actions the
    # request was actually enqueued with, so a post-enqueue widening cannot
    # archive without re-confirmation. Runs once, after the report; a failure
    # is a recorded warning and never reverts the proven merge/delivery.
    actions = request.get('actions') if isinstance(request.get('actions'), list) \
        else []
    allow = (policy or {}).get('allow') if isinstance(policy, dict) else None
    archive_after = bool(isinstance(allow, dict) and allow.get('archiveAfter')
                         and 'archiveAfter' in actions)
    workspace = None
    if 'workspace' not in sections and archive_after:
        try:
            require(workspace_archive is not None, 'workspace_archive_unavailable')
            workspace = workspace_archive(request, record)
            require(isinstance(workspace, dict), 'workspace_archive_invalid')
            workspace = {'state': workspace.get('state', 'archived'), **workspace}
        except (CloseoutError, OSError, ValueError) as error:
            workspace = {'state': 'failed',
                         'warning': getattr(error, 'code', None)
                         or type(error).__name__}
    elif 'workspace' not in sections:
        workspace = {'state': 'retained', 'reason': 'archiveAfter_disabled'}

    # Phase C: record the archive/workspace result under the lock.
    def phase_c(sections_now, appended_now):
        if evidence_result is not None and 'evidence' not in sections_now:
            mark(sections_now, appended_now, 'evidence', evidence_result)
        if workspace is not None and 'workspace' not in sections_now:
            mark(sections_now, appended_now, 'workspace', workspace)

    try:
        sections, appended = guarded(phase_c)
    except delivery_queue.DeliveryQueueError as error:
        return {'state': 'stale', 'taskKey': task_key, 'reason': error.code}

    missing = [name for name in REQUIRED_FOR_DELIVERED
               if name not in sections]
    if missing:
        try:
            guarded(lambda now, _a: _append(task_dir, 'result', {
                'at': at, 'requestKey': key, 'state': 'blocked',
                'error': 'closeout_incomplete'}))
            delivery_queue.advance_delivery(
                root, task_key, generation=claim['generation'],
                op_key=claim['opKey'], stage='blocked',
                error='closeout_incomplete', next_check_at=at + BACKOFF_MS,
                detail={'closeout': {'missing': missing}}, at=at)
        except delivery_queue.DeliveryQueueError as stale:
            return {'state': 'stale', 'taskKey': task_key,
                    'reason': stale.code}
        return {'state': 'blocked', 'taskKey': task_key,
                'reason': 'closeout_incomplete', 'missing': missing}

    # Result before complete: a crash in between leaves a resumable request
    # whose sections are all present, and the next holder simply completes.
    try:
        guarded(lambda now, _a: _append(task_dir, 'result', {
            'at': at, 'requestKey': key, 'state': 'delivered', 'error': None}))
    except delivery_queue.DeliveryQueueError as error:
        return {'state': 'stale', 'taskKey': task_key, 'reason': error.code}
    try:
        delivery_queue.complete_delivery(
            root, task_key, generation=claim['generation'],
            op_key=claim['opKey'],
            outcome={'state': 'delivered', 'reason': 'closeout_delivered',
                     'result': {'evidence': sections.get('evidence'),
                                'workspace': sections.get('workspace'),
                                'session': sections.get('session')}}, at=at)
    except delivery_queue.DeliveryQueueError as error:
        if error.code == 'delivery_resolved':
            return {'state': 'delivered', 'taskKey': task_key,
                    'appended': appended}
        return {'state': 'stale', 'taskKey': task_key, 'reason': error.code}
    return {'state': 'delivered', 'taskKey': task_key, 'appended': appended,
            'sections': sorted(sections)}
