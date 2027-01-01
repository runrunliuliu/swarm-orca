"""Mentor bootstrap, pair delivery, single-writer fallback and teardown."""

import re

import auto_evolve_lifecycle as ledger
import auto_evolve_delivery_queue as delivery_queue
from auto_evolve_prompts import mentored_degraded_prompt, mentored_mentor_prompt, mentored_worker_prompt
from auto_evolve_tick_rpc import RpcError, complete, rpc

# Host capability for managed prompt receipts on `terminal.send` (issue #586):
# a host that advertises it always returns `send.prompt` for an `agentPrompt`
# send, so a missing receipt is a failed delivery, not an older host's silence.
PROMPT_DELIVERY_CAPABILITY = 'terminal.prompt-delivery.v1'
# `terminal.wait --for tui-idle` is the host's own composer-readiness verdict;
# the bounds mirror the startup-followup runner's two-attempt/60s window (#586).
MENTOR_TUI_IDLE_WAIT_ATTEMPTS = 2
MENTOR_TUI_IDLE_WAIT_TIMEOUT_MS = 60_000
MENTOR_INBOX_LIMIT = 200
MENTOR_VERDICTS = frozenset({'go', 'revise', 'stop', 'escalate'})
MENTOR_CHECKPOINTS = frozenset(
    {'plan-gate', 'milestone', 'stuck-scope', 'pre-delivery'})
# Strict full-line headers: a verdict is only the body's leading
# `verdict: <name>` / `checkpoint: <name>` pair, never prose or a quote.
MENTOR_VERDICT_LINE = re.compile(r'verdict:\s*([A-Za-z]+)\s*$', re.IGNORECASE)
MENTOR_CHECKPOINT_LINE = re.compile(
    r'checkpoint:\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*$', re.IGNORECASE)
# Terminal scheduler states whose mentored pair still owes a Mentor recycle.
# ReadyForReview and ManualTakeover stay live for review/delivery (#617).
# Accepted stays live until delivery, worktree teardown, or UI pair release
# is proven (#628); Failed, Rejected and Cancelled recycle immediately.
MENTOR_IMMEDIATE_RECYCLE_STATES = frozenset({
    'Failed', 'Rejected', 'Cancelled'})
MENTOR_RECYCLE_STATES = MENTOR_IMMEDIATE_RECYCLE_STATES | {'Accepted'}
WORKTREE_GONE_CODES = frozenset({
    'selector_not_found', 'worktree_not_found', 'not_found'})

# First-plan-gate supervision thresholds for a mentored pair (issue #706):
# how long the formal prompt's own receipt may lack `turn_started` before the
# start counts as unconfirmed-observed, and how long the first plan-gate may
# be missing before the Mentor is asked to verify the Worker.
DEFAULT_STARTUP_OBSERVE_MS = 30_000
DEFAULT_FIRST_CHECKPOINT_MS = 180_000
MENTOR_WATCH_CONFIG_BOUNDS = {
    'startupObserveMs': (5_000, 600_000),
    'firstCheckpointMs': (30_000, 3_600_000)}


def mentor_watch_config(value):
    """Validated ``mentorWatch`` thresholds; defaults when absent or invalid."""
    source = value if isinstance(value, dict) else {}
    config = {}
    for key, default in (('startupObserveMs', DEFAULT_STARTUP_OBSERVE_MS),
                         ('firstCheckpointMs', DEFAULT_FIRST_CHECKPOINT_MS)):
        low, high = MENTOR_WATCH_CONFIG_BOUNDS[key]
        item = source.get(key, default)
        config[key] = item if type(item) is int and low <= item <= high else default
    return config


def _refusal_reason(response, fallback):
    """Keep a refused RPC's own code in evidence instead of a bare fallback token (#560)."""
    error = response.get('error') if isinstance(response, dict) else None
    code = error.get('code') if isinstance(error, dict) else None
    if not (isinstance(code, str) and code.strip()):
        return fallback
    data = error.get('data')
    reason = data.get('reason') if isinstance(data, dict) else None
    if isinstance(reason, str) and reason.strip():
        return '%s:%s:%s' % (fallback, code, reason)
    return '%s:%s' % (fallback, code)


def _invoke(ctx, invoke, method, params, timeout, **kwargs):
    return invoke(ctx.args.metadata, ctx.args.runtime_id, method, params, timeout,
                  **kwargs)


def _send_agent_prompt(ctx, invoke, handle, text, timeout, *,
                       wait_submit_ms=None, request_id=None):
    """Deliver one agent prompt and require the host's accepted receipt.

    Returns ``(prompt, params, mutation)``: the prompt-delivery receipt dict
    (or None), the exact ``terminal.send`` params sent, and the host's
    durable-mutation receipt when the send carried an
    ``orchestrationRequestId`` — the proof that replaying it is
    observation-only (issue #706). A host advertising
    `terminal.prompt-delivery.v1` must always return one, so a missing
    receipt there is a refused delivery, not an older host's silence — the
    swallowed-paste bug this guards against (#586).
    """
    wait_ms = int(wait_submit_ms) if wait_submit_ms is not None \
        else int(min(ctx.args.delivery_timeout, 120.0) * 1000)
    params = {'terminal': handle, 'text': text, 'enter': True,
              'agentPrompt': True, 'waitSubmitMs': wait_ms}
    response = _invoke(
        ctx, invoke, 'terminal.send', params,
        # The settled path observes for up to waitSubmitMs; the socket
        # deadline must outlive that window or the call dies as
        # runtime_timeout before the receipt can arrive (#586).
        min(600.0, max(timeout, wait_ms / 1000.0 + 15.0)),
        **({'orchestration_request_id': request_id} if request_id else {}))
    rpc.require(isinstance(response, dict) and response.get('ok') is not False,
                'agent_prompt_refused')
    send = (response.get('result') or {}).get('send')
    rpc.require(isinstance(send, dict) and send.get('handle') == handle
                and send.get('accepted') is True, 'agent_prompt_refused')
    prompt = send.get('prompt')
    stages = prompt.get('stages') if isinstance(prompt, dict) else None
    if PROMPT_DELIVERY_CAPABILITY in ctx._status_capabilities() \
            or isinstance(stages, list):
        rpc.require(isinstance(stages, list) and 'input_accepted' in stages,
                    'agent_prompt_not_submitted')
    mutation = (response.get('result') or {}).get('mutation')
    return (prompt if isinstance(prompt, dict) else None), params, \
        mutation if isinstance(mutation, dict) else None


def _agent_status(ctx, invoke, handle):
    response = _invoke(ctx, invoke, 'terminal.agentStatus',
                            {'terminal': handle}, ctx.args.status_timeout)
    rpc.require(isinstance(response, dict) and response.get('ok') is not False,
                'agent_status_read_refused')
    status = (response.get('result') or {}).get('agentStatus')
    rpc.require(isinstance(status, dict), 'agent_status_missing')
    return {'isRunningAgent': status.get('isRunningAgent'),
            'status': status.get('status')}


def _await_agent_state(ctx, invoke, handle, *, ready):
    """Poll until the pane's agent is sendable (ready) or mid-turn."""
    deadline = ctx.monotonic() + ctx.args.delivery_timeout
    while True:
        try:
            status = _agent_status(ctx, invoke, handle)
        except (RpcError, ValueError, OSError, KeyError, TypeError):
            status = {}
        if ready:
            ok = status.get('isRunningAgent') is True \
                and status.get('status') in (None, 'idle')
        else:
            ok = status.get('isRunningAgent') is True \
                and status.get('status') in rpc.launch_delivery.TURN_STATES
        if ok:
            return
        rpc.require(ctx.monotonic() < deadline,
                    'agent_not_ready' if ready else 'agent_turn_not_started')
        ctx.sleep(min(ctx.args.delivery_poll,
                       max(0.0, deadline - ctx.monotonic())))


def _await_mentor_tui_idle(ctx, invoke, handle):
    """Wait for the Mentor composer to become sendable before prompting.

    `terminal.agentStatus` can report a running agent while its TUI is
    still booting, so the prompt used to be pasted into a composer that
    did not exist yet (#586). `terminal.wait --for tui-idle` is the host's
    readiness verdict: satisfied means the composer is open, an
    unsatisfied wait means something else owns the screen (never write
    into it), and a timeout gets the same single bounded retry the
    startup-followup runner uses — gated on the Mentor process still
    being alive, so a dead pane degrades immediately instead of waiting
    out a second window.
    """
    deadline = ctx.monotonic() + ctx.args.delivery_timeout
    last_reason = 'mentor_not_ready'
    for attempt in range(1, MENTOR_TUI_IDLE_WAIT_ATTEMPTS + 1):
        remaining_ms = int(max(0.0, deadline - ctx.monotonic()) * 1000)
        rpc.require(remaining_ms > 0, last_reason)
        wait_ms = min(MENTOR_TUI_IDLE_WAIT_TIMEOUT_MS, remaining_ms)
        response = _invoke(
            ctx, invoke, 'terminal.wait',
            {'terminal': handle, 'for': 'tui-idle', 'timeoutMs': wait_ms},
            min(600.0, max(ctx.args.timeout, wait_ms / 1000.0 + 15.0)))
        if isinstance(response, dict) and response.get('ok') is not False:
            wait = (response.get('result') or {}).get('wait')
            if isinstance(wait, dict) and wait.get('handle') == handle \
                    and wait.get('condition') == 'tui-idle' \
                    and isinstance(wait.get('satisfied'), bool):
                if wait['satisfied']:
                    return
                reason = wait.get('blockedReason') or wait.get('status') \
                    or 'unknown'
                raise RpcError('mentor_tui_idle_blocked: %s' % reason)
            raise RpcError('mentor_wait_refused')
        else:
            error = response.get('error') if isinstance(response, dict) else None
            code = error.get('code') if isinstance(error, dict) else None
            last_reason = 'mentor_wait_refused:%s' % (code or 'unknown')
            timed_out = code == 'timeout' or (
                isinstance(error, dict) and error.get('message') == 'timeout')
            if not timed_out or attempt >= MENTOR_TUI_IDLE_WAIT_ATTEMPTS:
                raise RpcError(last_reason)
            # A timed-out wait wrote nothing, so one bounded retry is safe
            # only while the launched Mentor still owns the PTY — the same
            # expectedProcessActive gate the startup-followup runner uses
            # (#586). An unreadable status counts as gone: fail closed.
            try:
                status = _agent_status(ctx, invoke, handle)
            except (RpcError, ValueError, OSError, KeyError, TypeError):
                status = {}
            rpc.require(status.get('isRunningAgent') is True,
                        'mentor_process_not_running')
        ctx.sleep(min(ctx.args.delivery_poll,
                       max(0.0, deadline - ctx.monotonic())))
    raise RpcError(last_reason)


def prompt_turn_started(prompt):
    stages = prompt.get('stages') if isinstance(prompt, dict) else None
    return isinstance(stages, list) and 'turn_started' in stages


def confirm_bootstrap_ready(ctx, args, response):
    """Mentored Worker bootstrap: prove the pane is ready for the real prompt.

    The bootstrap prompt only asks for a short acknowledgement and wait, so a
    fast Worker can finish that turn and return to idle before the first
    poll; requiring a `working|permission` turn here would misread a healthy
    Worker as `launch_unconfirmed` (issue #576). Accept a running Worker in
    a sendable state (idle/none), or mid-turn only when startupFollowup
    proves the bootstrap input was accepted; a host without a followup
    record keeps the older allow-all-listed-states contract.
    """
    handle = rpc.agent_handle_from(response)
    rpc.require(isinstance(handle, str) and handle, 'no_agent_terminal_handle')
    launch_delivery = rpc.launch_delivery
    deadline = ctx.monotonic() + args.delivery_timeout
    reads = 0
    success_read_seen = False
    running_seen = False
    running_flag_known = False
    status_seen = False
    last_status = None
    last_error = None
    while reads < launch_delivery.MAX_STATUS_READS:
        reads += 1
        try:
            status = launch_delivery.normalize_status(
                rpc.read_agent_status(args, handle, ctx.transport))
        except (OSError, ValueError, RpcError, KeyError, TypeError) as error:
            last_error = getattr(error, 'code', None) or str(error) \
                or type(error).__name__
        else:
            success_read_seen = True
            last_error = None
            last_status = status['status']
            running_flag_known = running_flag_known \
                or status['isRunningAgent'] is not None
            running_seen = running_seen or status['isRunningAgent'] is True
            status_seen = status_seen or status['status'] is not None
            state = status['status']
            if status['isRunningAgent'] is True and (
                    state in (None, 'idle')
                    or state in launch_delivery.TURN_STATES):
                try:
                    followup = rpc.read_startup_followup(
                        args, handle, ctx.transport)
                except (OSError, ValueError, RpcError, KeyError, TypeError):
                    followup = None
                accepted = isinstance(followup, dict) \
                    and followup.get('outcome') == 'input_accepted'
                if state in (None, 'idle') or accepted or followup is None:
                    return None
        remaining = deadline - ctx.monotonic()
        if remaining <= 0:
            break
        ctx.sleep(min(args.delivery_poll, remaining))
    if not success_read_seen:
        reason = launch_delivery.REASON_STATUS_UNAVAILABLE
    elif running_seen and status_seen:
        reason = launch_delivery.REASON_NO_TURN
    elif running_seen:
        reason = launch_delivery.REASON_STATUS_UNAVAILABLE
    elif running_flag_known:
        reason = launch_delivery.REASON_AGENT_NOT_RUNNING
    else:
        reason = launch_delivery.REASON_STATUS_UNAVAILABLE
    output = rpc.read_launch_output(args, handle, ctx.transport)
    try:
        followup = rpc.read_startup_followup(args, handle, ctx.transport)
    except (OSError, ValueError, RpcError, KeyError, TypeError):
        followup = None
    receipt = {
        'verdict': launch_delivery.UNCONFIRMED,
        'reason': reason,
        'evidence': {
            'agentHandle': handle,
            'agentHandlePresent': True,
            'statusReads': reads,
            'agentRunningObserved': running_seen,
            'lastAgentStatus': last_status,
            'lastReadError': last_error,
            'launchOutputClass': launch_delivery.classify_launch_output(output),
        },
    }
    if isinstance(followup, dict):
        receipt['evidence']['startupFollowup'] = followup
    raise rpc.LaunchUnconfirmed(
        'launch_unconfirmed: ' + launch_delivery.describe(receipt),
        details=receipt)


def launch_mentor_pair(ctx, candidate, request, args, guarded, result):
    """Attach the read-only Mentor and the pair Run to a live Worker.

    Returns the mentor receipt persisted on the worktree record. Mentor-side
    failures degrade to the single-writer prompt — never an orphan Mentor
    terminal or a stuck Run — while a Worker prompt that cannot be delivered
    at all raises so the attempt lands Unconfirmed instead of idling on the
    bootstrap acknowledgement.
    """
    mentor = request['mentor']
    worker_handle = result.get('agentTerminalHandle')
    worktree = result.get('worktree') if isinstance(result.get('worktree'), dict) else {}
    wid = worktree.get('id')
    receipt = {'status': 'degraded', 'reason': None, 'runId': None,
               'mentorHandle': None, 'mentorAgent': mentor.get('agent'),
               'mentorPoolId': mentor.get('poolId'),
               'mentorCandidateId': mentor.get('candidateId'),
               'mentorProfile': mentor.get('profile'),
               'mentorModelId': mentor.get('modelId'),
               'workerHandle': worker_handle, 'workerPrompt': None}
    try:
        rpc.require(isinstance(worker_handle, str) and worker_handle
                    and isinstance(wid, str) and wid, 'mentor_pair_target_missing')
        # Same order as the renderer's mentored launch: the lightweight Run
        # binds the Worker as coordinator before either prompt goes out.
        run = _invoke(ctx, guarded, 'orchestration.runCreate',
                           {'objective': 'Mentored pair: ' + candidate.params['name'],
                            'from': worker_handle}, args.timeout)
        rpc.require(isinstance(run, dict) and run.get('ok') is not False,
                    _refusal_reason(run, 'run_create_refused'))
        run_id = ((run.get('result') or {}).get('run') or {}).get('id')
        rpc.require(isinstance(run_id, str) and run_id,
                    _refusal_reason(run, 'run_create_refused'))
        receipt['runId'] = run_id
        created = _invoke(ctx, guarded, 'terminal.create',
                               {'worktree': 'id:' + wid,
                                'startupAgent': mentor['agent'],
                                'autoEvolveCandidate': {
                                    key: mentor[key] for key in rpc.CANDIDATE_FIELDS},
                                'title': 'Mentor', 'surfaceOwner': False,
                                'orchestrate': True,
                                'clientMutationId': request['attemptId'] + '-mentor'},
                               args.timeout)
        rpc.require(isinstance(created, dict) and created.get('ok') is not False,
                    _refusal_reason(created, 'mentor_terminal_refused'))
        terminal = (created.get('result') or {}).get('terminal') or {}
        mentor_handle = terminal.get('handle')
        rpc.require(isinstance(mentor_handle, str) and mentor_handle,
                    _refusal_reason(created, 'mentor_terminal_refused'))
        receipt['mentorHandle'] = mentor_handle
        _await_mentor_tui_idle(ctx, guarded, mentor_handle)
        context = candidate.mentor_context or {}
        mentor_prompt, _, _ = _send_agent_prompt(
            ctx, guarded, mentor_handle,
            mentored_mentor_prompt(request, run_id, worker_handle, mentor_handle,
                                   context), args.timeout)
        # The pair is only 'active' once the Mentor's turn is proven to
        # have started: a settled receipt's `turn_started` stage is the
        # host's own verdict, otherwise poll the agent status (#586).
        if not prompt_turn_started(mentor_prompt):
            _await_agent_state(ctx, guarded, mentor_handle, ready=False)
        # The Worker's formal task goes out as a durable mutation so its own
        # requestId receipt — not a pane-level turn status — proves the start
        # (issue #706). An unconfirmed turn keeps the pair; it is supervised
        # per tick instead of cleaned up or degraded here.
        observe_ms = mentor_watch_config(request.get('mentorWatch'))['startupObserveMs']
        worker_prompt, worker_params, worker_mutation = _send_agent_prompt(
            ctx, guarded, worker_handle,
            mentored_worker_prompt(candidate.task_text, run_id,
                                   worker_handle, mentor_handle), args.timeout,
            wait_submit_ms=observe_ms,
            request_id=request['attemptId'] + '-worker-task')
        receipt['workerTask'] = _worker_task_record(
            ctx, request, worker_handle, worker_params, worker_prompt,
            worker_mutation, wid, mentor_handle)
        receipt['status'] = 'active'
        _persist_mentor_metadata(ctx, request, receipt)
        _sync_mentored_pair_runtime(ctx, guarded, request, receipt, wid)
        return receipt
    except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
        receipt['reason'] = getattr(error, 'code', None) or (
            str(error) if isinstance(error, RpcError) else type(error).__name__)
        _cleanup_mentor_pair(ctx, guarded, receipt)
        degraded = send_degraded_worker(ctx, guarded, receipt, candidate.task_text)
        receipt['workerPrompt'] = 'degraded_single' if degraded else 'failed'
        _persist_mentor_metadata(ctx, request, receipt)
        if isinstance(worktree, dict) and worktree:
            result['worktree'] = {**worktree, 'mentor': dict(receipt)}
        if not degraded:
            raise RpcError('launch_unconfirmed: mentored pair failed and the '
                           'single-writer fallback prompt was not delivered')
        return receipt


def _response_error_code(response):
    error = response.get('error') if isinstance(response, dict) else None
    code = error.get('code') if isinstance(error, dict) else None
    return code if isinstance(code, str) and code else 'unknown'


def _pair_terminal_identities(ctx, wid, worker_handle, mentor_handle):
    """Both pair identities from ONE terminal.list snapshot (#599).

    Two separate reads could straddle a terminal change and pair identities
    that never coexisted; a single listing cannot.
    """
    if not (isinstance(wid, str) and wid
            and isinstance(worker_handle, str) and worker_handle
            and isinstance(mentor_handle, str) and mentor_handle):
        return None, None
    try:
        listing = ctx.read('terminal.list', {'worktree': 'id:' + wid, 'limit': 100})
    except (OSError, ValueError, KeyError, TypeError):
        return None, None
    terminals = listing.get('terminals')
    if not isinstance(terminals, list):
        return None, None

    def identity(handle):
        for terminal in terminals:
            if not (isinstance(terminal, dict)
                    and terminal.get('handle') == handle):
                continue
            pty_id = terminal.get('ptyId')
            if not (isinstance(pty_id, str) and pty_id):
                return None
            return {'handle': handle, 'ptyId': pty_id,
                    'incarnationId': terminal.get('incarnationId') or None,
                    'executionHostId': terminal.get('executionHostId') or None}
        return None

    return identity(worker_handle), identity(mentor_handle)


def _worker_task_record(ctx, request, worker_handle, send_params, prompt,
                        mutation, wid, mentor_handle):
    """Persisted watch record for the formal Worker prompt (issue #706).

    Everything the per-tick watch needs to confirm the start from this
    request's own receipt and to replay it observation-only: the durable
    request id, send time, exact send params, the host's prompt receipt and
    the worker terminal identity at send time.
    """
    worker, _ = _pair_terminal_identities(ctx, wid, worker_handle, mentor_handle)
    stages = prompt.get('stages') if isinstance(prompt, dict) else None
    prompt_request_id = prompt.get('requestId') if isinstance(prompt, dict) else None
    request_id = request['attemptId'] + '-worker-task'
    # Replay is observation-only only when the host recorded this exact
    # durable mutation; anything less could resend the body on replay.
    replay_safe = (isinstance(mutation, dict)
                   and mutation.get('requestId') == request_id
                   and mutation.get('replayed') is False
                   and isinstance(prompt_request_id, str) and bool(prompt_request_id))
    return {
        'requestId': request['attemptId'] + '-worker-task',
        'sentAt': int(ctx.clock()),
        'handle': worker_handle,
        'sendParams': dict(send_params),
        'stages': list(stages) if isinstance(stages, list) else [],
        'promptRequestId': prompt_request_id,
        'processIncarnation': (prompt or {}).get('processIncarnation')
            if isinstance(prompt, dict) else None,
        'generation': (prompt or {}).get('generation')
            if isinstance(prompt, dict) else None,
        'ptyId': (worker or {}).get('ptyId'),
        'incarnationId': (worker or {}).get('incarnationId'),
        'replaySafe': replay_safe,
        'status': 'started' if prompt_turn_started(prompt) else 'pending',
        'observedAt': int(ctx.clock()),
        'replays': 0,
        'lastReplayAt': None,
        'lastReplayError': None,
        'nudge': None,
        'decision': None,
        'planGate': None,
    }


def replay_worker_task(ctx, invoke, task):
    """Observation-only replay of the durable formal-prompt mutation (#706).

    Returns ``(prompt, error)``: the host's ``send.prompt`` receipt for the
    recorded request, or None plus a bounded error code. The host's mutation
    receipt re-observes the recorded requestId and never resends the body,
    but only a send proven durable at launch time (``replaySafe``) may be
    replayed — anything else returns ``(None, 'replay_unsafe')`` so the watch
    escalates instead of writing to an unproven terminal.
    """
    if not isinstance(task, dict) or task.get('replaySafe') is not True:
        return None, 'replay_unsafe'
    params = task.get('sendParams')
    request_id = task.get('requestId')
    handle = task.get('handle')
    if not (isinstance(params, dict) and isinstance(request_id, str)
            and request_id and isinstance(handle, str) and handle):
        return None, 'replay_record_invalid'
    wait_ms = params.get('waitSubmitMs')
    try:
        response = _invoke(
            ctx, invoke, 'terminal.send', params,
            min(600.0, max(ctx.args.timeout,
                           (wait_ms if type(wait_ms) is int else 0) / 1000.0 + 15.0)),
            orchestration_request_id=request_id)
    except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
        return None, getattr(error, 'code', None) or type(error).__name__
    if not (isinstance(response, dict) and response.get('ok') is not False):
        return None, 'replay_refused'
    send = (response.get('result') or {}).get('send')
    if not (isinstance(send, dict) and send.get('handle') == handle):
        return None, 'replay_handle_mismatch'
    prompt = send.get('prompt')
    if not isinstance(prompt, dict):
        return None, 'replay_prompt_missing'
    recorded = task.get('promptRequestId')
    observed = prompt.get('requestId')
    if isinstance(recorded, str) and recorded and observed != recorded:
        return None, 'replay_request_mismatch'
    return prompt, None


def send_mentor_nudge(ctx, invoke, mentor_handle, run_id, *, subject, body,
                      request_id, thread_id):
    """One durable ``orchestration.send`` to the Mentor mailbox (#706).

    The requestId makes a retry after a lost response replay the recorded
    receipt instead of duplicating the nudge.
    """
    return _invoke(
        ctx, invoke, 'orchestration.send',
        {'to': mentor_handle, 'run': run_id, 'type': 'status',
         'subject': subject, 'body': body, 'threadId': thread_id},
        ctx.args.timeout, orchestration_request_id=request_id)


def promote_ledger_running(ctx, request, evidence):
    """Mirror a proven scheduler Running verdict into a deferred ledger (#706).

    An honest ``launch_unconfirmed`` delivery parks the ledger at
    Unconfirmed; when the scheduler row is already Running (workspace, pair
    and identity proven, only the formal turn deferred to the watch), walk
    the same Unconfirmed→Reconciling→Running edges a reconcile tick would.
    Best-effort: a refused hop leaves the ledger for the next reconcile
    round rather than failing the caller.
    """
    ref = {'taskKey': request.get('taskKey'),
           'attemptId': request.get('attemptId')}
    if not all(isinstance(ref[key], str) and ref[key] for key in ref):
        return
    try:
        state = ledger.attempt_state(ctx.root, ref)
        if state == 'Unconfirmed':
            ledger.transition(ctx.root, ref, 'Reconciling',
                              reason='reconcile_started', at=ctx.clock())
            state = 'Reconciling'
        if state == 'Reconciling':
            ledger.transition(ctx.root, ref, 'Running',
                              reason='launch_confirmed',
                              evidence=evidence, at=ctx.clock())
    except (ledger.LifecycleError, OSError, ValueError, KeyError, TypeError):
        pass


def _sync_mentored_pair_runtime(ctx, invoke, request, receipt, wid):
    """Best-effort `mentoredPairUpsert` so the Orca bar sees auto-evolve pairs (#599).

    Runs only after the pair is proven active and both prompts delivered; a
    refused or unsupported write lands on the receipt and never sends a
    second prompt or fails the launch.
    """
    try:
        worker, mentor = _pair_terminal_identities(
            ctx, wid, receipt.get('workerHandle'), receipt.get('mentorHandle'))
        worker_agent = request.get('agent')
        mentor_agent = receipt.get('mentorAgent')
        if worker is None or mentor is None \
                or not (isinstance(worker_agent, str) and worker_agent) \
                or not (isinstance(mentor_agent, str) and mentor_agent):
            receipt['runtimePair'] = 'identity_missing'
            return
        model = receipt.get('mentorModelId')
        response = _invoke(ctx, invoke, 'orchestration.mentoredPairUpsert',
                           {'pair': {
                               'worktreeId': wid,
                               'runId': receipt['runId'],
                               'worker': worker,
                               'mentor': mentor,
                               'workerAgent': worker_agent,
                               'mentorAgent': mentor_agent,
                               'mentorModel': model
                                   if isinstance(model, str) and model else None,
                               'layout': 'split',
                               'status': 'active',
                               'source': 'auto_evolve',
                               'releasedAt': None,
                               'lastTurnCount': None,
                               'barDismissed': False,
                               'createdAt': int(ctx.clock())}},
                           ctx.args.timeout)
        if isinstance(response, dict) and response.get('ok') is not False:
            receipt['runtimePair'] = 'synced'
        else:
            code = _response_error_code(response)
            receipt['runtimePair'] = 'unsupported' if code == 'method_not_found' \
                else 'refused:' + code
    except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
        receipt['runtimePair'] = 'error:' + (getattr(error, 'code', None)
                                             or type(error).__name__)


def _run_bound_to(ctx, run_id, worker):
    """Positive binding evidence for one Run from `orchestration.runCurrent`.

    True/False when the runtime answers; None when the read itself failed —
    an unreadable binding is never treated as proof either way (#599).
    """
    try:
        response = _invoke(ctx, ctx.transport, 'orchestration.runCurrent',
                           {'from': worker}, ctx.args.timeout)
    except (RpcError, ValueError, OSError, KeyError, TypeError):
        return None
    if not (isinstance(response, dict) and response.get('ok') is not False):
        return None
    run = ((response.get('result') or {}).get('run') or {})
    return run.get('id') == run_id


def _mark_mentored_pair_released(ctx, known, mentor):
    """Best-effort `mentoredPairPatch` to `released` once recycle fully lands (#599).

    The row is read first: a UI-first release already wrote `status` and the
    original `releasedAt`, and patching again would overwrite that timestamp.
    The patch only fires on positive same-run evidence that the row is still
    active; `method_not_found` marks an old host and stays a warning on the
    receipt, never a recycle failure.
    """
    wid = known.get('id')
    run_id = mentor.get('runId')
    if not (isinstance(wid, str) and wid and isinstance(run_id, str) and run_id):
        return 'missing_identity'
    try:
        listing = _invoke(ctx, ctx.transport, 'orchestration.mentoredPairList',
                          {'worktreeId': wid}, ctx.args.timeout)
    except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
        return 'error:' + (getattr(error, 'code', None) or type(error).__name__)
    if not (isinstance(listing, dict) and listing.get('ok') is not False):
        code = _response_error_code(listing)
        return 'unsupported' if code == 'method_not_found' else 'refused:' + code
    pairs = ((listing.get('result') or {}).get('pairs') or [])
    row = next((pair for pair in pairs
                if isinstance(pair, dict) and pair.get('worktreeId') == wid), None)
    if row is None:
        return 'skipped:mentored_pair_not_found'
    if row.get('status') == 'released':
        return 'already_released'
    if row.get('runId') != run_id:
        return 'skipped:mentored_pair_run_mismatch'
    try:
        response = _invoke(ctx, ctx.transport, 'orchestration.mentoredPairPatch',
                           {'worktreeId': wid, 'runId': run_id,
                            'patch': {'status': 'released',
                                      'releasedAt': int(ctx.clock())}},
                           ctx.args.timeout)
        if isinstance(response, dict) and response.get('ok') is not False:
            return 'released'
        code = _response_error_code(response)
        if code == 'method_not_found':
            return 'unsupported'
        if code in ('mentored_pair_not_found', 'mentored_pair_run_mismatch'):
            return 'skipped:' + code
        return 'refused:' + code
    except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
        return 'error:' + (getattr(error, 'code', None) or type(error).__name__)


def _persist_mentor_metadata(ctx, request, receipt):
    """Record the actual pair outcome (active or degraded) in the ledger."""
    mentor = request.get('mentor') if isinstance(request.get('mentor'), dict) else {}
    degraded = receipt.get('status') == 'degraded'
    try:
        ledger.record_launch_metadata(
            ctx.root,
            {'taskKey': request.get('taskKey'), 'attemptId': request['attemptId']},
            {'launchMode': request.get('launchMode') or 'mentored',
             'workerPool': request.get('workerPool') or request.get('poolId'),
             'mentorPool': request.get('mentorPool') or mentor.get('poolId'),
             'degradedToSingle': degraded,
             'degradationReason': receipt.get('reason') if degraded else None,
             'workerAgent': request.get('agent'),
             'mentorAgent': mentor.get('agent'),
             'mentorCandidateId': mentor.get('candidateId'),
             'mentorProfile': mentor.get('profile'),
             'mentorModelId': mentor.get('modelId')},
            at=ctx.clock())
    except (OSError, ValueError, KeyError, TypeError):
        # Ledger metadata is evidence, never a reason to abandon a live pair.
        pass


def send_degraded_worker(ctx, invoke, receipt, task_text):
    handle = receipt.get('workerHandle')
    if not (isinstance(handle, str) and handle):
        return False
    try:
        _send_agent_prompt(
            ctx, invoke, handle,
            mentored_degraded_prompt(receipt.get('reason') or 'unknown',
                                     task_text),
            ctx.args.timeout)[0]
        return True
    except (RpcError, ValueError, OSError, KeyError, TypeError):
        return False


def _cleanup_mentor_pair(ctx, invoke, receipt):
    """Reverse-order teardown of a half-built pair; best-effort, recorded."""
    handle = receipt.get('mentorHandle')
    if isinstance(handle, str) and handle:
        try:
            response = _invoke(ctx, invoke, 'terminal.close',
                                    {'terminal': handle}, ctx.args.timeout)
            close = (response.get('result') or {}).get('close') or {}
            receipt['mentorClosed'] = bool(
                isinstance(response, dict) and response.get('ok') is not False
                and close.get('handle') == handle
                and not close.get('ptyStopVerdict')
                and not close.get('pendingKillRecorded'))
        except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
            receipt['mentorClosed'] = False
            receipt['mentorCloseError'] = getattr(error, 'code', None) \
                or type(error).__name__
    run_id = receipt.get('runId')
    worker = receipt.get('workerHandle')
    if isinstance(run_id, str) and run_id and isinstance(worker, str) and worker:
        try:
            response = _invoke(ctx, invoke, 'orchestration.runUnbind',
                                    {'run': run_id, 'from': worker},
                                    ctx.args.timeout)
            receipt['runUnbound'] = bool(isinstance(response, dict)
                                         and response.get('ok') is not False)
        except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
            receipt['runUnbound'] = False
            receipt['runUnbindError'] = getattr(error, 'code', None) \
                or type(error).__name__


# ------------------------------------------- mentor checkpoint observation (#594)


def _mentor_pair(row):
    known = row.get('worktree') if isinstance(row, dict) else None
    mentor = known.get('mentor') if isinstance(known, dict) else None
    if not isinstance(mentor, dict) or mentor.get('status') == 'degraded':
        return None
    run_id = mentor.get('runId')
    handle = mentor.get('mentorHandle')
    if not (isinstance(run_id, str) and run_id
            and isinstance(handle, str) and handle):
        return None
    return mentor


def _message_field(message, *names):
    for name in names:
        if name in message:
            return message[name]
    return None


def _text(value):
    return value if isinstance(value, str) else ''


def _message_sequence(message):
    value = _message_field(message, 'sequence')
    return value if type(value) is int and value >= 0 else None


def _message_run_id(message):
    return _message_field(message, 'run_id', 'runId')


def _leading_checkpoint(text):
    """Checkpoint tag only when the first non-empty line is the tag itself."""
    for line in _text(text).splitlines():
        line = line.strip()
        if not line:
            continue
        match = MENTOR_CHECKPOINT_LINE.match(line)
        if not match:
            return None
        name = match.group(1).lower()
        return name if name in MENTOR_CHECKPOINTS else None
    return None


def _verdict_headers(body):
    """Strict leading `verdict:`/`checkpoint:` header pair, or (None, None)."""
    lines = [line.strip() for line in _text(body).splitlines() if line.strip()]
    if len(lines) < 2:
        return None, None
    verdict_match = MENTOR_VERDICT_LINE.match(lines[0])
    checkpoint_match = MENTOR_CHECKPOINT_LINE.match(lines[1])
    verdict = None
    if verdict_match:
        candidate = verdict_match.group(1).lower()
        verdict = candidate if candidate in MENTOR_VERDICTS else None
    checkpoint = None
    if checkpoint_match:
        name = checkpoint_match.group(1).lower()
        checkpoint = name if name in MENTOR_CHECKPOINTS else None
    return verdict, checkpoint


def _message_key(message):
    message_id = _message_field(message, 'id')
    if isinstance(message_id, str) and message_id:
        return 'id:' + message_id
    sequence = _message_sequence(message)
    if sequence is not None:
        return 'sequence:%d' % sequence
    digest = ledger.digest(ledger.canonical({
        'from': _message_field(message, 'from_handle', 'fromHandle'),
        'to': _message_field(message, 'to_handle', 'toHandle'),
        'subject': _message_field(message, 'subject'),
        'body': _message_field(message, 'body'),
        'createdAt': _message_field(message, 'created_at', 'createdAt'),
    }))
    return 'sha256:' + digest


def _run_matches(message, run_id):
    message_run = _message_run_id(message)
    return message_run is None or message_run == run_id


def _worker_checkpoint(message, worker_handle, run_id):
    """Checkpoint name of a pending Worker post, or None (#706)."""
    if not (isinstance(worker_handle, str) and worker_handle):
        return None
    sender = _text(_message_field(message, 'from_handle', 'fromHandle'))
    if sender != worker_handle or not _run_matches(message, run_id):
        return None
    return (_leading_checkpoint(_message_field(message, 'body'))
            or _leading_checkpoint(_message_field(message, 'subject')))


def _mentor_verdict_message(message, worker_handle, run_id):
    sender = _text(_message_field(message, 'from_handle', 'fromHandle'))
    if not sender:
        return None
    if isinstance(worker_handle, str) and worker_handle and sender == worker_handle:
        return None
    if not _run_matches(message, run_id):
        return None
    verdict, checkpoint = _verdict_headers(_message_field(message, 'body'))
    if verdict is None or checkpoint is None:
        return None
    body = _text(_message_field(message, 'body')).strip()
    return {'verdict': verdict, 'checkpoint': checkpoint,
            'messageId': _message_field(message, 'id'),
            'sequence': _message_sequence(message),
            'messageKey': _message_key(message),
            'fromHandle': sender,
            'summary': body[:1200] or None}


def observe_mentor_checkpoint(ctx, row):
    """Latest Mentor verdict in the pair Run, or a fail-closed error.

    ``orchestration.inbox {run, limit}`` is the read-only history contract:
    it sees replies addressed to the Worker as well as Run-mailbox replies,
    and never consumes the pair mailbox.
    """
    mentor = _mentor_pair(row)
    if mentor is None:
        return None
    try:
        result = ctx.read('orchestration.inbox',
                          {'run': mentor['runId'], 'limit': MENTOR_INBOX_LIMIT})
    except (OSError, ValueError, KeyError, TypeError, RpcError) as error:
        return {'available': False, 'runId': mentor['runId'],
                'error': getattr(error, 'code', None) or type(error).__name__}
    messages = result.get('messages')
    if not isinstance(messages, list) \
            or not all(isinstance(message, dict) for message in messages):
        return {'available': False, 'runId': mentor['runId'],
                'error': 'mentor_inbox_invalid'}
    known = row.get('worktree') if isinstance(row, dict) else None
    recorded = known.get('agentTerminalHandle') if isinstance(known, dict) else None
    worker_handle = (mentor.get('workerHandle')
                     if isinstance(mentor.get('workerHandle'), str)
                     and mentor.get('workerHandle') else recorded)
    run_id = mentor['runId']
    verdict = None
    verdict_index = None
    pending_index = None
    pending_checkpoint = None
    for index, message in enumerate(messages):
        if verdict is None:
            parsed = _mentor_verdict_message(message, worker_handle, run_id)
            if parsed is not None:
                verdict = parsed
                verdict_index = index
        if pending_index is None:
            name = _worker_checkpoint(message, worker_handle, run_id)
            if name is not None:
                pending_index = index
                pending_checkpoint = name
        if verdict_index is not None and pending_index is not None:
            break
    pending = pending_index is not None and (
        verdict_index is None or pending_index < verdict_index)
    return {'available': True, 'runId': mentor['runId'],
            'mentorHandle': mentor['mentorHandle'],
            'workerHandle': worker_handle,
            'verdict': (verdict or {}).get('verdict'),
            'checkpoint': (verdict or {}).get('checkpoint'),
            'messageId': (verdict or {}).get('messageId'),
            'sequence': (verdict or {}).get('sequence'),
            'messageKey': (verdict or {}).get('messageKey'),
            'fromHandle': (verdict or {}).get('fromHandle'),
            'summary': (verdict or {}).get('summary'),
            'pendingWorkerCheckpoint': pending,
            'pendingWorkerCheckpointName': pending_checkpoint if pending else None,
            'messageCount': len(messages)}


def mentor_escalate_handled(attempt, message_key):
    """True when this exact Mentor escalate already has a decision card."""
    if not isinstance(attempt, dict) or not message_key:
        return False
    for event in reversed(attempt.get('transitions') or []):
        if event.get('to') != 'NeedsDecision':
            continue
        detail = event.get('detail') or {}
        card = detail.get('card') or {}
        if card.get('type') != 'mentor_escalate':
            continue
        context = card.get('context') or {}
        if context.get('mentorMessageKey') == message_key:
            return True
    return False


# ------------------------------------------------- mentor recycle (issue #526)


def _worktree_teardown_reason(ctx, known):
    """Proof that the bound worktree is archived or gone, or None (#628).

    Any transient or unrecognized RPC failure fails closed (None) so an
    unreachable host never closes a live Mentor TUI before delivery.
    """
    wid = known.get('id')
    if not (isinstance(wid, str) and wid):
        return None
    try:
        response = _invoke(ctx, ctx.transport, 'worktree.show',
                           {'worktree': 'id:' + wid}, ctx.args.status_timeout)
    except (RpcError, ValueError, OSError, KeyError, TypeError):
        return None
    if not isinstance(response, dict):
        return None
    if response.get('ok') is False:
        return ('worktree_absent'
                if _response_error_code(response) in WORKTREE_GONE_CODES
                else None)
    tree = (response.get('result') or {}).get('worktree')
    if isinstance(tree, dict) and tree.get('isArchived') is True:
        return 'worktree_archived'
    return None


def _runtime_pair_released(ctx, known, mentor):
    """Positive evidence that UI delivery already released this pair (#628)."""
    wid = known.get('id')
    run_id = mentor.get('runId')
    if not (isinstance(wid, str) and wid and isinstance(run_id, str) and run_id):
        return False
    try:
        listing = _invoke(ctx, ctx.transport, 'orchestration.mentoredPairList',
                          {'worktreeId': wid}, ctx.args.status_timeout)
    except (RpcError, ValueError, OSError, KeyError, TypeError):
        return False
    if not (isinstance(listing, dict) and listing.get('ok') is not False):
        return False
    pairs = ((listing.get('result') or {}).get('pairs') or [])
    row = next((pair for pair in pairs
                if isinstance(pair, dict) and pair.get('worktreeId') == wid), None)
    return (isinstance(row, dict)
            and row.get('runId') == run_id
            and row.get('status') == 'released')


def _closeout_hold(root, task_key):
    """A merged delivered request still owes its closeout (issue #700 AD5).

    Recycle is held while the request is post-merge and not ``delivered`` —
    including a blocked-after-merge reclaim, where the stage is ``blocked`` but
    ``resolved.state`` stays ``merged``. No queue request means the feature is
    off for this task, so the prior ``merged`` behaviour stands.
    """
    if root is None or not isinstance(task_key, str) or not task_key:
        return False
    try:
        state = delivery_queue.delivery_state(root, task_key)
    except (ValueError, OSError):
        return False
    return delivery_queue._post_merge(state)


def _accepted_recycle_reason(row, *, attempt=None, task_flow=None, ctx=None,
                            task_key=None):
    """Proof that an Accepted mentored attempt is ready to recycle (#628).

    Accepted means human review passed, not that delivery/merge finished.
    Keep the Mentor TUI live until delivery is proven in taskflow/ledger AND
    the delivery closeout is settled (#700), the bound worktree is
    archived/gone, or UI delivery already released the runtime pair.
    """
    hold = _closeout_hold(getattr(ctx, 'root', None), task_key)
    if isinstance(task_flow, dict) and task_flow.get('state') == 'merged':
        return None if hold else 'taskflow_merged'
    merge = (((attempt or {}).get('evidence') or {}).get('merge') or {})
    if isinstance(merge, dict):
        summary = merge.get('summary')
        if isinstance(summary, dict) and summary.get('merged') is True:
            return None if hold else 'ledger_merged'
    if ctx is None:
        return None
    known = row.get('worktree') if isinstance(row, dict) else None
    if not isinstance(known, dict):
        return None
    worktree_reason = _worktree_teardown_reason(ctx, known)
    if worktree_reason is not None:
        return worktree_reason
    mentor = known.get('mentor')
    if isinstance(mentor, dict) and _runtime_pair_released(ctx, known, mentor):
        return 'runtime_pair_released'
    return None


def mentor_recycle_pending(row, *, attempt=None, task_flow=None, ctx=None,
                           task_key=None):
    """A settled mentored attempt still owes close/unbind verification."""
    if not isinstance(row, dict) or row.get('state') not in MENTOR_RECYCLE_STATES:
        return False
    known = row.get('worktree')
    mentor = known.get('mentor') if isinstance(known, dict) else None
    if not isinstance(mentor, dict):
        return False
    recycle = known.get('mentorRecycle')
    recycle = recycle if isinstance(recycle, dict) else {}
    if recycle.get('closed') is True and recycle.get('unbound') is True:
        return False
    if mentor.get('status') == 'degraded':
        # Launch-time cleanup already retired (or never built) both halves;
        # only a recorded failure or a surviving handle/run still owes work.
        closed = recycle.get('closed')
        if closed is None:
            closed = mentor.get('mentorClosed')
        unbound = recycle.get('unbound')
        if unbound is None:
            unbound = mentor.get('runUnbound')
        if ((closed is True or not mentor.get('mentorHandle'))
                and (unbound is True
                     or not (mentor.get('runId') and mentor.get('workerHandle')))):
            return False
    if row.get('state') == 'Accepted':
        return _accepted_recycle_reason(
            row, attempt=attempt, task_flow=task_flow, ctx=ctx,
            task_key=task_key) is not None
    return True


def recycle_mentored(ctx, row, facts, *, attempt=None, task_flow=None,
                     accepted_ready=False, task_key=None):
    """Release the Mentor terminal and the pair Run after settlement.

    Same order as the renderer's `mentor-pair-lifecycle.ts`: the surface
    closes first (verified clean — an already-gone handle counts), then
    `orchestration.runUnbind` clears the Worker's binding while keeping the
    Run row. The outcome persists on the worktree receipt so a later round
    can verify or retry; nothing here touches the Worker's own terminal.
    """
    if not ctx.execute or ctx.store is None:
        return
    current = ctx.store.attempt(row['attemptId'])
    if current is None or current['state'] not in MENTOR_RECYCLE_STATES:
        return
    if current['state'] == 'Accepted' and not accepted_ready:
        if _accepted_recycle_reason(
                current, attempt=attempt, task_flow=task_flow, ctx=ctx,
                task_key=task_key) is None:
            return
    known = current.get('worktree') or {}
    mentor = known.get('mentor')
    if not isinstance(mentor, dict):
        return
    recycle = dict(known.get('mentorRecycle') or {})
    if recycle.get('closed') is True and recycle.get('unbound') is True:
        return
    record = {'at': ctx.clock()}
    handle = mentor.get('mentorHandle')
    if isinstance(handle, str) and handle and recycle.get('closed') is not True:
        closed, detail = _close_mentor_terminal(ctx, current, handle)
        record['closed'] = closed
        if detail:
            record['closeDetail'] = detail
    else:
        record['closed'] = (recycle.get('closed') is True or not handle
                            or mentor.get('mentorClosed') is True)
    run_id = mentor.get('runId')
    worker = mentor.get('workerHandle') or known.get('agentTerminalHandle')
    # Same order as the renderer: unbind only after the surface provably
    # closed — a refused close keeps the pair pending for the next round.
    if record['closed'] is True and isinstance(run_id, str) and run_id \
            and isinstance(worker, str) and worker \
            and recycle.get('unbound') is not True:
        bound = _run_bound_to(ctx, run_id, worker)
        if bound is False:
            # Positive same-run evidence: the Worker no longer coordinates this
            # Run — a UI-first release or an earlier recycle already unbound it.
            # A repeat runUnbind would only fence on the stale id (#599).
            record['unbound'] = True
            record['unbindDetail'] = 'already_unbound'
        else:
            unbound, detail = _unbind_mentored_run(ctx, run_id, worker)
            record['unbound'] = unbound
            if detail:
                record['unbindDetail'] = detail
            if unbound is not True and _run_bound_to(ctx, run_id, worker) is False:
                # The refusal was a stale-id fence, not a live binding: the
                # post-refusal read is the positive evidence that settles it.
                record['unbound'] = True
                record['unbindDetail'] = 'already_unbound'
    else:
        record['unbound'] = (recycle.get('unbound') is True
                             or mentor.get('runUnbound') is True
                             or not (run_id and worker))
    merged = {**recycle, **record}
    if merged.get('closed') is True and merged.get('unbound') is True:
        merged['runtimePair'] = _mark_mentored_pair_released(ctx, known, mentor)
    ctx.store.record_launch(row['attemptId'], {'status': 'unconfirmed',
        'worktree': {**known, 'mentorRecycle': merged}})
    facts['mentorRecycle'] = merged


def _close_mentor_terminal(ctx, row, handle):
    try:
        response = _invoke(ctx, ctx.transport, 'terminal.close',
                                {'terminal': handle}, ctx.args.timeout)
        close = (response.get('result') or {}).get('close') or {}
        if (isinstance(response, dict) and response.get('ok') is not False
                and close.get('handle') == handle
                and not close.get('ptyStopVerdict')
                and not close.get('pendingKillRecorded')):
            return True, None
        return False, 'close_refused'
    except (OSError, ValueError, KeyError, TypeError) as error:
        # Idempotent: a handle the host no longer knows is already closed,
        # but only a complete binding-scoped listing may prove that.
        if _terminal_absent(ctx, row, handle):
            return True, 'already_gone'
        return False, getattr(error, 'code', None) or type(error).__name__


def _terminal_absent(ctx, row, handle):
    wid = (row.get('worktree') or {}).get('id')
    if not (isinstance(wid, str) and wid):
        return False
    try:
        listing = ctx.read('terminal.list', {'worktree': 'id:' + wid})
    except (OSError, ValueError, KeyError, TypeError):
        return False
    if not complete(listing):
        return False
    entries = listing.get('terminals')
    if not isinstance(entries, list):
        return False
    return all(not (isinstance(t, dict) and t.get('handle') == handle)
               for t in entries)


def _unbind_mentored_run(ctx, run_id, worker):
    try:
        response = _invoke(ctx, ctx.transport, 'orchestration.runUnbind',
                                {'run': run_id, 'from': worker}, ctx.args.timeout)
        return (isinstance(response, dict) and response.get('ok') is not False), None
    except (OSError, ValueError, KeyError, TypeError) as error:
        return False, getattr(error, 'code', None) or type(error).__name__


# -------------------------------------- worker terminal recycle (issue #822)
#
# The delivery closeout archives the worktree (`worktree.set isArchived`)
# but leaves the Worker agent terminal — and its agent subprocesses —
# running: every `terminal.close` caller above is a Mentor-pair path that
# deliberately never touches the Worker half. Once the attempt is
# scheduler-terminal and the bound worktree is archived or gone, the same
# verified-close + persisted-receipt pattern recycles the Worker terminal.
# ReadyForReview, Blocked and ManualTakeover stay live for review, delivery
# and human takeover, exactly like the Mentor half.

WORKER_RECYCLE_STATES = MENTOR_RECYCLE_STATES
TERMINAL_GONE_CODES = frozenset({'terminal_not_found', 'not_found'})


def _mentor_teardown_outstanding(known):
    """RPC-free check that the Mentor half still owes close/unbind."""
    mentor = known.get('mentor')
    if not isinstance(mentor, dict):
        return False
    recycle = known.get('mentorRecycle')
    recycle = recycle if isinstance(recycle, dict) else {}
    if mentor.get('status') == 'degraded':
        closed = recycle.get('closed')
        if closed is None:
            closed = mentor.get('mentorClosed')
        unbound = recycle.get('unbound')
        if unbound is None:
            unbound = mentor.get('runUnbound')
        return not ((closed is True or not mentor.get('mentorHandle'))
                    and (unbound is True
                         or not (mentor.get('runId')
                                 and mentor.get('workerHandle'))))
    return not (recycle.get('closed') is True and recycle.get('unbound') is True)


def _worker_terminal_handle(known):
    handle = known.get('agentTerminalHandle')
    if isinstance(handle, str) and handle:
        return handle
    mentor = known.get('mentor')
    if isinstance(mentor, dict):
        handle = mentor.get('workerHandle')
        if isinstance(handle, str) and handle:
            return handle
    return None


def worker_recycle_pending(row, *, ctx=None, task_key=None, live_handles=None):
    """A settled attempt's Worker terminal still owes a verified close (#822).

    ``live_handles`` is the caller's proof that no other non-terminal
    attempt still holds this handle; ``None`` means that proof was never
    produced, which fails closed like every other unverifiable guard here.
    """
    if not isinstance(row, dict) or row.get('state') not in WORKER_RECYCLE_STATES:
        return False
    known = row.get('worktree')
    if not isinstance(known, dict):
        return False
    recycle = known.get('workerRecycle')
    recycle = recycle if isinstance(recycle, dict) else {}
    if recycle.get('closed') is True:
        return False
    handle = _worker_terminal_handle(known)
    if handle is None or _mentor_teardown_outstanding(known):
        return False
    if live_handles is None or handle in live_handles:
        return False
    # A post-merge closeout still in flight holds the Worker too — the same
    # hold the Mentor recycle honors for Accepted (issue #700 AD5).
    if _closeout_hold(getattr(ctx, 'root', None), task_key):
        return False
    if ctx is None:
        return False
    return _worktree_teardown_reason(ctx, known) in (
        'worktree_archived', 'worktree_absent')


def _terminal_show_gone(ctx, handle):
    """Positive proof the host no longer knows this terminal handle."""
    try:
        response = _invoke(ctx, ctx.transport, 'terminal.show',
                           {'terminal': handle}, ctx.args.status_timeout)
    except (RpcError, ValueError, OSError, KeyError, TypeError):
        return False
    if not isinstance(response, dict) or response.get('ok') is not False:
        return False
    return _response_error_code(response) in TERMINAL_GONE_CODES


def _close_worker_terminal(ctx, row, handle, *, worktree_gone=False):
    """Verified close of the Worker terminal; absence is the only other settle.

    ``worktree_gone`` covers the ``worktree_absent`` teardown proof: a
    gone worktree can make the binding-scoped ``terminal.list`` fail, so a
    refused close falls back to ``terminal.show`` for the same
    already-gone verdict instead of retrying forever.
    """
    detail = 'close_refused'
    try:
        response = _invoke(ctx, ctx.transport, 'terminal.close',
                           {'terminal': handle}, ctx.args.timeout)
        close = (response.get('result') or {}).get('close') or {}
        if (isinstance(response, dict) and response.get('ok') is not False
                and close.get('handle') == handle
                and not close.get('ptyStopVerdict')
                and not close.get('pendingKillRecorded')):
            return True, None
    except (OSError, ValueError, KeyError, TypeError) as error:
        detail = getattr(error, 'code', None) or type(error).__name__
    if _terminal_absent(ctx, row, handle):
        return True, 'already_gone'
    if worktree_gone and _terminal_show_gone(ctx, handle):
        return True, 'already_gone'
    return False, detail


def recycle_worker_terminal(ctx, row, facts, *, task_key=None,
                            live_handles=None):
    """Close the settled attempt's Worker terminal; receipt rides the worktree.

    Same contract as ``recycle_mentored``: execute mode only, the outcome
    persists on the worktree receipt so a later round verifies or retries,
    and a refused close keeps the recycle pending instead of pretending.
    Every guard ``worker_recycle_pending`` applies is re-proven here on the
    fresh row — a missing holder list, an unmet teardown proof or a live
    closeout hold all fail closed without a ``terminal.close``.
    """
    if not ctx.execute or ctx.store is None:
        return
    current = ctx.store.attempt(row['attemptId'])
    if current is None or current['state'] not in WORKER_RECYCLE_STATES:
        return
    known = current.get('worktree') or {}
    recycle = dict(known.get('workerRecycle') or {})
    if recycle.get('closed') is True:
        return
    handle = _worker_terminal_handle(known)
    record = {'at': ctx.clock()}
    if handle is None:
        record['closed'] = True
        record['closeDetail'] = 'no_handle'
    elif _mentor_teardown_outstanding(known) \
            or live_handles is None or handle in live_handles \
            or _closeout_hold(getattr(ctx, 'root', None),
                              task_key or row.get('taskKey')):
        return
    else:
        teardown = _worktree_teardown_reason(ctx, known)
        if teardown not in ('worktree_archived', 'worktree_absent'):
            return
        closed, detail = _close_worker_terminal(
            ctx, current, handle, worktree_gone=teardown == 'worktree_absent')
        record['closed'] = closed
        if detail:
            record['closeDetail'] = detail
    merged = {**recycle, **record}
    ctx.store.record_launch(row['attemptId'], {'status': 'unconfirmed',
        'worktree': {**known, 'workerRecycle': merged}})
    facts['workerRecycle'] = merged
