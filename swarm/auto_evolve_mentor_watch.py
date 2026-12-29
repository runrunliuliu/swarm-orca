"""First-plan-gate supervision for mentored pairs (issue #706).

The formal Worker prompt is a durable ``terminal.send`` mutation whose own
requestId receipt — never a pane-level turn status — proves the start. This
watch persists its timing on ``worktree.mentor.workerTask`` and, once per
tick, confirms a late ``turn_started`` by observation-only replay, reminds
the Mentor through the pair mailbox when the first plan-gate is late, and
falls back to a NeedsDecision card when the start stays unprovable or the
Mentor stays silent. It never resends the prompt body and never sends Enter:
the host's stage vocabulary cannot prove "accepted but unsubmitted", so the
only safe recovery is observation plus escalation.
"""

import auto_evolve_lifecycle as ledger
import auto_evolve_ops as ops
import auto_evolve_mentor as mentor
from auto_evolve_tick_rpc import RpcError

MAX_TASK_REPLAYS = 12
MAX_NUDGE_ATTEMPTS = 3
MENTOR_NUDGE_SUBJECT = 'mentor-watch: first checkpoint overdue'


def _active_pair(row):
    known = row.get('worktree') if isinstance(row, dict) else None
    receipt = known.get('mentor') if isinstance(known, dict) else None
    if not (isinstance(receipt, dict) and receipt.get('status') == 'active'):
        return None, None
    task = receipt.get('workerTask')
    if not isinstance(task, dict):
        return None, None
    return known, (receipt, task)


def _persist(ctx, row, receipt, task):
    """Write the watch record back onto the scheduler worktree receipt.

    The reconcile row predates this tick's settle/recycle writes, so the
    merge base is re-read: a stale copy would erase receipts like
    ``mentorRecycle`` that landed earlier in the same tick.
    """
    current = ctx.store.attempt(row['attemptId']) or row
    known = current.get('worktree') or {}
    fresh = known.get('mentor') if isinstance(known.get('mentor'), dict) else receipt
    mentor_receipt = dict(fresh)
    mentor_receipt['workerTask'] = task
    ctx.store.record_launch(
        row['attemptId'],
        {'status': 'unconfirmed',
         'worktree': {**known, 'mentor': mentor_receipt}},
        at=ctx.clock())


def _plan_gate_seen(state):
    """First plan-gate proven by a pending Worker post or a Mentor verdict."""
    if state.get('pendingWorkerCheckpointName') == 'plan-gate':
        return True
    return state.get('verdict') is not None \
        and state.get('checkpoint') in mentor.MENTOR_CHECKPOINTS


def _worker_instance(ctx, known, task):
    """'match' | 'changed' | 'unproven' | 'unreadable' for the recorded PTY."""
    wid = known.get('id')
    handle = task.get('handle')
    if not (isinstance(wid, str) and wid and isinstance(handle, str) and handle):
        return 'unproven'
    try:
        listing = ctx.read('terminal.list', {'worktree': 'id:' + wid, 'limit': 100})
    except (OSError, ValueError, KeyError, TypeError, RpcError):
        return 'unreadable'
    terminals = listing.get('terminals')
    if not isinstance(terminals, list):
        return 'unreadable'
    current = next((t for t in terminals
                    if isinstance(t, dict) and t.get('handle') == handle), None)
    if current is None:
        return 'changed'
    recorded_pty = task.get('ptyId')
    recorded_inc = task.get('incarnationId')
    if not (isinstance(recorded_pty, str) and recorded_pty):
        return 'unproven'
    if current.get('ptyId') != recorded_pty:
        return 'changed'
    if isinstance(recorded_inc, str) and recorded_inc \
            and current.get('incarnationId') != recorded_inc:
        return 'changed'
    return 'match'


def _decision_authorization(ctx):
    auth = ctx.store.authorization() or {}
    valid_until = auth.get('deadlineAt')
    if type(valid_until) is not int or valid_until <= ctx.clock():
        return None
    return valid_until


def _escalation_card(entry, request, known, receipt, task, condition, wait_ms):
    aid = request['attemptId']
    issue = request.get('issue') if request.get('issue') is not None else entry.get('issue')
    started = task.get('status') == 'started'
    last_receipt = {
        'requestId': task.get('requestId'),
        'promptRequestId': task.get('promptRequestId'),
        'stages': task.get('stages'),
        'status': task.get('status'),
        'observedAt': task.get('observedAt'),
        'lastReplayError': task.get('lastReplayError'),
    }
    if condition == 'start_unprovable':
        headline = ('The formal task prompt for mentored attempt %s on issue '
                    '#%s cannot be proven to have started: the worker '
                    'terminal instance changed or the host lacks durable '
                    'prompt evidence.' % (aid, issue))
        impact = ('The mentored pair is paused because the Worker formal '
                  'prompt start is unprovable and the control plane refuses '
                  'to write to an uncertain terminal.')
    else:
        headline = ('Mentored attempt %s on issue #%s sent its formal task '
                    'prompt %d ms ago and no first plan-gate checkpoint has '
                    'arrived; the Mentor was asked to verify the Worker and '
                    'did not resolve it.' % (aid, issue, wait_ms))
        impact = ('The mentored pair keeps holding its execution slot while '
                  'the first checkpoint supervision window runs out.')
    return (
        headline + ' Continue keeps observing the pair; takeover or cancel '
        'stop the attempt through the existing controls.',
        {
            'type': 'mentor_startup',
            'recommended': 'continue',
            'impact': impact,
            'consequence': (
                'Continuing returns the attempt to Running and resumes '
                'observation with a fresh window; leaving the card '
                'unresolved keeps it in NeedsDecision and preserves the '
                'pair and slot.'),
            'evidence': (
                'workerTask status=%s stages=%s sentAt=%s observedAt=%s '
                'lastReplayError=%s nudge=%s'
                % (task.get('status'), task.get('stages'), task.get('sentAt'),
                   task.get('observedAt'), task.get('lastReplayError'),
                   task.get('nudge'))),
            'rollback': (
                'Use takeover or cancel on this attempt if the pair should '
                'stop instead of continuing.'),
            'reversibility': 'reversible',
            'comparison': {
                'continue': {
                    'benefit': ('Resumes per-tick supervision of the formal '
                                'prompt start and first plan-gate without '
                                'restarting or duplicating the prompt.'),
                    'cost': ('Requires the operator to keep watching; the '
                             'same anomaly may raise this card again after '
                             'a fresh window.'),
                    'risk': ('If the Worker never starts, the attempt holds '
                             'its slot until takeover, cancel or a later '
                             'card resolution.'),
                },
            },
            'context': {
                'worktreeId': known.get('id'),
                'terminalHandle': task.get('handle'),
                'mentorHandle': receipt.get('mentorHandle'),
                'mentorRunId': receipt.get('runId'),
                'workerTaskRequestId': task.get('requestId'),
                'workerTaskStatus': task.get('status'),
                'formalTurnStarted': started,
                'lastReceipt': last_receipt,
                'condition': condition,
            },
        })


def _request_startup_decision(ctx, entry, row, attempt, request, known,
                              receipt, task, condition, wait_ms):
    aid = request['attemptId']
    ref = {'taskKey': entry['taskKey'], 'attemptId': aid}
    if not (attempt and attempt.get('attemptId') == aid
            and attempt.get('state') == 'Running'):
        return False
    # A deferred formal turn may still sit at Unconfirmed in the ledger;
    # the scheduler row is authoritative Running, so mirror it first.
    mentor.promote_ledger_running(
        ctx, request, {'source': 'mentor_watch', 'condition': condition})
    if ledger.attempt_state(ctx.root, ref) != 'Running':
        return False
    if (ctx.store.attempt(aid) or {}).get('state') != 'Running':
        return False
    valid_until = _decision_authorization(ctx)
    if valid_until is None:
        return False
    question, card = _escalation_card(entry, request, known, receipt, task,
                                      condition, wait_ms)
    try:
        ops.request_decision(
            ctx.root, aid, question=question, options=['continue'],
            valid_until=valid_until, task_key=entry['taskKey'],
            at=ctx.clock(), card=card)
    except ops.OpsError:
        return False
    task['decision'] = {'key': condition, 'at': int(ctx.clock())}
    return True


def _send_mentor_nudge(ctx, receipt, task, request, now):
    """One durable mailbox nudge to the Mentor; same requestId on retry."""
    mentor_handle = receipt.get('mentorHandle')
    run_id = receipt.get('runId')
    aid = request['attemptId']
    request_id = aid + '-mentor-nudge'
    prior = task.get('nudge') if isinstance(task.get('nudge'), dict) else {}
    attempts = int(prior.get('attempts') or 0) + 1
    if not (isinstance(mentor_handle, str) and mentor_handle
            and isinstance(run_id, str) and run_id):
        task['nudge'] = {'at': None, 'requestId': request_id, 'sent': False,
                         'attempts': attempts, 'error': 'mentor_identity_missing'}
        return
    started = task.get('status') == 'started'
    focus = ('verify Worker progress' if started
             else 'verify whether the Worker formal task actually started')
    body = (
        'Auto-evolve mentor watch: mentored attempt %s sent its formal task '
        'prompt %d ms ago and no first plan-gate checkpoint has arrived. '
        'The formal prompt turn_started is %s. Please %s in the Worker '
        'terminal and report what you find through the pair mailbox; the '
        'control plane will escalate to the operator if this stays '
        'unresolved.' % (aid, now - int(task.get('sentAt') or now),
                         'confirmed' if started else 'unconfirmed', focus))
    try:
        response = mentor.send_mentor_nudge(
            ctx, ctx.transport, mentor_handle, run_id,
            subject=MENTOR_NUDGE_SUBJECT, body=body,
            request_id=request_id, thread_id=aid + '-mentor-watch')
    except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
        task['nudge'] = {'at': None, 'requestId': request_id, 'sent': False,
                         'attempts': attempts,
                         'error': getattr(error, 'code', None)
                         or type(error).__name__}
        return
    ok = isinstance(response, dict) and response.get('ok') is not False
    task['nudge'] = {'at': now if ok else None, 'requestId': request_id,
                     'sent': ok, 'attempts': attempts,
                     **({} if ok else {'error': 'nudge_refused'})}


def _latest_running_at(attempt):
    """Timestamp of the ledger's most recent transition into Running."""
    latest = None
    for event in (attempt or {}).get('transitions') or []:
        if event.get('to') == 'Running' and type(event.get('at')) is int:
            latest = event['at'] if latest is None else max(latest, event['at'])
    return latest


def tick(ctx, entry, row, attempt, request, facts):
    """Per-tick supervision for one ACTIVE mentored attempt (issue #706)."""
    if not (ctx.execute and ctx.store is not None and isinstance(row, dict)):
        return
    if request.get('launchMode') != 'mentored':
        return
    if request.get('runtimeId') != ctx.args.runtime_id:
        # A runtime restart adopts the row through the same recovery record
        # _escalate_mentor honors; without it the watch stays off (#706).
        from auto_evolve_reconcile import _runtime_adopted
        if not _runtime_adopted(ctx, row):
            return
    known, pair = _active_pair(row)
    if pair is None:
        return
    sched = ctx.store.attempt(row['attemptId']) or {}
    if sched.get('state') not in ('Starting', 'Unconfirmed', 'Reconciling',
                                  'Running'):
        return
    receipt, task = pair
    now = int(ctx.clock())
    config = mentor.mentor_watch_config(request.get('mentorWatch'))
    observe_ms = config['startupObserveMs']
    checkpoint_ms = config['firstCheckpointMs']
    changed = False

    # A recorded plan-gate (or any later Mentor verdict) ends the watch.
    if isinstance(task.get('planGate'), dict):
        return

    # The pair inbox is read here, not only at turn end: a Mentor reply to
    # the nudge must be visible while the Worker turn never started (#706).
    state = mentor.observe_mentor_checkpoint(ctx, row)
    if isinstance(state, dict) and state.get('available') is True:
        if _plan_gate_seen(state):
            task['planGate'] = {'at': now,
                                'evidence': state.get('pendingWorkerCheckpointName')
                                or state.get('checkpoint')}
            if task.get('status') != 'started':
                task['status'] = 'started'
            _persist(ctx, row, receipt, task)
            return
        if state.get('verdict') == 'escalate' \
                and facts.get('mentorGate') != 'mentor_escalate' \
                and not mentor.mentor_escalate_handled(
                    attempt, state.get('messageKey')):
            facts['mentor'] = state
            facts['mentorGate'] = 'mentor_escalate'

    sent_at = task.get('sentAt')
    elapsed = now - sent_at if type(sent_at) is int else 0

    # Without durable prompt evidence the start can never be proven, so the
    # watch marks it unprovable at once instead of writing anywhere (#706).
    if task.get('status') == 'pending' and task.get('replaySafe') is not True:
        task['status'] = 'unknown'
        task['lastReplayError'] = 'replay_unsafe'
        changed = True

    # Terminal instance proof gates every replay: a changed instance marks
    # the start unprovable, an unproven one can never be written into, and
    # an unreadable listing only skips this tick's replay — the next tick
    # re-reads it (issue #706).
    instance = None
    if task.get('status') == 'pending':
        instance = _worker_instance(ctx, known, task)
        if instance == 'changed':
            task['status'] = 'unknown'
            task['lastReplayError'] = 'terminal_instance_changed'
            changed = True
        elif instance == 'unproven':
            task['status'] = 'unknown'
            task['lastReplayError'] = 'terminal_instance_unproven'
            changed = True

    # Bounded observation-only replays confirm a late turn_started for this
    # requestId; the host never resends the body on a durable replay. Every
    # replay — the first anchored at sentAt — is paced by observe_ms.
    if task.get('status') == 'pending' and instance == 'match' \
            and type(sent_at) is int:
        last = task.get('lastReplayAt')
        anchor = last if type(last) is int else sent_at
        if now - anchor >= observe_ms \
                and int(task.get('replays') or 0) < MAX_TASK_REPLAYS:
            prompt, error = mentor.replay_worker_task(ctx, ctx.transport, task)
            task['replays'] = int(task.get('replays') or 0) + 1
            task['lastReplayAt'] = now
            task['lastReplayError'] = error
            if prompt is not None:
                task['stages'] = list(prompt.get('stages')
                                      or task.get('stages') or [])
                task['observedAt'] = now
                if prompt.get('observation') == 'incarnation_replaced':
                    task['status'] = 'unknown'
                elif mentor.prompt_turn_started(prompt):
                    task['status'] = 'started'
            changed = True

    # A start that can never be proven escalates once; a merely late first
    # plan-gate nudges the Mentor once, then escalates if unanswered.
    condition = None
    if task.get('status') == 'unknown':
        condition = 'start_unprovable'
    elif type(sent_at) is int and elapsed >= checkpoint_ms:
        condition = 'no_plan_gate'
    if condition is None:
        if changed:
            _persist(ctx, row, receipt, task)
        return

    nudge = task.get('nudge') if isinstance(task.get('nudge'), dict) else {}
    nudge_sent = nudge.get('sent') is True and type(nudge.get('at')) is int
    nudge_failed = nudge.get('sent') is False \
        and int(nudge.get('attempts') or 0) >= MAX_NUDGE_ATTEMPTS
    if condition == 'no_plan_gate' and not nudge_sent and not nudge_failed:
        _send_mentor_nudge(ctx, receipt, task, request, now)
        changed = True
        nudge = task.get('nudge') if isinstance(task.get('nudge'), dict) else {}
        nudge_sent = nudge.get('sent') is True and type(nudge.get('at')) is int
        nudge_failed = nudge.get('sent') is False \
            and int(nudge.get('attempts') or 0) >= MAX_NUDGE_ATTEMPTS

    decision = task.get('decision') if isinstance(task.get('decision'), dict) else {}
    already_carded = decision.get('key') == condition
    # A card already raised gets a fresh full window anchored at the later
    # of its own timestamp and the attempt's most recent return to Running
    # (an operator 'continue'), so a long NeedsDecision wait cannot re-card
    # on the very next tick (issue #706).
    anchor = max(int(decision.get('at') or 0),
                 _latest_running_at(attempt) or 0)
    window_over = bool(anchor) and now - anchor >= checkpoint_ms
    if condition == 'start_unprovable':
        escalate = not already_carded or window_over
    elif already_carded:
        escalate = window_over
    elif nudge_failed:
        escalate = True
    else:
        nudge_wait_over = nudge_sent and now - nudge['at'] >= checkpoint_ms
        escalate = nudge_wait_over
    if escalate and _request_startup_decision(
            ctx, entry, row, attempt, request, known, receipt, task,
            condition, elapsed):
        changed = True
    if changed:
        _persist(ctx, row, receipt, task)
