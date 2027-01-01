"""Observe completion evidence and settle paired or standalone attempts."""

import auto_evolve_completion as completion
import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as ledger
import auto_evolve_mentor as mentor
import auto_evolve_scheduler as scheduler
from auto_evolve_tick_rpc import TURN_EVIDENCE_CAPABILITY, rpc

ACTIVE = frozenset({'Starting', 'Unconfirmed', 'Reconciling', 'Running', 'Validating'})


def settle(ctx, row, attempt, facts):
    aid = row['attemptId']
    ref = {'taskKey': row['taskKey'], 'attemptId': aid}
    paired = attempt and attempt['attemptId'] == aid
    identity = facts.get('identity', {})
    previous = (attempt or {}).get('identity') or {}
    # A verified outcome is single-use. Reuse it only for the same attempt
    # and terminal, never over a negative verdict or a missing status.
    if (paired and identity.get('status') == 'unknown_launch'
            and previous.get('status') == 'verified'
            and (attempt['worktree'] or {}).get('terminalHandle') == facts['terminal']['handle']):
        facts['identity'] = identity = previous
        facts['identitySource'] = 'ledger'
    _record_turn_hold(ctx, row, facts)
    if row['state'] == 'Running':
        if _terminal_gone_settle(row, facts, attempt=attempt):
            # The recorded terminal no longer exists on a complete
            # binding-scoped listing. The workspace/terminal binding was
            # verified and deterministic completion evidence is decisive,
            # so settle through the normal evidence gates without asking
            # the missing terminal for a live identity status.
            settle_completion(ctx, row, attempt, facts)
            return
        if 'identity' not in facts or identity.get('status') == 'pending':
            # A failed read or not-yet-landed evidence is an unknown
            # observation, not a negative verdict.
            return
        if _identity_matches_request(row, identity):
            if paired:
                settle_completion(ctx, row, attempt, facts)
            return
        reason = 'identity_mismatch' if identity.get('status') == 'mismatch' else 'identity_unverified'
        ctx.store.settle(aid, 'Unconfirmed', reason=reason)
        if paired and attempt['state'] == 'Running':
            ledger.mark_unconfirmed(ctx.root, ref, reason)
    if row['state'] not in scheduler.RECONCILE_STATES and row['state'] != 'Running':
        # Post-launch states (Validating and anything ACTIVE admits later)
        # have no reconcile transition left; only the completion settle
        # applies, and it is idempotent across partial writes.
        if paired:
            settle_completion(ctx, row, attempt, facts)
        return
    if 'identity' in facts:
        worktree = {'id': facts['workspace']['id'],
                    'agentTerminalHandle': facts['terminal']['handle'],
                    'createdWithAgent': row['request']['agent']}
        if not row['worktree'] or row['identityStatus'] != identity.get('status'):
            ctx.store.record_launch(aid, {'status': 'unconfirmed', 'worktree': {
                **(row['worktree'] or {}), **worktree}, 'identity': identity})
        if paired and not attempt['worktree']:
            ledger.record_worktree(ctx.root, ref, {'result': {
                'worktree': worktree, 'agentTerminalHandle': worktree['agentTerminalHandle']}})
    result = ctx.store.reconcile(aid, facts)
    facts['actions'] = result['actions']
    if not paired:
        return
    lstate = ledger.attempt_state(ctx.root, ref)
    if lstate == 'Starting':
        ledger.mark_unconfirmed(ctx.root, ref, 'launch_outcome_unknown')
        lstate = ledger.attempt_state(ctx.root, ref)
    if lstate == 'Unconfirmed' or (lstate == 'Blocked' and result['state'] in (
            'Reconciling', 'Running', 'Validating')):
        # A reconcile-blocked ledger attempt resumes on the same edge the
        # scheduler just took; a re-blocked result leaves it Blocked.
        ledger.transition(ctx.root, ref, 'Reconciling',
                          reason='reconcile_started' if lstate == 'Unconfirmed'
                          else 'reconcile_resumed')
    if 'identity' in facts and not facts.get('identitySource'):
        ledger.record_identity(ctx.root, ref, {'result': facts['identity']})
    if 'delivery' in facts:
        ledger.record_delivery(ctx.root, ref, facts['delivery'])
    if ledger.attempt_state(ctx.root, ref) == 'Reconciling' and result['state'] in (
            'Running', 'Blocked'):
        evidence = {'source': 'original attempt', 'identity': facts.get('identity')}
        if isinstance(facts.get('startupFollowup'), dict):
            evidence['startupFollowup'] = facts['startupFollowup']
        ledger.transition(ctx.root, ref, result['state'], reason=result['lastReason'],
                          evidence=evidence)
    if result['state'] in ledger.TERMINAL_STATES:
        # The scheduler row is authoritative: mirror its terminal verdict
        # (with the same retry permission) into the ledger so the next
        # generation's reserve sees the released claim, not a stuck
        # Reconciling mirror (issue #565).
        _mirror_ledger_terminal(
            ctx, ref, ctx.store.attempt(aid) or {}, result['state'], at=ctx.clock())
    if result['state'] in ('Running', 'Validating'):
        settle_completion(ctx, row, attempt, facts)


def _mirror_ledger_terminal(ctx, ref, sched, to, *, at):
    """Mirror the scheduler's terminal verdict into the ledger attempt.

    The scheduler row is authoritative for occupancy and retry permission,
    so its ``allowAutoRetry``/``termination`` ride the same transition.
    Every hop must be a legal ledger edge; an attempt whose ledger mirror
    cannot reach the verdict (e.g. Validating has no Cancelled edge) is
    left for the next reconcile round rather than forced.
    """
    allow = sched.get('allowAutoRetry')
    termination = sched.get('termination')
    reason = sched.get('lastReason') or 'scheduler_terminal'
    try:
        state = ledger.attempt_state(ctx.root, ref)
        if state in ledger.TERMINAL_STATES:
            return
        if state == 'Starting':
            ledger.mark_unconfirmed(ctx.root, ref, 'launch_outcome_unknown',
                                    at=at)
            state = 'Unconfirmed'
        if state == 'Unconfirmed':
            ledger.transition(ctx.root, ref, 'Reconciling',
                              reason='reconcile_started', at=at)
            state = 'Reconciling'
        if to == 'Failed' and state == 'Reconciling':
            # Failed has no direct Reconciling edge; resume through Running,
            # the same hop the completion settle takes.
            ledger.transition(ctx.root, ref, 'Running',
                              reason='reconcile_resumed',
                              evidence={'source': 'original attempt'}, at=at)
            state = 'Running'
        if to == 'Cancelled':
            ledger.transition(
                ctx.root, ref, 'Cancelled', reason=reason,
                evidence={'proof': 'scheduler_settlement:%s' % (termination or to)},
                termination=termination, allow_auto_retry=allow, at=at)
        elif to == 'Failed':
            ledger.transition(ctx.root, ref, 'Failed', reason=reason,
                              allow_auto_retry=allow, at=at)
        elif to == 'ManualTakeover':
            ledger.transition(ctx.root, ref, 'ManualTakeover',
                              reason=reason, at=at)
    except (ledger.LifecycleError, OSError, ValueError):
        # A mirror that cannot legally reach the verdict stays for the
        # next round; it is never evidence for a different outcome.
        pass


def is_terminal_gone(facts):
    terminal = facts.get('terminal')
    return isinstance(terminal, dict) and terminal.get('gone') is True


def _identity_matches_request(row, identity):
    if not isinstance(identity, dict) or identity.get('status') != 'verified':
        return False
    request = row.get('request') or {}
    explicit = request.get('autoEvolveCandidate') or {}
    return (identity.get('poolId') == row.get('poolId')
            and all(identity.get(k) == v for k, v in explicit.items())
            and all(identity[k] == request.get(k)
                    for k in ('agent', 'profile', 'modelId') if k in identity))


def _terminal_gone_settle(row, facts, attempt=None):
    """Confirmed missing terminal or exited process plus decisive evidence."""
    terminal = facts.get('terminal')
    lost = isinstance(terminal, dict) and (
        terminal.get('gone') is True or terminal.get('exited') is True)
    if not lost:
        return False
    agent_status = facts.get('agentStatus')
    if (isinstance(agent_status, dict) and agent_status.get('isRunningAgent') is True) \
            or terminal.get('agentRunning') is True:
        return False
    if row.get('identityStatus') == 'mismatch':
        return False
    request = row.get('request') or {}
    completion = facts.get('completion')
    mentor_failure = (isinstance(completion, dict)
                      and completion.get('verdict') == 'failed'
                      and str(completion.get('reason') or '').startswith('mentor_'))
    if (request.get('autoEvolveCandidate') or request.get('agent') == 'trae') and not mentor_failure:
        paired = (isinstance(attempt, dict)
                  and attempt.get('attemptId') == row.get('attemptId'))
        same_terminal = (
            paired
            and (attempt.get('worktree') or {}).get('terminalHandle')
            == terminal.get('handle')
        )
        if not (row.get('identityStatus') == 'verified'
                and same_terminal
                and _identity_matches_request(row, attempt.get('identity'))):
            return False
    identity = facts.get('identity')
    if isinstance(identity, dict):
        if identity.get('status') == 'mismatch' or any(
                key in identity and identity[key] != request.get(key)
                for key in ('agent', 'profile', 'modelId', 'poolId')):
            return False
    return isinstance(completion, dict) and completion.get('verdict') in (
        'ready', 'failed')


def _record_turn_hold(ctx, row, facts):
    """Persist the latest turn-evidence hold reason on the worktree receipt.

    A held attempt keeps its slot; the reason and the manual takeover path
    must be visible in tick reports and the health view instead of a silent
    stall (#433, legacy #353 attempts included). Written only when the
    reason changes, so steady-state rounds add no events.
    """
    hold = facts.get('turnEvidence')
    if not isinstance(hold, dict) or hold.get('ended') is True:
        return
    reason = hold.get('reason')
    if not isinstance(reason, str) or not reason:
        return
    known = row.get('worktree') or {}
    current = known.get('turnEvidenceHold')
    detail = hold.get('detail')
    record = {'reason': reason, 'at': ctx.clock()}
    if isinstance(detail, str) and detail:
        record['detail'] = detail
    if isinstance(current, dict) and current.get('reason') == reason \
            and current.get('detail') == record.get('detail'):
        return
    ctx.store.record_launch(row['attemptId'], {'status': 'unconfirmed',
        'worktree': {**known, 'turnEvidenceHold': record}})


def _turn_end_evidence(ctx, row, attempt, request, facts):
    """Historical turn-end verdict when the live status cannot answer (#433).

    Read-only and reconcile-only: the verdict rides on ``facts`` for the
    report and the persisted hold record. The baseline itself is bound once
    at launch (``_bind_launch_turn``); reconciliation never creates or
    replaces it, so a later turn can never back-fill the binding.
    """
    if facts.get('error') or not isinstance(facts.get('agentStatus'), dict):
        return None
    if TURN_EVIDENCE_CAPABILITY not in ctx._status_capabilities():
        facts['turnEvidence'] = {'ended': False, 'reason': 'capability_absent'}
        return None
    handle = (facts.get('terminal') or {}).get('handle')
    if not handle:
        return None
    try:
        row_evidence = rpc.read_agent_turn_evidence(ctx.args, handle, ctx.transport)
    except (OSError, ValueError, KeyError, TypeError) as error:
        facts['turnEvidence'] = {'ended': False, 'reason': 'evidence_unavailable',
                                 'detail': getattr(error, 'code', None)
                                 or type(error).__name__}
        return None
    known = (row or {}).get('worktree') or {}
    baseline = known.get('turnBaseline')
    verdict = completion.turn_end_evidence(
        row_evidence, agent=request.get('agent'),
        worktree_id=(facts.get('workspace') or {}).get('id'),
        handle=handle,
        baseline=baseline if isinstance(baseline, dict) else None,
        at=ctx.clock())
    facts['turnEvidence'] = {key: verdict[key] for key in
                             ('ended', 'reason', 'endedAt', 'turnStartedAt',
                              'interrupted') if key in verdict}
    return verdict


def _mentor_completion_gate(ctx, row, attempt, facts, state, worker_lost):
    """Hold or fail a mentored attempt on its latest Mentor verdict (#594)."""
    if state is None:
        return 'proceed'
    if state.get('available') is not True:
        facts['mentorGate'] = 'unavailable'
        return 'hold'
    verdict = state.get('verdict')
    checkpoint = state.get('checkpoint')
    key = state.get('messageKey')
    summary = state.get('summary') or 'no summary'
    if verdict == 'stop':
        facts['completion'] = {
            'verdict': 'failed', 'reason': 'mentor_stopped',
            'detail': 'mentor_verdict=stop checkpoint=%s message=%s: %s'
                      % (checkpoint, key, summary[:400])}
        return 'settled'
    if (verdict == 'go' and checkpoint == 'pre-delivery'
            and state.get('pendingWorkerCheckpoint') is not True):
        return 'proceed'
    if worker_lost:
        facts['completion'] = {
            'verdict': 'failed', 'reason': 'mentor_checkpoint_incomplete',
            'detail': 'worker_terminal_lost verdict=%s checkpoint=%s message=%s'
                      % (verdict, checkpoint, key)}
        return 'settled'
    if verdict == 'escalate':
        facts['mentorGate'] = ('mentor_escalate_resolved'
                               if mentor.mentor_escalate_handled(attempt, key)
                               else 'mentor_escalate')
    elif state.get('pendingWorkerCheckpoint') is True:
        facts['mentorGate'] = 'mentor_checkpoint_pending'
    else:
        facts['mentorGate'] = 'pre_delivery_go_required'
    return 'hold'


def observe_completion(ctx, row, attempt, request, facts):
    """Read-only completion assessment; dry-run sees the same verdict."""
    state = (row['state'] if row is not None
             else (attempt['state'] if attempt is not None else None))
    # Paired scheduler rows: every live state is eligible, plus a
    # reconcile_blocked recovery candidate, because a turn that ended
    # while its identity was still unverified must still reach the normal
    # evidence-gated settlement once the identity verifies (#445). A
    # standalone rpc.py attempt has no scheduler row and therefore no
    # identity gate, so only its already-confirmed states may settle.
    if row is not None:
        if state not in ACTIVE and state != 'Blocked':
            return
    elif state not in ('Running', 'Validating'):
        return
    turn_end = None
    terminal_gone = row is not None and is_terminal_gone(facts)
    if request.get('agent') == 'trae' and terminal_gone:
        facts['turnEvidence'] = {'ended': False, 'reason': 'terminal_gone'}
        return
    ended = terminal_gone or completion.turn_ended(facts.get('agentStatus'))
    if not ended:
        # Fresh live activity (`working`/`permission`) always blocks
        # settlement — a stale `done` row must never override it. Only the
        # freshness-expired {isRunningAgent: true, status: null} shape may
        # fall back to verified historical hook evidence (#433).
        agent_status = facts.get('agentStatus')
        stale = (isinstance(agent_status, dict)
                 and agent_status.get('isRunningAgent') is True
                 and agent_status.get('status') is None)
        if not stale:
            return
    # Trae needs a bound Worker end event even on live idle or process exit.
    if request.get('agent') == 'trae' or not ended:
        turn_end = _turn_end_evidence(ctx, row, attempt, request, facts)
        if not (turn_end and turn_end.get('ended')):
            return
    if row is not None:
        mentor_state = mentor.observe_mentor_checkpoint(ctx, row)
        if mentor_state is not None:
            facts['mentor'] = mentor_state
            terminal = facts.get('terminal') or {}
            agent_status = facts.get('agentStatus') or {}
            worker_lost = (terminal.get('gone') is True
                           or agent_status.get('isRunningAgent') is False
                           or (terminal.get('exited') is True
                               and agent_status.get('isRunningAgent') is not True))
            if _mentor_completion_gate(ctx, row, attempt, facts,
                                       mentor_state, worker_lost) != 'proceed':
                return
    settle_info = ((row or {}).get('request') or request).get('settle') or {}
    if not isinstance(settle_info, dict):
        settle_info = {}
    workspace = facts.get('workspace') or {}
    path = workspace.get('path') or ((attempt or {}).get('worktree') or {}).get('path')
    archive = settle_info.get('archiveDir') or (attempt or {}).get('archiveDir')
    base = settle_info.get('baseBranch') or ((attempt or {}).get('baseline') or {}).get('sha')
    if not (path and archive and base):
        facts['completion'] = {'verdict': 'unavailable',
                               'reason': 'settle_context_missing'}
        return
    try:
        facts['completion'] = completion.assess(
            path, archive, base, at=ctx.clock(),
            attempt_id=request['attemptId'], agent=request.get('agent'),
            policy=ctx.policy)
        if turn_end:
            facts['turnEnd'] = {key: turn_end[key] for key in
                                ('endedAt', 'turnStartedAt', 'interrupted')
                                if key in turn_end}
        _record_development(ctx, facts, path=path, base=base, request=request)
    except (OSError, ValueError, TypeError, KeyError) as error:
        facts['completion'] = {'verdict': 'unknown', 'reason': 'assessment_error',
                               'detail': type(error).__name__}


def _record_development(ctx, facts, *, path, base, request):
    """Feed a decisive completion verdict to the scheduler as development
    completion, so an attempt whose turn ended before its identity
    verified can still reach Validating/Failed through the normal
    evidence-gated settlement (#445). Identity verification stays the
    scheduler's own gate; this only reports what was observed."""
    packed = facts.get('completion')
    if not isinstance(packed, dict) or packed.get('verdict') not in ('ready', 'failed'):
        return
    head = (packed.get('change') or {}).get('headSha')
    if not isinstance(head, str):
        head = packed.get('headSha')
    if not isinstance(head, str) and path and base:
        try:
            head = completion.observe_change(
                path, base, at=ctx.clock(), attempt_id=request['attemptId'],
                agent=request.get('agent')).get('headSha')
        except (OSError, ValueError, TypeError, KeyError):
            head = None
    if isinstance(head, str) and ledger.SHA.fullmatch(head):
        facts['development'] = {'completed': True, 'changeSha': head}


def _review_gate(ctx, ref):
    report = evidence.status(ctx.root, ref['taskKey'], policy=ctx.policy)
    record = next((item for item in report.get('attempts') or []
                   if item.get('attemptId') == ref['attemptId']), None)
    gate = ((record or {}).get('gates') or {}).get('readyForReview') or {}
    return {'ok': gate.get('ok') is True, 'code': gate.get('code')}


def _record_verifications(ctx, ref, values, at):
    record = next((item for item in ledger.read_attempts(ctx.root, ref['taskKey'])
                   if item['attemptId'] == ref['attemptId']), None)
    existing = {entry.get('sha256') for entry in
                ((record or {}).get('evidence') or {}).get('verification') or []}
    for value in values:
        normalized = evidence.validate_verification(value)
        sha = ledger.digest(ledger.canonical(normalized) + b'\n')
        if sha in existing:
            continue
        evidence.record_verification(ctx.root, ref, value, at=at, policy=ctx.policy)
        existing.add(sha)


def settle_completion(ctx, row, attempt, facts, *, task_key=None):
    """Drive the attempt to ReadyForReview or Failed, once.

    Evidence-gated order: the ledger records change/verification first and
    its own gate decides; when a scheduler row is paired, its settlement
    evidence is then derived from the ledger outcome, never from caller
    claims. Every step is idempotent so a mid-write crash is finished by
    the next round.
    """
    packed = facts.get('completion')
    if not isinstance(packed, dict) or packed.get('verdict') not in ('ready', 'failed'):
        return
    if attempt is None:
        return
    if row is not None and attempt.get('attemptId') != row['attemptId']:
        return
    aid = row['attemptId'] if row is not None else attempt['attemptId']
    tkey = row['taskKey'] if row is not None else task_key
    if not tkey:
        return
    ref = {'taskKey': tkey, 'attemptId': aid}
    at = ctx.clock()
    if row is not None:
        sched = ctx.store.attempt(aid)
        if sched is None or sched['state'] not in ('Running', 'Validating', 'ReadyForReview'):
            return
    try:
        lstate = ledger.attempt_state(ctx.root, ref)
    except (OSError, ValueError):
        # A transient or unreadable ledger leaves the attempt for the next
        # round; it is never evidence for a failure verdict.
        return
    if lstate in ('Starting', 'Unconfirmed', 'Blocked'):
        # The scheduler row is authoritative and already past these states
        # (e.g. a partial write left the ledger mirror behind); walk the
        # ledger along its own legal edges before the evidence gates run.
        try:
            if lstate == 'Starting':
                ledger.mark_unconfirmed(ctx.root, ref, 'launch_outcome_unknown', at=at)
                lstate = ledger.attempt_state(ctx.root, ref)
            if lstate == 'Unconfirmed':
                ledger.transition(ctx.root, ref, 'Reconciling',
                                  reason='reconcile_started', at=at)
                lstate = ledger.attempt_state(ctx.root, ref)
            if lstate == 'Blocked':
                ledger.transition(ctx.root, ref, 'Reconciling',
                                  reason='reconcile_resumed',
                                  evidence={'source': 'original attempt'}, at=at)
                lstate = 'Reconciling'
        except (ledger.LifecycleError, OSError, ValueError):
            return
    change = packed.get('change') or {}
    head = change.get('headSha')
    fail_reason = None

    if packed['verdict'] == 'ready' and lstate != 'ReadyForReview':
        try:
            if lstate in ('Running', 'Reconciling'):
                evidence.record_change(ctx.root, ref, change, at=at, policy=ctx.policy)
            if ledger.attempt_state(ctx.root, ref) == 'Validating':
                _record_verifications(ctx, ref, packed.get('verifications') or [], at)
            gate = _review_gate(ctx, ref)
            if gate['ok']:
                if ledger.attempt_state(ctx.root, ref) == 'Validating':
                    evidence.submit_for_review(ctx.root, ref, at=at, policy=ctx.policy)
            else:
                fail_reason = gate['code'] or 'verification_gate_failed'
        except ledger.LifecycleError as error:
            fail_reason = error.code
        except (OSError, ValueError):
            return
    elif packed['verdict'] == 'failed':
        fail_reason = packed.get('reason') or 'completion_evidence_invalid'

    try:
        lfinal = ledger.attempt_state(ctx.root, ref)
    except (OSError, ValueError):
        return
    if fail_reason and lfinal == 'Reconciling':
        # Failed has no direct Reconciling edge; mirror the resume through
        # Running, the same hop a live attempt would have taken.
        try:
            ledger.transition(ctx.root, ref, 'Running',
                              reason='reconcile_resumed',
                              evidence={'source': 'original attempt'}, at=at)
            lfinal = ledger.attempt_state(ctx.root, ref)
        except (ledger.LifecycleError, OSError, ValueError):
            pass
    if fail_reason and lfinal in ('Running', 'Validating'):
        try:
            ledger.transition(ctx.root, ref, 'Failed', reason=fail_reason,
                              detail=packed.get('detail'), at=at)
            lfinal = ledger.attempt_state(ctx.root, ref)
        except (ledger.LifecycleError, OSError, ValueError):
            pass
    packed['settled'] = lfinal

    if row is None:
        return

    try:
        current = ctx.store.attempt(aid)['state']
        if lfinal == 'ReadyForReview':
            if current == 'Running':
                ctx.store.settle(aid, 'Validating', reason='development_completed',
                                  evidence={'changeSha': head,
                                            'developmentCompleted': True}, at=at)
                current = ctx.store.attempt(aid)['state']
            if current == 'Validating':
                ctx.store.settle(aid, 'ReadyForReview', reason='verification_passed',
                                  evidence={'changeSha': head, 'verificationSha': head,
                                            'verificationPassed': True}, at=at)
        elif lfinal == 'Failed' and current in ('Running', 'Validating'):
            reason = fail_reason or (attempt.get('failure') or {}).get('code') \
                or 'completion_failed'
            # A deterministic completion verdict never earns an automatic
            # retry: record the denial explicitly (issue #823).
            ctx.store.settle(aid, 'Failed', reason=reason,
                              detail=packed.get('detail'),
                              allow_auto_retry=False, at=at)
    except scheduler.SchedulerError as error:
        packed['settledError'] = error.code
