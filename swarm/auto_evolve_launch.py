"""Commit inputs and guarded worktree launch for the selected candidate."""

from __future__ import annotations

from argparse import Namespace
from dataclasses import dataclass

import auto_evolve_completion as completion
import auto_evolve_lifecycle as ledger
import auto_evolve_scheduler as scheduler
import auto_evolve_mentor as mentor
from auto_evolve_mentor import confirm_bootstrap_ready, launch_mentor_pair
from auto_evolve_tick_rpc import TURN_EVIDENCE_CAPABILITY, RpcError, blocking_stops, rpc


@dataclass
class LaunchCandidate:
    """Published after all candidate checks. Only commit_prepare adds Mentor context."""

    params: dict
    admission: dict
    baseline: dict
    auth: dict
    repo: dict
    task_text: str
    mentor_context: dict | None = None


def create_args(ctx, request):
    mentor_candidate = request.get('mentor') if isinstance(request.get('mentor'), dict) else {}
    return Namespace(**{**vars(ctx.args), 'method': 'worktree.create', 'timeout': 600,
                        'auto_refill': True,
                        'launch_mode': request.get('launchMode') or 'single',
                        'worker_pool': request.get('workerPool') or request.get('poolId'),
                        'mentor_pool': request.get('mentorPool')
                        or mentor_candidate.get('poolId'),
                        'degraded_to_single': request.get('degradedToSingle') is True,
                        'degradation_reason': request.get('degradationReason'),
                        'worker_agent': request.get('workerAgent') or request.get('agent'),
                        'mentor_agent': request.get('mentorAgent')
                        or mentor_candidate.get('agent'),
                        'authorization_version': request['authorizationVersion'],
                        'archive_dir': (request.get('settle') or {}).get('archiveDir')})


def _bind_launch_turn(ctx, result, *, agent):
    """Bind the fresh launch's first hook turn while the terminal is provably new.

    Runs inside the launch window, right after the create/delivery/identity
    verification: the worktree and terminal were just made for this attempt,
    so any usable hook row on them is the launch's first turn — a fast
    finisher's `done` binds exactly like a still-running `working` row, and
    no later turn can ever back-fill the baseline (#433). The baseline rides
    on the worktree receipt the launch outcome persists. Best-effort: a
    missing capability, absent row or refused read leaves no baseline, and
    the attempt then only ever holds on unverifiable evidence.
    """
    capabilities = (ctx.snapshot or {}).get('capabilities')
    if not isinstance(capabilities, list) \
            or TURN_EVIDENCE_CAPABILITY not in capabilities:
        return
    handle = result.get('agentTerminalHandle')
    tree = result.get('worktree')
    worktree_id = tree.get('id') if isinstance(tree, dict) else None
    if not (isinstance(handle, str) and handle
            and isinstance(worktree_id, str) and worktree_id):
        return
    try:
        evidence = rpc.read_agent_turn_evidence(ctx.args, handle, ctx.transport)
    except (OSError, ValueError, KeyError, TypeError):
        return
    baseline = completion.first_turn_baseline(
        evidence, agent=agent, worktree_id=worktree_id, handle=handle,
        at=ctx.clock())
    if baseline is not None and isinstance(tree, dict):
        result['worktree'] = {**tree, 'turnBaseline': baseline}


def _confirm_mentored_delivery(ctx, args, params, response, result, receipt):
    """Request-scoped delivery verdict for an active mentored pair (#706).

    Returns ``(delivery, formal_started)`` or None when the pair degraded or
    carries no workerTask watch record — the caller then keeps the pane-level
    ``confirm_delivery`` poll. For an active pair the formal prompt's own
    durable receipt is the only start evidence: a bootstrap turn or stale
    pane status can never satisfy it. One bounded observation replay runs
    before the verdict is fixed.
    """
    task = receipt.get('workerTask') if isinstance(receipt, dict) else None
    if receipt.get('status') != 'active' or not isinstance(task, dict):
        return None
    if task.get('status') != 'started':
        prompt, _error = mentor.replay_worker_task(ctx, ctx.transport, task)
        if mentor.prompt_turn_started(prompt):
            task['status'] = 'started'
            task['stages'] = list(prompt.get('stages') or [])
            task['observedAt'] = int(ctx.clock())
            task['replays'] = int(task.get('replays') or 0) + 1
            task['lastReplayAt'] = int(ctx.clock())
    started = task.get('status') == 'started'
    delivery = {
        'verdict': 'development_started' if started else 'launch_unconfirmed',
        'reason': 'formal_turn_started' if started else 'formal_turn_unconfirmed',
        'evidence': {
            'reason': 'formal_turn_started' if started else 'formal_turn_unconfirmed',
            'agentHandle': result.get('agentTerminalHandle'),
            'workerTask': {key: task.get(key) for key in (
                'requestId', 'promptRequestId', 'sentAt', 'observedAt',
                'stages', 'status', 'replaySafe', 'processIncarnation',
                'generation', 'ptyId', 'incarnationId')},
        },
    }
    rpc.require(not rpc.record_delivery(args, params, delivery),
                'delivery_record_failed')
    return delivery, started


def launch(ctx, candidate, request):
    mentored = request.get('launchMode') == 'mentored' \
        and isinstance(request.get('mentor'), dict)
    args = create_args(ctx, request)
    params = candidate.params
    ref = ledger.attempt_ref(params)
    response = {}
    delivery = None

    def guarded(metadata, runtime, method, payload, timeout, **kwargs):
        current = ctx.store.authorization()
        expires = ctx.snapshot['authorization'].get('expiresAt') or candidate.auth['deadlineAt']
        rpc.require(current and current['authId'] == request['authId']
                    and ctx.clock() < min(expires, current['deadlineAt'])
                    and current['startsUsed'] <= current['maxStarts']
                    and ctx.store.attempt(request['attemptId'])['state'] == 'Starting'
                    and not blocking_stops(ctx.store.active_stops(), request),
                    'launch_gate_changed')
        return ctx.transport(metadata, runtime, method, payload, timeout, **kwargs)

    try:
        response = rpc._send_create(args, params, guarded, candidate.admission,
                                    baseline=candidate.baseline, committed=True)
        rpc.require(response.get('ok') is True, response.get('reason', 'workspace_create_failed'))
        result = response.get('result')
        if mentored:
            # The bootstrap prompt only asks for a short acknowledgement, so
            # confirm_delivery's turn wait cannot judge it (issue #576);
            # delivery is confirmed after the real Worker prompt is sent.
            confirm_bootstrap_ready(ctx, args, response)
        else:
            delivery = rpc.confirm_delivery(args, params, response, ctx.transport,
                                            ctx.monotonic, ctx.sleep)
            rpc.require(not rpc.record_delivery(args, params, delivery),
                        'delivery_record_failed')
        mentored_delivery = None
        formal_started = True
        if mentored and isinstance(result, dict):
            receipt = launch_mentor_pair(ctx, candidate, request, args, guarded, result)
            worktree = result.get('worktree')
            if isinstance(worktree, dict):
                result['worktree'] = {**worktree, 'mentor': receipt}
            mentored_delivery = _confirm_mentored_delivery(
                ctx, args, params, response, result, receipt)
            if mentored_delivery is None:
                # Degraded pair or a receipt without the formal-prompt watch
                # record: the pane-level turn poll remains the only evidence.
                delivery = rpc.confirm_delivery(args, params, response, ctx.transport,
                                                ctx.monotonic, ctx.sleep)
                rpc.require(not rpc.record_delivery(args, params, delivery),
                            'delivery_record_failed')
            else:
                delivery, formal_started = mentored_delivery
        identity = rpc.verify_refill(args, params, response, ctx.transport,
                                      ctx.monotonic, ctx.sleep)
        rpc.require(all(identity.get(k, request[k]) == request[k]
                        for k in ('agent', 'profile', 'modelId')), 'identity_mismatch')
        ledger_state = ledger.attempt_state(
            ctx.root, ledger.attempt_ref(params))
        if mentored_delivery is None:
            rpc.require(ledger_state == 'Running', 'identity_record_failed')
        else:
            # An unconfirmed formal turn records an honest
            # launch_unconfirmed delivery, which parks the ledger at
            # Unconfirmed until _promote_ledger_running below.
            rpc.require(ledger_state in ('Running', 'Unconfirmed'),
                        'identity_record_failed')
        if isinstance(result, dict):
            _bind_launch_turn(ctx, result, agent=request.get('agent'))
        if mentored_delivery is not None and not formal_started:
            # The pair and the accepted prompt are proven; only the
            # formal turn is unconfirmed, and the per-tick watch owns it
            # (issue #706). Land the attempt Running — holding its slot —
            # with the honest unconfirmed delivery on record, and mirror
            # the scheduler verdict into the ledger so the watch's
            # NeedsDecision escalation is reachable.
            mentor.promote_ledger_running(
                ctx, request,
                {'source': 'auto_evolve_launch', 'formalTurn': 'pending',
                 'identity': identity})
            try:
                ledger.record_attempt_evidence(
                    ctx.root, ref, 'delivery',
                    (delivery.get('evidence') or {}))
            except (ledger.LifecycleError, OSError, ValueError):
                pass
            bound_worktree = result.get('worktree')
            return {'status': 'started', 'reason': None,
                    'worktree': ({**bound_worktree,
                                  'agentTerminalHandle': result.get('agentTerminalHandle')}
                                 if isinstance(bound_worktree, dict) else None),
                    'identity': identity, 'delivery': delivery,
                    'launchReceipt': result.get('launchReceipt'),
                    'evidence': {'formalTurn': 'pending'}}
        return {**response, 'delivery': delivery, 'identity': identity}
    except (ValueError, OSError, KeyError, TypeError) as error:
        reason = getattr(error, 'code', None) or (
            str(error) if isinstance(error, RpcError) else 'launch_outcome_unknown')
        rpc.mark_unconfirmed(args, params, reason)
        if isinstance(error, rpc.LaunchUnconfirmed):
            ledger.record_attempt_evidence(ctx.root, ref, 'delivery', error.details)
        if isinstance(error, (rpc.AgentNotStarted, rpc.LaunchReceiptMismatch)):
            recorded = ledger.read_attempt_evidence(ctx.root, ref, 'response')
            response = recorded if isinstance(recorded, dict) else {}
        result = response.get('result') or {}
        if isinstance(result, dict):
            _bind_launch_turn(ctx, result, agent=request.get('agent'))
        # A pending window expiry is absent evidence, not a contradiction:
        # the attempt stays Unconfirmed with its claim and the pool open, so
        # reconciliation can still verify it (issue #317).
        if reason.startswith(('identity_mismatch', 'auto_launch_identity_not_verified',
                              'launch_receipt_mismatch')):
            ctx.store.pause(scope='pool', target=request['poolId'],
                             code='config_mismatch', reason=reason)
        return {'status': 'unconfirmed', 'reason': reason, 'delivery': delivery,
                'worktree': scheduler.normalize_launch_outcome(response)['worktree'],
                'launchReceipt': result.get('launchReceipt')}
