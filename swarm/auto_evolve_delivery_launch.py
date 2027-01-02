"""Issue #699 AD4: the shared delivery launch executor behind the queue claim.

One code path launches a claimed delivery request for both entries: the
background tick calls :func:`launch_claimed` for every fresh claim
``sync_pending`` returns, and the manual entry (M3) calls the same function
through the center's ``delivery-claim``/``delivery-report`` actions. The
queue claim — ``opKey`` bound to ``requestKey`` + ``generation`` — is the
stable request identity persisted *before* any host mutation; the create and
the prompt send then carry that same identity so a lost response reconciles
instead of duplicating.

Order of writes, mirroring the manual launch contract:

1. pre-checks (worktree-delivery §1–3): real HEAD must equal the accepted
   ``reviewedHead``, the tree must be clean, and at most one open pull
   request may match the source branch. Any drift, dirt or ambiguity blocks
   the request — a stale acceptance is never launched around.
2. ``advance claimed -> launching`` persists the launch intent (opKey,
   sendRequestId, phase) before ``terminal.create``.
3. ``terminal.create`` carries ``clientMutationId`` = the *original* claim's
   ``opKey`` + ``reconcileExisting``: a replayed or reconciled create returns
   the same terminal, never a second one. The returned handle is persisted
   with a second ``launching`` advance *before* ``terminal.send``.
4. ``terminal.send`` carries ``agentPrompt`` + ``orchestrationRequestId`` =
   ``<opKey>:send`` so the host's mutation receipt dedupes a replayed send.
5. A bounded ``launch_delivery.confirm`` observation advances to
   ``verifying`` on an observed turn, or ``blocked`` with backoff when the
   turn never appeared — the prompt is never resent blindly.

A takeover claim whose prior launch intent is still in the ledger reconciles
only, and always under the *original* opKey/sendRequestId persisted in the
launch detail — a new claim's opKey must never mint a second terminal or a
second prompt. The persisted phase decides the single safe next step:
observe the original create's deterministic handle (read-only), adopt a
proven session, resend only a send the host definitively refused, or block
for a human when the outcome cannot be proven. An uncertain ``terminal.create``
is never blindly retried: the host's in-memory dedup map does not survive a
runtime restart, and an absent ``terminal.list`` does not prove the create
never ran — a delayed mutation may still land — so unproven absence blocks
for a human instead of licensing a second terminal.

Every launch re-proves its gates immediately before each mutation class —
claim generation/lease still ours, no active scheduler stop, the request's
attempt still latest, and ``delivery_policy.evaluate`` on a *freshly resolved*
policy intersected with the actions baked into the request. A policy that was
revoked or widened after enqueue refuses; an incoherent ``allow`` (merge
without a pushable/pull-requestable path) refuses.
"""

import contextlib
import hashlib
import io
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

sys.dont_write_bytecode = True

import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_issue_source as issue_source
import auto_evolve_lifecycle as lifecycle
import auto_evolve_taskflow as taskflow
import delivery_closeout
from peer_swarm.forgejo import ForgejoError
from auto_evolve_tick_rpc import RpcError, blocking_stops  # noqa: F401
import launch_delivery  # in sys.modules via the skill's rpc module

LAUNCH_METHODS = frozenset({
    'taskWorkbench.deliverInstruction',
    'terminal.create',
    'terminal.send',
    'terminal.show',
    'terminal.list',
    'terminal.agentStatus',
    'terminal.agentTurnEvidence',
})

CREATE_TIMEOUT = 60
SEND_TIMEOUT = 60
READ_TIMEOUT = 30
# The observation window for the launched turn; separate from the RPC timeouts.
CONFIRM_TIMEOUT = 90.0
CONFIRM_POLL = 3.0
# blocked backoff: transient host/gh failures retry, hard facts wait for a
# human or a newer acceptance instead of spinning every tick.
BLOCKED_BACKOFF_MS = 10 * 60 * 1000
GH_TIMEOUT = 30
MAX_INSTRUCTION_CHARS = 200_000
TERMINAL_LIST_LIMIT = 50

# A send whose host receipt cannot prove input acceptance is *uncertain*, not
# refused: the prompt may have landed, so takeover reconciles instead of
# resending. Mirrors auto_evolve_mentor's receipt contract.
SEND_UNCERTAIN_CODES = frozenset({
    'delivery_send_receipt_missing',
    'delivery_send_receipt_mismatch',
    'delivery_prompt_not_submitted',
})

# A create response that cannot be parsed into a handle is ambiguous — the
# terminal may exist host-side — so it joins the transport-level uncertain
# set and reconciles by observation, never by a mutating retry.
CREATE_UNCERTAIN_CODES = frozenset({
    'delivery_terminal_handle_missing',
    'delivery_rpc_result_missing',
    'delivery_rpc_malformed',
})

# launch.detail['launch'].phase values persisted across claims.
PHASE_INTENT = 'intent'                 # intent written, create not proven
PHASE_CREATE_UNKNOWN = 'create-unknown'  # create response lost; reconcile by opKey
PHASE_CREATED = 'created'               # handle persisted, send not proven
PHASE_SENT = 'sent'                     # send receipt recorded, turn unconfirmed
PHASE_TURN = 'turn'                     # turn observed; stage verifying/running
RECONCILE_PHASES = frozenset(
    {PHASE_INTENT, PHASE_CREATE_UNKNOWN, PHASE_CREATED, PHASE_SENT, PHASE_TURN})

# Transport-level failures mean the mutation's outcome is unknown; an
# `ok: false` frame is a definite refusal. Only the former may reconcile.
UNCERTAIN_TAGS = (
    'runtime_timeout', 'runtime_eof', 'invalid_response',
    'response_runtime_mismatch', 'runtime_frame_too_large',
)


class DeliveryLaunchError(ValueError):
    """A refused or unverifiable launch step; ``code`` is the stable name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise DeliveryLaunchError(code, detail)


def _uncertain(error):
    """True when the host mutation's outcome cannot be proven either way."""
    if isinstance(error, OSError):
        return True
    text = '%s %s' % (getattr(error, 'code', '') or '', error)
    return any(tag in text for tag in UNCERTAIN_TAGS)


# ------------------------------------------------------------- host calls


def _call(transport, metadata, runtime_id, method, params, *,
          timeout=READ_TIMEOUT, orchestration_request_id=None):
    """One bounded RPC; the frame's ``ok``/``result`` contract, never retried."""
    require(method in LAUNCH_METHODS, 'delivery_method_not_allowed', method)
    frame = transport(metadata, runtime_id, method, params, timeout,
                      orchestration_request_id=orchestration_request_id)
    require(isinstance(frame, dict), 'delivery_rpc_malformed', method)
    if frame.get('ok') is False:
        error = frame.get('error') or {}
        raise RpcError(error.get('message') or 'rpc_refused',
                       details=error.get('data'),
                       code=error.get('code') or 'rpc_refused')
    result = frame.get('result')
    require(isinstance(result, dict), 'delivery_rpc_result_missing', method)
    return result


def _git(path, *args):
    """Read-only git probe; ``None`` means unverifiable, never a guess."""
    return taskflow._git(path, *args)


def _gh(args, cwd, runner=None):
    runner = runner or subprocess.run
    env = dict(os.environ)
    env['GH_PROMPT_DISABLED'] = '1'
    try:
        proc = runner(['gh', *args], cwd=str(cwd), env=env,
                      stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                      timeout=GH_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout.decode('utf-8', 'replace').strip()


class _Closeout:
    """``delivery_closeout`` preflight/check, run in-process.

    The closeout module prints its JSON envelope to stdout and returns an
    exit code; the launcher needs the parsed ``data`` payload, so each call
    redirects stdout and decodes the single canonical line. Tests substitute
    a fake with the same ``preflight``/``check`` shape.
    """

    @staticmethod
    def _data(func, args):
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            func(args)
        payload = json.loads(buffer.getvalue())
        data = payload.get('data') if isinstance(payload, dict) else None
        return data if isinstance(data, dict) else {}

    def preflight(self, repo, worktree):
        return self._data(delivery_closeout.preflight, SimpleNamespace(
            repo=str(repo), worktree=worktree, base=None, remote=None))

    def check(self, repo, verification):
        return self._data(delivery_closeout.check, SimpleNamespace(
            repo=str(repo), verification=[str(p) for p in verification]))


# ------------------------------------------------------------- pre-checks


def _worktree_path(selector):
    """`id:<repoId>::<path>` -> path, or None when the selector is not one."""
    repo_id, path = _worktree_selector(selector)
    return path


def _worktree_selector(selector):
    """`id:<repoId>::<path>` -> ``(repo_id, path)`` or ``(None, None)``."""
    if not isinstance(selector, str) or '::' not in selector:
        return None, None
    prefix, path = selector.split('::', 1)
    if not prefix.startswith('id:') or not path:
        return None, None
    repo_id = prefix[3:]
    return (repo_id or None), path


def _provider_repo_slug(task):
    """``owner/repo`` the delivery PR's head must live under, or None."""
    identity = (task.get('providerIdentity')
                if isinstance(task, dict) else None)
    if not isinstance(identity, dict):
        return None
    owner, repo = identity.get('owner'), identity.get('repo')
    if isinstance(owner, str) and owner.strip() \
            and isinstance(repo, str) and repo.strip():
        return '%s/%s' % (owner.strip(), repo.strip())
    return None


def _task_provider(task):
    identity = (task.get('providerIdentity')
                if isinstance(task, dict) else None)
    provider = identity.get('provider') if isinstance(identity, dict) else None
    return provider if provider in ('github', 'gitea') else 'github'


def _forgejo_source(task, policy):
    """The delivery's Forgejo issue source, or None for the github path.

    Issue #752: a gitea task's PR probes go through the same bearerFile-only
    credential boundary as the issue pull; the endpoint comes from the
    delivery policy's optional ``forgejo`` block, never from the task itself.
    """
    if _task_provider(task) != 'gitea':
        return None
    identity = task.get('providerIdentity') or {}
    block = (policy or {}).get('forgejo')
    if not isinstance(block, dict):
        raise DeliveryLaunchError('delivery_forgejo_unconfigured',
                                  'policy.forgejo')
    pseudo = {'providerIdentity': identity, 'forgejo': block}
    try:
        source = issue_source.GiteaSource.for_authorization(pseudo)
    except issue_source.IssueSourceError as error:
        raise DeliveryLaunchError(error.code, error.detail)
    except ValueError as error:
        raise DeliveryLaunchError(getattr(error, 'code', None)
                                  or 'delivery_forgejo_unconfigured',
                                  str(error))
    if source is None:
        raise DeliveryLaunchError('delivery_forgejo_unconfigured',
                                  'providerIdentity')
    return source


def _forgejo_launch_error(error):
    """Map a Forgejo/IssueSource failure to a stable DeliveryLaunchError code."""
    if isinstance(error, issue_source.IssueSourceError):
        return DeliveryLaunchError(error.code, error.detail)
    if isinstance(error, ForgejoError):
        if error.status in (401, 403):
            code = 'forgejo_api_auth'
        elif error.status is None:
            code = 'forgejo_api_unreachable'
        else:
            code = 'forgejo_api_refused'
        return DeliveryLaunchError(code, error.status)
    return DeliveryLaunchError('delivery_pr_unverifiable', type(error).__name__)


def _forgejo_open_prs(source, branch):
    """Open PRs whose head branch is ``branch``; ``None`` when unverifiable."""
    matches = []
    try:
        for page in range(1, issue_source.MAX_PAGES + 1):
            raw = source.client.list_pulls('open', page=page,
                                           limit=issue_source.PAGE_LIMIT)
            if not raw:
                break
            for item in raw:
                if not isinstance(item, dict):
                    continue
                head = item.get('head') if isinstance(item.get('head'), dict) \
                    else {}
                if head.get('ref') != branch:
                    continue
                try:
                    pull = issue_source.normalize_pull(
                        item, source.identity, api_url=source.settings['apiUrl'])
                except issue_source.IssueSourceError:
                    continue
                matches.append({'number': pull['number'], 'url': pull['url']})
            if len(raw) < issue_source.PAGE_LIMIT:
                break
    except (issue_source.IssueSourceError, ForgejoError) as error:
        raise _forgejo_launch_error(error)
    return matches


def _forgejo_pull_view(source, number):
    """One PR normalized to the ``gh pr view`` field names precheck checks."""
    try:
        raw = source.client.get_pull(number)
    except (issue_source.IssueSourceError, ForgejoError) as error:
        raise _forgejo_launch_error(error)
    if not isinstance(raw, dict):
        return None
    base = raw.get('base') if isinstance(raw.get('base'), dict) else {}
    head = raw.get('head') if isinstance(raw.get('head'), dict) else {}
    head_repo = head.get('repo') if isinstance(head.get('repo'), dict) else {}
    # The head repository alone decides fork-vs-base: falling back to the
    # base repo would let a same-named fork PR pass the provider check.
    slug = head_repo.get('full_name')
    state = raw.get('state')
    merged = raw.get('merged') is True
    return {
        'number': raw.get('number'),
        'url': raw.get('html_url'),
        'state': 'MERGED' if merged else (
            'OPEN' if isinstance(state, str)
            and state.casefold() == 'open' else 'CLOSED'),
        'baseRefName': base.get('ref'),
        'headRefName': head.get('ref'),
        'headRefOid': head.get('sha'),
        'headRepository': {'nameWithOwner': slug} if isinstance(slug, str)
                          else None,
    }


def precheck(request, task=None, *, git=None, gh=None, closeout=None,
             delivery_policy_doc=None):
    """worktree-delivery §1–3; blocks on any drift.

    ``delivery_closeout.preflight`` owns checkout hygiene — repo presence,
    HEAD resolution, linked-worktree (never primary) selection, clean tree,
    detached HEAD and a clean primary checkout — so nothing here duplicates
    those probes. The launcher keeps only what closeout cannot know: the
    accepted ``reviewedHead`` binding, the policy-authorized remote/base,
    and the single open-PR reconciliation. ``delivery_policy_doc`` is the
    freshly resolved policy; a gitea task's PR probes read its ``forgejo``
    endpoint block (issue #752) while github keeps the ``gh`` CLI path.

    Returns ``{'head', 'branch', 'repoId', 'existingPullRequest'}`` where
    ``existingPullRequest`` is ``{'number', 'url'}`` or None. Raises
    ``DeliveryLaunchError`` with a stable code; callers turn that into a
    ``blocked`` advance, never a launch.
    """
    git = git or _git
    gh = gh or _gh
    closeout = closeout or _Closeout()
    forgejo = _forgejo_source(task, delivery_policy_doc)
    repo_id, path = _worktree_selector(request.get('worktree'))
    require(path is not None, 'delivery_worktree_selector_invalid',
            request.get('worktree'))
    try:
        report = closeout.preflight(path, request.get('worktree'))
    except (OSError, ValueError) as error:
        raise DeliveryLaunchError('delivery_preflight_unverifiable',
                                  str(error))
    reasons = report.get('reasons') or []
    require(report.get('ready') is True,
            (reasons[0].get('code')
             if reasons and isinstance(reasons[0], dict) else None)
            or 'delivery_preflight_not_ready',
            reasons or None)
    head = report.get('head')
    branch = report.get('branch')
    require(isinstance(head, str) and head, 'delivery_preflight_unverifiable')
    # Closeout records a detached HEAD as a note, not a blocker (it is normal
    # for pinned submodules); a delivery still needs a named branch for the
    # PR reconciliation below, so it refuses here.
    require(isinstance(branch, str) and branch, 'delivery_head_detached', path)
    require(head.lower() == str(request.get('reviewedHead') or '').lower(),
            'delivery_head_drift',
            {'head': head, 'reviewedHead': request.get('reviewedHead')})
    # Authorized remote + base ref must exist: the PR/merge target is bound
    # to the policy's explicit remote and branch, never "whatever is there".
    target = request.get('target') if isinstance(request.get('target'), dict) \
        else {}
    remote = target.get('remote')
    target_branch = target.get('branch')
    require(isinstance(remote, str) and remote.strip()
            and isinstance(target_branch, str) and target_branch.strip(),
            'delivery_target_missing', target)
    remote = remote.strip()
    target_branch = target_branch.strip()
    ls_remote = git(path, 'ls-remote', remote,
                    'refs/heads/' + target_branch)
    require(ls_remote is not None, 'delivery_remote_unreachable', remote)
    require(ls_remote.strip() != '', 'delivery_base_unresolved',
            {'remote': remote, 'branch': target_branch})
    # Open PRs whose head is this branch; the pre-check reconciles at most one,
    # and a reconciled PR must provably belong to this delivery: OPEN state,
    # the authorized base branch, the authorized source repo and the reviewed
    # head SHA. A branch-name match alone could adopt an unrelated PR.
    if forgejo is not None:
        pulls = _forgejo_open_prs(forgejo, branch)
    else:
        raw = gh(['pr', 'list', '--head', branch, '--state', 'open',
                  '--json', 'number,url', '--limit', '10'], path)
        require(raw is not None, 'delivery_pr_unverifiable', path)
        try:
            pulls = json.loads(raw) if raw else []
        except ValueError:
            raise DeliveryLaunchError('delivery_pr_unverifiable', 'json')
        require(isinstance(pulls, list), 'delivery_pr_unverifiable', 'shape')
    require(len(pulls) <= 1, 'delivery_pr_ambiguous',
            [p.get('number') for p in pulls if isinstance(p, dict)])
    existing = pulls[0] if pulls else None
    require(existing is None
            or (isinstance(existing.get('number'), int)
                and isinstance(existing.get('url'), str)),
            'delivery_pr_unverifiable', 'shape')
    if existing is not None:
        _verify_pull_request(existing['number'], request, task,
                             target_branch, gh, path, forgejo=forgejo)
    return {'head': head, 'branch': branch, 'repoId': repo_id,
            'existingPullRequest': (
                {'number': existing['number'], 'url': existing['url']}
                if existing else None)}


def _verify_pull_request(number, request, task, target_branch, gh, path,
                         *, forgejo=None):
    """Bind a reconciled PR to this delivery's authorized remote/head.

    ``gh pr view`` (or the Forgejo ``get_pull`` read for a gitea task) is the
    read-only receipt: state OPEN, base branch equal to the policy target
    branch, head repository equal to the task's provider identity, and head
    SHA equal to the accepted ``reviewedHead``. Any mismatch refuses —
    merging the wrong PR is worse than not merging.
    """
    if forgejo is not None:
        view = _forgejo_pull_view(forgejo, number)
        require(view is not None, 'delivery_pr_unverifiable', number)
        pr = view
    else:
        raw = gh(['pr', 'view', str(number), '--json',
                  'number,url,state,baseRefName,headRefName,headRefOid,'
                  'headRepository'], path)
        require(raw is not None, 'delivery_pr_unverifiable', number)
        try:
            pr = json.loads(raw)
        except ValueError:
            raise DeliveryLaunchError('delivery_pr_unverifiable', 'json')
        require(isinstance(pr, dict), 'delivery_pr_unverifiable', 'shape')
    require(pr.get('state') == 'OPEN', 'delivery_pr_not_open',
            {'number': number, 'state': pr.get('state')})
    require(pr.get('baseRefName') == target_branch,
            'delivery_pr_base_mismatch',
            {'number': number, 'base': pr.get('baseRefName'),
             'expected': target_branch})
    repo = pr.get('headRepository')
    slug = repo.get('nameWithOwner') if isinstance(repo, dict) else None
    expected_slug = _provider_repo_slug(task)
    require(expected_slug is not None
            and isinstance(slug, str)
            and slug.casefold() == expected_slug.casefold(),
            'delivery_pr_repo_mismatch',
            {'number': number, 'headRepository': slug,
             'expected': expected_slug})
    require(str(pr.get('headRefOid') or '').lower()
            == str(request.get('reviewedHead') or '').lower(),
            'delivery_pr_head_mismatch',
            {'number': number, 'head': pr.get('headRefOid'),
             'reviewedHead': request.get('reviewedHead')})


# ------------------------------------------------------------- instruction


def build_instruction(request, policy, task, task_key, facts, *,
                      allow=None, transport, metadata, runtime_id):
    """The host-built instruction; the RPC owns archive-root resolution.

    ``allow`` is the freshly evaluated grant scope (``evaluate``'s
    ``policy.allow``); when omitted the passed policy's own ``allow`` is
    used, which only happens for callers that already evaluated.
    """
    allow = allow if isinstance(allow, dict) else (policy.get('allow') or {})
    issue = task.get('issue') if isinstance(task, dict) else None
    params = {
        'worktree': request.get('worktree'),
        'targetBranch': (request.get('target') or {}).get('branch')
            or (policy.get('target') or {}).get('branch'),
        'integrationMode': policy.get('integration') or 'pr',
        'mergePullRequest': allow.get('merge') is True,
        # Issue #703 AD8: a mergeTrain-staged delivery stops after the PR —
        # the peer Merge Train owns merge, closeout and archiving.
        'mergeTrain': delivery_policy.merge_train_staged(policy, request),
        'closeIssue': allow.get('closeIssue') is True,
        'archiveAfter': allow.get('archiveAfter') is True,
        'deliveryReceipt': {
            'taskKey': task_key,
            'attemptId': request.get('attemptId'),
            'reviewedHead': request.get('reviewedHead'),
            **({'archiveDir': facts['archiveDir']}
               if facts.get('archiveDir') else {}),
        },
        # The RPC contract requires the grant: the evaluated `allow` is the
        # only source, so a partial policy can never mint an unrestricted
        # prompt and a revoked action never reaches the agent.
        'grant': {
            'commit': allow.get('commit') is True,
            'pushSource': allow.get('pushSource') is True,
            'createPr': allow.get('createPr') is True,
        },
    }
    if type(issue) is int:
        params['issueNumber'] = issue
    if facts.get('existingPullRequest'):
        params['existingPullRequest'] = facts['existingPullRequest']
    result = _call(transport, metadata, runtime_id,
                   'taskWorkbench.deliverInstruction', params)
    instruction = result.get('instruction')
    require(isinstance(instruction, str) and instruction.strip(),
            'delivery_instruction_empty')
    require(len(instruction) <= MAX_INSTRUCTION_CHARS,
            'delivery_instruction_too_large')
    return instruction


# ------------------------------------------------------------- queue writes


def _advance(root, task_key, claim, stage, *, detail=None, error=None,
             next_check_at=None, at=None):
    return delivery_queue.advance_delivery(
        root, task_key, generation=claim['generation'], op_key=claim['opKey'],
        stage=stage, detail=detail, error=error, next_check_at=next_check_at,
        at=at)


def _block(root, task_key, claim, error, *, at, next_check_at=None,
           launch=None):
    """Advance to ``blocked`` with backoff, preserving launch context.

    ``launch`` is the ``detail['launch']`` dict the reconciler reads back on
    takeover; passing the in-flight phase keeps an uncertain send/create
    reconcilable instead of silently resetting it to a fresh launch.
    """
    code = getattr(error, 'code', None)
    if not isinstance(code, str) or not code:
        # RpcError carries its verdict in the message head (`runtime_eof: ...`).
        text = str(error).split(':', 1)[0].strip()
        code = text if text else 'delivery_launch_failed'
    # ``launch`` may arrive wrapped (``_launch_detail``) or as the inner dict;
    # normalize so ``detail['launch']`` is always the flat phase record the
    # reconciler reads back.
    inner = launch.get('launch') \
        if isinstance(launch, dict) and isinstance(launch.get('launch'), dict) \
        else (launch or {})
    if not inner:
        # No explicit launch context: keep this claim's own post-create
        # intent (a post-send observation failure must never reset the
        # request to a fresh launch — the next claim would mint a second
        # session). Pre-create phases are excluded on purpose: a definite
        # refusal provably created nothing, so the next claim must launch
        # normally. A prior generation's detail never matches
        # opKey+generation, so gate blocks still record error-only detail.
        state = delivery_queue.delivery_state(root, task_key)
        prior = ((state or {}).get('detail') or {}).get('launch') \
            if isinstance((state or {}).get('detail'), dict) else None
        if isinstance(prior, dict) \
                and prior.get('phase') in (PHASE_CREATED, PHASE_SENT,
                                            PHASE_TURN) \
                and prior.get('opKey') == claim.get('opKey') \
                and prior.get('generation') == claim.get('generation'):
            inner = dict(prior)
    detail = {'launch': dict(inner, error=code, blockedAt=at)}
    _advance(root, task_key, claim, 'blocked', detail=detail, error=code,
             next_check_at=next_check_at or at + BLOCKED_BACKOFF_MS, at=at)
    return {'launched': False, 'blocked': code}


def _launch_detail(op_key, generation, phase, **fields):
    launch = {'phase': phase, 'opKey': op_key, 'generation': generation,
              'sendRequestId': '%s:send' % op_key}
    launch.update(fields)
    return {'launch': launch}


# ------------------------------------------------------------- launch gates


def _fresh_policy(root, policy, policy_resolver):
    """The policy as it stands *now*, never the sweep's possibly-stale copy."""
    if policy_resolver is not None:
        return policy_resolver()
    if policy is not None:
        return policy
    return delivery_queue.resolve_policy(root)


def _allow_coherent(allow, integration, existing_pull_request):
    """Refuse an ``allow`` that cannot be executed as one delivery.

    ``merge`` under ``pr`` integration needs a pull request to merge —
    either authorized creation or the one the pre-check reconciled — and
    any merge needs the work to reach the target: a push for ``pr``, or a
    local/squash integration that merges in place.
    """
    if not allow.get('merge'):
        return True
    if integration == 'pr' and not allow.get('createPr') \
            and existing_pull_request is None:
        return False
    if integration == 'pr' and not allow.get('pushSource'):
        return False
    return integration in ('pr', 'local-merge', 'squash')


def _evaluate_gate(root, request, task_key, policy, policy_resolver,
                   existing_pull_request):
    """``request.actions`` ∩ freshly resolved ``policy.allow`` -> scope.

    Returns ``{'policy', 'allow', 'actions'}`` on success; raises
    ``DeliveryLaunchError`` carrying the evaluator's stable refusal code.
    """
    resolved = _fresh_policy(root, policy, policy_resolver)
    # ``evaluate`` speaks the AD2 request document (`requested`, `taskKey`,
    # `schemaVersion`); the queue's stored request carries the same facts
    # under `actions`/`requestKey`, so translate rather than re-derive.
    request_actions = request.get('actions')
    request_actions = [a for a in request_actions
                       if a in delivery_policy.ALLOW_KEYS] \
        if isinstance(request_actions, list) else []
    eval_request = {
        'schemaVersion': delivery_policy.SCHEMA_VERSION,
        'taskKey': task_key,
        'attemptId': request.get('attemptId'),
        'reviewedHead': request.get('reviewedHead'),
        'repo': request.get('repo'),
        'worktree': request.get('worktree'),
        'target': request.get('target'),
        'requested': request_actions,
        'agent': request.get('agent'),
        'model': request.get('model'),
    }
    verdict = delivery_policy.evaluate(resolved, eval_request)
    require(verdict.get('status') == 'ready',
            verdict.get('code') or 'delivery_policy_refused')
    normalized = verdict.get('policy') or {}
    allow = normalized.get('allow') or {}
    request_actions = request.get('actions')
    request_actions = request_actions if isinstance(request_actions, list) \
        else []
    # Intersection, not union: an action widened into the policy after
    # enqueue was never part of this request and must not be granted.
    scope = {key: allow.get(key) is True and key in request_actions
             for key in delivery_policy.ALLOW_KEYS}
    integration = normalized.get('integration') or 'pr'
    require(_allow_coherent(scope, integration, existing_pull_request),
            'delivery_allow_incoherent',
            {'allow': scope, 'integration': integration})
    return {'policy': resolved, 'allow': scope,
            'actions': [a for a in request_actions if scope.get(a)]}


def _claim_gate(root, task_key, claim):
    """The claim must still be ours and unexpired before any mutation.

    The expiry check reads a *fresh* wall clock on every call: reusing the
    tick's ``at`` would let a lease that expired during the RPC sequence
    pass a mutation gate it should have lost.
    """
    state = delivery_queue.delivery_state(root, task_key)
    if state is None or state.get('request') is None:
        return False
    if state.get('generation') != claim.get('generation'):
        return False
    lease = state.get('lease') or {}
    if lease.get('opKey') != claim.get('opKey'):
        return False
    expires = lease.get('expiresAt')
    return type(expires) is int and expires > lifecycle._at(None)


def _stop_gate(store, request, task_key):
    """First active scheduler stop that covers this delivery, or None."""
    if store is None:
        return None
    repo = request.get('repo')
    repo_key = repo if isinstance(repo, str) and repo.startswith('id:') \
        else ('id:%s' % repo if isinstance(repo, str) and repo else repo)
    gate_request = {'repo': repo_key, 'poolId': '', 'taskKey': task_key,
                    'mentor': None}
    stops = blocking_stops(store.active_stops(), gate_request)
    return stops[0] if stops else None


def _attempt_gate(root, task_key, request):
    """The accepted attempt must still be the task's latest attempt."""
    task_dir = lifecycle._existing_task_dir(root, task_key)
    events = lifecycle._events(task_dir)
    latest_id, _latest_state = delivery_queue._latest_attempt(events)
    require(request.get('attemptId') == latest_id,
            'delivery_attempt_stale', latest_id)


def _attempt_archive_dir(task_dir, attempt_id):
    """The ``archiveDir`` recorded on the attempt's ``attempt-opened`` event."""
    for event in lifecycle._events(task_dir):
        if event.get('kind') == 'attempt-opened' \
                and event.get('attemptId') == attempt_id:
            return event.get('archiveDir')
    return None


def _verification_gate(root, task_key, request, *, closeout=None):
    """The attempt's evidence archive must be locatable and checkable.

    ``readyForReview`` only proves a gate flag flipped; it cannot check the
    evidence itself, so the launch runs ``delivery_closeout.check`` on the
    attempt's archived ``verification.json`` — but the verdict is observed,
    not gated. ``reusable == false`` is *stale* evidence, and stale-at-entry
    is exactly what the instruction's mandatory step-2 rerun exists for:
    the agent re-runs the named commands, re-records, and stops before
    integration on failure. Blocking here would strand the one case the
    rerun was designed to recover. Only an archive the instruction cannot
    name, or a check that cannot run at all, refuses the launch; invalid
    HEAD and dirty trees stay ``precheck``'s blockers.
    """
    closeout = closeout or _Closeout()
    task_dir = lifecycle._existing_task_dir(root, task_key)
    archive_dir = _attempt_archive_dir(task_dir, request.get('attemptId'))
    require(isinstance(archive_dir, str) and archive_dir,
            'delivery_archive_dir_missing', request.get('attemptId'))
    verification = Path(archive_dir) / 'verification.json'
    _repo_id, path = _worktree_selector(request.get('worktree'))
    require(path is not None, 'delivery_worktree_selector_invalid',
            request.get('worktree'))
    try:
        closeout.check(path, [verification])
    except (OSError, ValueError) as error:
        raise DeliveryLaunchError('delivery_verification_unverifiable',
                                  str(error))


def _launch_gate(root, task_key, claim, request, task, *, store, policy,
                 policy_resolver, closeout=None, existing_pull_request=None):
    """Re-prove every launch precondition; returns the evaluated scope.

    ``None`` means the claim itself was lost (a newer generation owns the
    queue now, or the lease expired since the claim) — the caller returns
    without writing. Any other failure is a ``DeliveryLaunchError`` the
    caller turns into a ``blocked`` advance.
    """
    if not _claim_gate(root, task_key, claim):
        return None
    stop = _stop_gate(store, request, task_key)
    require(stop is None, 'delivery_stop_active', stop)
    _attempt_gate(root, task_key, request)
    _verification_gate(root, task_key, request, closeout=closeout)
    return _evaluate_gate(root, request, task_key, policy, policy_resolver,
                          existing_pull_request)


# ------------------------------------------------------------- host launch


def _create_terminal(mutation_id, request, policy, *, transport, metadata,
                     runtime_id):
    """Idempotent create: ``clientMutationId`` is the original claim opKey."""
    params = {
        'worktree': request.get('worktree'),
        'clientMutationId': mutation_id,
        'reconcileExisting': True,
        'presentation': 'background',
        'activate': False,
        'surfaceOwner': False,
    }
    agent = policy.get('agent')
    require(isinstance(agent, str) and agent.strip(),
            'delivery_agent_unconfigured')
    params['startupAgent'] = agent.strip()
    model = policy.get('model')
    if isinstance(model, str) and model.strip():
        params['launchPreferences'] = {'model': model.strip()}
    result = _call(transport, metadata, runtime_id, 'terminal.create', params,
                   timeout=CREATE_TIMEOUT)
    terminal = result.get('terminal')
    handle = terminal.get('handle') if isinstance(terminal, dict) else None
    require(isinstance(handle, str) and handle.strip(),
            'delivery_terminal_handle_missing')
    return handle.strip()


def _send_prompt(send_request_id, handle, instruction, *, transport,
                 metadata, runtime_id):
    """``terminal.send`` with the mentor-mode receipt contract.

    Params mirror ``auto_evolve_mentor``: ``enter`` submits the prompt, and
    the response must carry ``send.handle == handle`` with
    ``send.accepted is True``; when the host reports prompt ``stages`` a
    list, ``input_accepted`` must be among them. A missing or negative
    receipt raises a ``SEND_UNCERTAIN_CODES`` error — the prompt may have
    landed, so callers treat it as uncertain, never as a refusal.
    """
    result = _call(
        transport, metadata, runtime_id, 'terminal.send',
        {'terminal': handle, 'text': instruction, 'enter': True,
         'agentPrompt': True,
         'waitSubmitMs': int(CONFIRM_TIMEOUT * 1000)},
        timeout=SEND_TIMEOUT + int(CONFIRM_TIMEOUT),
        orchestration_request_id=send_request_id)
    send = result.get('send')
    if not (isinstance(send, dict) and send.get('handle') == handle
            and send.get('accepted') is True):
        raise DeliveryLaunchError('delivery_send_receipt_missing',
                                  {'handle': handle})
    prompt = send.get('prompt')
    stages = prompt.get('stages') if isinstance(prompt, dict) else None
    if isinstance(stages, list) and 'input_accepted' not in stages:
        raise DeliveryLaunchError('delivery_prompt_not_submitted',
                                  {'handle': handle, 'stages': stages})
    return send


def _expected_handle(client_identity, worktree_id, mutation_id):
    """The host's deterministic create handle (remote-runtime-terminal-
    create-identity.ts): ``term_`` + sha256(clientIdentity, worktreeId,
    clientMutationId)[:32]. Observation-only — never used to mutate."""
    digest = hashlib.sha256()
    digest.update(b'orca.remote-terminal-create.v2\x00')
    digest.update(str(client_identity).encode('utf-8'))
    digest.update(b'\x00')
    digest.update(str(worktree_id).encode('utf-8'))
    digest.update(b'\x00')
    digest.update(str(mutation_id).encode('utf-8'))
    return 'term_' + digest.hexdigest()[:32]


def _observe_create(request, op_key, *, client_identity, transport,
                    metadata, runtime_id):
    """Read-only resolution of an uncertain ``terminal.create``.

    Returns the adopted handle when the deterministic handle resolves.
    Anything else raises ``DeliveryLaunchError``: an empty or unattributed
    ``terminal.list`` does *not* prove the create never ran — a delayed
    mutation may still land — so unproven absence blocks for a human
    rather than licensing a second terminal under a new opKey.
    """
    repo_id, path = _worktree_selector(request.get('worktree'))
    worktree_id = '%s::%s' % (repo_id, path) if repo_id and path else None
    require(worktree_id is not None, 'delivery_worktree_selector_invalid',
            request.get('worktree'))
    expected = _expected_handle(client_identity, worktree_id, op_key)
    terminal = None
    try:
        result = _call(transport, metadata, runtime_id, 'terminal.show',
                       {'terminal': expected}, timeout=READ_TIMEOUT)
        shown = result.get('terminal')
        terminal = shown if isinstance(shown, dict) else None
    except (RpcError, DeliveryLaunchError, OSError, ValueError):
        terminal = None
    if terminal is not None:
        tid = terminal.get('worktreeId')
        require(tid is None or tid == worktree_id,
                'terminal_create_identity_conflict', tid)
        return expected
    # The handle did not resolve directly: fall back to the worktree's
    # terminal inventory. Only a row carrying the deterministic handle
    # adopts the session; an empty listing is unproven absence (the create
    # may still be in flight), never a licence to relaunch.
    try:
        result = _call(transport, metadata, runtime_id, 'terminal.list',
                       {'worktree': request.get('worktree'),
                        'limit': TERMINAL_LIST_LIMIT},
                       timeout=READ_TIMEOUT)
    except (RpcError, DeliveryLaunchError, OSError, ValueError) as error:
        raise DeliveryLaunchError('delivery_create_unobserved',
                                  {'opKey': op_key, 'error': str(error)})
    terminals = result.get('terminals')
    require(isinstance(terminals, list), 'delivery_create_unobserved',
            'terminal.list shape')
    reason = 'absent'
    for row in terminals:
        if not isinstance(row, dict):
            continue
        handle = row.get('handle')
        tid = row.get('worktreeId')
        if handle == expected:
            require(tid is None or tid == worktree_id,
                    'terminal_create_identity_conflict', tid)
            return expected
        if tid == worktree_id and not (isinstance(handle, str) and handle.strip()):
            reason = 'unattributed'
    raise DeliveryLaunchError('delivery_create_unobserved',
                              {'opKey': op_key, reason: True})


def _agent_status(transport, metadata, runtime_id, handle):
    try:
        result = _call(transport, metadata, runtime_id, 'terminal.agentStatus',
                       {'terminal': handle}, timeout=READ_TIMEOUT)
    except (RpcError, DeliveryLaunchError, OSError, ValueError):
        return None
    status = result.get('agentStatus')
    return status if isinstance(status, dict) else None


def _observe_turn(transport, metadata, runtime_id, handle, *,
                  timeout=None, poll=None, clock=None, sleep=None):
    """Bounded turn observation; returns the launch_delivery verdict shape."""
    timeout = CONFIRM_TIMEOUT if timeout is None else timeout
    poll = CONFIRM_POLL if poll is None else poll
    clock = clock or time.monotonic
    sleep = sleep or time.sleep

    def read():
        row = _agent_status(transport, metadata, runtime_id, handle)
        if row is None:
            raise ValueError('agent_status_unavailable')
        return {'isRunningAgent': row.get('isRunningAgent'),
                'status': row.get('status')}

    return launch_delivery.confirm(read_status=read, timeout=timeout,
                                   poll=poll, agent_handle=handle,
                                   clock=clock, sleep=sleep)


def _turn_state(status):
    """(running, turn) from one agentStatus row; None row -> (False, False)."""
    if not isinstance(status, dict):
        return False, False
    return (status.get('isRunningAgent') is True,
            status.get('status') in ('working', 'permission'))


# ------------------------------------------------------------- takeover


def _send_uncertain(error):
    return _uncertain(error) \
        or getattr(error, 'code', None) in SEND_UNCERTAIN_CODES


def _create_uncertain(error):
    return _uncertain(error) \
        or getattr(error, 'code', None) in CREATE_UNCERTAIN_CODES


def _reconcile_takeover(root, task_key, claim, state, request, policy, task,
                        *, store, policy_resolver, client_identity,
                        transport, metadata, runtime_id, clock, sleep, at,
                        closeout=None):
    """Reconcile-only path for a re-claim with a live launch intent.

    Every host mutation reuses the *original* opKey/sendRequestId persisted
    in ``state['detail']['launch']`` — the new claim's ids only authorize the
    queue write-backs, never a second terminal or prompt. An uncertain
    create is resolved by read-only observation of the deterministic handle;
    anything short of a proven handle — including an empty inventory, which
    cannot rule out a delayed create — blocks for a human. The lost
    mutation is never retried and no fresh launch replaces it.
    """
    launch = (state.get('detail') or {}).get('launch') or {}
    orig_op_key = launch.get('opKey') or claim['opKey']
    orig_send_id = launch.get('sendRequestId') or '%s:send' % orig_op_key
    orig_generation = launch.get('generation')
    phase = launch.get('phase')
    handle = launch.get('terminalHandle')
    send_outcome = launch.get('sendOutcome')
    existing_pr = launch.get('existingPullRequest')
    archive_dir = _attempt_archive_dir(
        lifecycle._existing_task_dir(root, task_key),
        request.get('attemptId'))
    instruction_facts = {'existingPullRequest': existing_pr,
                         'archiveDir': archive_dir}

    gate = _launch_gate(root, task_key, claim, request, task, store=store,
                        policy=policy, policy_resolver=policy_resolver,
                        closeout=closeout,
                        existing_pull_request=existing_pr)
    if gate is None:
        return {'launched': False, 'claimLost': True}

    if phase in (PHASE_INTENT, PHASE_CREATE_UNKNOWN) or handle is None:
        # Create outcome uncertain: observe only — the deterministic handle
        # either resolves (adopt) or the outcome stays unproven and blocks.
        # No mutating retry of the lost mutation, no fresh launch.
        try:
            observed = _observe_create(
                request, orig_op_key, client_identity=client_identity,
                transport=transport, metadata=metadata, runtime_id=runtime_id)
        except (RpcError, DeliveryLaunchError, OSError, ValueError) as error:
            return _block(root, task_key, claim, error, at=at,
                          launch=_launch_detail(
                              orig_op_key, orig_generation,
                              PHASE_CREATE_UNKNOWN))
        handle = observed
        _advance(root, task_key, claim, 'launching',
                 detail=_launch_detail(orig_op_key, orig_generation,
                                       PHASE_CREATED, terminalHandle=handle,
                                       existingPullRequest=existing_pr),
                 at=at)
        # The send was never reached in this phase: issue it once under the
        # original sendRequestId after re-proving the gates.
        gate = _launch_gate(root, task_key, claim, request, task, store=store,
                            policy=policy, policy_resolver=policy_resolver,
                            closeout=closeout,
                            existing_pull_request=existing_pr)
        if gate is None:
            return {'launched': False, 'claimLost': True}
        try:
            instruction = build_instruction(
                request, gate['policy'], task, task_key, instruction_facts,
                allow=gate['allow'],
                transport=transport, metadata=metadata, runtime_id=runtime_id)
        except (RpcError, DeliveryLaunchError, OSError, ValueError) as error:
            return _block(root, task_key, claim, error, at=at,
                          launch=_launch_detail(
                              orig_op_key, orig_generation, PHASE_CREATED,
                              terminalHandle=handle))
        try:
            _send_prompt(orig_send_id, handle, instruction,
                         transport=transport, metadata=metadata,
                         runtime_id=runtime_id)
        except (RpcError, DeliveryLaunchError, OSError, ValueError) as error:
            return _block(
                root, task_key, claim, error, at=at,
                launch=_launch_detail(
                    orig_op_key, orig_generation, PHASE_CREATED,
                    terminalHandle=handle,
                    sendOutcome='unknown' if _send_uncertain(error)
                    else 'refused',
                    existingPullRequest=existing_pr))
        _advance(root, task_key, claim, 'running',
                 detail=_launch_detail(orig_op_key, orig_generation,
                                       PHASE_SENT, terminalHandle=handle,
                                       reconciled=True), at=at)
        return _confirm_and_finish(
            root, task_key, claim, handle, orig_op_key, orig_generation,
            existing_pr, transport=transport, metadata=metadata,
            runtime_id=runtime_id, clock=clock, sleep=sleep, at=at,
            send_request_id=orig_send_id,
            reconciled='create-adopted')

    running, turn = _turn_state(
        _agent_status(transport, metadata, runtime_id, handle))
    if phase == PHASE_TURN:
        # The turn was already observed: the delivery agent works
        # asynchronously, so a live agent re-adopts the verifying stage and
        # a gone one blocks — never a second create or prompt.
        if running:
            _advance(root, task_key, claim, 'launching',
                     detail=_launch_detail(orig_op_key, orig_generation,
                                           PHASE_SENT, terminalHandle=handle,
                                           reconciled=True), at=at)
            _advance(root, task_key, claim, 'running',
                     detail=_launch_detail(orig_op_key, orig_generation,
                                           PHASE_SENT, terminalHandle=handle,
                                           reconciled=True), at=at)
            _advance(root, task_key, claim, 'verifying',
                     detail={'launch': {'phase': PHASE_TURN,
                                        'opKey': orig_op_key,
                                        'terminalHandle': handle,
                                        'reconciled': True}}, at=at)
            return {'launched': False, 'reconciled': 'turn-readopted'}
        return _block(
            root, task_key, claim,
            DeliveryLaunchError('delivery_session_gone', {'handle': handle}),
            at=at,
            launch=_launch_detail(orig_op_key, orig_generation,
                                  PHASE_TURN, terminalHandle=handle))
    if turn:
        # The prompt landed and a turn ran: adopt the session, never resend.
        _advance(root, task_key, claim, 'launching',
                 detail=_launch_detail(orig_op_key, orig_generation,
                                       PHASE_SENT, terminalHandle=handle,
                                       reconciled=True), at=at)
        _advance(root, task_key, claim, 'running',
                 detail=_launch_detail(orig_op_key, orig_generation,
                                       PHASE_SENT, terminalHandle=handle,
                                       reconciled=True), at=at)
        _advance(root, task_key, claim, 'verifying',
                 detail={'launch': {'phase': PHASE_TURN,
                                    'opKey': orig_op_key,
                                    'terminalHandle': handle,
                                    'reconciled': True}}, at=at)
        return {'launched': False, 'reconciled': 'turn-observed'}
    if running and send_outcome == 'refused':
        # The host definitively refused the send, so no prompt was written:
        # resending under the original orchestrationRequestId is idempotent.
        # The instruction is rebuilt from the same persisted facts — the
        # ledger never carries the prompt text itself.
        gate = _launch_gate(root, task_key, claim, request, task,
                            store=store, policy=policy,
                            policy_resolver=policy_resolver,
                            closeout=closeout,
                            existing_pull_request=existing_pr)
        if gate is None:
            return {'launched': False, 'claimLost': True}
        try:
            instruction = build_instruction(
                request, gate['policy'], task, task_key, instruction_facts,
                allow=gate['allow'],
                transport=transport, metadata=metadata, runtime_id=runtime_id)
        except (RpcError, DeliveryLaunchError, OSError, ValueError) as error:
            return _block(root, task_key, claim, error, at=at,
                          launch=_launch_detail(
                              orig_op_key, orig_generation,
                              PHASE_CREATED, terminalHandle=handle,
                              sendOutcome='refused',
                              existingPullRequest=existing_pr))
        try:
            _send_prompt(orig_send_id, handle, instruction,
                         transport=transport, metadata=metadata,
                         runtime_id=runtime_id)
        except (RpcError, DeliveryLaunchError, OSError, ValueError) as error:
            return _block(
                root, task_key, claim, error, at=at,
                launch=_launch_detail(
                    orig_op_key, orig_generation, PHASE_CREATED,
                    terminalHandle=handle,
                    sendOutcome='unknown' if _send_uncertain(error)
                    else 'refused',
                    existingPullRequest=existing_pr))
        _advance(root, task_key, claim, 'launching',
                 detail=_launch_detail(orig_op_key, orig_generation,
                                       PHASE_SENT, terminalHandle=handle,
                                       reconciled=True), at=at)
        _advance(root, task_key, claim, 'running',
                 detail=_launch_detail(orig_op_key, orig_generation,
                                       PHASE_SENT, terminalHandle=handle,
                                       reconciled=True), at=at)
        return {'launched': False, 'reconciled': 'resent-refused'}
    if running:
        # Agent alive but no turn and the send outcome is not provably
        # refused: resending could duplicate a late delivery — block.
        return _block(
            root, task_key, claim,
            DeliveryLaunchError('delivery_send_unconfirmed',
                                {'handle': handle}), at=at,
            launch=_launch_detail(orig_op_key, orig_generation,
                                  PHASE_CREATED, terminalHandle=handle,
                                  sendOutcome=send_outcome or 'unknown'))
    return _block(
        root, task_key, claim,
        DeliveryLaunchError('delivery_session_gone', {'handle': handle}),
        at=at,
        launch=_launch_detail(orig_op_key, orig_generation,
                              PHASE_CREATED, terminalHandle=handle,
                              sendOutcome=send_outcome or 'unknown'))


# ------------------------------------------------------------- entry point


def _confirm_and_finish(root, task_key, claim, handle, op_key, generation,
                        existing_pr, *, transport, metadata, runtime_id,
                        clock, sleep, at, send_request_id=None,
                        reconciled=None):
    """Bounded turn observation after a proven send; verifying or blocked."""
    try:
        verdict = _observe_turn(transport, metadata, runtime_id, handle,
                                clock=clock or time.monotonic,
                                sleep=sleep or time.sleep)
    except Exception as error:
        # The send already succeeded: preserve PHASE_SENT + handle/opKey so
        # the next claim reconciles this session instead of launching again.
        return _block(
            root, task_key, claim, error, at=at,
            launch=_launch_detail(op_key, generation, PHASE_SENT,
                                  terminalHandle=handle,
                                  sendRequestId=send_request_id
                                  or '%s:send' % op_key,
                                  existingPullRequest=existing_pr))
    if verdict.get('verdict') == 'development_started':
        detail = {'phase': PHASE_TURN, 'opKey': op_key,
                  'terminalHandle': handle,
                  'existingPullRequest': existing_pr,
                  'reason': verdict.get('reason')}
        if reconciled:
            detail['reconciled'] = reconciled
        _advance(root, task_key, claim, 'verifying',
                 detail={'launch': detail}, at=at)
        return {'launched': False, 'reconciled': reconciled or 'confirmed',
                'stage': 'verifying', 'handle': handle,
                'turn': verdict.get('reason')}
    return _block(
        root, task_key, claim,
        DeliveryLaunchError('delivery_turn_unconfirmed',
                            verdict.get('evidence')), at=at,
        launch=_launch_detail(op_key, generation, PHASE_SENT,
                              terminalHandle=handle,
                              existingPullRequest=existing_pr))


def launch_claimed(root, task_key, claim, *, policy=None, policy_resolver=None,
                   store=None, client_identity='local', transport, metadata,
                   runtime_id, clock=None, sleep=None, at=None,
                   confirm=True, closeout=None):
    """Launch one fresh queue claim; returns a small result dict.

    ``claim`` is the dict ``claim_delivery``/``sync_pending`` produced
    (``generation``, ``opKey``, ``takeover``). ``policy``/``policy_resolver``
    supply the *freshly resolved* delivery policy the gates evaluate —
    never a snapshot trusted from enqueue time. ``store`` is the scheduler
    store used for the active-stop gate (``None`` skips it; callers that
    can reach a store must pass it). Every failure becomes a ``blocked``
    advance with backoff, a ``claimLost`` return when a newer generation
    owns the queue, or a raised ``DeliveryLaunchError`` the caller isolates.
    """
    clock = clock or time.monotonic
    sleep = sleep or time.sleep
    at = lifecycle._at(at)
    state = delivery_queue.delivery_state(root, task_key)
    require(state is not None and state.get('request') is not None,
            'delivery_request_absent')
    request = state['request']
    task_dir = lifecycle._existing_task_dir(root, task_key)
    task = lifecycle._read(task_dir / 'task.json')

    detail = state.get('detail') if isinstance(state.get('detail'), dict) \
        else {}
    prior_launch = detail.get('launch') if isinstance(detail.get('launch'), dict) \
        else None
    # Any re-claim — expired-lease takeover or blocked backoff — whose prior
    # launch intent is still in the ledger reconciles only. The claim flag
    # does not decide this: a `blocked` re-claim carries takeover=False but
    # may still have a prompt in flight.
    if prior_launch is not None \
            and prior_launch.get('phase') in RECONCILE_PHASES:
        # Observation-only: the outcome is adopt, resend-a-proven-refusal,
        # or block — never a fresh launch under a new opKey.
        return _reconcile_takeover(
            root, task_key, claim, state, request, policy, task,
            store=store, policy_resolver=policy_resolver,
            client_identity=client_identity,
            transport=transport, metadata=metadata, runtime_id=runtime_id,
            clock=clock, sleep=sleep, at=at, closeout=closeout)

    try:
        # Issue #752: the PR probes need the *freshly resolved* policy's
        # optional forgejo endpoint before precheck runs; the launch gate
        # re-resolves it again for the grant evaluation.
        probe_policy = _fresh_policy(root, policy, policy_resolver)
        facts = precheck(request, task, closeout=closeout,
                         delivery_policy_doc=probe_policy)
    except (DeliveryLaunchError, delivery_policy.DeliveryPolicyError) as error:
        return _block(root, task_key, claim, error, at=at)

    facts['archiveDir'] = _attempt_archive_dir(
        task_dir, request.get('attemptId'))

    try:
        gate = _launch_gate(
            root, task_key, claim, request, task, store=store, policy=policy,
            policy_resolver=policy_resolver, closeout=closeout,
            existing_pull_request=facts.get('existingPullRequest'))
    except DeliveryLaunchError as error:
        return _block(root, task_key, claim, error, at=at)
    if gate is None:
        return {'launched': False, 'claimLost': True}

    try:
        instruction = build_instruction(
            request, gate['policy'], task, task_key, facts,
            allow=gate['allow'],
            transport=transport, metadata=metadata, runtime_id=runtime_id)
    except (RpcError, DeliveryLaunchError, OSError, ValueError) as error:
        return _block(root, task_key, claim, error, at=at)

    # Persist the launch intent before any host mutation (opKey already bound
    # by the claim event; this records the plan the reconciler reads back,
    # including the reconciled PR so a resend never re-queries gh).
    _advance(root, task_key, claim, 'launching',
             detail=_launch_detail(claim['opKey'], claim['generation'],
                                   PHASE_INTENT,
                                   existingPullRequest=facts.get(
                                       'existingPullRequest')), at=at)

    # Re-prove the gates immediately before the create mutation.
    try:
        gate = _launch_gate(
            root, task_key, claim, request, task, store=store, policy=policy,
            policy_resolver=policy_resolver, closeout=closeout,
            existing_pull_request=facts.get('existingPullRequest'))
    except DeliveryLaunchError as error:
        return _block(root, task_key, claim, error, at=at,
                      launch=_launch_detail(claim['opKey'], claim['generation'],
                                            PHASE_INTENT))
    if gate is None:
        return {'launched': False, 'claimLost': True}

    try:
        handle = _create_terminal(claim['opKey'], request, gate['policy'],
                                  transport=transport, metadata=metadata,
                                  runtime_id=runtime_id)
    except (RpcError, DeliveryLaunchError, OSError, ValueError) as error:
        if not _create_uncertain(error):
            # A definite refusal created nothing: the next claim may launch
            # normally under its own opKey.
            return _block(root, task_key, claim, error, at=at)
        # Create outcome unknown: mark it and block. The next claim observes
        # the deterministic handle read-only — the lost mutation is never
        # retried (the host dedup map does not survive a runtime restart).
        _advance(root, task_key, claim, 'launching',
                 detail=_launch_detail(claim['opKey'], claim['generation'],
                                       PHASE_CREATE_UNKNOWN), at=at)
        return _block(root, task_key, claim, error, at=at,
                      launch=_launch_detail(claim['opKey'], claim['generation'],
                                            PHASE_CREATE_UNKNOWN))

    # Persist the handle before the send: a crash here reconciles by handle,
    # never by resending the prompt.
    _advance(root, task_key, claim, 'launching',
             detail=_launch_detail(claim['opKey'], claim['generation'],
                                   PHASE_CREATED, terminalHandle=handle,
                                   existingPullRequest=facts.get(
                                       'existingPullRequest')),
             at=at)

    # Re-prove the gates immediately before the send mutation.
    try:
        gate = _launch_gate(
            root, task_key, claim, request, task, store=store, policy=policy,
            policy_resolver=policy_resolver, closeout=closeout,
            existing_pull_request=facts.get('existingPullRequest'))
    except DeliveryLaunchError as error:
        return _block(root, task_key, claim, error, at=at,
                      launch=_launch_detail(claim['opKey'], claim['generation'],
                                            PHASE_CREATED,
                                            terminalHandle=handle))
    if gate is None:
        return {'launched': False, 'claimLost': True}

    send_id = '%s:send' % claim['opKey']
    try:
        _send_prompt(send_id, handle, instruction,
                     transport=transport, metadata=metadata,
                     runtime_id=runtime_id)
    except (RpcError, DeliveryLaunchError, OSError, ValueError) as error:
        if _send_uncertain(error):
            # The prompt may have landed: keep the handle + mark the send
            # outcome unknown so a takeover reconciles, never resends.
            return _block(
                root, task_key, claim, error, at=at,
                launch=_launch_detail(claim['opKey'], claim['generation'],
                                      PHASE_CREATED, terminalHandle=handle,
                                      sendOutcome='unknown',
                                      existingPullRequest=facts.get(
                                          'existingPullRequest')))
        return _block(
            root, task_key, claim, error, at=at,
            launch=_launch_detail(claim['opKey'], claim['generation'],
                                  PHASE_CREATED, terminalHandle=handle,
                                  sendOutcome='refused',
                                  existingPullRequest=facts.get(
                                      'existingPullRequest')))

    _advance(root, task_key, claim, 'running',
             detail=_launch_detail(claim['opKey'], claim['generation'],
                                   PHASE_SENT, terminalHandle=handle,
                                   sendRequestId=send_id,
                                   existingPullRequest=facts.get(
                                       'existingPullRequest')), at=at)

    if not confirm:
        return {'launched': True, 'stage': 'running', 'handle': handle}

    try:
        verdict = _observe_turn(transport, metadata, runtime_id, handle,
                                clock=clock, sleep=sleep)
    except Exception as error:
        # Same contract as _confirm_and_finish: the send succeeded, so the
        # blocked record keeps PHASE_SENT + handle/opKey/send id.
        return _block(
            root, task_key, claim, error, at=at,
            launch=_launch_detail(claim['opKey'], claim['generation'],
                                  PHASE_SENT, terminalHandle=handle,
                                  sendRequestId=send_id,
                                  existingPullRequest=facts.get(
                                      'existingPullRequest')))
    if verdict.get('verdict') == 'development_started':
        _advance(root, task_key, claim, 'verifying',
                 detail={'launch': {'phase': PHASE_TURN,
                                    'opKey': claim['opKey'],
                                    'terminalHandle': handle,
                                    'existingPullRequest': facts.get(
                                        'existingPullRequest'),
                                    'reason': verdict.get('reason')}},
                 at=at)
        return {'launched': True, 'stage': 'verifying', 'handle': handle,
                'turn': verdict.get('reason')}
    return _block(
        root, task_key, claim,
        DeliveryLaunchError('delivery_turn_unconfirmed',
                            verdict.get('evidence')), at=at,
        launch=_launch_detail(claim['opKey'], claim['generation'],
                              PHASE_SENT, terminalHandle=handle,
                              sendRequestId=send_id,
                              existingPullRequest=facts.get(
                                  'existingPullRequest')))
