#!/usr/bin/env python3
"""Bounded direct-RPC tool for auto_evolve. Read SKILL.md before --execute.

Only worktree.create can mutate; preview is its default. A durable per-issue
intent prevents repeat submissions from this tool's shared state directory.
A successful create is still judged twice: a workspace without the requested
agent's own terminal is agent_not_started, and a session that never publishes a
turn is launch_unconfirmed. Neither is a success. --execute also records the
task, attempt, claim and launch verdict in the lifecycle ledger; a negative
verdict is written before it is reported. This does not implement approval,
global locking or a background scheduler.
"""
import argparse
import fcntl
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from pathlib import Path

# A caller may forget `python3 -B`; a runtime run must never write bytecode into the skill
# artifact it is shipped in (issue #201). This has to stay above the sibling imports.
sys.dont_write_bytecode = True

import launch_delivery
import task_tier
from rpc_transport import RpcError, call

READ_METHODS = frozenset({
    'status.get', 'repo.show', 'github.repoSlug', 'github.repoUpstream',
    'github.listWorkItems', 'github.workItem', 'github.workItemDetails',
    'worktree.list', 'worktree.show', 'worktree.createStatus',
    'terminal.list', 'terminal.show', 'terminal.read', 'terminal.agentStatus',
    'terminal.agentTurnEvidence', 'terminal.startupFollowup',
})

# Bound on the read-only observation that follows a create carrying a startup prompt.
# The window has to outlast an agent TUI starting, not just a write: the incident this
# check exists for showed a healthy TUI and an empty composer after ~10s of wrapper noise.
DEFAULT_DELIVERY_TIMEOUT = 120.0
DEFAULT_DELIVERY_POLL = 2.0
DEFAULT_STATUS_TIMEOUT = 30.0
# Short window for the post-launch model/status row to land (issue #317). It is
# separate from the delivery window: the brief is already proven delivered.
DEFAULT_IDENTITY_TIMEOUT = 30.0
CREATE_FIELDS = frozenset({
    'repo', 'name', 'baseBranch', 'linkedIssue', 'linkedWorkItem',
    'linkedTaskSourceContext', 'startupAgent', 'startupPrompt',
    'clientMutationId', 'noParent', 'setupDecision', 'activate', 'sparseCheckout',
    'autoEvolveCandidate',
})

# AE-15: an explicit launch candidate is exactly these five fields, all
# non-empty strings. It travels on agent.quota.recommend and worktree.create
# only when the operator named a configuration; the default path never sends it.
CANDIDATE_FIELDS = ('candidateId', 'agent', 'profile', 'modelId', 'poolId')
CANDIDATE_KEYS = frozenset(CANDIDATE_FIELDS)


class AgentNotStarted(RpcError):
    """A create succeeded without the requested agent: half success, never a result."""
    code = 'agent_not_started'


class LaunchUnconfirmed(RpcError):
    """The agent started but its session never showed the task arriving.

    The error carries the observation receipt, so the caller reports what was seen
    (status reads, whether the agent ran, whether the pane showed shell noise)
    instead of guessing. Nothing is resent: a retry would duplicate a brief that
    may still be delivered late, and the native receipt is already recorded.
    """
    code = 'launch_unconfirmed'


class LaunchReceiptMismatch(RpcError):
    """The create receipt's launchReceipt does not echo the explicit candidate.

    The workspace and agent may exist, but the launched configuration is not the
    one that was authorized; this is recorded as unconfirmed and never retried.
    """
    code = 'launch_receipt_mismatch'


class LaunchIdentityPending(RpcError):
    """Identity evidence has not landed inside the window (issue #317).

    Distinct from a verified-path failure: the attempt is Unconfirmed with its
    claim held, and reconciliation keeps polling instead of pausing the pool.
    """
    code = 'identity_unverified'


def require(condition, message):
    if not condition:
        raise RpcError(message)


def validate_candidate(value):
    """Exactly the five non-empty candidate fields, normalized, or a refusal."""
    require(isinstance(value, dict), 'invalid_auto_evolve_candidate')
    require(set(value) == CANDIDATE_KEYS, 'invalid_auto_evolve_candidate')
    candidate = {key: value[key] for key in CANDIDATE_FIELDS}
    require(all(isinstance(item, str) and item.strip() for item in candidate.values()),
            'invalid_auto_evolve_candidate')
    return candidate


def validate(method, params):
    require(isinstance(params, dict), 'params must be an object')
    require(method in READ_METHODS or method == 'worktree.create', 'method_not_allowed')
    if method != 'worktree.create':
        return
    require(not (params.keys() - CREATE_FIELDS), 'unsupported_create_fields')
    if 'autoEvolveCandidate' in params:
        validate_candidate(params['autoEvolveCandidate'])
    for field in ('repo', 'name', 'baseBranch', 'startupAgent', 'startupPrompt', 'clientMutationId'):
        require(isinstance(params.get(field), str) and params[field].strip(), f'missing_{field}')
    repo = params['repo']
    require(repo.startswith('id:') and len(repo) > 3 and '::' not in repo, 'explicit_repo_id_required')
    require(re.fullmatch(r'[0-9a-f]{40}', params['baseBranch']), 'pinned_base_sha_required')
    require(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,99}', params['name']), 'unsafe_workspace_name')
    require(len(params['clientMutationId']) <= 128, 'invalid_client_mutation_id')
    number = params.get('linkedIssue')
    require(type(number) is int and 0 < number <= 9007199254740991, 'positive_github_issue_required')
    require(params.get('noParent') is True, 'independent_workspace_required')
    require(params.get('setupDecision') == 'skip', 'setup_skip_required')
    require(params.get('activate', False) is False, 'background_create_required')
    item = params.get('linkedWorkItem')
    context = params.get('linkedTaskSourceContext')
    require(isinstance(item, dict) and isinstance(context, dict), 'explicit_task_source_required')
    # Issue #752: the provider is the Orca #721 identity provider — 'github' or
    # 'gitea' — and must agree across the work item, the source context and
    # the providerIdentity, so a gitea-bound workspace can never be minted
    # under a github label (or the reverse).
    provider = item.get('provider')
    require(provider in ('github', 'gitea')
            and item.get('type') == 'issue'
            and item.get('number') == number and item.get('repoId') == repo[3:],
            'issue_identity_mismatch')
    require(all(isinstance(item.get(k), str) and item[k].strip() for k in ('title', 'url')),
            'issue_title_and_url_required')
    require(context.get('kind') == 'task-source' and context.get('provider') == provider
            and context.get('repoId') == repo[3:] and context.get('hostId') == 'local'
            and isinstance(context.get('projectId'), str) and context['projectId'].strip(),
            'local_owner_task_source_required')
    identity = context.get('providerIdentity', {})
    require(isinstance(identity, dict) and identity.get('provider') == provider
            and all(isinstance(identity.get(k), str) and identity[k].strip()
                    for k in ('host', 'owner', 'repo')), 'provider_identity_required')
    from urllib.parse import urlsplit
    url = urlsplit(item['url'])
    if provider == 'github':
        require(url.scheme == 'https' and url.netloc.casefold() == identity['host'].casefold()
                and url.path.casefold() == f"/{identity['owner']}/{identity['repo']}/issues/{number}".casefold()
                and not url.query and not url.fragment, 'issue_url_identity_mismatch')
    else:
        # gitea-links.ts: http(s)://<host>[/<basePath>]/<owner>/<repo>/issues/<N>[/...]
        segments = [segment for segment in url.path.split('/') if segment]
        suffix = [identity['owner'], identity['repo'], 'issues', str(number)]
        require(url.scheme in ('http', 'https')
                and url.hostname is not None
                and url.hostname.casefold() == identity['host'].casefold()
                and [segment.casefold() for segment in segments[-4:]]
                    == [part.casefold() for part in suffix]
                and not url.query and not url.fragment,
                'issue_url_identity_mismatch')
    if 'sparseCheckout' in params:
        sparse = params['sparseCheckout']
        require(isinstance(sparse, dict) and sparse.get('mode') == 'task-workspace-v1',
                'task_sparse_mode_required')
        for key in ('directories', 'requiredPaths'):
            require(isinstance(sparse.get(key), list) and sparse[key]
                    and all(isinstance(p, str) and p for p in sparse[key]), f'sparse_{key}_required')
        # Canonical path/tree/cone checks remain the server's job, not a second Git implementation.


def agent_handle_from(response):
    """The launched agent's terminal handle, read the way `require_agent_started` does."""
    result = response.get('result') if isinstance(response, dict) else None
    if not isinstance(result, dict):
        return None
    handle = result.get('agentTerminalHandle')
    if isinstance(handle, str) and handle.strip():
        return handle
    terminal = result.get('startupTerminal')
    if isinstance(terminal, dict):
        handle = terminal.get('handle')
        if isinstance(handle, str) and handle.strip():
            return handle
    return None


def require_agent_started(params, response):
    """Return the agent handle only when the receipt proves the requested agent started.

    A workspace receipt is not an agent receipt. The host stamps `agentTerminalHandle`
    only for a create that carried `startupAgent`, and records `createdWithAgent` from
    the same field; neither is inferable from a successful create. Reading any of them
    as optional is how a bare-shell workspace gets reported as a started agent.
    """
    def refuse(detail):
        raise AgentNotStarted(f'agent_not_started: {detail}')

    result = response.get('result')
    if not isinstance(result, dict):
        refuse('receipt_has_no_result')
    worktree = result.get('worktree')
    if not isinstance(worktree, dict):
        refuse('receipt_has_no_worktree')
    terminal = result.get('startupTerminal')
    if isinstance(terminal, dict) and terminal.get('spawned') is False:
        refuse('startup_terminal_not_spawned')
    handle = agent_handle_from(response)
    if handle is None:
        refuse('no_agent_terminal_handle')
    # Fail closed on a missing identity: an unverifiable agent is not a started agent.
    created = worktree.get('createdWithAgent')
    if not (isinstance(created, str) and created.strip()):
        refuse('agent_identity_missing')
    if created != params['startupAgent']:
        refuse('agent_identity_mismatch')
    return handle


def read_agent_status(args, handle, transport=call):
    """One read-only `terminal.agentStatus` row, or a refusal.

    The read is bounded by its own timeout so a hung status query cannot consume the
    whole observation window. A read that fails proves nothing and never counts as a
    turn.
    """
    response = transport(args.metadata, args.runtime_id, 'terminal.agentStatus',
                         {'terminal': handle}, args.status_timeout)
    require(isinstance(response, dict) and response.get('ok') is not False,
            'agent_status_read_refused')
    result = response.get('result')
    require(isinstance(result, dict) and isinstance(result.get('agentStatus'), dict),
            'agent_status_missing')
    status = result['agentStatus']
    reported = status.get('handle')
    require(reported is None or reported == handle, 'agent_status_handle_mismatch')
    return {'isRunningAgent': status.get('isRunningAgent'), 'status': status.get('status')}


def read_agent_turn_evidence(args, handle, transport=call):
    """One read-only `terminal.agentTurnEvidence` row, or None when absent.

    The host answers with its newest hook row for the terminal regardless of the
    live-status freshness window; binding that row to the attempt is the caller's
    job. A refused or malformed read proves nothing and returns no evidence.
    """
    response = transport(args.metadata, args.runtime_id, 'terminal.agentTurnEvidence',
                         {'terminal': handle}, args.status_timeout)
    require(isinstance(response, dict) and response.get('ok') is not False,
            'agent_turn_evidence_refused')
    result = response.get('result')
    require(isinstance(result, dict), 'agent_turn_evidence_missing')
    evidence = result.get('turnEvidence')
    require(evidence is None or isinstance(evidence, dict), 'agent_turn_evidence_invalid')
    return evidence


def read_startup_followup(args, handle, transport=call):
    """One read-only `terminal.startupFollowup` row, or None when absent.

    The host's delivery-phase record for a worktree-create startup prompt
    (issue #476): which stage ran — readiness wait, write — and its outcome,
    correlated by deliveryId. It names stages and enums only; the prompt and
    screen content never leave the host. A refused or malformed read proves
    nothing and returns no record.
    """
    response = transport(args.metadata, args.runtime_id, 'terminal.startupFollowup',
                         {'terminal': handle}, args.status_timeout)
    require(isinstance(response, dict) and response.get('ok') is not False,
            'startup_followup_read_refused')
    result = response.get('result')
    require(isinstance(result, dict), 'startup_followup_missing')
    record = result.get('startupFollowup')
    require(record is None or isinstance(record, dict), 'startup_followup_invalid')
    return record


def read_launch_output(args, handle, transport=call):
    """The pane's tail, read only to classify shell-compatibility noise.

    Failure is not an error: this text refines a negative verdict, it never creates one.
    """
    try:
        response = transport(args.metadata, args.runtime_id, 'terminal.read',
                             {'terminal': handle, 'limit': 400}, args.status_timeout)
    except (OSError, ValueError):
        return None
    if not isinstance(response, dict) or response.get('ok') is False:
        return None
    result = response.get('result')
    terminal = result.get('terminal') if isinstance(result, dict) else None
    tail = terminal.get('tail') if isinstance(terminal, dict) else None
    if not isinstance(tail, list) or not all(isinstance(line, str) for line in tail):
        return None
    return '\n'.join(tail)


def require_launch_receipt(params, response):
    """The create receipt must echo the explicit candidate, or refuse.

    Only checked when the request carried ``autoEvolveCandidate``: the default
    path keeps the old receipt contract. A missing or different ``launchReceipt``
    means the host launched something other than the authorized configuration.
    """
    candidate = params.get('autoEvolveCandidate')
    if candidate is None:
        return None
    result = response.get('result') if isinstance(response, dict) else None
    receipt = result.get('launchReceipt') if isinstance(result, dict) else None
    if not isinstance(receipt, dict):
        raise LaunchReceiptMismatch('launch_receipt_missing')
    try:
        observed = validate_candidate(receipt)
    except RpcError:
        raise LaunchReceiptMismatch('launch_receipt_invalid')
    if observed != candidate:
        raise LaunchReceiptMismatch(
            'launch_receipt_mismatch',
            details={'expected': candidate, 'observed': observed})
    return observed


def confirm_delivery(args, params, response, transport=call, clock=time.monotonic,
                     sleep=time.sleep):
    """Prove the brief entered the launched session, or refuse to call it a start.

    The create receipt is not enough: `agentTerminalHandle` and `createdWithAgent`
    prove a process, and issue #88's wrapper proved nothing about the prompt. So the
    observation asks the only available read-only question — did this pane's agent
    publish a turn after the launch — and reports `launch_unconfirmed` when the answer
    is no. It never resends the prompt and never reopens the agent.
    """
    handle = agent_handle_from(response)
    require(handle is not None, 'no_agent_terminal_handle')
    receipt = launch_delivery.confirm(
        read_status=lambda: read_agent_status(args, handle, transport),
        timeout=args.delivery_timeout,
        poll=args.delivery_poll,
        agent_handle=handle,
        clock=clock,
        sleep=sleep,
    )
    if receipt['verdict'] == launch_delivery.STARTED:
        return receipt
    receipt['evidence']['launchOutputClass'] = launch_delivery.classify_launch_output(
        read_launch_output(args, handle, transport))
    # The host's own delivery-phase record names the stage that failed
    # (readiness wait vs write vs accepted-but-unobserved) instead of leaving
    # `no-turn-observed` undifferentiated. Absent on older hosts: skip, never fail.
    try:
        followup = read_startup_followup(args, handle, transport)
    except (OSError, ValueError, KeyError, TypeError):
        followup = None
    if followup is not None:
        receipt['evidence']['startupFollowup'] = followup
    raise LaunchUnconfirmed(
        'launch_unconfirmed: ' + launch_delivery.describe(receipt), details=receipt)


def intent_path(state_dir, runtime_id, params):
    # Exclude runtime generation: a restart must NOT reset the issue lock.
    # Use the same private state directory for this runtime/profile across restarts.
    identity = params['linkedTaskSourceContext']['providerIdentity']
    key = json.dumps([params['repo'], identity['host'].casefold(), identity['owner'].casefold(),
                      identity['repo'].casefold(), params['linkedIssue']], separators=(',', ':'))
    return Path(state_dir) / (hashlib.sha256(key.encode()).hexdigest() + '.json')


def sync_directory(path):
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def prepare_state_directory(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    # A file fsync cannot persist a newly created directory's entry in its parent.
    # Sync bottom-up through existing ancestors too: an earlier failed preparation
    # may have left a visible but not yet durably linked directory hierarchy.
    # Failure is fatal before any intent or RPC; never downgrade unsupported fsync.
    for directory in (path, *path.parents):
        sync_directory(directory)


def record_exclusive(path, value):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as stream:
        json.dump(value, stream, ensure_ascii=False)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    sync_directory(path.parent)


def _enrich_params(params, admission):
    """The launch-source/candidate fields both the intent and the send carry."""
    if not admission:
        return params
    enriched = {**params, 'launchSource': 'auto_evolve'}
    if admission.get('explicit'):
        enriched['autoEvolveCandidate'] = admission['candidate']
    return enriched


def _acquire_scheduler_writer(root):
    """The shared writer lease a standalone --execute must hold while it commits."""
    directory = Path(root) / 'scheduler'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(directory / 'writer.lock',
                 os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as error:
        os.close(fd)
        raise RpcError('writer_busy') from error
    return fd


def _refuse_active_scheduler_generation(root, ref):
    """A live scheduler claim or unresolved generation bars a parallel send.

    The ledger claim is still the cross-writer mutex; this read-only check keeps
    a standalone execute from racing a scheduler generation it cannot see.
    """
    database = Path(root) / 'scheduler' / 'state.sqlite3'
    if not database.exists():
        return
    ledger = lifecycle_module()
    try:
        connection = sqlite3.connect(database.as_uri() + '?mode=ro', uri=True,
                                     timeout=2.0)
    except sqlite3.Error as error:
        raise RpcError('scheduler_state_unreadable') from error
    try:
        tables = {row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
        if 'attempts' in tables:
            row = connection.execute(
                "SELECT attempt_id FROM attempts WHERE task_key = ? "
                "AND claim IN ('held', 'manual') LIMIT 1",
                (ref['taskKey'],)).fetchone()
            if row is not None:
                raise RpcError('active_claim_held', row[0])
        if 'issue_generations' in tables:
            row = connection.execute(
                'SELECT send_status FROM issue_generations WHERE task_key = ?',
                (ref['taskKey'],)).fetchone()
            if row is not None and row[0] in ('reserved', 'started',
                                              'pending_reconcile'):
                raise RpcError('generation_unresolved', row[0])
        # A terminal scheduler attempt without retry permission is an
        # explicit exclusion, not a license for a parallel manual send.
        if 'attempts' in tables and 'allow_auto_retry' in {
                item[1] for item in connection.execute(
                    'PRAGMA table_info(attempts)')}:
            row = connection.execute(
                'SELECT state, allow_auto_retry FROM attempts '
                'WHERE task_key = ? ORDER BY rowid DESC LIMIT 1',
                (ref['taskKey'],)).fetchone()
            if (row is not None and row[0] in ledger.TERMINAL_STATES
                    and not row[1]):
                raise RpcError('retry_not_allowed', row[0])
    except sqlite3.Error as error:
        raise RpcError('scheduler_state_unreadable') from error
    finally:
        connection.close()


def commit_attempt(args, params, admission, *, baseline=None, prepared=False):
    """Ledger reserve plus the immutable per-attempt intent.

    Ordering contract (issue #565): the scheduler reserves in SQLite first,
    then calls this, then commits ``start()``; standalone ``--execute`` calls
    it under the same writer lease. The intent is keyed by attemptId, so a new
    attempt never collides with the read-only legacy per-issue files.
    Returns the active-claim refusal dict, or None on success.
    """
    require(args.execute and args.method == 'worktree.create', 'execute_required')
    validate(args.method, params)
    require(baseline is None or baseline['sha'] == params['baseBranch'],
            'baseline_sha_mismatch')
    require(args.state_dir and Path(args.state_dir).is_absolute(),
            'absolute_state_dir_required')
    archive_dir = _validate_archive_dir(getattr(args, 'archive_dir', None))
    root = Path(args.state_dir).resolve()
    ledger = lifecycle_module()
    refill = getattr(args, 'auto_refill', False)
    if refill:
        require(admission is not None, 'refill_admission_required')
    else:
        # A manual launch has no admission at all unless it named a candidate,
        # and that admission is always explicit; anything else would let a
        # request create a bare startupAgent workspace beside a candidate.
        require(admission is None or admission.get('explicit') is True,
                'refill_admission_required')
    if 'autoEvolveCandidate' in params:
        require(admission and admission.get('explicit')
                and admission['candidate'] == params['autoEvolveCandidate'],
                'explicit_candidate_mismatch')
    params = _enrich_params(params, admission)
    if not prepared:
        prepare_state_directory(root)
    ref = ledger.attempt_ref(params)
    task = ledger.task_record(params, authorization=lifecycle_authorization(args),
                              baseline=baseline)
    launch_metadata = lifecycle_launch_metadata(args, admission)
    try:
        ledger.reserve(root, ref, task, {
            'origin': 'auto_refill' if refill else 'manual',
            'runtimeId': args.runtime_id,
            'recommendation': admission['candidate'] if admission else None,
            'explicitCandidate': bool(admission and admission.get('explicit')),
            'taskTier': admission.get('taskTier') if admission else None,
            'admissionTaskTier': (admission.get('admissionTaskTier')
                                  if admission else None),
            'quotaOpening': admission['snapshot'] if admission else None,
            **launch_metadata},
            archive_dir=archive_dir)
    except ledger.LifecycleError as error:
        if error.code in ('claim_held', 'manual_hold'):
            return {'mode': 'preview', 'sent': False, 'reason': 'active_claim_held',
                    'detail': {'code': error.code, 'holder': error.detail}}
        raise
    if admission and isinstance(admission.get('snapshot'), dict):
        ledger.record_snapshot(root, ref, 'opening', admission['snapshot'])
    intent = {'state': 'intent_outcome_unknown', 'runtimeId': args.runtime_id,
              'method': args.method, 'params': params,
              'attemptId': ref['attemptId'], 'taskKey': ref['taskKey']}
    if admission:
        intent['recommendation'] = admission['candidate']
        if admission.get('taskTier'):
            intent['taskTier'] = admission['taskTier']
        if admission.get('admissionTaskTier'):
            intent['admissionTaskTier'] = admission['admissionTaskTier']
    # The intent is the durable "about to send" marker for this attemptId,
    # written after the ledger reservation and before any Starting/send.
    ledger.record_attempt_evidence(root, ref, 'intent', intent)
    return None


def _pool_snapshot_of(decision, pool_id):
    snapshots = decision.get('poolSnapshots')
    snapshot = snapshots.get(pool_id) if isinstance(snapshots, dict) else None
    return snapshot


def refill_candidate(args, params, transport, candidate=None, task_tier_decision=None,
                     pool_constraint=None, recorded_task_tier_decision=None, *, bind=True):
    """Bind this mutation to the host's verified selection, never change the agent.

    ``task_tier_decision`` (issue #260) is the resolved dispatch tier from
    ``task_tier.resolve_tier``: its ``tier`` travels as the recommend call's
    ``taskTier`` so the host ranking sees the real task weight, and the whole
    decision — tier plus where it came from — is recorded on the admission.
    ``recorded_task_tier_decision`` (issue #561) lets a mentored Worker be
    ranked one tier below the issue while the ledger still records the
    issue's own dispatch tier.

    With ``candidate`` (AE-15 explicit Profile/Model) the same mutation id goes
    out together with ``autoEvolveCandidate``; the host must echo the identical
    five fields on the result or this is an old host that cannot honor the
    explicit path — never a silent fallback to the default ranking. The host
    also has to keep the named candidate eligible in ``rankedCandidates``.

    This read is the admission step for both launch origins: an unattended
    refill (``--auto-refill``) and a one-shot manual launch that named a
    candidate. Neither may fall back to a bare ``startupAgent`` create.
    """
    # Only worktree.create consumes a binding. A Mentor terminal needs
    # the same explicit admission checks without a pending worktree mutation.
    recommend_params = {'mode': 'auto'}
    if bind:
        recommend_params['clientMutationId'] = params['clientMutationId']
    tier = None
    if task_tier_decision is not None:
        tier = task_tier_decision.get('tier')
        require(isinstance(tier, str) and tier in task_tier.TIERS,
                'invalid_task_tier')
        recommend_params['taskTier'] = tier
    if candidate is not None:
        recommend_params['autoEvolveCandidate'] = candidate
    if pool_constraint is not None:
        recommend_params['autoEvolvePoolConstraint'] = pool_constraint
    response = transport(args.metadata, args.runtime_id, 'agent.quota.recommend',
                         recommend_params, args.status_timeout)
    require(response.get('ok') is True, 'quota_recommendation_refused')
    decision = response.get('result')
    require(isinstance(decision, dict) and decision.get('mode') == 'auto',
            'auto_admission_unavailable')
    candidates = decision.get('rankedCandidates')
    require(isinstance(candidates, list), 'invalid_quota_recommendation')
    if params['startupAgent'] == 'trae' and decision.get('traeHookReady') is not True:
        # The hook may disappear between planning and the final pre-slot read.
        for row in candidates:
            if (not isinstance(row, dict) or row.get('agent') != 'trae'
                    or (candidate and row.get('candidateId') != candidate['candidateId'])):
                continue
            skips = row.get('skipReasons')
            if isinstance(skips, list) and 'trae_hook_missing' in skips:
                raise RpcError('trae_hook_missing', code='trae_hook_missing')
        raise RpcError('trae_hook_unverified', code='trae_hook_unverified')
    if candidate is not None:
        # The host must have selected exactly this candidate: the echo proves
        # support, selectedCandidateId proves it is the host's own ranking, and
        # the selected row must pass the same eligibility checks as the default
        # path before the five fields are compared. No local re-pick, no fallback.
        try:
            echoed = validate_candidate(decision.get('autoEvolveCandidate'))
        except RpcError:
            raise RpcError('explicit_candidate_unsupported')
        require(echoed == candidate, 'explicit_candidate_mismatch')
        require(decision.get('selectedCandidateId') == candidate['candidateId'],
                'explicit_candidate_not_selected')
    matches = [row for row in candidates if isinstance(row, dict)
               and row.get('candidateId') == decision.get('selectedCandidateId')]
    row = matches[0] if len(matches) == 1 else {}
    if (row.get('eligible') is not True or row.get('skipReasons')
            or row.get('agent') != params['startupAgent']
            or not all(isinstance(row.get(key), str) and row[key].strip()
                       for key in CANDIDATE_FIELDS)):
        require(candidate is None, 'explicit_candidate_not_admitted')
        return None
    selected = {key: row[key] for key in CANDIDATE_FIELDS}
    require(candidate is None or selected == candidate, 'explicit_candidate_mismatch')
    result = {'candidate': selected, 'explicit': candidate is not None,
              'snapshot': _pool_snapshot_of(decision, selected['poolId']),
              'decisionId': decision.get('decisionId'), 'decidedAt': decision.get('decidedAt')}
    if tier is not None:
        # The host echoes the tier it ranked under; a mismatch means the
        # request was not honored and must not be recorded as if it were.
        require(decision.get('taskTier') == tier, 'task_tier_not_honored')
        result['taskTier'] = dict(recorded_task_tier_decision or task_tier_decision)
        if recorded_task_tier_decision is not None:
            result['admissionTaskTier'] = dict(task_tier_decision)
    return result


def lifecycle_module():
    """Load the ledger beside the control plane; refuse execute when it is absent."""
    code_root = Path(__file__).resolve().parents[3]
    if str(code_root) not in sys.path:
        sys.path.insert(0, str(code_root))
    try:
        import auto_evolve_lifecycle
    except ImportError as error:
        raise RpcError('ledger_unavailable: %s' % error)
    return auto_evolve_lifecycle


def lifecycle_authorization(args):
    return {'version': getattr(args, 'authorization_version', None),
            'source': 'auto_evolve_launch',
            'launchMode': getattr(args, 'launch_mode', None) or 'unknown',
            'writeScope': 'worktree', 'budget': None, 'deadline': None}


def lifecycle_launch_metadata(args, admission=None):
    """Launch-shape metadata persisted on the ledger attempt (issue #527)."""
    mode = getattr(args, 'launch_mode', None)
    mode = mode if mode in ('single', 'mentored') else None
    worker_pool = getattr(args, 'worker_pool', None)
    if not (isinstance(worker_pool, str) and worker_pool.strip()):
        candidate = (admission or {}).get('candidate') if isinstance(admission, dict) else None
        worker_pool = candidate.get('poolId') if isinstance(candidate, dict) else None
    mentor_pool = getattr(args, 'mentor_pool', None)
    degraded = getattr(args, 'degraded_to_single', None)
    reason = getattr(args, 'degradation_reason', None)
    return {
        'launchMode': mode,
        'workerPool': worker_pool if isinstance(worker_pool, str) and worker_pool.strip() else None,
        'mentorPool': mentor_pool if isinstance(mentor_pool, str) and mentor_pool.strip() else None,
        'degradedToSingle': degraded is True,
        'degradationReason': reason if isinstance(reason, str) and reason.strip() else None,
        'workerAgent': getattr(args, 'worker_agent', None),
        'mentorAgent': getattr(args, 'mentor_agent', None),
    }


def mark_unconfirmed(args, params, reason, detail=None):
    """Persist a negative launch verdict before the caller reports it."""
    try:
        ledger = lifecycle_module()
        ledger.mark_unconfirmed(Path(args.state_dir).resolve(), ledger.attempt_ref(params),
                                reason, detail)
        return None
    except (OSError, ValueError, RpcError) as error:
        return getattr(error, 'code', None) or type(error).__name__


def record_delivery(args, params, delivery):
    try:
        ledger = lifecycle_module()
        ledger.record_delivery(Path(args.state_dir).resolve(), ledger.attempt_ref(params),
                               delivery)
        return None
    except (OSError, ValueError, RpcError) as error:
        return getattr(error, 'code', None) or type(error).__name__


def _validate_archive_dir(value):
    if value is None:
        return None
    require(isinstance(value, str) and value.strip() and Path(value).is_absolute(),
            'absolute_archive_dir_required')
    return str(Path(value))


def invoke(args, params, transport=call):
    validate(args.method, params)
    _validate_archive_dir(getattr(args, 'archive_dir', None))
    refill = getattr(args, 'auto_refill', False)
    require(not refill or args.method == 'worktree.create', 'refill_requires_create')
    candidate = None
    if 'autoEvolveCandidate' in params:
        candidate = validate_candidate(params['autoEvolveCandidate'])
    candidate_file = getattr(args, 'candidate_file', None)
    if candidate_file:
        filed = validate_candidate(json.loads(Path(candidate_file).read_text()))
        require(candidate is None or candidate == filed, 'candidate_conflict')
        candidate = filed
    # An explicit candidate pins the model for a one-shot manual launch as well
    # as an unattended refill, so it is not tied to --auto-refill; it is still
    # only meaningful on the mutating create and always runs the verification chain.
    require(candidate is None or args.method == 'worktree.create', 'candidate_requires_create')
    cli_tier = getattr(args, 'task_tier', None)
    require(cli_tier is None or args.method == 'worktree.create',
            'task_tier_requires_create')
    tier_decision = None
    if cli_tier is not None:
        require(cli_tier in task_tier.TIERS, 'invalid_task_tier')
        source = getattr(args, 'task_tier_source', None) or 'manual'
        require(source in task_tier.SOURCES, 'invalid_task_tier_source')
        tier_decision = {'tier': cli_tier, 'source': source, 'reason': None,
                         'labelTiers': [], 'invalidTierLabels': [], 'conflict': False}
        # A bare create runs no recommendation, so a tier would be silently
        # dropped; only the admission paths may carry one.
        require(refill or candidate is not None, 'task_tier_requires_admission')
    if args.method in READ_METHODS:
        require(not args.execute, '--execute is only for worktree.create')
        return transport(args.metadata, args.runtime_id, args.method, params, args.timeout)
    if not args.execute:
        shown = {**params, 'autoEvolveCandidate': candidate} \
            if candidate is not None else params
        return {'mode': 'preview', 'sent': False, 'method': args.method,
                'params': shown}
    require(args.state_dir and Path(args.state_dir).is_absolute(), 'absolute_state_dir_required')
    # Load the ledger before the recommendation read so a missing module refuses every
    # --execute path, not only the ones that reach the mutating call.
    lifecycle_module()
    admission = None
    if refill or candidate is not None:
        admission = refill_candidate(args, params, transport, candidate=candidate,
                                     task_tier_decision=tier_decision)
        if not admission:
            return {'mode': 'preview', 'sent': False, 'reason': 'no_verified_default_path'}
    return _send_create(args, params, transport, admission)


def _send_create(args, params, transport, admission, *, baseline=None,
                 committed=False):
    """Commit a validated create after invoke or the single-tick admission check.

    ``committed=True`` means the scheduler already ran ``commit_attempt``
    between its SQLite reserve and start; this call then only performs the
    ledger Starting transition and the send. Standalone ``--execute`` takes
    the shared writer lease and commits here instead.
    """
    require(args.execute and args.method == 'worktree.create', 'execute_required')
    validate(args.method, params)
    require(baseline is None or baseline['sha'] == params['baseBranch'], 'baseline_sha_mismatch')
    require(args.state_dir and Path(args.state_dir).is_absolute(), 'absolute_state_dir_required')
    root = Path(args.state_dir).resolve()
    ledger = lifecycle_module()
    raw_params = params
    params = _enrich_params(params, admission)
    ref = ledger.attempt_ref(params)
    writer_fd = None
    if not committed:
        prepare_state_directory(root)
        writer_fd = _acquire_scheduler_writer(root)
    try:
        if not committed:
            # Legacy per-issue intent files are read-only evidence: an
            # unreadable, corrupt or still-live binding is reconcile-only and
            # a standalone execute must not bypass it (issue #565).
            legacy = ledger.legacy_intent_state(root, raw_params)
            require(legacy.get('state') == 'absent'
                    or legacy.get('retryable') is True,
                    legacy.get('excludedReason') or 'intent_reconcile_required')
            refused = commit_attempt(args, raw_params, admission, baseline=baseline,
                                     prepared=True)
            if refused is not None:
                return refused
            # Lock order is writer.lock -> task.lock -> SQLite short tx: the
            # generation check runs after the ledger reservation, so a
            # scheduler generation that raced us is visible here and our own
            # claim would already have blocked its commit.
            try:
                _refuse_active_scheduler_generation(root, ref)
            except RpcError as error:
                try:
                    ledger.transition(
                        root, ref, 'Cancelled',
                        reason='scheduler_generation_conflict',
                        evidence={'proof': 'active_scheduler_generation'},
                        termination='never_started', allow_auto_retry=True)
                except Exception:
                    pass
                return {'mode': 'preview', 'sent': False,
                        'reason': str(error),
                        'detail': getattr(error, 'details', None)}
        try:
            started = ledger.starting(root, ref)
        except ledger.LifecycleError as error:
            # A duplicate attemptId whose history already moved past Reserved
            # (sent, unconfirmed, terminal) is reconcile-only: never resend.
            if error.code == 'transition_not_allowed':
                return {'mode': 'preview', 'sent': False,
                        'reason': 'active_claim_held',
                        'detail': {'code': 'attempt_already_progressed',
                                   'holder': ref['attemptId']}}
            raise
        try:
            response = transport(args.metadata, args.runtime_id, args.method,
                                 params, args.timeout)
        except Exception as error:
            # A transport failure may still have created a workspace: keep the
            # claim and say so.
            mark_unconfirmed(args, params, 'launch_outcome_unknown',
                             type(error).__name__)
            raise
        # The receipt is evidence even when it disproves the request; record
        # it first, then judge it.
        ledger.record_attempt_evidence(root, ref, 'response', response)
    finally:
        if writer_fd is not None:
            os.close(writer_fd)
    launch_metadata = lifecycle_launch_metadata(args, admission)
    if isinstance(response, dict) and response.get('ok') is False:
        mark_unconfirmed(args, params, 'workspace_create_failed',
                         str((response.get('error') or {}).get('code')))
        return response
    if isinstance(response, dict):
        # Keep the created workspace reachable even if no development result ever arrives.
        # A ledger write failure must not skip the agent verdict below.
        try:
            ledger.record_worktree(root, ref, response, launch=launch_metadata)
            worktree_error = None
        except (OSError, ValueError, RpcError) as error:
            worktree_error = getattr(error, 'code', None) or type(error).__name__
        try:
            require_agent_started(params, response)
        except AgentNotStarted as error:
            mark_unconfirmed(args, params, 'agent_not_started', str(error))
            raise
        try:
            require_launch_receipt(params, response)
        except LaunchReceiptMismatch as error:
            mark_unconfirmed(args, params, 'launch_receipt_mismatch', str(error))
            raise
        lifecycle = {'taskKey': ref['taskKey'], 'attemptId': ref['attemptId'],
                     'state': started.get('state'),
                     'worktreeRecorded': worktree_error is None,
                     'worktreeError': worktree_error}
        if admission:
            return {**response, 'recommendation': admission['candidate'],
                    'explicitCandidate': admission.get('explicit') is True,
                    'lifecycle': lifecycle}
        return {**response, 'lifecycle': lifecycle}
    return response


def verify_refill(args, params, response, transport=call, clock=time.monotonic,
                  sleep=time.sleep):
    handle = require_agent_started(params, response)
    # The host's model/status row lands seconds after the turn starts; `pending`
    # means evidence is not ready yet, so poll inside a delivery window of its
    # own and record only the terminal verdict (issue #317). The window bounds
    # both retry start times and each read's timeout.
    deadline = clock() + getattr(args, 'identity_timeout', DEFAULT_IDENTITY_TIMEOUT)
    poll = getattr(args, 'delivery_poll', DEFAULT_DELIVERY_POLL)
    outcome = None
    while True:
        remaining = deadline - clock()
        if outcome is not None and remaining <= 0:
            break
        timeout = min(args.status_timeout, remaining) if remaining > 0 else args.status_timeout
        outcome = transport(args.metadata, args.runtime_id, 'agent.quota.launchOutcome',
                            {'terminalHandle': handle}, timeout)
        result = outcome.get('result') if isinstance(outcome, dict) else None
        if not isinstance(result, dict) or result.get('status') != 'pending':
            break
        remaining = deadline - clock()
        if remaining <= 0:
            break
        sleep(min(poll, remaining))
    ledger_error = None
    try:
        ledger = lifecycle_module()
        ledger.record_attempt_evidence(Path(args.state_dir).resolve(),
                                       ledger.attempt_ref(params), 'identity', outcome)
        ledger.record_identity(Path(args.state_dir).resolve(), ledger.attempt_ref(params), outcome)
    except (OSError, ValueError, RpcError) as error:
        ledger_error = getattr(error, 'code', None) or type(error).__name__
    result = outcome.get('result')
    if (outcome.get('ok') is True and isinstance(result, dict)
            and result.get('status') == 'pending'):
        # Window exhausted with no terminal verdict: absent evidence is not a
        # mismatch, so this does not disable the path or pause the pool.
        raise LaunchIdentityPending(
            'identity_not_verified: pending evidence past the delivery window'
            + (': ledger ' + ledger_error if ledger_error else ''))
    require(outcome.get('ok') is True and isinstance(result, dict)
            and result.get('status') == 'verified'
            and result.get('poolId') == response['recommendation']['poolId'],
            'auto_launch_identity_not_verified' + (': ledger ' + ledger_error
                                                   if ledger_error else ''))
    if response.get('explicitCandidate') is True:
        # AE-15: a verified identity on the explicit path must echo all five
        # requested fields; a partial or different identity is not a match.
        expected = response['recommendation']
        require(all(result.get(key) == expected.get(key)
                    for key in CANDIDATE_FIELDS),
                'auto_launch_identity_not_verified' + (
                    ': ledger ' + ledger_error if ledger_error else ''))
    return result


def record_evidence(path, value):
    """Write one evidence file durably (0600, file and directory synced).

    Unlike the intent it belongs to, this one may be rewritten: a resumed inspection
    legitimately produces a second observation of the same launch.
    """
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as stream:
        json.dump(value, stream, ensure_ascii=False)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    sync_directory(path.parent)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--metadata', required=True, help='Explicit owner profile orca-runtime.json; never print it')
    parser.add_argument('--runtime-id', required=True, help='Runtime identity verified for this invocation')
    parser.add_argument('--method', required=True)
    parser.add_argument('--params-file', required=True, help='JSON object; task data stays out of shell argv')
    parser.add_argument('--timeout', type=float, default=60)
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--auto-refill', action='store_true',
                        help='Require automatic refill admission and host-observed launch identity')
    parser.add_argument('--candidate-file',
                        help='JSON file with the explicit five-field autoEvolveCandidate '
                             '(candidateId/agent/profile/modelId/poolId); it pins the model '
                             'and always runs the recommend/create/launchOutcome verification')
    parser.add_argument('--state-dir', help='Private, persistent, shared across invocations of this launcher')
    parser.add_argument('--delivery-timeout', type=float, default=DEFAULT_DELIVERY_TIMEOUT,
                        help='Read-only window for observing that the brief started a turn')
    parser.add_argument('--delivery-poll', type=float, default=DEFAULT_DELIVERY_POLL,
                        help='Seconds between agent-status reads inside that window')
    parser.add_argument('--identity-timeout', type=float, default=DEFAULT_IDENTITY_TIMEOUT,
                        help='Read-only window for the launchOutcome pending evidence to land')
    parser.add_argument('--status-timeout', type=float, default=DEFAULT_STATUS_TIMEOUT,
                        help='Per-read timeout for one agent-status/pane read')
    parser.add_argument('--authorization-version',
                        help='Opaque authorization version recorded on the task; omit when unknown')
    parser.add_argument('--launch-mode', choices=('single', 'swarm'),
                        help='Launch form decided before this create; omit when unknown')
    parser.add_argument('--archive-dir',
                        help='Absolute private archive directory recorded on the attempt; omit when unknown')
    parser.add_argument('--task-tier', choices=task_tier.TIERS,
                        help='Resolved dispatch tier (issue #260); forwarded as '
                             'agent.quota.recommend taskTier on the admission read')
    parser.add_argument('--task-tier-source', choices=task_tier.SOURCES,
                        help='Where the tier came from; defaults to manual')
    args = parser.parse_args()
    params = None
    try:
        require(0 < args.timeout <= 600, 'invalid_timeout')
        require(0 < args.delivery_timeout <= 3600, 'invalid_delivery_timeout')
        require(0 < args.delivery_poll <= 300, 'invalid_delivery_poll')
        require(0 < args.identity_timeout <= 3600, 'invalid_identity_timeout')
        require(0 < args.status_timeout <= 600, 'invalid_status_timeout')
        params = json.loads(Path(args.params_file).read_text())
        result = invoke(args, params)
        if args.method == 'worktree.create' and args.execute and result.get('ok') is True:
            # Judged after the receipt is recorded, so a negative verdict keeps its evidence
            # instead of becoming an unrecorded failure. Nothing is resent from here.
            try:
                delivery = confirm_delivery(args, params, result)
            except LaunchUnconfirmed as error:
                # The attempt must not stay Starting once its launch is unconfirmed.
                mark_unconfirmed(args, params, 'launch_unconfirmed', str(error))
                raise
            ledger_error = record_delivery(args, params, delivery)
            # Both origins that bound a host recommendation verify the launched
            # identity: an unattended refill and a one-shot manual launch that
            # named an explicit candidate. A manual bare-agent create has none.
            if args.auto_refill or result.get('explicitCandidate') is True:
                result['identity'] = verify_refill(args, params, result)
            ref = result.get('lifecycle', {})
            try:
                ledger = lifecycle_module()
                state = ledger.attempt_state(Path(args.state_dir).resolve(),
                                             ledger.attempt_ref(params))
            except (OSError, ValueError, RpcError):
                state = ref.get('state')
            result = {**result, 'delivery': delivery,
                      'lifecycle': {**ref, 'state': state,
                                    'recorded': ledger_error is None,
                                    'error': ledger_error}}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result.get('ok', True) else 1
    except (OSError, ValueError, TypeError, KeyError) as error:
        # Never dump metadata/request/credentials in a traceback. Native failures are returned above.
        message = str(error) if isinstance(error, (RpcError, OSError)) else type(error).__name__
        code = getattr(error, 'code', None) or type(error).__name__
        details = getattr(error, 'details', None)
        if isinstance(error, LaunchUnconfirmed) and args.state_dir and params is not None:
            # The verdict is evidence of a real launch; keep it beside the intent it judged.
            try:
                root = Path(args.state_dir).resolve()
                ledger = lifecycle_module()
                ledger.record_attempt_evidence(
                    root, ledger.attempt_ref(params), 'delivery', details)
            except Exception:
                # A failed evidence write must not replace the verdict it was recording.
                pass
        output = {'ok': False, 'error': {'code': code, 'message': message},
                  'recovery': 'Stop. If executing, inspect the retained intent and native state; do not resubmit.'}
        if details is not None:
            output['error']['details'] = details
        print(json.dumps(output, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
