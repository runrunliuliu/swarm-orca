"""Observe live bindings, reconcile claims and escalate permission requests."""

import sqlite3

import auto_evolve_lifecycle as ledger
import auto_evolve_mentor_watch as mentor_watch
import auto_evolve_ops as ops
from auto_evolve_plan import TRAE_HOOK_REVIEW
from auto_evolve_mentor import (WORKER_RECYCLE_STATES, mentor_recycle_pending,
                                recycle_mentored, recycle_worker_terminal,
                                worker_recycle_pending)
from auto_evolve_settlement import ACTIVE, observe_completion, settle_completion, is_terminal_gone
from auto_evolve_tick_rpc import RpcError, complete, rpc


def bound(tree, request):
    item = tree.get('linkedWorkItem') or {}
    context = tree.get('linkedTaskSourceContext') or {}
    repo = request['repo'][3:]
    # Issue #752: the bound provider is the request's Orca #721 providerIdentity
    # provider ('github' or 'gitea'); both the work item and the source context
    # must carry it, so a workspace minted under one provider never satisfies
    # a request authorized under another.
    provider = ((request.get('providerIdentity') or {}).get('provider')
                or 'github')
    return (tree.get('repoId') == repo and item.get('provider') == provider
            and item.get('type') == 'issue' and item.get('number') == request['issue']
            and item.get('repoId') == repo and context.get('repoId') == repo
            and context.get('provider') == provider
            and context.get('hostId') == 'local'
            and context.get('providerIdentity') == request['providerIdentity'])


def blocked_recovery(row, attempt):
    """Bounded recheck scope for reconcile-blocked attempts (issue #445).

    Only an attempt that still holds its execution slot, was blocked by the
    reconcile timeout itself and still pairs with its ledger attempt is
    re-observed. Every other Blocked reason and every unpaired row keeps the
    manual-takeover semantics: no release, no re-dispatch, no second launch.
    """
    return (isinstance(row, dict) and row.get('state') == 'Blocked'
            and row.get('lastReason') == 'reconcile_blocked'
            and row.get('slot') == 'held'
            and isinstance(attempt, dict)
            and attempt.get('attemptId') == row.get('attemptId'))


def _recorded_terminal_handles(worktree):
    """Every agent handle a worktree receipt still owes, mentor halves included."""
    handles = set()
    if not isinstance(worktree, dict):
        return handles
    for key in ('agentTerminalHandle', 'terminalHandle'):
        handle = worktree.get(key)
        if isinstance(handle, str) and handle:
            handles.add(handle)
    mentor = worktree.get('mentor')
    if isinstance(mentor, dict):
        for key in ('workerHandle', 'mentorHandle'):
            handle = mentor.get(key)
            if isinstance(handle, str) and handle:
                handles.add(handle)
    return handles


def _live_terminal_handles(state):
    """Terminal handles still owed by non-terminal attempts (issue #822).

    ``WORKER_RECYCLE_STATES`` is the live/recycle boundary — it keeps
    ``ManualTakeover`` live like the Mentor half, where the wider lifecycle
    ``TERMINAL_STATES`` would wrongly free its handle. Only the latest
    scheduler row per task and unpaired ledger attempts can still be live;
    every other recorded handle belongs to a settled attempt whose own
    recycle path owns it.
    """
    handles = set()
    for item in (state or {}).get('tasks') or []:
        row = item.get('scheduler')
        if isinstance(row, dict):
            if row.get('state') in WORKER_RECYCLE_STATES:
                continue
            handles |= _recorded_terminal_handles(row.get('worktree'))
        else:
            attempt = item.get('ledger')
            if not isinstance(attempt, dict) \
                    or attempt.get('state') in WORKER_RECYCLE_STATES:
                continue
            handles |= _recorded_terminal_handles(attempt.get('worktree'))
    return handles


def _pair_mentor_terminal(known, worker_handle, terminal):
    """True only for the live Mentor terminal of the recorded active pair.

    Every part of the pair identity must check out — an active status, a
    non-empty recorded handle equal to this terminal's, a Run id and a
    worker handle matching the one being proven gone. Anything less
    (degraded residue, a missing field, a different handle) keeps the
    terminal counted as a possible surviving agent (#594 + #599).
    """
    mentor = known.get('mentor') if isinstance(known, dict) else None
    if not isinstance(mentor, dict) or mentor.get('status') != 'active':
        return False
    handle = mentor.get('mentorHandle')
    if not (isinstance(handle, str) and handle
            and handle == terminal.get('handle')):
        return False
    run_id = mentor.get('runId')
    if not (isinstance(run_id, str) and run_id):
        return False
    bound_worker = mentor.get('workerHandle')
    return (isinstance(bound_worker, str) and bool(bound_worker)
            and bound_worker == worker_handle)


def _terminal_agent_free(ctx, terminal):
    """True only when the host attests no agent process on this terminal.

    A missing handle, a refused or malformed status read, or any
    ``isRunningAgent`` other than an explicit ``False`` is not proof of
    exit: the terminal still counts as a possible surviving agent and the
    attempt keeps its slot (issue #823).
    """
    handle = terminal.get('handle')
    if not (isinstance(handle, str) and handle):
        return False
    try:
        status = rpc.read_agent_status(ctx.args, handle, ctx.transport)
    except (OSError, ValueError, KeyError, TypeError):
        return False
    return status.get('isRunningAgent') is False


def observe(ctx, request, known, *, probe_identity=False, runtime_adopted=False):
    # ``runtime_adopted`` lets an orphaned attempt keep its workspace /
    # terminal / agent checks once the scheduler row carries this runtime's
    # adoption; those checks below still apply unchanged. Callers only
    # pass it for orphaned attempts, and never enable ``probe_identity``
    # before the adoption is recorded (the host consumes pending launch
    # evidence on a terminal verdict).
    rpc.require(runtime_adopted or request['runtimeId'] == ctx.args.runtime_id,
                'runtime_identity_mismatch')
    wid = known.get('id')
    if not (isinstance(wid, str) and wid):
        # The persisted id is missing (e.g. the create timed out before it
        # was recorded): only the unarchived listing can name the bound
        # workspace, and its page cap no longer counts archived rows (#410).
        listing = ctx.read('worktree.list', {
            'repo': request['repo'], 'limit': ctx.args.worktree_limit,
            'includeArchived': False})
        rpc.require(complete(listing), 'worktree_scope_incomplete')
        # An old host ignores includeArchived, so archived rows can still
        # arrive: never let a historical archive satisfy the live binding.
        matches = [tree for tree in listing['worktrees']
                   if not tree.get('isArchived') and bound(tree, request)]
        rpc.require(len(matches) == 1, 'worktree_not_unique')
        wid = matches[0]['id']
        rpc.require(wid and (not known.get('id') or known['id'] == wid),
                    'workspace_identity_mismatch')
    selector = {'worktree': 'id:' + wid}
    tree = ctx.read('worktree.show', selector)['worktree']
    rpc.require(tree['id'] == wid and bound(tree, request)
                and tree.get('createdWithAgent') == request['agent'],
                'workspace_identity_mismatch')
    terminals = ctx.read('terminal.list', selector)
    rpc.require(complete(terminals), 'terminal_scope_incomplete')
    expected = known.get('agentTerminalHandle')
    entries = terminals['terminals']
    rpc.require(isinstance(entries, list)
                and all(isinstance(t, dict) for t in entries),
                'terminal_scope_incomplete')
    if isinstance(expected, str) and expected:
        matches = [t for t in entries if t.get('handle') == expected]
        if matches and all(t.get('worktreeId') != wid for t in matches):
            rpc.require(False, 'terminal_identity_mismatch')
        if not matches:
            # Another terminal in the same workspace may be a surviving
            # agent under a fresh handle: absence is only provable when
            # every other terminal in the workspace is proven to run no
            # agent process — the verified Mentor terminal of the recorded
            # active pair aside (#594 verdict gates + #599 runtime pair,
            # #823 cross-restart survivor probe).
            survivors = [t for t in entries
                         if t.get('worktreeId') == wid
                         and not _pair_mentor_terminal(known, expected, t)]
            live = [t for t in survivors if not _terminal_agent_free(ctx, t)]
            rpc.require(not live, 'terminal_not_unique')
            # A complete binding-scoped listing no longer contains the
            # recorded terminal: the original process handle is gone
            # (e.g. after an Orca/runtime restart). Workspace binding was
            # already verified above; report the absence explicitly so
            # reconciliation can use deterministic completion evidence
            # instead of treating a lost handle as an identity mismatch.
            observation = {'workspace': {'id': wid, 'path': tree.get('path'),
                                         'head': tree.get('head')},
                           'terminal': {'handle': expected, 'gone': True}}
            # A gone terminal is exactly the post-restart case where the
            # durable startup-followup record matters (issue #498): the new
            # runtime may still answer by the recorded handle.
            try:
                followup = ctx.read('terminal.startupFollowup',
                                     {'terminal': expected}).get('startupFollowup')
            except (OSError, ValueError, KeyError, TypeError):
                followup = None
            if isinstance(followup, dict):
                observation['startupFollowup'] = followup
            return observation
    handles = [t['handle'] for t in entries if t.get('worktreeId') == wid
               and (not expected or t.get('handle') == expected)]
    rpc.require(len(handles) == 1 and handles[0], 'terminal_not_unique')
    handle = handles[0]
    terminal = ctx.read('terminal.show', {'terminal': handle})['terminal']
    rpc.require(terminal['handle'] == handle and terminal['worktreeId'] == wid,
                'terminal_identity_mismatch')
    status = rpc.read_agent_status(ctx.args, handle, ctx.transport)
    # The host's startup-prompt delivery-phase record (issue #476) names
    # which stage failed when no turn is observed; absent on older hosts.
    try:
        followup = ctx.read('terminal.startupFollowup',
                             {'terminal': handle}).get('startupFollowup')
    except (OSError, ValueError, KeyError, TypeError):
        followup = None
    terminal_info = {'handle': handle}
    if status.get('isRunningAgent') is False:
        # The host reports no live agent process on the recorded terminal:
        # confirmed exit, distinct from an unknown/missing status.
        terminal_info['exited'] = True
    observation = {'workspace': {'id': wid, 'path': tree.get('path'),
                                 'head': tree.get('head')},
                   'terminal': terminal_info,
                   'agentStatus': status}
    if isinstance(followup, dict):
        observation['startupFollowup'] = followup
    if (status['isRunningAgent'] is True
            and status['status'] in rpc.launch_delivery.TURN_STATES):
        observation['delivery'] = {'verdict': ledger.DELIVERY_STARTED}
    # The host consumes pending launch evidence. Never probe it in preview,
    # and only for paired scheduler attempts that actually use identity.
    if probe_identity:
        observation['identity'] = ctx.read('agent.quota.launchOutcome',
                                            {'terminalHandle': handle})
    return observation


def reconcile(ctx):
    state = ops.collect_status(ctx.root, policy=ctx.policy, at=ctx.clock())
    status = state['scheduler']['status'] or {}
    ctx.report['stops'] = status.get('stops', [])
    ctx.report['occupancy'] = status.get('occupancy')
    ctx.observed_occupants = ops.occupied_task_keys(state)
    ctx.held = bool(state['diagnostics'] or ctx.observed_occupants)
    live_handles = _live_terminal_handles(state)
    for entry in state['tasks']:
        row, attempt = entry['scheduler'], entry['ledger']
        if entry['state'] not in ACTIVE and not blocked_recovery(row, attempt):
            if mentor_recycle_pending(row, attempt=attempt,
                                      task_flow=entry.get('taskFlow'),
                                      ctx=ctx, task_key=entry['taskKey']):
                # A settled mentored pair owes only Mentor teardown
                # (issue #526): no observation, no settle, no held slot —
                # execute mode closes the surface then unbinds the Run.
                facts = {'runtimeId': ctx.args.runtime_id,
                         'attemptId': (row or {}).get('attemptId'),
                         'mentorRecyclePending': True}
                if ctx.execute and ctx.store is not None and row is not None:
                    recycle_mentored(
                        ctx, row, facts, attempt=attempt,
                        task_flow=entry.get('taskFlow'),
                        accepted_ready=(row.get('state') == 'Accepted'),
                        task_key=entry['taskKey'])
                ctx.report['reconciliation'].append(facts)
                continue
            if worker_recycle_pending(row, ctx=ctx, task_key=entry['taskKey'],
                                      live_handles=live_handles):
                # A settled attempt whose worktree is archived/gone still
                # owes its Worker terminal close (issue #822): the Mentor
                # half above runs first, so by this point the pair is
                # already unbound or never existed.
                facts = {'runtimeId': ctx.args.runtime_id,
                         'attemptId': (row or {}).get('attemptId'),
                         'workerRecyclePending': True}
                if ctx.execute and ctx.store is not None and row is not None:
                    recycle_worker_terminal(ctx, row, facts,
                                            task_key=entry['taskKey'],
                                            live_handles=live_handles)
                ctx.report['reconciliation'].append(facts)
            continue
        ctx.held = True
        if row:
            request = row['request']
        else:
            task = state['ledger']['tasks'][entry['taskKey']]['task']
            agent = ((attempt['recommendation'] or {}).get('agent')
                     or (attempt.get('worktree') or {}).get('createdWithAgent'))
            request = {**task, 'runtimeId': attempt['runtimeId'],
                       'attemptId': attempt['attemptId'], 'agent': agent}
        aid = request['attemptId']
        association = ((attempt or {}).get('worktree') or {})
        known = (row or {}).get('worktree') or {
            'id': association.get('worktreeId'),
            'agentTerminalHandle': association.get('terminalHandle')}
        facts = {'runtimeId': request['runtimeId'], 'attemptId': aid}
        orphaned = request['runtimeId'] != ctx.args.runtime_id
        adopted = orphaned and _runtime_adopted(ctx, row)
        # An orphaned attempt that is not yet adopted gets the read-only
        # binding observation first: probing launchOutcome would consume
        # pending launch evidence on the host before the store has proven
        # that this runtime may adopt the attempt.
        probe = bool(row) and ctx.store is not None and not (orphaned and not adopted)
        try:
            facts.update(ctx.observe(
                request, known, probe_identity=probe, runtime_adopted=orphaned))
        except (OSError, ValueError, KeyError, TypeError) as error:
            facts.update(error=str(error) if isinstance(error, RpcError) else type(error).__name__,
                         workspace={'id': known.get('id')},
                         terminal={'handle': known.get('agentTerminalHandle')})
        observe_completion(ctx, row, attempt, request, facts)
        if orphaned and not adopted:
            # The launch request still names the pre-restart runtime. The
            # read-only observation above already proved (or disproved)
            # the recorded workspace/terminal binding; the store then
            # re-checks the authorization atomically before adopting.
            facts['recovery'] = _recover_runtime(ctx, row, attempt, request, facts)
            adopted = facts['recovery'].get('verdict') == 'adopted'
            if not adopted:
                facts.setdefault('error', 'runtime_identity_mismatch')
            elif row is not None and ctx.store is not None:
                # Adoption just rewrote the scheduler worktree receipt;
                # reload it so settle() merges into the adopted row
                # instead of overwriting runtimeRecovery with a stale copy.
                row = ctx.store.attempt(row['attemptId']) or row
                if ('identity' not in facts and not facts.get('error')
                        and not is_terminal_gone(facts)):
                    try:
                        facts['identity'] = ctx.read(
                            'agent.quota.launchOutcome',
                            {'terminalHandle': facts['terminal']['handle']})
                    except (OSError, ValueError, KeyError, TypeError) as error:
                        facts.update(
                            error=str(error) if isinstance(error, RpcError)
                            else type(error).__name__)
        if request.get('agent') == 'trae':
            reason = (facts.get('turnEvidence') or {}).get('reason')
            if not reason and (facts.get('identity') or {}).get('status') in ('pending', 'unverified'):
                reason = 'identity_unverified'
            if reason and reason not in ('turn_running', 'permission_wait'):
                facts['traeHook'] = {'reason': reason, 'nextAction': TRAE_HOOK_REVIEW}
        ctx.report['reconciliation'].append(facts)
        if not ctx.store:
            facts['identityCheck'] = 'deferred'
        if (not ctx.store and not ctx.reconcile_only) \
                or (orphaned and (not adopted or facts.get('error'))):
            continue
        if not row or not attempt or aid != attempt['attemptId']:
            facts['unpaired'] = True
        if row:
            if ctx.store:
                ctx.settle(row, attempt, facts)
                # Post-settlement recycle of the read-only Mentor half
                # (issue #526): only execute mode, only settled states.
                recycle_mentored(ctx, row, facts, attempt=attempt,
                                 task_flow=entry.get('taskFlow'),
                                 task_key=entry['taskKey'])
        elif attempt and attempt['state'] in ('Starting', 'Unconfirmed'):
            # Never invent an authorization or a scheduler row for a
            # standalone rpc.py attempt. Keep its ledger claim occupied.
            ref = {'taskKey': entry['taskKey'], 'attemptId': aid}
            if attempt['state'] == 'Starting':
                ledger.mark_unconfirmed(ctx.root, ref, 'launch_outcome_unknown')
            ledger.transition(ctx.root, ref, 'Reconciling', reason='reconcile_started')
        elif attempt and attempt['state'] in ('Running', 'Validating'):
            settle_completion(ctx, None, attempt, facts, task_key=entry['taskKey'])
        _escalate_permission(ctx, entry, row, attempt, request, facts)
        # The startup watch runs before _escalate_mentor so an injected
        # mentor_escalate verdict fires in the same tick (#706).
        mentor_watch.tick(ctx, entry, row, attempt, request, facts)
        _escalate_mentor(ctx, entry, row, attempt, request, facts)
    return {}


def _decision_authorization(ctx):
    auth = ctx.store.authorization() or {}
    valid_until = auth.get('deadlineAt')
    if type(valid_until) is not int or valid_until <= ctx.clock():
        return None
    return valid_until


def _escalate_permission(ctx, entry, row, attempt, request, facts):
    if (facts.get('error') or ctx.store is None
            or request.get('runtimeId') != ctx.args.runtime_id):
        return
    agent_status = facts.get('agentStatus')
    if not (isinstance(agent_status, dict)
            and agent_status.get('isRunningAgent') is True
            and agent_status.get('status') == 'permission'):
        return
    aid = request['attemptId']
    if not (attempt and attempt.get('attemptId') == aid
            and attempt.get('state') == 'Running'):
        return
    ref = {'taskKey': entry['taskKey'], 'attemptId': aid}
    if ledger.attempt_state(ctx.root, ref) != 'Running':
        return
    if row is not None and (ctx.store.attempt(aid) or {}).get('state') != 'Running':
        return
    worktree_id = (facts.get('workspace') or {}).get('id') or ''
    terminal_handle = (facts.get('terminal') or {}).get('handle') or ''
    agent = (request.get('agent')
             or (attempt.get('recommendation') or {}).get('agent')
             or 'agent')
    issue = request.get('issue') if request.get('issue') is not None else entry.get('issue')
    # Only an active, unexpired authorization bounds the decision. A
    # NeedsDecision card is outside ACTIVE (tick stops reconciling it) and
    # center drops a decision whose validUntil has already passed, so
    # escalating with no live authorization would strand the attempt
    # instead of escalating it. Without one, keep reconciling as before.
    valid_until = _decision_authorization(ctx)
    if valid_until is None:
        return
    question = (
        f"Agent {agent} on issue #{issue} is waiting for a permission decision "
        f"in terminal {terminal_handle}. Approve or deny the prompt in the terminal, "
        "then confirm here to resume."
    )
    card = {
        'type': 'permission',
        'recommended': 'continue',
        'impact': (
            'This attempt is paused on an interactive agent permission prompt '
            'and continues holding its execution slot until resolved.'
        ),
        'consequence': (
            'Confirming continue returns the attempt to Running so the next tick '
            'resumes reconciliation; leaving it unresolved keeps the slot held.'
        ),
        'evidence': (
            f'terminal.agentStatus reported status=permission (isRunningAgent=true) '
            f'on terminal {terminal_handle} in worktree {worktree_id}.'
        ),
        'rollback': (
            'Use takeover or cancel on this attempt if you want to stop the agent '
            'instead of continuing.'
        ),
        'reversibility': 'reversible',
        'comparison': {
            'continue': {
                'benefit': 'Resumes tick reconciliation and completion settlement after handling the prompt in the terminal.',
                'cost': 'Requires checking and responding to the permission prompt in the workspace terminal first.',
                'risk': 'If the prompt is still waiting in the terminal, the next tick will re-raise this decision card.',
            },
            'keep_waiting': {
                'benefit': 'Leaves the attempt paused in NeedsDecision while you inspect the terminal before continuing.',
                'cost': 'Keeps the execution slot occupied and counts toward human backlog until resolved.',
                'risk': 'If the authorization expires before resolution, deciding later transitions the attempt to Blocked.',
            },
        },
        'context': {
            'worktreeId': worktree_id,
            'terminalHandle': terminal_handle,
        },
    }
    try:
        result = ops.request_decision(
            ctx.root, aid, question=question,
            options=['continue', 'keep_waiting'],
            valid_until=valid_until, task_key=entry['taskKey'],
            at=ctx.clock(), card=card)
    except ops.OpsError as error:
        facts['decisionRequest'] = {'code': error.code}
        return
    facts['decisionRequest'] = {
        'ok': True,
        'state': 'NeedsDecision',
        'duplicate': bool((result.get('ledger') or {}).get('duplicate')),
    }


def _escalate_mentor(ctx, entry, row, attempt, request, facts):
    """Turn an unhandled Mentor ``escalate`` verdict into NeedsDecision (#594)."""
    if (facts.get('error') or ctx.store is None
            or (request.get('runtimeId') != ctx.args.runtime_id and not _runtime_adopted(ctx, row))):
        return
    mentor = facts.get('mentor')
    if not (isinstance(mentor, dict)
            and mentor.get('verdict') == 'escalate'
            and facts.get('mentorGate') == 'mentor_escalate'):
        return
    aid = request['attemptId']
    if not (attempt and attempt.get('attemptId') == aid
            and attempt.get('state') == 'Running'):
        return
    ref = {'taskKey': entry['taskKey'], 'attemptId': aid}
    if ledger.attempt_state(ctx.root, ref) != 'Running':
        return
    if row is not None and (ctx.store.attempt(aid) or {}).get('state') != 'Running':
        return
    valid_until = _decision_authorization(ctx)
    if valid_until is None:
        return
    issue = request.get('issue') if request.get('issue') is not None else entry.get('issue')
    checkpoint = mentor.get('checkpoint') or 'unknown'
    message_key = mentor.get('messageKey') or 'unknown'
    summary = mentor.get('summary') or 'Mentor escalated without a summary.'
    question = (
        f"Mentor escalated mentored attempt {aid} on issue #{issue} at "
        f"checkpoint {checkpoint}. {summary} Leave this decision pending to "
        "keep waiting with the Mentor pair bound, or use takeover/cancel to "
        "stop the attempt."
    )
    card = {
        'type': 'mentor_escalate',
        'recommended': 'continue',
        'impact': (
            'The mentored pair is paused on an explicit Mentor escalate '
            'verdict and continues holding its execution slot until resolved.'
        ),
        'consequence': (
            'Continuing returns the attempt to Running so the next tick can '
            'observe the authorized follow-up cycle; leaving the card '
            'unresolved keeps it in NeedsDecision and preserves the pair.'
        ),
        'evidence': (
            f"Latest Mentor verdict in pair run {mentor.get('runId')} is "
            f"escalate at checkpoint {checkpoint} (message {message_key}). "
            f"{summary}"
        ),
        'rollback': (
            'Use takeover or cancel on this attempt if the pair should stop '
            'instead of continuing.'
        ),
        'reversibility': 'reversible',
        'comparison': {
            'continue': {
                'benefit': 'Resumes reconciliation without recycling the Mentor or unbinding the pair Run.',
                'cost': 'Requires the operator to authorize and drive the bounded follow-up cycle.',
                'risk': 'If no newer Mentor verdict arrives, the attempt remains paused rather than settling.',
            },
        },
        'context': {
            'worktreeId': (facts.get('workspace') or {}).get('id') or '',
            'terminalHandle': (facts.get('terminal') or {}).get('handle') or '',
            'mentorHandle': mentor.get('mentorHandle'),
            'mentorRunId': mentor.get('runId'),
            'workerHandle': mentor.get('workerHandle'),
            'checkpoint': checkpoint,
            'mentorMessageKey': message_key,
            'mentorMessageId': mentor.get('messageId'),
            'mentorSequence': mentor.get('sequence'),
            'escalation': summary[:800],
        },
    }
    try:
        result = ops.request_decision(
            ctx.root, aid, question=question,
            options=['continue'],
            valid_until=valid_until, task_key=entry['taskKey'],
            at=ctx.clock(), card=card)
    except ops.OpsError as error:
        facts['mentorDecision'] = {'code': error.code}
        return
    facts['mentorDecision'] = {
        'ok': True,
        'state': 'NeedsDecision',
        'duplicate': bool((result.get('ledger') or {}).get('duplicate')),
        'messageKey': message_key,
    }


def _runtime_adopted(ctx, row):
    """True when the scheduler row already carries this runtime's adoption."""
    recovery = ((row or {}).get('worktree') or {}).get('runtimeRecovery')
    request = (row or {}).get('request') or {}
    return (isinstance(recovery, dict)
            and recovery.get('runtimeId') == ctx.args.runtime_id
            and recovery.get('previousRuntimeId') == request.get('runtimeId'))


def _recover_runtime(ctx, row, attempt, request, facts):
    """Recovery verdict for an attempt still bound to a previous runtime.

    The read-only observation has already run; this step only decides and,
    when a writable store exists, records the adoption. It never rewrites
    the original request and never releases occupancy: a blocked verdict
    keeps every held claim/slot/reservation for the manual takeover path.
    """
    base = {'runtimeId': ctx.args.runtime_id,
            'previousRuntimeId': request['runtimeId']}
    if row is None:
        return {**base, 'verdict': 'blocked', 'reason': 'no_scheduler_binding'}
    if attempt is None or attempt.get('attemptId') != request.get('attemptId'):
        return {**base, 'verdict': 'blocked', 'reason': 'attempt_unpaired'}
    if facts.get('error'):
        return {**base, 'verdict': 'blocked', 'reason': str(facts['error'])}
    if ctx.store is None:
        return {**base, 'verdict': 'preview', 'reason': 'no_store'}
    agent = facts.get('agentStatus') or {}
    evidence = {
        'workspace': facts.get('workspace'),
        'terminal': facts.get('terminal'),
        'agentStatus': {'status': agent.get('status'),
                        'isRunningAgent': agent.get('isRunningAgent')},
        'completion': (facts.get('completion') or {}).get('verdict'),
    }
    try:
        result = ctx.store.record_runtime_recovery(
            row['attemptId'], runtime_id=ctx.args.runtime_id,
            previous_runtime_id=request['runtimeId'], evidence=evidence,
            at=ctx.clock())
    except (ValueError, OSError, sqlite3.Error) as error:
        # A refused or unreadable store leaves the attempt held for the
        # next round; the verdict is per-tick, never persisted.
        reason = getattr(error, 'code', None) or type(error).__name__
        return {**base, 'verdict': 'blocked', 'reason': reason,
                'detail': getattr(error, 'detail', None)}
    return {**base, 'verdict': 'adopted', 'duplicate': result['duplicate']}
