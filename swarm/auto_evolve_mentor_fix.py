"""Live mentor-fix channel for issue #830.

Bridges ``auto_evolve_taskflow`` mentor-fix campaigns to the Orca runtime.
``dispatch`` delivers the structured fix request to the pair Mentor's
mailbox — or launches a substitute Mentor when the recorded one is gone
but the Worker terminal still lives — and ``probe`` reads pair liveness
plus the completion marker the fix-request contract asks the Mentor to
answer with. Every refusal becomes an honest campaign status
(``requested``/``manual``); nothing here guesses that a send or a fix
happened.
"""

import json

import auto_evolve_lifecycle as ledger
import auto_evolve_mentor as mentor
from auto_evolve_prompts import mentored_mentor_prompt
from auto_evolve_tick_rpc import RpcError, rpc

FIX_REQUEST_SUBJECT = 'mentor-fix-request'
FIX_COMPLETE_MARKER = 'mentor-fix-complete'
FIX_BLOCKED_MARKER = 'mentor-fix-blocked'
FIX_INBOX_LIMIT = mentor.MENTOR_INBOX_LIMIT


def _pair(ctx, view):
    """(scheduler row, worktree receipt) for the campaign's attempt."""
    row = None
    store = getattr(ctx, 'store', None)
    attempt_id = view.get('attemptId')
    if store is not None and isinstance(attempt_id, str) and attempt_id:
        try:
            row = store.attempt(attempt_id)
        except Exception:
            row = None
    known = row.get('worktree') if isinstance(row, dict) else None
    if not isinstance(known, dict) or not known:
        known = None
        task_key = view.get('taskKey')
        root = getattr(ctx, 'root', None)
        if isinstance(task_key, str) and task_key and root is not None:
            try:
                report = ledger.status(root, task_key)
            except Exception:
                report = None
            for attempt in reversed((report or {}).get('attempts') or []):
                worktree = attempt.get('worktree')
                if isinstance(worktree, dict) and worktree:
                    known = worktree
                    break
    return row, (known if isinstance(known, dict) else {})


def _mentor_receipt(known):
    mentor_rc = known.get('mentor')
    return mentor_rc if isinstance(mentor_rc, dict) else {}


def _worker_handle(known, mentor_rc):
    handle = mentor_rc.get('workerHandle')
    if isinstance(handle, str) and handle:
        return handle
    handle = known.get('agentTerminalHandle')
    return handle if isinstance(handle, str) and handle else None


def _terminal_gone(ctx, handle):
    """Positive proof the host no longer knows this terminal; unreadable is
    not gone (fail closed like every other liveness check here)."""
    if not (isinstance(handle, str) and handle):
        return True
    try:
        response = mentor._invoke(ctx, ctx.transport, 'terminal.show',
                                  {'terminal': handle},
                                  ctx.args.status_timeout)
    except (RpcError, ValueError, OSError, KeyError, TypeError):
        return False
    if isinstance(response, dict) and response.get('ok') is False:
        return mentor._response_error_code(response) in mentor.TERMINAL_GONE_CODES
    return False


def _agent_alive(ctx, handle):
    """The host attests a live agent process; idle is alive."""
    try:
        status = rpc.read_agent_status(ctx.args, handle, ctx.transport)
    except (OSError, ValueError, KeyError, TypeError):
        return False
    return status.get('isRunningAgent') is True


def _fix_body(view):
    """Structured fix request text for the Mentor mailbox (#830).

    Carries the same facts the ledger record does — issue identity,
    baseline/current head, failure reason, per-check outcomes, dev
    progress, acceptance gate — plus the completion-marker contract.
    """
    request = view.get('request') or {}
    failure = request.get('failure') or {}
    checks = request.get('checks') or []
    lines = [
        'Mentor fix request %s (round %s/%s) for issue #%s (%s).' % (
            request.get('requestId'), request.get('round'),
            request.get('maxRounds'), request.get('issue'),
            request.get('title')),
        'The paired Worker is the single writer in worktree %s; you '
        'coordinate the fix and never write code yourself.'
        % request.get('worktree'),
        'Baseline %s, current head %s, target branch %s; archive %s.' % (
            request.get('baseSha'), request.get('headSha'),
            request.get('targetBranch'), request.get('archiveDir')),
        'Failure reason: %s; reverify reason: %s.' % (
            failure.get('reason'), failure.get('reverifyReason')),
        'Recorded checks: %s' % json.dumps(checks, ensure_ascii=False),
        'Dev progress: %s.' % json.dumps(request.get('progress') or {},
                                       ensure_ascii=False),
        'Acceptance: %s; fresh report.md and verification.json bound to '
        'the new HEAD in the archive directory.'
        % (request.get('acceptance') or {}).get('gate'),
    ]
    if request.get('feedback'):
        lines.append('Previous round feedback: %s' % json.dumps(
            request['feedback'], ensure_ascii=False))
    lines.append(
        'When the fix is complete and fresh evidence is in place, reply to '
        'the Worker with subject "%s"; if you cannot proceed, reply with '
        'subject "%s: <reason>".' % (FIX_COMPLETE_MARKER, FIX_BLOCKED_MARKER))
    return '\n'.join(lines)


def _send_fix(ctx, mentor_handle, run_id, body, view, worker_handle=None):
    """One durable mailbox send; the requestId makes retries replay-safe."""
    request_id = view.get('requestId')
    try:
        response = mentor.send_mentor_nudge(
            ctx, ctx.transport, mentor_handle, run_id,
            subject=FIX_REQUEST_SUBJECT, body=body,
            request_id=request_id, thread_id=request_id)
    except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
        return {'status': 'requested',
                'reason': getattr(error, 'code', None)
                or type(error).__name__}
    if isinstance(response, dict) and response.get('ok') is not False:
        return {'status': 'dispatched', 'mentorHandle': mentor_handle,
                'runId': run_id,
                **({'workerHandle': worker_handle}
                   if worker_handle else {})}
    return {'status': 'requested',
            'reason': 'send_refused:'
            + mentor._response_error_code(response)}


def _launch_substitute(ctx, request, row, known, wid, worker, body):
    """Start a substitute Mentor for a degraded/exited pair (#830).

    Same order as ``launch_mentor_pair``'s mentor half: Run bound to the
    live Worker, Mentor terminal, TUI-idle wait, role prompt, then the fix
    request itself. The new receipt persists on the scheduler row so the
    next probe sees the substitute identity. Any failure is ``manual`` —
    a half-built pair is never left unrecorded.
    """
    info = ((row or {}).get('request') or {}).get('mentor')
    agent = info.get('agent') if isinstance(info, dict) else None
    if not (isinstance(agent, str) and agent):
        return {'status': 'manual', 'reason': 'mentor_candidate_missing'}
    run_id = None
    try:
        run = mentor._invoke(
            ctx, ctx.transport, 'orchestration.runCreate',
            {'objective': 'Mentor fix %s: issue #%s' % (
                request.get('requestId'), request.get('issue')),
             'from': worker}, ctx.args.timeout)
        rpc.require(isinstance(run, dict) and run.get('ok') is not False,
                    mentor._refusal_reason(run, 'run_create_refused'))
        run_id = ((run.get('result') or {}).get('run') or {}).get('id')
        rpc.require(isinstance(run_id, str) and run_id,
                    mentor._refusal_reason(run, 'run_create_refused'))
        candidate = {key: info[key] for key in rpc.CANDIDATE_FIELDS
                     if key in info}
        created = mentor._invoke(
            ctx, ctx.transport, 'terminal.create',
            {'worktree': 'id:' + wid, 'startupAgent': agent,
             'autoEvolveCandidate': candidate,
             'title': 'Mentor (fix)', 'surfaceOwner': False,
             'orchestrate': True,
             'clientMutationId': request.get('requestId') + '-mentor'},
            ctx.args.timeout)
        rpc.require(isinstance(created, dict)
                    and created.get('ok') is not False,
                    mentor._refusal_reason(created, 'mentor_terminal_refused'))
        terminal = (created.get('result') or {}).get('terminal') or {}
        mentor_handle = terminal.get('handle')
        rpc.require(isinstance(mentor_handle, str) and mentor_handle,
                    mentor._refusal_reason(created, 'mentor_terminal_refused'))
        mentor._await_mentor_tui_idle(ctx, ctx.transport, mentor_handle)
        fake_request = {'issue': request.get('issue'),
                        'repo': request.get('repo'),
                        'url': request.get('issueUrl')}
        context = {'issueUrl': request.get('issueUrl'),
                   'repoPath': request.get('worktree'),
                   'baseRef': request.get('baseSha'), 'briefPath': '',
                   'archiveDir': request.get('archiveDir'),
                   'deadlineAt': ''}
        mentor._send_agent_prompt(
            ctx, ctx.transport, mentor_handle,
            mentored_mentor_prompt(fake_request, run_id, worker,
                                   mentor_handle, context),
            ctx.args.timeout)
    except (RpcError, ValueError, OSError, KeyError, TypeError) as error:
        if isinstance(run_id, str) and run_id and worker:
            try:
                mentor._invoke(ctx, ctx.transport, 'orchestration.runUnbind',
                               {'run': run_id, 'from': worker},
                               ctx.args.timeout)
            except (RpcError, ValueError, OSError, KeyError, TypeError):
                pass
        return {'status': 'manual',
                'reason': 'substitute_failed:%s' % (
                    getattr(error, 'code', None) or type(error).__name__)}
    receipt = {'status': 'active', 'reason': None, 'runId': run_id,
               'mentorHandle': mentor_handle, 'mentorAgent': agent,
               'mentorPoolId': info.get('poolId'),
               'mentorCandidateId': info.get('candidateId'),
               'mentorProfile': info.get('profile'),
               'mentorModelId': info.get('modelId'),
               'workerHandle': worker, 'workerPrompt': None,
               'substitute': True}
    try:
        ctx.store.record_launch(
            request.get('attemptId'),
            {'status': 'unconfirmed',
             'worktree': {**known, 'mentor': receipt}})
    except Exception:
        pass
    return {'status': 'dispatched', 'mentorHandle': mentor_handle,
            'runId': run_id, 'workerHandle': worker, 'mentorAgent': agent,
            'mentorPoolId': info.get('poolId')}


def _dispatch(ctx, request):
    """Dispatch callable for ``taskflow.sync_mentor_fix`` (#830)."""
    view = {'taskKey': request.get('taskKey'),
            'attemptId': request.get('attemptId'),
            'requestId': request.get('requestId'),
            'issue': request.get('issue'), 'request': request}
    row, known = _pair(ctx, view)
    mentor_rc = _mentor_receipt(known)
    worker = _worker_handle(known, mentor_rc)
    wid = known.get('id')
    body = _fix_body(view)
    mentor_handle = mentor_rc.get('mentorHandle')
    run_id = mentor_rc.get('runId')
    if (mentor_rc.get('status') == 'active'
            and isinstance(mentor_handle, str) and mentor_handle
            and isinstance(run_id, str) and run_id
            and not _terminal_gone(ctx, mentor_handle)):
        return _send_fix(ctx, mentor_handle, run_id, body, view, worker)
    # Degraded pair (#776), exited Mentor or missing identity: a substitute
    # Mentor is only possible while the Worker terminal still lives; with
    # neither, the honest result is a manual handoff.
    if not (isinstance(wid, str) and wid and worker):
        return {'status': 'manual', 'reason': 'no_live_executor'}
    if _terminal_gone(ctx, worker):
        return {'status': 'manual', 'reason': 'worker_terminal_gone'}
    return _launch_substitute(ctx, request, row, known, wid, worker, body)


def _fix_marker(message, marker):
    """The marker line of a Mentor completion reply, or None."""
    subject = message.get('subject')
    body = message.get('body')
    for text in (subject, body if isinstance(body, str) else ''):
        if not isinstance(text, str):
            continue
        for line in text.splitlines():
            line = line.strip()
            if line.startswith(marker):
                return line
    return None


def _scan_inbox(ctx, mentor_handle, run_id, worker_handle):
    """Newest Mentor fix marker in the pair Run's mailbox, or 'fixing'."""
    try:
        result = ctx.read('orchestration.inbox',
                          {'run': run_id, 'limit': FIX_INBOX_LIMIT})
    except (OSError, ValueError, KeyError, TypeError, RpcError):
        return {'status': 'fixing'}
    messages = result.get('messages') if isinstance(result, dict) else None
    if not isinstance(messages, list):
        return {'status': 'fixing'}
    found = None
    for message in messages:
        if not isinstance(message, dict):
            continue
        sender = message.get('from_handle') or message.get('fromHandle')
        if sender != mentor_handle:
            continue
        for marker, status in ((FIX_BLOCKED_MARKER, 'blocked'),
                               (FIX_COMPLETE_MARKER, 'done')):
            line = _fix_marker(message, marker)
            if line is not None:
                found = (status, line)
    if found is None:
        return {'status': 'fixing'}
    status, line = found
    if status == 'done':
        return {'status': 'done'}
    reason = line.split(':', 1)[1].strip() if ':' in line else ''
    return {'status': 'blocked',
            'reason': reason or 'mentor_blocked'}


def _probe(ctx, view):
    """Probe callable for ``taskflow.sync_mentor_fix`` (#830)."""
    _row, known = _pair(ctx, view)
    mentor_rc = _mentor_receipt(known)
    mentor_handle = view.get('mentorHandle') \
        or mentor_rc.get('mentorHandle')
    run_id = view.get('runId') or mentor_rc.get('runId')
    worker = _worker_handle(known, mentor_rc)
    if not (isinstance(mentor_handle, str) and mentor_handle
            and isinstance(run_id, str) and run_id):
        return {'status': 'lost', 'reason': 'mentor_identity_missing'}
    if _terminal_gone(ctx, mentor_handle) or not _agent_alive(ctx, mentor_handle):
        return {'status': 'lost', 'reason': 'mentor_terminal_gone'}
    return _scan_inbox(ctx, mentor_handle, run_id, worker)


def make_channel(ctx):
    """(dispatch, probe) callables bound to one tick context."""
    return (lambda request: _dispatch(ctx, request),
            lambda view: _probe(ctx, view))
