"""Task-level recovery and delivery records for auto-evolve (issue #623).

A terminal attempt keeps its verdict and its evidence; recovery and delivery
facts live in task-level ``task-record`` events appended by
:mod:`auto_evolve_lifecycle`. This module owns the record shapes, the three
operations behind the Center's 「重新验收」/review/「同步交付状态」 entries, and
``derive_task_flow`` — the single judgment shared by the manual refresh and
the background reconcile sweep, so both surfaces can never disagree.

Nothing here transitions an attempt, releases occupancy or executes a command
found in an archive: ``completion.assess`` is read-only, and merge facts are
only recorded after the bound repo or consistent merged-PR evidence proves
them. Missing, conflicting or unreachable evidence keeps the prior state and
reports a reason instead of guessing.
"""

import hashlib
import json
import subprocess
from pathlib import Path
from urllib.parse import urlparse

import auto_evolve_completion as completion
import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle

GIT_TIMEOUT = 30
# HEAD resolution reads at most this many nested symbolic refs before it
# gives up and falls back to git.
REF_CHAIN_LIMIT = 8
SHA = lifecycle.SHA
DIGEST = lifecycle.digest
TASK_RECORD_LIMIT = lifecycle.TASK_RECORD_LIMIT

# Derived task-flow states surfaced through ``derive_task_flow``. ``merged``
# is the only delivered state; everything else keeps the task visible with an
# honest reason rather than a fabricated success.
FLOW_STATES = frozenset({
    'failed', 'pending_reverify', 'pending_review', 'pending_merge', 'merged'})

# Attempt states that may carry a delivery candidate. Failed covers the
# recovered/manual-merge path; Accepted covers the in-system review that is
# still waiting for its merge fact.
DELIVERY_SOURCE_STATES = frozenset({'Failed', 'Accepted'})
REVERIFY_SOURCE_STATES = frozenset({'Failed'})


class TaskflowError(ValueError):
    """A refused task-flow operation; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise TaskflowError(code, detail)


def _git(path, *args):
    """Read-only git probe; any failure is ``None`` (unverifiable, not fatal)."""
    try:
        proc = subprocess.run(
            ['git', '-c', 'core.fsmonitor=', '-C', str(path), *args],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=GIT_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout.decode('utf-8', 'replace').strip()


def _gitdir_for(path):
    """The worktree's git dir (`.git` dir, or the `gitdir:` pointer file)."""
    dotgit = Path(path) / '.git'
    try:
        if dotgit.is_dir():
            return dotgit
        if dotgit.is_file():
            text = dotgit.read_text(errors='replace').strip()
            if text.startswith('gitdir:'):
                target = text.split(':', 1)[1].strip()
                gitdir = Path(target)
                if not gitdir.is_absolute():
                    gitdir = Path(path) / gitdir
                return gitdir
    except OSError:
        return None
    return None


def _commondir_for(gitdir):
    """The shared git dir a linked worktree's `commondir` file points at."""
    try:
        raw = (Path(gitdir) / 'commondir').read_text(errors='replace').strip()
    except OSError:
        return Path(gitdir)
    if not raw:
        return Path(gitdir)
    target = Path(raw)
    return target if target.is_absolute() else Path(gitdir) / target


def _read_ref(path):
    """('sha', hex) or ('ref', name) from one loose-ref file, else None."""
    try:
        text = Path(path).read_text(errors='replace').strip()
    except OSError:
        return None
    if text.startswith('ref:'):
        name = text[4:].strip()
        return ('ref', name) if name else None
    return ('sha', text) if SHA.fullmatch(text) else None


def _packed_ref(base, refname):
    try:
        lines = (Path(base) / 'packed-refs').read_text(
            errors='replace').splitlines()
    except OSError:
        return None
    for line in lines:
        if not line or line.startswith('#') or line.startswith('^'):
            continue
        sha, _, ref = line.partition(' ')
        sha, ref = sha.strip(), ref.strip()
        if ref == refname and SHA.fullmatch(sha):
            return sha
    return None


def _resolve_ref(gitdir, commondir, refname, depth=0):
    """refname -> commit sha via loose refs (worktree gitdir first, then the
    common dir) and packed-refs; symbolic refs are followed a bounded number
    of times. None when nothing resolves."""
    if depth >= REF_CHAIN_LIMIT or not refname:
        return None
    for base in dict.fromkeys((gitdir, commondir)):
        found = _read_ref(Path(base) / refname)
        if found is None:
            continue
        kind, value = found
        if kind == 'sha':
            return value
        return _resolve_ref(gitdir, commondir, value, depth + 1)
    for base in dict.fromkeys((commondir, gitdir)):
        packed = _packed_ref(base, refname)
        if packed is not None:
            return packed
    return None


def _worktree_head(path):
    """HEAD of a worktree root resolved without spawning git, or None."""
    gitdir = _gitdir_for(path)
    if gitdir is None or not gitdir.is_dir():
        return None
    commondir = _commondir_for(gitdir)
    head = _read_ref(gitdir / 'HEAD')
    if head is None:
        return None
    kind, value = head
    if kind == 'sha':
        return value
    return _resolve_ref(gitdir, commondir, value)


def worktree_head(path):
    """Current HEAD of a bound worktree, or None when it cannot be read.

    The common case (a `.git` dir or `gitdir:` pointer with a resolvable HEAD)
    is answered by reading a handful of small files; anything unusual — a
    subdirectory path, a missing gitdir, an exotic ref layout — falls back to
    `git rev-parse HEAD`, which still covers what the pure-Python reader does
    not model.
    """
    if not isinstance(path, str) or not path:
        return None
    if not Path(path).is_dir():
        return None
    head = _worktree_head(path)
    if head is None:
        head = _git(path, 'rev-parse', 'HEAD')
    return head if isinstance(head, str) and SHA.fullmatch(head) else None


def _target_branch_hint(path):
    """Best observed target-branch name for merge checks, or None.

    Prefers the remote's default branch (``origin/HEAD``); falls back to a
    local ``main``/``master`` that actually resolves. The value is a hint
    recorded for audit — merge proof still requires the ancestry or PR
    evidence checks, so a wrong guess can only produce a pending state.
    """
    if not isinstance(path, str) or not path:
        return None
    ref = _git(path, 'symbolic-ref', '--short',
               'refs/remotes/origin/HEAD')
    if isinstance(ref, str) and '/' in ref:
        return ref.split('/', 1)[1] or None
    for candidate in ('main', 'master'):
        resolved = _git(path, 'rev-parse', '--verify',
                        '%s^{commit}' % candidate)
        if isinstance(resolved, str) and SHA.fullmatch(resolved):
            return candidate
    return None


def _report(root, task_key, policy=None):
    try:
        return lifecycle.status_cached(root, task_key, policy=policy)
    except lifecycle.LifecycleError as error:
        raise TaskflowError(error.code, error.detail) from error


def _latest_attempt(report):
    attempts = report.get('attempts') or []
    return attempts[-1] if attempts else None


def _records(report):
    records = report.get('records')
    return list(records) if isinstance(records, list) else []


def _scoped_records(records, attempt_id):
    """Records bound to the latest attempt's generation (issue #623).

    A newer attempt must never inherit an older generation's recovery state;
    records without ``sourceAttemptId`` predate the field and stay visible.
    """
    return [record for record in records
            if record.get('sourceAttemptId') in (None, attempt_id)]


def _latest_record(records, record_type):
    found = None
    for record in records:
        if record.get('recordType') == record_type:
            found = record
    return found


def _claim_conflict(report, attempt):
    """A live claim held by a different attempt bars task-level recovery."""
    claim = report.get('claim')
    if isinstance(claim, dict) and claim.get('attemptId') != attempt.get('attemptId'):
        return 'claim_held'
    if report.get('manualHold'):
        return 'manual_hold'
    return None


def _source_attempt(report, states):
    """The newest attempt when it is a usable recovery/delivery source."""
    attempt = _latest_attempt(report)
    require(attempt is not None, 'attempt_not_found')
    require(attempt.get('state') in states, 'source_state_not_allowed',
            attempt.get('state'))
    conflict = _claim_conflict(report, attempt)
    require(conflict is None, conflict)
    return attempt


def _review_source(report):
    """The generation a task-level review may act on.

    A terminal ``Failed`` attempt as before, or a reconcile-blocked attempt
    whose ``ready`` reverify record is exactly what opened its review
    (issue #857) — never a Blocked attempt without that record.
    """
    latest = _latest_attempt(report)
    if isinstance(latest, dict) and latest.get('state') == 'Blocked':
        records = _scoped_records(_records(report), latest.get('attemptId'))
        reverify = _latest_record(records, 'reverify')
        if isinstance(reverify, dict) and reverify.get('verdict') == 'ready':
            return _source_attempt(report, frozenset({'Blocked'}))
    return _source_attempt(report, REVERIFY_SOURCE_STATES)


def _change_summary(attempt):
    change = ((attempt or {}).get('evidence') or {}).get('change') or {}
    return change.get('summary') or {}


def _verification_state(records, head_sha):
    """Newest reverify verdict for a head: passed, failed or unknown.

    A merged task that skipped re-verification reports ``unknown``, never a
    fabricated pass.
    """
    if not isinstance(head_sha, str) or not head_sha:
        return 'unknown'
    latest = None
    for record in records:
        if (record.get('recordType') == 'reverify'
                and record.get('headSha') == head_sha):
            latest = record
    if latest is None:
        return 'unknown'
    return 'passed' if latest.get('verdict') == 'ready' else 'failed'


def _review_state(records, head_sha):
    """Newest task review verdict for a head: accepted, rejected or unknown.

    No review record is ``unknown`` — a manual merge never back-fills an
    Accepted verdict.
    """
    if not isinstance(head_sha, str) or not head_sha:
        return 'unknown'
    latest = None
    for record in records:
        if (record.get('recordType') == 'task-review'
                and record.get('headSha') == head_sha):
            latest = record
    if latest is None:
        return 'unknown'
    verdict = latest.get('verdict')
    return verdict if verdict in ('accepted', 'rejected') else 'unknown'


def _flow(state, *, reason=None, head_sha=None, review='unknown',
          verification='unknown', record_count=0, source_attempt=None, **extra):
    return {'state': state, 'reason': reason, 'headSha': head_sha,
            'review': review, 'verification': verification,
            'recordCount': record_count, 'sourceAttemptId': source_attempt,
            **extra}


def _derive_task_flow(report, *, live_head=None):
    """The one task-level delivery judgment, shared by every surface.

    ``report`` is a ``lifecycle.status`` document; ``live_head`` is an
    optional freshly-read worktree HEAD used only to flag drift. Returns
    ``None`` for tasks with no recovery/delivery records whose latest
    attempt is not a recoverable ``Failed`` — old tasks keep their display.
    """
    if not isinstance(report, dict):
        return None
    attempts = report.get('attempts') or []
    if not attempts:
        return None
    latest = attempts[-1]
    state = latest.get('state')
    records = _scoped_records(_records(report), latest.get('attemptId'))
    count = len(records)
    # A live (non-terminal) latest attempt owns the display; only a generation
    # that already carries task records has derived progress to show. That is
    # how a re-verified reconcile-blocked attempt reaches the review stream
    # without the attempt itself ever leaving ``Blocked`` (issue #857).
    if state not in lifecycle.TERMINAL_STATES and count == 0:
        return None

    delivery = _latest_record(records, 'delivery')
    if isinstance(delivery, dict) and delivery.get('merged') is True:
        head = delivery.get('headSha')
        return _flow(
            'merged', head_sha=head, review=_review_state(records, head),
            verification=_verification_state(records, head),
            record_count=count, source_attempt=delivery.get('sourceAttemptId'),
            commit=delivery.get('commit'), prUrl=delivery.get('prUrl'),
            targetBranch=delivery.get('targetBranch'), repo=delivery.get('repo'),
            basis=delivery.get('basis'), mergedAt=delivery.get('at'))

    # The current candidate head is the newest reverify's head; reviews only
    # apply to that head, so a newer reverify is never shadowed by an older
    # task-review for a different head.
    reverify = _latest_record(records, 'reverify')
    review = _latest_record(records, 'task-review')
    if isinstance(reverify, dict):
        current_head = reverify.get('headSha')
    elif isinstance(review, dict):
        current_head = review.get('headSha')
    else:
        current_head = _change_summary(latest).get('headSha')
    if isinstance(review, dict) and review.get('headSha') != current_head:
        review = None

    if (isinstance(live_head, str) and live_head
            and isinstance(current_head, str) and current_head
            and live_head != current_head):
        return _flow('pending_reverify', reason='head_changed',
                     head_sha=current_head, liveHead=live_head,
                     record_count=count,
                     source_attempt=(review or reverify or {}).get('sourceAttemptId')
                     or latest.get('attemptId'),
                     targetBranch=(reverify or {}).get('targetBranch')
                     or (review or {}).get('targetBranch'),
                     reverifyEligible=True)

    if isinstance(review, dict):
        head = review.get('headSha')
        if review.get('verdict') == 'accepted':
            return _flow('pending_merge', head_sha=head,
                         review='accepted',
                         verification=_verification_state(records, head),
                         record_count=count,
                         source_attempt=review.get('sourceAttemptId')
                         or latest.get('attemptId'),
                         targetBranch=review.get('targetBranch'))
        return _flow('failed', reason='task_review_rejected', head_sha=head,
                     review='rejected',
                     verification=_verification_state(records, head),
                     record_count=count,
                     source_attempt=review.get('sourceAttemptId')
                     or latest.get('attemptId'))

    if isinstance(reverify, dict):
        head = reverify.get('headSha')
        if reverify.get('verdict') == 'ready':
            return _flow('pending_review', head_sha=head, review='unknown',
                         verification='passed', record_count=count,
                         source_attempt=reverify.get('sourceAttemptId')
                         or latest.get('attemptId'),
                         targetBranch=reverify.get('targetBranch'))
        return _flow('failed',
                     reason=reverify.get('reason') or 'reverify_failed',
                     head_sha=head, review='unknown',
                     verification='failed' if reverify.get('verdict') == 'failed'
                     else 'unknown',
                     record_count=count,
                     source_attempt=reverify.get('sourceAttemptId')
                     or latest.get('attemptId'),
                     targetBranch=reverify.get('targetBranch'),
                     reverifyEligible=True)

    if state == 'Failed':
        return _flow('failed',
                     reason=(latest.get('failure') or {}).get('code'),
                     head_sha=current_head, review='unknown',
                     verification='unknown', record_count=count,
                     source_attempt=latest.get('attemptId'),
                     reverifyEligible=True)
    return None


# ----------------------------------------------------------------- reverify


def _assess_context(report, attempt):
    worktree = (attempt.get('worktree') or {}).get('path')
    archive = attempt.get('archiveDir')
    base = (attempt.get('baseline') or {}).get('sha')
    require(isinstance(worktree, str) and worktree
            and Path(worktree).is_absolute() and Path(worktree).is_dir(),
            'worktree_unavailable', worktree)
    require(isinstance(archive, str) and archive
            and Path(archive).is_absolute() and Path(archive).is_dir(),
            'archive_unavailable', archive)
    require(isinstance(base, str) and SHA.fullmatch(base),
            'baseline_unavailable', base)
    return worktree, archive, base


def _gate_verdict(assessment, policy):
    """``ready`` only when the assessment is ready AND the evidence gate passes.

    ``completion.assess`` validates the archive schema and log hashes but does
    not check that a verification covers the current head or actually passed;
    ``evidence.ready_for_review`` owns that judgment, so reverify and review
    share it instead of re-deriving it.
    """
    verdict = assessment.get('verdict')
    if verdict != 'ready':
        return verdict, assessment.get('reason')
    change = assessment.get('change')
    runs = [(
        value,
        {'headSha': value.get('headSha'), 'passed': value.get('passed'),
         'exitCode': value.get('exitCode'),
         'scope': value.get('scope', 'unknown'),
         'command': value.get('command')})
        for value in assessment.get('verifications') or []]
    ok, code = evidence.ready_for_review(change, runs, policy=policy)
    if ok:
        return 'ready', None
    return 'failed', code or 'verification_not_passed'


# Terminal liveness vocabulary for the reconcile-blocked exit (issue #857): a
# round that is still painting a turn is not a finished one.
INACTIVE_AGENT_STATES = frozenset({'idle', 'done'})


def _terminal_liveness(status):
    """``inactive`` | ``active`` | ``status_unknown`` from one host read.

    ``gone`` means the recorded handle no longer exists, which is proof of
    absence rather than an unknown. Anything else without a boolean
    ``isRunningAgent`` is unknown, and unknown never unlocks the exit.
    """
    if not isinstance(status, dict):
        return 'status_unknown'
    if status.get('gone') is True or status.get('exited') is True:
        return 'inactive'
    running = status.get('isRunningAgent')
    if running is False:
        return 'inactive'
    if running is True:
        return 'inactive' if status.get('status') in INACTIVE_AGENT_STATES else 'active'
    return 'status_unknown'


def blocked_reverify_blockers(attempt, row, *, terminal=None):
    """Why a reconcile-blocked attempt may NOT be re-verified; empty means it may.

    The controlled exit is narrower than the Failed-task one (issue #857): the
    attempt must still be the scheduler's held ``reconcile_blocked`` row, its
    agent terminal must be proven inactive, its worktree must carry commits the
    baseline does not, and its archive must be present for ``completion.assess``
    to read. Every uncertain answer is a blocker, never a pass.

    ``attempt`` and ``row`` are the ledger attempt and scheduler row the caller
    already holds, so this is the one predicate both the status projection and
    the operator action read; the advisory claim guards stay in
    ``_source_attempt`` inside ``reverify_task``.
    """
    if not isinstance(attempt, dict) or attempt.get('state') != 'Blocked':
        return ['source_state_not_allowed']
    blockers = []
    if not (isinstance(row, dict) and row.get('state') == 'Blocked'
            and row.get('lastReason') == 'reconcile_blocked'
            and row.get('attemptId') == attempt.get('attemptId')):
        blockers.append('not_reconcile_blocked')
    if not (isinstance(row, dict) and row.get('slot') == 'held'):
        blockers.append('slot_not_held')
    liveness = _terminal_liveness(terminal)
    if liveness != 'inactive':
        blockers.append('terminal_' + liveness)
    worktree = (attempt.get('worktree') or {}).get('path')
    if not (isinstance(worktree, str) and worktree
            and Path(worktree).is_absolute() and Path(worktree).is_dir()):
        return blockers + ['worktree_unavailable']
    base = (attempt.get('baseline') or {}).get('sha')
    if not (isinstance(base, str) and SHA.fullmatch(base)):
        return blockers + ['baseline_unavailable']
    archive = attempt.get('archiveDir')
    if not (isinstance(archive, str) and archive
            and Path(archive).is_absolute() and Path(archive).is_dir()):
        blockers.append('archive_unavailable')
    head = worktree_head(worktree)
    if head is None:
        blockers.append('worktree_head_unavailable')
    elif head == base:
        blockers.append('no_new_commits')
    return blockers


def reverify_task(root, task_key, *, at=None, policy=None, actor='operator',
                  allow_blocked_source=False, terminal=None, scheduler_row=None):
    """Re-run the read-only completion assessment for a Failed task.

    The original worktree binding, baseline, archive directory and current
    HEAD are re-checked before ``completion.assess`` reads the archived
    ``verification.json`` — commands inside that file are never executed,
    only schema- and hash-validated. The outcome is a ``reverify`` task
    record; the attempt itself is untouched.

    ``allow_blocked_source`` admits the narrower reconcile-blocked exit
    (issue #857) and reads ``terminal``/``scheduler_row`` as its evidence. It
    never turns a failed assessment into a record: a Blocked attempt that is
    not ``ready`` is refused so its block is left exactly as it was.
    """
    at = lifecycle._at(at)
    require(isinstance(actor, str) and actor.strip(), 'actor_required')
    report = _report(root, task_key, policy=policy)
    latest = _latest_attempt(report)
    blocked = isinstance(latest, dict) and latest.get('state') == 'Blocked'
    if blocked:
        require(allow_blocked_source, 'source_state_not_allowed', 'Blocked')
        blockers = blocked_reverify_blockers(latest, scheduler_row,
                                            terminal=terminal)
        require(not blockers, 'blocked_reverify_not_allowed', blockers)
        attempt = _source_attempt(report, frozenset({'Blocked'}))
    else:
        attempt = _source_attempt(report, REVERIFY_SOURCE_STATES)
    worktree, archive, base = _assess_context(report, attempt)
    head = worktree_head(worktree)
    require(head is not None, 'worktree_head_unavailable', worktree)
    agent = ((attempt.get('recommendation') or {}).get('agent')
             or (attempt.get('worktree') or {}).get('createdWithAgent'))
    assessment = completion.assess(
        worktree, archive, base, at=at, attempt_id=attempt['attemptId'],
        agent=agent, policy=policy)
    verdict, gate_reason = _gate_verdict(assessment, policy)
    if blocked:
        require(verdict == 'ready', 'blocked_reverify_not_ready',
                gate_reason or assessment.get('reason'))
    observed = assessment.get('headSha') or head
    record = {
        'recordType': 'reverify',
        'sourceAttemptId': attempt['attemptId'],
        'worktree': worktree, 'archiveDir': archive, 'baseSha': base,
        'targetBranch': _target_branch_hint(worktree),
        'headSha': observed, 'worktreeHead': head,
        'verdict': verdict,
        'reason': gate_reason or assessment.get('reason'),
        'detail': assessment.get('detail'),
        'changedPathCount': assessment.get('changedPathCount'),
        'actor': actor,
    }
    appended = lifecycle.record_task_record(root, task_key, record, at=at)
    return {'taskKey': task_key, 'attemptId': attempt['attemptId'],
            'duplicate': bool((appended.get('event') or {}).get('duplicate'))
            or appended.get('duplicate') is True,
            'record': {key: value for key, value in record.items()
                       if key != 'recordType'},
            'assessment': {'verdict': verdict, 'reason': record['reason'],
                           'detail': assessment.get('detail'),
                           'headSha': observed,
                           'changedPathCount': assessment.get('changedPathCount')}}


# ------------------------------------------------------------- task review


def record_task_review(root, task_key, review, *, at=None, policy=None,
                       actor='operator'):
    """Record a task-level review verdict for a re-verified head.

    The reviewed head must be the head of a ``ready`` reverify record, the
    live worktree HEAD is re-checked (drift refuses), and the assessment is
    re-run so evidence tampered between reverify and review cannot pass.
    A different verdict for the same head is a conflict; an identical one is
    a duplicate.
    """
    at = lifecycle._at(at)
    require(isinstance(review, dict), 'task_review_invalid')
    verdict = review.get('verdict')
    require(verdict in evidence.VERDICTS, 'review_verdict_required', verdict)
    reviewer = review.get('reviewer')
    require(isinstance(reviewer, str) and reviewer.strip(),
            'review_reviewer_required')
    head = review.get('reviewedHeadSha')
    require(isinstance(head, str) and SHA.fullmatch(head), 'review_head_required')
    target_branch = review.get('targetBranch')
    require(isinstance(target_branch, str) and target_branch.strip(),
            'target_branch_required')
    notes = review.get('notes')
    require(notes is None or isinstance(notes, str), 'review_notes_invalid')
    actor = review.get('actor') or actor

    report = _report(root, task_key, policy=policy)
    attempt = _review_source(report)
    records = _scoped_records(_records(report), attempt.get('attemptId'))

    prior = None
    for record in records:
        if (record.get('recordType') == 'task-review'
                and record.get('headSha') == head):
            prior = record
    if prior is not None:
        require(prior.get('verdict') == verdict, 'review_conflict', head)

    reverify = None
    for record in reversed(records):
        if (record.get('recordType') == 'reverify'
                and record.get('headSha') == head):
            reverify = record
            break
    require(reverify is not None, 'reverify_required', head)
    require(reverify.get('verdict') == 'ready', 'reverify_not_ready',
            reverify.get('reason'))

    worktree = reverify.get('worktree')
    live = worktree_head(worktree) if isinstance(worktree, str) else None
    require(live == head, 'head_drift', {'expected': head, 'observed': live})
    assessment = completion.assess(
        worktree, reverify.get('archiveDir'), reverify.get('baseSha'), at=at,
        attempt_id=attempt['attemptId'],
        agent=((attempt.get('recommendation') or {}).get('agent')
               or (attempt.get('worktree') or {}).get('createdWithAgent')),
        policy=policy)
    gate_verdict, gate_reason = _gate_verdict(assessment, policy)
    require(gate_verdict == 'ready', 'reverify_stale',
            gate_reason or assessment.get('reason'))

    fields = {
        'sourceAttemptId': attempt['attemptId'],
        'headSha': head, 'verdict': verdict, 'reviewer': reviewer.strip(),
        'targetBranch': target_branch.strip(), 'actor': actor,
    }
    if notes:
        fields['notes'] = notes
    appended = lifecycle.record_task_record(
        root, task_key, {'recordType': 'task-review', **fields}, at=at)
    duplicate = appended.get('duplicate') is True \
        or bool((appended.get('event') or {}).get('duplicate'))
    if verdict == 'accepted' and not duplicate:
        # AD3 listener: an accepted task review is an acceptance fact too;
        # the queue sync is best-effort, the execute tick sweep is the
        # authoritative backstop.
        try:
            import auto_evolve_delivery_queue as delivery_queue
            delivery_queue.sync_task(root, task_key, at=at)
        except Exception:
            pass
    return {'taskKey': task_key, 'attemptId': attempt['attemptId'],
            'duplicate': duplicate,
            'record': fields}


# ------------------------------------------------------------- delivery sync


def _remote_matches(path, provider_identity):
    """Best-effort check that the bound repo's origin is the task's repo.

    Returns True/False when a remote URL exists, None when none is
    configured (the worktree binding itself remains the link).
    """
    identity = provider_identity if isinstance(provider_identity, dict) else {}
    owner, repo = identity.get('owner'), identity.get('repo')
    url = _git(path, 'config', '--get', 'remote.origin.url')
    if not isinstance(url, str) or not url.strip():
        return None
    if not (isinstance(owner, str) and owner and isinstance(repo, str) and repo):
        return True
    tail = '/%s/%s' % (owner, repo)
    normalized = url.strip().lower().removesuffix('.git')
    return (normalized.endswith(tail.lower()) or (':' + tail.lower()) in normalized
            or _origin_identity_matches(url, identity))


def _origin_identity_matches(url, identity):
    if not url or not isinstance(identity, dict):
        return False
    host, owner, repo = (identity.get(k) for k in ('host', 'owner', 'repo'))
    if not all(isinstance(v, str) and v.strip() for v in (host, owner, repo)):
        return False
    if '://' not in url:
        # Git's scp-style [user@]host:owner/repo.git
        server, sep, slug = url.partition(':')
        if not sep or '/' in server:
            return False
        url = 'ssh://%s/%s' % (server, slug)
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    return (parsed.scheme in ('https', 'http', 'ssh', 'git')
            and parsed.netloc.rsplit('@', 1)[-1].lower() == host.lower()
            and parsed.path.lower().removesuffix('.git') == ('/%s/%s' % (owner, repo)).lower())


def _origin_target(path, branch, identity):
    """Only a positively identified origin can supply local tracking evidence."""
    if branch.startswith(('refs/', 'origin/', '-')):
        return None
    if '/' in branch:
        remotes = _git(path, 'remote')
        if remotes is None or branch.split('/', 1)[0] in remotes.splitlines():
            return None
    if not _origin_identity_matches(_git(path, 'remote', 'get-url', 'origin'), identity):
        return None
    ref = 'refs/remotes/origin/' + branch
    return _git(path, 'show-ref', '--verify', '--hash', ref)


def _ancestor(path, commit, target_branch):
    """True only when ``commit`` resolves and is inside ``target_branch``."""
    if not (isinstance(commit, str) and SHA.fullmatch(commit)):
        return False
    target = _git(path, 'rev-parse', '--verify',
                  '%s^{commit}' % target_branch)
    if not (isinstance(target, str) and SHA.fullmatch(target)):
        return False
    proc = subprocess.run(
        ['git', '-c', 'core.fsmonitor=', '-C', str(path),
         'merge-base', '--is-ancestor', commit, target_branch],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=GIT_TIMEOUT)
    return proc.returncode == 0


def _pr_number(url):
    parts = urlparse(url).path.strip('/').split('/')
    if len(parts) >= 4 and parts[2] == 'pull' and parts[3].isdigit():
        return int(parts[3])
    return None


def _pr_merge_commit(pr):
    """Validated merge SHA declared by a raw PR dict, or None."""
    if not isinstance(pr, dict):
        return None
    merge_commit = pr.get('mergeCommitSha') or pr.get('mergeCommit')
    if isinstance(merge_commit, str) and SHA.fullmatch(merge_commit):
        return merge_commit
    return None


def _validate_pr(pr, *, head_sha, target_branch, provider_identity):
    """Invariants a merged-PR claim must satisfy (issue #623 AC#3): https URL on
    the bound provider host under the bound owner/repo, ``/pull/<n>`` shape,
    ``state == 'merged'``, base branch equal to the target branch and head
    equal to the candidate HEAD. Anything less — an issue-close, a PR-body
    mention, a wrong repo or branch — is not merge evidence.
    """
    require(isinstance(pr, dict), 'pr_evidence_invalid')
    url = pr.get('url')
    require(isinstance(url, str) and url.startswith('https://'),
            'pr_url_invalid')
    parsed = urlparse(url)
    identity = provider_identity if isinstance(provider_identity, dict) else {}
    host = identity.get('host')
    owner, repo = identity.get('owner'), identity.get('repo')
    if host:
        require(parsed.netloc.lower() == str(host).lower(), 'pr_repo_mismatch')
    if owner and repo:
        expected = ('%s/%s' % (owner, repo)).lower()
        path = parsed.path.strip('/').lower()
        require(path == expected or path.startswith(expected + '/'),
                'pr_repo_mismatch')
    require(_pr_number(url) is not None, 'pr_url_invalid', url)
    require(pr.get('state') == 'merged', 'pr_not_merged')
    base = pr.get('baseBranch') or pr.get('base')
    require(isinstance(base, str) and base
            and base == target_branch, 'pr_branch_mismatch',
            {'expected': target_branch, 'observed': base})
    pr_head = pr.get('headSha') or pr.get('head')
    require(pr_head == head_sha, 'pr_head_mismatch',
            {'expected': head_sha, 'observed': pr_head})
    merge_commit = pr.get('mergeCommitSha') or pr.get('mergeCommit')
    if merge_commit is not None:
        require(isinstance(merge_commit, str) and SHA.fullmatch(merge_commit),
                'merge_commit_invalid')
    return {'url': url, 'number': _pr_number(url),
            'mergeCommitSha': merge_commit}


def _verify_merge(*, head_sha, target_branch, pr, repo_dir,
                  provider_identity, remote_probe):
    """Prove or refuse one delivery fact; never guesses.

    Channels, in order: a local ``merge-base --is-ancestor`` check of the
    candidate ``head_sha`` itself against the bound repo's target branch
    (covers merge-commit deliveries), then consistent merged-PR evidence
    (the only link for squash/rebase, where the PR's own merge commit is
    the recorded delivery SHA), then an injected remote probe. A bare
    ``merge_commit`` is never proof by itself — it only counts when bound
    to the candidate head through validated PR or probe evidence.
    Conflicting evidence is a refusal; absence of proof is an honest
    reason, not a verdict.
    """
    require(isinstance(head_sha, str) and SHA.fullmatch(head_sha),
            'candidate_head_required')
    require(isinstance(target_branch, str) and target_branch.strip(),
            'target_branch_required')
    target_branch = target_branch.strip()

    local = {'checked': False, 'repo': None, 'remote': None}
    if isinstance(repo_dir, str) and repo_dir \
            and Path(repo_dir).is_dir():
        remote = _remote_matches(repo_dir, provider_identity)
        local = {'checked': True, 'repo': repo_dir, 'remote': remote}
        if remote is False:
            return {'merged': False, 'reason': 'repo_mismatch',
                    'detail': repo_dir, 'local': local}
        observed = target_branch
        merged = _ancestor(repo_dir, head_sha, target_branch)
        if not merged and remote is True:
            tip = _origin_target(repo_dir, target_branch, provider_identity)
            if tip and _ancestor(repo_dir, head_sha, tip):
                observed = 'origin/' + target_branch
                merged = True
        if merged:
            return {'merged': True, 'commit': head_sha,
                    'basis': {'kind': 'ancestor', 'channel': 'head',
                              'targetBranch': observed,
                              'repo': repo_dir,
                              'remote': 'matched' if remote else
                              ('absent' if remote is None else 'unverified'),
                              'freshness': 'local-ref'},
                    'local': local}
    elif repo_dir is not None:
        return {'merged': False, 'reason': 'repo_unavailable',
                'detail': repo_dir}

    pr_evidence = None
    pr_invalid = None
    if isinstance(pr, dict):
        try:
            pr_evidence = _validate_pr(
                pr, head_sha=head_sha, target_branch=target_branch,
                provider_identity=provider_identity)
        except TaskflowError as error:
            pr_invalid = error.code
    if pr_evidence is not None:
        merge_sha = pr_evidence.get('mergeCommitSha')
        basis = {'kind': 'merged_pr', 'prUrl': pr_evidence['url'],
                 'prNumber': pr_evidence['number'],
                 'targetBranch': target_branch,
                 'freshness': 'operator-evidence'}
        commit = merge_sha or head_sha
        if local['checked'] and isinstance(merge_sha, str) \
                and not _ancestor(repo_dir, merge_sha, target_branch):
            return {'merged': False, 'reason': 'merge_commit_not_on_target',
                    'detail': merge_sha, 'local': local}
        if local['checked'] is False and merge_sha is None:
            basis['commitBasis'] = 'pr-head-only'
        return {'merged': True, 'commit': commit, 'prUrl': pr_evidence['url'],
                'basis': basis, 'local': local}
    if pr_invalid is not None:
        return {'merged': False, 'reason': pr_invalid, 'local': local}

    if callable(remote_probe):
        try:
            probed = remote_probe(repo_dir, target_branch, head_sha)
        except Exception as error:  # a failed probe is unavailable, not merged
            return {'merged': False, 'reason': 'remote_unavailable',
                    'detail': type(error).__name__, 'local': local}
        if isinstance(probed, dict) and probed.get('merged') is True:
            commit = probed.get('commit')
            require(isinstance(commit, str) and SHA.fullmatch(commit),
                    'remote_commit_invalid')
            pr_url = probed.get('prUrl')
            if pr_url is not None:
                parsed = urlparse(str(pr_url))
                host = (provider_identity or {}).get('host')
                if host and parsed.netloc.lower() != str(host).lower():
                    return {'merged': False, 'reason': 'pr_repo_mismatch',
                            'local': local}
            return {'merged': True, 'commit': commit,
                    'prUrl': pr_url,
                    'basis': {'kind': 'remote_probe',
                              'targetBranch': target_branch,
                              'freshness': 'remote'},
                    'local': local}
        if isinstance(probed, dict):
            return {'merged': False,
                    'reason': probed.get('reason') or 'remote_not_merged',
                    'local': local}
        return {'merged': False, 'reason': 'remote_unavailable',
                'local': local}

    if local['checked']:
        return {'merged': False, 'reason': 'head_not_ancestor',
                'local': local}
    return {'merged': False, 'reason': 'no_evidence', 'local': local}


def _delivery_candidates(report, records, *, head_sha, target_branch):
    """Ordered (head, branch, review-state) delivery candidates.

    Candidates are scoped to the latest attempt's generation so an older
    attempt's accepted review can never deliver the new generation's work.
    """
    candidates = []
    latest = _latest_attempt(report)
    attempt_id = (latest or {}).get('attemptId')
    review = _latest_record(
        [record for record in records
         if record.get('sourceAttemptId') in (None, attempt_id)
         or record.get('recordType') != 'task-review'], 'task-review')
    if isinstance(review, dict) and review.get('verdict') == 'accepted':
        branch = review.get('targetBranch') or target_branch
        candidates.append({
            'headSha': review.get('headSha'), 'targetBranch': branch,
            'review': 'accepted',
            'sourceAttemptId': review.get('sourceAttemptId')
            or (latest or {}).get('attemptId')})
    if latest is not None and latest.get('state') == 'Accepted':
        merge = ((latest.get('evidence') or {}).get('merge') or {}) \
            .get('summary') or {}
        if merge.get('merged') is not True:
            candidates.append({
                'headSha': _change_summary(latest).get('headSha'),
                'targetBranch': target_branch, 'review': 'accepted',
                'sourceAttemptId': latest.get('attemptId')})
    if head_sha is not None:
        candidates.append({
            'headSha': head_sha, 'targetBranch': target_branch,
            'review': 'unknown',
            'sourceAttemptId': (latest or {}).get('attemptId')})
    return candidates


def sync_task_delivery(root, task_key, *, at=None, policy=None,
                       actor='operator', repo_dir=None, target_branch=None,
                       head_sha=None, merge_commit=None, pr=None,
                       remote_probe=None):
    """Confirm (or refuse) the task's delivery fact and record it once.

    The candidate comes from an accepted task review, an Accepted attempt
    still waiting for merge evidence, or an explicit operator-declared head.
    Only a proven merge is appended; every refusal keeps the current state
    and returns its reason. Repeats dedupe through ``record_task_record``.
    """
    at = lifecycle._at(at)
    actor = actor if isinstance(actor, str) and actor.strip() else 'operator'
    if merge_commit is not None:
        require(isinstance(merge_commit, str) and SHA.fullmatch(merge_commit),
                'merge_commit_invalid')
    if head_sha is not None:
        require(isinstance(head_sha, str) and SHA.fullmatch(head_sha),
                'candidate_head_required')
    report = _report(root, task_key, policy=policy)
    latest = _latest_attempt(report)
    require(latest is not None, 'attempt_not_found')
    require(latest.get('state') in DELIVERY_SOURCE_STATES,
            'source_state_not_allowed', latest.get('state'))
    conflict = _claim_conflict(report, latest)
    require(conflict is None, conflict)
    if head_sha is not None \
            and head_sha == (latest.get('baseline') or {}).get('sha'):
        # The pinned baseline is trivially an ancestor of every target
        # branch; it can never be a delivery candidate.
        raise TaskflowError('candidate_is_baseline', head_sha)

    records = _records(report)
    candidates = _delivery_candidates(
        report, records, head_sha=head_sha, target_branch=target_branch)
    require(candidates, 'no_delivery_candidate')

    provider_identity = (report.get('task') or {}).get('providerIdentity')
    repo = (report.get('task') or {}).get('repo')
    if repo_dir is None:
        worktree = (latest.get('worktree') or {}).get('path')
        repo_dir = worktree if isinstance(worktree, str) else None

    results = []
    for candidate in candidates:
        branch = candidate.get('targetBranch')
        if not (isinstance(branch, str) and branch.strip()):
            results.append({'headSha': candidate.get('headSha'),
                            'merged': False, 'reason': 'target_branch_unknown'})
            continue
        if isinstance(merge_commit, str) \
                and isinstance(pr, dict):
            declared = _pr_merge_commit(pr)
            if declared is not None and declared != merge_commit:
                results.append({'headSha': candidate.get('headSha'),
                                'targetBranch': branch.strip(),
                                'review': candidate.get('review'),
                                'merged': False,
                                'reason': 'merge_commit_conflict'})
                continue
        verdict = _verify_merge(
            head_sha=candidate.get('headSha'), target_branch=branch.strip(),
            pr=pr, repo_dir=repo_dir,
            provider_identity=provider_identity, remote_probe=remote_probe)
        results.append({'headSha': candidate.get('headSha'),
                        'targetBranch': branch.strip(),
                        'review': candidate.get('review'), **verdict})

    proven = [row for row in results if row.get('merged') is True]
    require(proven, 'delivery_not_proven',
            results[0].get('reason') if results else None)
    proven.sort(key=lambda row: 0 if row.get('review') == 'accepted' else 1)
    winner = proven[0]
    basis = dict(winner.get('basis') or {})
    basis['candidates'] = [
        {'headSha': row.get('headSha'), 'targetBranch': row.get('targetBranch'),
         'merged': row.get('merged'), 'reason': row.get('reason')}
        for row in results]

    prior = _latest_record(records, 'delivery')
    if (isinstance(prior, dict) and prior.get('merged') is True
            and prior.get('headSha') == winner.get('headSha')
            and prior.get('commit') == winner.get('commit')):
        return {'taskKey': task_key, 'merged': True, 'duplicate': True,
                'record': prior, 'results': results}

    record = {
        'recordType': 'delivery',
        'sourceAttemptId': winner.get('sourceAttemptId')
        or latest.get('attemptId'),
        'merged': True, 'commit': winner.get('commit'),
        'headSha': winner.get('headSha'),
        'targetBranch': winner.get('targetBranch'),
        'repo': repo,
        'review': winner.get('review'),
        'basis': basis,
        'actor': actor,
    }
    if winner.get('prUrl'):
        record['prUrl'] = winner['prUrl']
    appended = lifecycle.record_task_record(root, task_key, record, at=at)
    return {'taskKey': task_key, 'merged': True,
            'duplicate': appended.get('duplicate') is True
            or bool((appended.get('event') or {}).get('duplicate')),
            'record': {key: value for key, value in record.items()
                       if key != 'recordType'},
            'basis': basis, 'results': results}


def _sync_probe(report, flow, latest):
    """(head, target-branch) for a local-only ancestor probe, or (None, reason).

    Covers the skipped-review path: a human merges the worktree HEAD straight
    into the target branch without any task records. The candidate head is
    the live worktree HEAD when readable, else the newest recorded head; a
    head equal to the pinned baseline is never a delivery. The target branch
    comes from the newest record that captured one, else the repo's observed
    default-branch hint. Both stay ``None``-honest when unknown.
    """
    worktree = (latest.get('worktree') or {}).get('path')
    baseline = (latest.get('baseline') or {}).get('sha')
    recorded = (flow or {}).get('headSha') \
        or _change_summary(latest).get('headSha')
    live = worktree_head(worktree) if isinstance(worktree, str) else None
    head = live or recorded
    if head == baseline:
        head = recorded
    if head == baseline:
        return None, None, 'candidate_is_baseline'
    target = (flow or {}).get('targetBranch') \
        or _target_branch_hint(worktree)
    if not (isinstance(head, str) and SHA.fullmatch(head or '')):
        return None, None, 'candidate_head_unknown'
    if not (isinstance(target, str) and target.strip()):
        return head, None, 'target_branch_unknown'
    return head, target.strip(), None


# ------------------------------------------------------------- mentor fix

# Issue #830: after a failed re-verification the operator can hand the same
# worktree back to a Mentor for a bounded fix-and-reverify campaign instead
# of opening a second development attempt. Campaign state lives in
# ``mentor-fix`` task records — one ``requestId`` per authorization,
# append-only status transitions — while the Failed attempt, its evidence
# and its original verdict stay untouched. ``dispatch``/``probe`` are
# injected channels: the live mentor contact (mailbox send, substitute
# Mentor launch, inbox completion markers) lives in
# ``auto_evolve_mentor_fix`` and stays outside this module, exactly like
# ``remote_probe`` for delivery sync.

MENTOR_FIX_MAX_ROUNDS = 3
MENTOR_FIX_ACTIVE_STATUSES = frozenset(
    {'requested', 'dispatched', 'fixing', 'reverify'})
MENTOR_FIX_TERMINAL_STATUSES = frozenset({'passed', 'manual'})
MENTOR_FIX_CHECK_LIMIT = 20
MENTOR_FIX_VERIFICATION_BYTES = 1024 * 1024
MENTOR_FIX_MAX_ROUNDS_BOUND = 10
# Probe-reported statuses that only observe progress; anything else is a
# transition or a refusal reason recorded on the campaign.
_MENTOR_FIX_PROBE_STATUSES = frozenset(
    {'fixing', 'dispatched', 'verifying', 'done', 'blocked', 'lost', 'manual'})


def _fix_records(records):
    return [record for record in records
            if record.get('recordType') == 'mentor-fix']


def _fix_campaign(records):
    """(requestId, records) of the newest mentor-fix campaign, or None."""
    fixes = _fix_records(records)
    if not fixes:
        return None
    request_id = fixes[-1].get('requestId')
    campaign = [record for record in fixes
                if record.get('requestId') == request_id]
    return request_id, campaign


def mentor_fix_view(records):
    """Latest-campaign view for ``derive_task_flow`` and the Center UI.

    Only scalar status fields leave the ledger record — the structured fix
    request payload (paths, checks) stays host-local like every other
    taskflow record.
    """
    found = _fix_campaign(records)
    if found is None:
        return None
    _request_id, campaign = found
    latest = campaign[-1]
    view = {'requestId': latest.get('requestId'),
            'round': latest.get('round'),
            'maxRounds': latest.get('maxRounds'),
            'status': latest.get('status'),
            'reason': latest.get('reason'),
            'headSha': latest.get('headSha'),
            'at': latest.get('at')}
    for key in ('mentorHandle', 'runId', 'mentorAgent', 'workerHandle'):
        if isinstance(latest.get(key), str) and latest.get(key):
            view[key] = latest[key]
    return {key: value for key, value in view.items() if value is not None}


def _fix_checks(assessment):
    """Bounded pass/fail check summary for the fix request (#830)."""
    checks = []
    for value in (assessment.get('verifications') or [])[:MENTOR_FIX_CHECK_LIMIT]:
        if not isinstance(value, dict):
            continue
        checks.append({key: value.get(key) for key in
                       ('command', 'headSha', 'passed', 'exitCode', 'scope')
                       if value.get(key) is not None})
    return checks


def _verification_sha256(archive):
    path = Path(archive) / 'verification.json'
    try:
        raw = path.read_bytes()
    except OSError:
        return None
    if len(raw) > MENTOR_FIX_VERIFICATION_BYTES:
        return None
    return hashlib.sha256(raw).hexdigest()


def _evidence_stamp(worktree, archive):
    """(head, verification.json digest) proving new fix evidence exists."""
    return {'headSha': worktree_head(worktree),
            'verificationSha256': _verification_sha256(archive)}


def _fix_request(report, attempt, flow, *, worktree, archive, base, head,
                 assessment, request_id, round_no, max_rounds, reason,
                 feedback=None):
    """The structured fix request recorded on the campaign and sent to the
    Mentor: issue identity, baseline/current head, failure reason, per-check
    outcomes, dev progress and the acceptance gate (#830)."""
    task = report.get('task') or {}
    records = _scoped_records(_records(report), attempt.get('attemptId'))
    reverify = _latest_record(records, 'reverify')
    request = {
        'kind': 'mentor-fix',
        'requestId': request_id,
        'round': round_no,
        'maxRounds': max_rounds,
        'issue': task.get('issue'),
        'issueUrl': task.get('issueUrl'),
        'title': task.get('title'),
        'repo': task.get('repo'),
        'taskKey': task.get('taskKey'),
        'attemptId': attempt.get('attemptId'),
        'baseSha': base,
        'headSha': head,
        'worktree': worktree,
        'archiveDir': archive,
        'targetBranch': (reverify or {}).get('targetBranch')
        or _target_branch_hint(worktree),
        'failure': {
            'reason': (flow or {}).get('reason'),
            'verification': (flow or {}).get('verification'),
            'review': (flow or {}).get('review'),
            'reverifyReason': (reverify or {}).get('reason'),
            'reverifyDetail': (reverify or {}).get('detail'),
        },
        'checks': _fix_checks(assessment),
        'progress': {
            'state': attempt.get('state'),
            'failure': attempt.get('failure'),
            'endedAt': (attempt.get('timeline') or {}).get('endedAt'),
        },
        'acceptance': {
            'gate': 'reverify bound to the current worktree HEAD',
            'archiveDir': archive,
            'evidence': ['report.md', 'verification.json'],
        },
        'operatorReason': reason,
    }
    if feedback is not None:
        request['feedback'] = feedback
    return request


def _fix_outcome_fields(outcome):
    """Scalar fields an injected channel answer may contribute."""
    fields = {}
    for key in ('reason', 'detail', 'mentorHandle', 'runId', 'mentorAgent',
                'workerHandle', 'mentorPoolId'):
        value = outcome.get(key)
        if value is not None:
            fields[key] = value
    return fields


def _dispatch_outcome(dispatch, request):
    """Normalize an injected dispatch channel's answer; never raises.

    ``dispatched``/``fixing``/``requested`` keep the campaign live and
    ``manual`` is the honest handoff; anything else — including ``passed``,
    which only the re-verification gate may declare — fails closed to
    ``manual`` rather than guessing a send happened.
    """
    if not callable(dispatch):
        return {'status': 'requested'}
    try:
        outcome = dispatch(request)
    except Exception as error:
        return {'status': 'manual',
                'reason': 'dispatch_failed:%s' % (
                    getattr(error, 'code', None) or type(error).__name__)}
    if not isinstance(outcome, dict):
        return {'status': 'manual', 'reason': 'dispatch_invalid'}
    status = outcome.get('status')
    if status in MENTOR_FIX_ACTIVE_STATUSES:
        return {**outcome, 'status': status}
    if status == 'manual':
        reason = outcome.get('reason')
        return {'status': 'manual',
                'reason': reason if isinstance(reason, str) and reason.strip()
                else 'dispatch_refused',
                **_fix_outcome_fields(outcome)}
    return {'status': 'manual', 'reason': 'dispatch_invalid'}


def _probe_outcome(probe, view):
    """Normalize an injected probe answer; ``None`` means no transition."""
    if not callable(probe):
        return None
    try:
        outcome = probe(view)
    except Exception:
        return None
    if not isinstance(outcome, dict):
        return None
    status = outcome.get('status')
    if status not in _MENTOR_FIX_PROBE_STATUSES:
        return None
    return outcome


def _fix_view(task_key, attempt, request_id, latest, request):
    return {'taskKey': task_key, 'attemptId': attempt.get('attemptId'),
            'requestId': request_id, 'round': latest.get('round'),
            'maxRounds': latest.get('maxRounds'),
            'status': latest.get('status'), 'headSha': latest.get('headSha'),
            'issue': request.get('issue'), 'repo': request.get('repo'),
            'worktree': request.get('worktree'),
            'archiveDir': request.get('archiveDir'),
            'baseSha': request.get('baseSha'),
            'mentorHandle': latest.get('mentorHandle'),
            'runId': latest.get('runId'),
            'request': request}


def request_mentor_fix(root, task_key, *, at=None, policy=None,
                       actor='operator', dispatch=None,
                       max_rounds=MENTOR_FIX_MAX_ROUNDS, reason=None):
    """「让 Mentor 继续修复」: open a bounded fix campaign on a Failed task.

    The server re-checks everything reverify checks (bound worktree,
    archive, baseline, live HEAD, claim/manual-hold) and additionally
    requires a derived ``failed`` flow with no active campaign — merged,
    in-review or already-campaigning tasks refuse. The structured request
    binds the current HEAD and archive; the optional ``dispatch`` channel
    decides the first recorded status (``requested`` when absent, so the
    click alone never messages an agent). The Failed attempt, its claim
    state and its evidence are never touched.
    """
    at = lifecycle._at(at)
    require(isinstance(actor, str) and actor.strip(), 'actor_required')
    require(reason is None or isinstance(reason, str),
            'mentor_fix_reason_invalid')
    require(max_rounds is None
            or (type(max_rounds) is int
                and 1 <= max_rounds <= MENTOR_FIX_MAX_ROUNDS_BOUND),
            'mentor_fix_rounds_invalid')
    rounds_cap = (MENTOR_FIX_MAX_ROUNDS if max_rounds is None
                  else max_rounds)
    report = _report(root, task_key, policy=policy)
    attempt = _source_attempt(report, REVERIFY_SOURCE_STATES)
    flow = _derive_task_flow(report)
    require(isinstance(flow, dict) and flow.get('state') == 'failed',
            'mentor_fix_not_allowed',
            flow.get('state') if isinstance(flow, dict) else None)
    records = _scoped_records(_records(report), attempt.get('attemptId'))
    found = _fix_campaign(records)
    if found is not None:
        require(found[1][-1].get('status') in MENTOR_FIX_TERMINAL_STATUSES,
                'mentor_fix_in_progress', found[1][-1].get('status'))
    worktree, archive, base = _assess_context(report, attempt)
    head = worktree_head(worktree)
    require(head is not None, 'worktree_head_unavailable', worktree)
    agent = ((attempt.get('recommendation') or {}).get('agent')
             or (attempt.get('worktree') or {}).get('createdWithAgent'))
    assessment = completion.assess(
        worktree, archive, base, at=at, attempt_id=attempt['attemptId'],
        agent=agent, policy=policy)
    used = {record.get('requestId') for record in _fix_records(records)
            if record.get('requestId')}
    request_id = 'mf-%s-%d' % (attempt['attemptId'], len(used) + 1)
    request = _fix_request(
        report, attempt, flow, worktree=worktree, archive=archive, base=base,
        head=head, assessment=assessment, request_id=request_id, round_no=1,
        max_rounds=rounds_cap, reason=reason)
    outcome = _dispatch_outcome(dispatch, request)
    record = {
        'recordType': 'mentor-fix',
        'sourceAttemptId': attempt['attemptId'],
        'requestId': request_id, 'round': 1, 'maxRounds': rounds_cap,
        'status': outcome.get('status') or 'requested',
        'headSha': head,
        'evidence': _evidence_stamp(worktree, archive),
        'request': request,
        'actor': actor,
    }
    record.update(_fix_outcome_fields(outcome))
    appended = lifecycle.record_task_record(root, task_key, record, at=at)
    return {'taskKey': task_key, 'attemptId': attempt['attemptId'],
            'requestId': request_id,
            'duplicate': appended.get('duplicate') is True
            or bool((appended.get('event') or {}).get('duplicate')),
            'record': {key: value for key, value in record.items()
                       if key != 'recordType'}}


def _run_fix_gate(root, task_key, attempt, at, policy, actor):
    """Auto re-verification bound to the current HEAD (#830).

    Reuses ``reverify_task`` so the campaign's gate is literally the same
    read-only assessment the manual 「重新验收」 runs — a ``ready`` verdict
    lands the task in ``pending_review`` through the reverify record, and
    nothing here merges, pushes or closes anything.
    """
    try:
        return reverify_task(root, task_key, at=at, policy=policy,
                             actor=actor), None
    except TaskflowError as error:
        return None, error


def sync_mentor_fix(root, task_key, *, probe=None, dispatch=None, at=None,
                    policy=None, actor='system:mentor-fix', max_rounds=None):
    """Advance one active mentor-fix campaign by one observed step.

    ``requested`` campaigns go through ``dispatch``; ``dispatched`` /
    ``fixing`` / ``reverify`` campaigns go through ``probe``. A ``done``
    probe only runs the gate when the evidence stamp (HEAD or
    verification.json digest) actually moved — a completion claim on
    unchanged evidence stays ``fixing``. A failed gate consumes one round:
    within ``maxRounds`` the campaign re-dispatches with the failure
    feedback, at the bound it lands ``manual``. Probe ``lost`` re-dispatches
    once (substitute Mentor is the channel's job); an unavailable channel
    records ``manual`` with the reason instead of guessing.
    """
    at = lifecycle._at(at)
    actor = actor if isinstance(actor, str) and actor.strip() \
        else 'system:mentor-fix'
    report = _report(root, task_key, policy=policy)
    attempt = _latest_attempt(report)
    require(attempt is not None, 'attempt_not_found')
    records = _scoped_records(_records(report), attempt.get('attemptId'))
    found = _fix_campaign(records)
    require(found is not None, 'mentor_fix_absent')
    request_id, campaign = found
    latest = campaign[-1]
    status = latest.get('status')
    require(status in MENTOR_FIX_ACTIVE_STATUSES, 'mentor_fix_not_active',
            status)
    first = campaign[0]
    request = first.get('request') if isinstance(first.get('request'), dict) \
        else {}
    rounds_cap = (max_rounds if type(max_rounds) is int
                  else (latest.get('maxRounds') or MENTOR_FIX_MAX_ROUNDS))

    def record(fields):
        entry = {'recordType': 'mentor-fix',
                 'sourceAttemptId': attempt['attemptId'],
                 'requestId': request_id,
                 'round': latest.get('round'),
                 'maxRounds': rounds_cap,
                 'headSha': latest.get('headSha'),
                 'evidence': latest.get('evidence'),
                 'request': request,
                 'actor': actor}
        entry.update(fields)
        appended = lifecycle.record_task_record(root, task_key, entry, at=at)
        return {'taskKey': task_key, 'attemptId': attempt['attemptId'],
                'requestId': request_id,
                'duplicate': appended.get('duplicate') is True
                or bool((appended.get('event') or {}).get('duplicate')),
                'status': entry.get('status')}

    view = _fix_view(task_key, attempt, request_id, latest, request)

    if status == 'requested':
        outcome = _dispatch_outcome(dispatch, request)
        new_status = outcome.get('status') or 'requested'
        if new_status == 'requested' and not outcome.get('reason'):
            # No channel or a still-pending send: stay put without growing
            # the record list on every sweep.
            return {'taskKey': task_key, 'attemptId': attempt['attemptId'],
                    'requestId': request_id, 'status': status,
                    'duplicate': True}
        fields = {'status': new_status}
        fields.update(_fix_outcome_fields(outcome))
        return record(fields)

    outcome = _probe_outcome(probe, view)
    if outcome is None:
        return {'taskKey': task_key, 'attemptId': attempt['attemptId'],
                'requestId': request_id, 'status': status,
                'duplicate': True}
    observed = outcome.get('status')
    if observed == 'lost':
        # The recorded Mentor is gone: the same authorization may recover a
        # session or launch a substitute — the channel decides; no channel
        # means an honest manual handoff, never a silent second writer.
        redispatch = _dispatch_outcome(dispatch, request)
        if redispatch.get('status') == 'manual':
            fields = {'status': 'manual',
                      'reason': redispatch.get('reason')
                      or outcome.get('reason') or 'mentor_lost'}
            fields.update(_fix_outcome_fields(redispatch))
            return record(fields)
        fields = {'status': redispatch.get('status') or 'dispatched'}
        fields.update(_fix_outcome_fields(redispatch))
        if outcome.get('reason'):
            fields.setdefault('reason', outcome['reason'])
        return record(fields)
    if observed in ('blocked', 'manual'):
        return record({'status': 'manual',
                       'reason': outcome.get('reason')
                       or ('mentor_blocked' if observed == 'blocked'
                           else 'mentor_manual')})
    if observed == 'done':
        worktree = request.get('worktree')
        archive = request.get('archiveDir')
        stamp = _evidence_stamp(worktree, archive) \
            if isinstance(worktree, str) and isinstance(archive, str) \
            else {'headSha': None, 'verificationSha256': None}
        baseline = latest.get('evidence') or {}
        if (stamp.get('headSha') == baseline.get('headSha')
                and stamp.get('verificationSha256')
                == baseline.get('verificationSha256')):
            return {'taskKey': task_key, 'attemptId': attempt['attemptId'],
                    'requestId': request_id, 'status': status,
                    'reason': 'no_new_evidence', 'duplicate': True}
        result, error = _run_fix_gate(root, task_key, attempt, at, policy,
                                      actor)
        if error is not None:
            return record({'status': 'manual',
                           'reason': error.code,
                           'detail': error.detail,
                           'evidence': stamp})
        verdict = (result.get('assessment') or {}).get('verdict')
        gate_reason = (result.get('assessment') or {}).get('reason') \
            or (result.get('record') or {}).get('reason')
        if verdict == 'ready':
            return record({'status': 'passed', 'reason': None,
                           'headSha': (result.get('record') or {})
                           .get('headSha') or latest.get('headSha'),
                           'evidence': stamp})
        if verdict != 'failed':
            # unavailable/unknown are environment verdicts, not a fix
            # regression — hand off rather than burning a round.
            return record({'status': 'manual',
                           'reason': gate_reason or 'gate_%s' % verdict,
                           'evidence': stamp})
        round_no = latest.get('round')
        round_no = round_no if type(round_no) is int else 1
        if round_no >= rounds_cap:
            return record({'status': 'manual',
                           'reason': 'mentor_fix_rounds_exhausted',
                           'detail': gate_reason, 'evidence': stamp})
        # Failed gate with rounds left: feedback round — the request gains
        # the failing checks and the channel re-dispatches to the Mentor.
        next_round = round_no + 1
        feedback = {'round': round_no, 'reason': gate_reason,
                    'verdict': verdict}
        request_next = dict(request)
        request_next['round'] = next_round
        request_next['feedback'] = feedback
        redispatch = _dispatch_outcome(dispatch, request_next)
        if redispatch.get('status') == 'manual':
            return record({'status': 'manual',
                           'reason': redispatch.get('reason')
                           or 'mentor_redispatch_failed',
                           'detail': gate_reason, 'evidence': stamp})
        fields = {'status': redispatch.get('status') or 'dispatched',
                  'round': next_round, 'request': request_next,
                  'reason': gate_reason, 'evidence': stamp}
        fields.update(_fix_outcome_fields(redispatch))
        return record(fields)
    if observed == 'verifying':
        return record({'status': 'reverify'})
    # 'fixing'/'dispatched': progress only; a dispatched campaign records
    # the Mentor takeover once, repeats dedupe to the same record.
    return record({'status': 'fixing',
                   **({'reason': outcome['reason']}
                      if outcome.get('reason') else {})})


def sync_mentor_fixes(root, *, probe=None, dispatch=None, at=None,
                      policy=None, actor='system:mentor-fix', limit=16):
    """Bounded background sweep over active mentor-fix campaigns (#830).

    Shares the task directories ``sync_pending`` scans; a campaign whose
    latest attempt is no longer ``Failed`` is generation-isolated out by
    ``_scoped_records`` and simply has no visible records. Sweep failures
    are per-task reasons, never a tick failure.
    """
    at = lifecycle._at(at)
    tasks_root = Path(root) / 'ledger' / 'tasks'
    if not tasks_root.is_dir():
        return {'checked': 0, 'advanced': [], 'pending': {}}
    checked, advanced, pending = 0, [], {}
    for path in sorted(tasks_root.iterdir()):
        if checked >= limit:
            break
        if not (path.is_dir() and lifecycle.TASK_KEY.fullmatch(path.name)):
            continue
        key = path.name
        try:
            report = lifecycle.status(root, key, policy=policy)
            attempts = report.get('attempts') or []
            if not attempts:
                continue
            records = _scoped_records(
                _records(report), attempts[-1].get('attemptId'))
            found = _fix_campaign(records)
            if found is None \
                    or found[1][-1].get('status') \
                    not in MENTOR_FIX_ACTIVE_STATUSES:
                continue
        except (lifecycle.LifecycleError, OSError, ValueError):
            continue
        checked += 1
        try:
            result = sync_mentor_fix(
                root, key, probe=probe, dispatch=dispatch, at=at,
                policy=policy, actor=actor)
        except TaskflowError as error:
            pending[key] = error.code
            continue
        except (lifecycle.LifecycleError, OSError, ValueError) as error:
            pending[key] = getattr(error, 'code', None) \
                or type(error).__name__
            continue
        advanced.append({'taskKey': key, 'requestId': result.get('requestId'),
                         'status': result.get('status'),
                         'duplicate': result.get('duplicate') is True})
    return {'checked': checked, 'advanced': advanced, 'pending': pending}


def derive_task_flow(report, *, live_head=None):
    """``_derive_task_flow`` plus the mentor-fix campaign projection (#830).

    Every derived state gains ``mentorFixEligible`` — true only on a
    ``failed`` flow with no active campaign — and active/finished campaigns
    surface as ``fix`` with the requestId-scoped latest status.
    """
    flow = _derive_task_flow(report, live_head=live_head)
    if flow is None or not isinstance(report, dict):
        return flow
    attempts = report.get('attempts') or []
    if not attempts:
        return flow
    records = _scoped_records(_records(report), attempts[-1].get('attemptId'))
    fix = mentor_fix_view(records)
    active = (fix or {}).get('status') in MENTOR_FIX_ACTIVE_STATUSES
    decorated = dict(flow)
    decorated['mentorFixEligible'] = flow.get('state') == 'failed' \
        and not active
    if fix is not None:
        decorated['fix'] = fix
    return decorated


def sync_pending(root, *, at=None, policy=None, actor='system:reconcile',
                 limit=16):
    """Bounded background sweep sharing ``derive_task_flow``/``sync_task_delivery``.

    ``pending_merge`` tasks are checked through their accepted-review
    candidate; ``pending_review``/``pending_reverify``/``failed`` and
    unmerged ``Accepted`` tasks get a local-only ancestor probe of the
    candidate head against the known target branch, so a manual merge that
    skipped the in-system review is still recognised. No remote probe runs
    here — anything needing fresh remote evidence stays pending with its
    reason instead of being guessed. Manual merge declarations and PR
    evidence stay operator actions; the sweep never fabricates them.
    """
    at = lifecycle._at(at)
    tasks_root = Path(root) / 'ledger' / 'tasks'
    if not tasks_root.is_dir():
        return {'checked': 0, 'merged': [], 'pending': {}}
    merged, pending = [], {}
    checked = 0
    for path in sorted(tasks_root.iterdir()):
        if checked >= limit:
            break
        if not (path.is_dir() and lifecycle.TASK_KEY.fullmatch(path.name)):
            continue
        key = path.name
        try:
            report = lifecycle.status(root, key, policy=policy)
            flow = derive_task_flow(report)
        except (lifecycle.LifecycleError, OSError, ValueError):
            continue
        latest = _latest_attempt(report)
        if latest is None \
                or latest.get('state') not in DELIVERY_SOURCE_STATES:
            continue
        if isinstance(flow, dict) and flow.get('state') == 'merged':
            continue
        checked += 1
        kwargs = {'at': at, 'policy': policy, 'actor': actor}
        if isinstance(flow, dict) and flow.get('state') == 'pending_merge':
            target = flow.get('targetBranch')
            if not (isinstance(target, str) and target.strip()):
                pending[key] = 'target_branch_unknown'
                continue
            kwargs['target_branch'] = target.strip()
        else:
            head, target, reason = _sync_probe(report, flow, latest)
            if head is None:
                pending[key] = reason or 'candidate_head_unknown'
                continue
            if target is None:
                pending[key] = reason or 'target_branch_unknown'
                continue
            kwargs['head_sha'] = head
            kwargs['target_branch'] = target
        try:
            result = sync_task_delivery(root, key, **kwargs)
        except TaskflowError as error:
            pending[key] = error.code
            continue
        except (lifecycle.LifecycleError, OSError, ValueError) as error:
            pending[key] = getattr(error, 'code', None) or type(error).__name__
            continue
        if result.get('merged') is True:
            merged.append({'taskKey': key, 'commit': result['record'].get('commit'),
                           'duplicate': result.get('duplicate') is True})
        else:
            pending[key] = 'delivery_not_proven'
    return {'checked': checked, 'merged': merged, 'pending': pending}
