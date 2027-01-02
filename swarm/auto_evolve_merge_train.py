"""Issue #703 (AD8): staged Auto Evolve delivery through the peer Merge Train.

When the resolved delivery policy carries a ``mergeTrain`` block, a delivery
whose agent has produced a verified open pull request stops at
``pending_merge`` instead of merging, closing, archiving or writing delivery
facts itself. This module is the deterministic bridge on both sides of that
boundary:

* **enqueue** — each tick, ``verifying`` requests whose accepted ``reviewedHead``
  matches an open pull request on the policy target branch advance to
  ``pending_merge``. The write-back is fenced by the live claim's
  generation/opKey, so a superseded or taken-over request can never enqueue.
  ``pending_merge`` is excluded from ``DELIVERY_QUEUE_ACTIVE``: it holds no
  concurrency slot and is never claimable, while the recorded lease keeps
  generation/opKey fencing for the train write-backs. The worktree and
  session are untouched — no record-merge, archive or completion write.
* **publish guard** — the Merge Train calls ``publish_guard`` immediately before
  every hosted ``merge_pull_request``; it re-resolves the *live* policy and the
  task's queue state, so a revoked ``allow.merge``/``createPr``, a removed
  ``mergeTrain`` block, or a request that left ``pending_merge`` refuses the
  merge instead of writing around the revocation.
* **write-back** — after ``MergeTrain.tick()``, journal ``merge_ok`` records
  are proven through ``taskflow.sync_task_delivery``'s remote-probe channel
  (never a bare journal claim), which appends the merged ``delivery`` fact;
  ``delivery_queue.sync_task`` then folds ``resolved``/``merged`` and the
  existing AD5 ``settle_claimed`` closeout runs unchanged. ``merge_fail``,
  ``merge_conflict``, head-change and permission-loss outcomes advance the
  request to ``blocked`` — never ``closing``. Journal records are matched by
  the enqueue-time ``postId`` (task + request + generation + head sha), so a
  retried request never inherits a stale outcome and a same-sha repost under
  a new generation re-enters the train cleanly.

New deliveries on a project without ``mergeTrain`` keep the ordinary
instruction flow byte-identical; the flag only exists when the policy block
and the request's authorized actions both call for it.
"""

import json
from pathlib import Path

import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_lifecycle as lifecycle
import auto_evolve_taskflow as taskflow
from peer_swarm.forgejo import ForgejoClient, read_token_file
from peer_swarm.github import GitHubPrClient
from peer_swarm.integrator import INTEGRATOR_JOURNAL
from peer_swarm.merge_train import MergeTrain, load_scope_policy
from peer_swarm.pr_api import PrApiError

BACKOFF_MS = 10 * 60 * 1000
MAX_PULL_PAGES = 4
PULL_PAGE_LIMIT = 50


class MergeTrainSyncError(ValueError):
    """A refused merge-train sync step; ``code`` is the stable name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise MergeTrainSyncError(code, detail)


# ------------------------------------------------------------------ states


def _delivery_states(root):
    """``(task_key, folded_state)`` for tasks carrying a request."""
    tasks_root = Path(root) / 'ledger' / 'tasks'
    if not tasks_root.is_dir():
        return
    for path in sorted(tasks_root.iterdir()):
        if not (path.is_dir() and lifecycle.TASK_KEY.fullmatch(path.name)):
            continue
        state = delivery_queue.delivery_state(root, path.name)
        if isinstance(state, dict) and state.get('request') is not None:
            yield path.name, state


def _train_detail(state):
    detail = state.get('detail')
    train = detail.get('mergeTrain') if isinstance(detail, dict) else None
    return train if isinstance(train, dict) else {}


def _post_id(task_key, state, source_sha):
    """One journal identity per pending_merge stint: a retried request gets a
    new generation, hence a new postId, and can never inherit the old one's
    terminal journal record."""
    return 'auto-evolve:%s:%s:%s:%s' % (
        task_key, state.get('requestKey'), state.get('generation'),
        source_sha)


# ------------------------------------------------------------------ pr provider


def _load_plan(path):
    target = Path(path)
    try:
        document = json.loads(target.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise MergeTrainSyncError('merge_train_plan_unreadable',
                                  str(error)[:200])
    require(isinstance(document, dict), 'merge_train_plan_invalid')
    return document


def build_forgejo_client(block):
    """The train's Forgejo API client plus its plan document.

    Built from the plan's ``integration.forgejo`` section plus the policy
    block's ``bearerFile`` — the same credential boundary the peer integrator
    uses (owner-only file, token only in the Authorization header). Returns
    ``(None, plan)`` when the plan names no usable Forgejo endpoint.
    """
    plan = _load_plan(block['plan'])
    integration = plan.get('integration') or {}
    forgejo = integration.get('forgejo')
    bearer = block.get('bearerFile')
    token = read_token_file(bearer) if isinstance(bearer, str) and bearer \
        else None
    if not (isinstance(forgejo, dict) and token):
        return None, plan
    return ForgejoClient(forgejo['apiUrl'], forgejo['repository'], token), plan


def _plan_pr_provider(plan):
    """The one PR provider a plan names, or None; ambiguous config refuses."""
    integration = (plan or {}).get('integration') or {}
    providers = [name for name in ('forgejo', 'github') if name in integration]
    require(len(providers) <= 1, 'merge_train_provider_ambiguous',
            ','.join(providers) if providers else None)
    if providers:
        section = integration[providers[0]]
        require(isinstance(section, dict), 'merge_train_plan_invalid',
                'integration.' + providers[0])
    return providers[0] if providers else None


def build_pr_client(block):
    """The train's PR API client plus its plan document.

    Selects exactly one provider: `integration.github` builds a `gh api`
    client with no token file; `integration.forgejo` delegates to
    `build_forgejo_client` so its bearerFile boundary is unchanged. Returns
    ``(None, plan)`` when the plan names no usable PR endpoint.
    """
    plan = _load_plan(block['plan'])
    provider = _plan_pr_provider(plan)
    if provider == 'github':
        github = (plan.get('integration') or {})['github']
        return GitHubPrClient(github['repository']), plan
    if provider == 'forgejo':
        client, _ = build_forgejo_client(block)
        return client, plan
    return None, plan


def _open_pull_for(api, *, reviewed_head, target_branch):
    """The open PR whose head SHA and base branch bind this delivery, or None."""
    reviewed = str(reviewed_head or '').lower()
    for page in range(1, MAX_PULL_PAGES + 1):
        try:
            pulls = api.list_open_pulls(page=page, limit=PULL_PAGE_LIMIT)
        except PrApiError:
            return None
        for pull in pulls or []:
            if not isinstance(pull, dict):
                continue
            head = pull.get('head') or {}
            base = pull.get('base') or {}
            repo = (head.get('repo') or {}).get('full_name')
            if repo is not None and repo != api.repository:
                continue
            if str(head.get('sha') or '').lower() != reviewed:
                continue
            if base.get('ref') != target_branch:
                continue
            return pull
        if len(pulls or []) < PULL_PAGE_LIMIT:
            return None
    return None


# ------------------------------------------------------------------ enqueue


def enqueue_verifying(root, *, policy, api, at, limit=None):
    """Advance ``verifying`` requests with a proven open PR to ``pending_merge``.

    The agent slot is released: ``pending_merge`` holds no concurrency slot and
    is never claimable, while the recorded lease keeps generation/opKey fencing
    for the merge-train write-backs. The worktree and session are untouched —
    no record-merge, archive or completion write happens here.
    """
    enqueued = []
    for task_key, state in _delivery_states(root):
        if limit is not None and len(enqueued) >= limit:
            break
        if state.get('stage') != 'verifying':
            continue
        request = state.get('request') or {}
        if not delivery_policy.merge_train_staged(policy, request):
            continue
        reviewed = request.get('reviewedHead')
        target = request.get('target') or {}
        target_branch = target.get('branch')
        if not (isinstance(reviewed, str) and reviewed
                and isinstance(target_branch, str) and target_branch):
            continue
        pull = _open_pull_for(api, reviewed_head=reviewed,
                              target_branch=target_branch)
        if pull is None:
            continue
        index = pull.get('index')
        head = pull.get('head') or {}
        source_sha = head.get('sha')
        source_branch = head.get('ref')
        if not (isinstance(index, int) and not isinstance(index, bool)
                and isinstance(source_sha, str) and source_sha
                and isinstance(source_branch, str) and source_branch):
            continue
        lease = state.get('lease') or {}
        op_key = lease.get('opKey')
        if not op_key:
            continue
        post_id = _post_id(task_key, state, source_sha)
        try:
            delivery_queue.advance_delivery(
                root, task_key, generation=state['generation'],
                op_key=op_key, stage='pending_merge', at=at,
                detail={'mergeTrain': {
                    'postId': post_id,
                    'prIndex': index,
                    'prUrl': pull.get('html_url'),
                    'sourceBranch': source_branch,
                    'sourceSha': source_sha,
                    'baseRef': target_branch,
                    'requestKey': state.get('requestKey')}})
        except delivery_queue.DeliveryQueueError:
            continue
        enqueued.append(task_key)
    return enqueued


# ------------------------------------------------------------------ sources


def pending_candidates(root, limit=None):
    """Merge Train ``pr_source`` items for every ``pending_merge`` request."""
    items = []
    for task_key, state in _delivery_states(root):
        if limit is not None and len(items) >= limit:
            break
        if state.get('stage') != 'pending_merge':
            continue
        train = _train_detail(state)
        pr_index = train.get('prIndex')
        source_sha = train.get('sourceSha')
        source_branch = train.get('sourceBranch')
        post_id = train.get('postId') \
            or _post_id(task_key, state, source_sha)
        if not (isinstance(pr_index, int) and not isinstance(pr_index, bool)
                and isinstance(source_sha, str) and source_sha
                and isinstance(source_branch, str) and source_branch):
            continue
        items.append({
            'postId': post_id,
            'runId': 'auto-evolve', 'seq': pr_index,
            'via': 'auto_evolve_pr',
            'prIndex': pr_index, 'prUrl': train.get('prUrl'),
            'sourceBranch': source_branch, 'sourceSha': source_sha,
            'baseRef': train.get('baseRef'),
            'taskKey': task_key,
            'requestKey': train.get('requestKey')
            or state.get('requestKey'),
            'generation': state.get('generation'),
            'attemptId': (state.get('request') or {}).get('attemptId'),
            'reviewedHead': (state.get('request') or {})
            .get('reviewedHead')})
    return items


def publish_guard(root, policy_resolver):
    """Live re-check before every hosted merge (revocation fence).

    Returns a refusal string or None. Re-resolves the policy on every call —
    a ``mergeTrain`` block removed or ``allow.merge``/``createPr`` revoked
    after enqueue stops the write here, and a request that already left
    ``pending_merge`` (blocked, superseded, merged) can never be merged
    around its own state.
    """
    def guard(candidate):
        task_key = candidate.get('taskKey')
        if not isinstance(task_key, str) or not task_key:
            return None
        try:
            policy = policy_resolver()
        except Exception:  # noqa: BLE001 - an unresolvable policy refuses
            return 'delivery_policy_unresolvable'
        state = delivery_queue.delivery_state(root, task_key)
        if state is None or state.get('stage') != 'pending_merge':
            return 'delivery_not_pending_merge'
        if not delivery_policy.merge_train_staged(
                policy, state.get('request') or {}):
            return 'delivery_merge_revoked'
        train = _train_detail(state)
        if train.get('postId') != candidate.get('postId'):
            return 'delivery_candidate_stale'
        return None
    return guard


# ------------------------------------------------------------------ journal


def _journal_outcomes(state_dir):
    """Newest terminal outcome per ``postId`` from integrator.jsonl."""
    path = Path(state_dir) / INTEGRATOR_JOURNAL
    outcomes = {}
    if not path.is_file():
        return outcomes
    try:
        lines = path.read_text(encoding='utf-8').splitlines()
    except OSError:
        return outcomes
    for line in lines:
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict):
            continue
        kind = record.get('type')
        post_id = record.get('postId')
        if not isinstance(post_id, str) or not post_id:
            continue
        if kind == 'merge_ok':
            outcomes[post_id] = ('merge_ok', record)
        elif kind in ('merge_fail', 'merge_conflict'):
            outcomes[post_id] = (kind, record)
    return outcomes


def _merge_probe(record):
    """``remote_probe`` for ``sync_task_delivery``.

    The journal ``merge_ok`` is the proof — the train already verified the
    landed tree against the verified tip before writing it. The probe reports
    only the merge commit: the delivery record's ``commit`` is the real main
    SHA, and the PR URL stays in the journal rather than being re-asserted
    against a possibly different provider identity host.
    """
    commit = record.get('newMainSha')
    if not (isinstance(commit, str) and commit):
        return None

    def probe(_repo_dir, _target_branch, _head_sha):
        return {'merged': True, 'commit': commit}

    return probe


def _block_request(root, task_key, state, code, *, at, backoff_ms=BACKOFF_MS):
    lease = state.get('lease') or {}
    op_key = lease.get('opKey')
    if not op_key:
        return False
    train = _train_detail(state)
    detail = {'mergeTrain': {**train, 'error': code}}
    try:
        delivery_queue.advance_delivery(
            root, task_key, generation=state['generation'], op_key=op_key,
            stage='blocked', error=code, next_check_at=at + backoff_ms,
            detail=detail, at=at)
    except delivery_queue.DeliveryQueueError:
        return False
    return True


def settle_journal(root, *, policy, at, api=None, backoff_ms=BACKOFF_MS,
                   limit=None):
    """Write train outcomes back into the delivery queues.

    ``merge_ok`` -> proven ``delivery`` task record -> ``resolved``/``merged``
    -> the AD5 closeout claim path. Failures/conflicts/head-change/permission
    loss -> ``blocked`` with backoff. A PR the platform reports closed and
    unmerged blocks the same way. Returns a small summary.
    """
    block = delivery_policy.merge_train_block(policy)
    if block is None:
        return {'settled': [], 'blocked': [], 'skipped': 'no_merge_train'}
    outcomes = _journal_outcomes(block['stateDir'])
    settled, blocked = [], []
    for task_key, state in _delivery_states(root):
        if limit is not None and len(settled) + len(blocked) >= limit:
            break
        if state.get('stage') != 'pending_merge':
            continue
        train = _train_detail(state)
        post_id = train.get('postId')
        kind, record = outcomes.get(post_id, (None, None)) \
            if isinstance(post_id, str) else (None, None)
        if kind == 'merge_ok':
            probe = _merge_probe(record)
            if probe is None:
                continue
            try:
                taskflow.sync_task_delivery(
                    root, task_key, at=at, policy=policy,
                    actor='system:merge-train',
                    target_branch=train.get('baseRef'),
                    head_sha=train.get('sourceSha'),
                    remote_probe=probe)
            except (taskflow.TaskflowError, lifecycle.LifecycleError,
                    OSError, ValueError):
                continue
            try:
                delivery_queue.sync_task(root, task_key, policy=policy,
                                         at=at)
            except (delivery_queue.DeliveryQueueError,
                    lifecycle.LifecycleError, OSError, ValueError):
                pass
            settled.append(task_key)
            continue
        # A closed-unmerged PR can never land through the train.
        if kind is None and api is not None \
                and isinstance(train.get('prIndex'), int):
            try:
                pull = api.get_pull(train['prIndex'])
            except PrApiError:
                pull = None
            if isinstance(pull, dict) and pull.get('state') == 'closed' \
                    and pull.get('merged') is not True:
                kind = 'merge_fail'
                record = {'type': 'merge_fail',
                          'reason': 'pr_closed_unmerged',
                          'prIndex': train['prIndex']}
        if kind in ('merge_fail', 'merge_conflict'):
            code = (record or {}).get('reason') \
                or ('merge_conflict' if kind == 'merge_conflict'
                    else 'merge_train_failed')
            if _block_request(root, task_key, state, code, at=at,
                              backoff_ms=backoff_ms):
                blocked.append({'taskKey': task_key, 'code': code})
    return {'settled': settled, 'blocked': blocked}


# ------------------------------------------------------------------ train


def _make_train(block, root, *, api, guard, plan):
    scopes = None
    protected = ()
    if isinstance(block.get('scopePolicy'), str) and block['scopePolicy']:
        scopes, protected = load_scope_policy(block['scopePolicy'])
    return MergeTrain(
        block['stateDir'], plan, None, [],
        bearer_file=block.get('bearerFile') or None,
        allowed_scopes=scopes, protected_paths=protected,
        pr_source=lambda: pending_candidates(root),
        publish_guard=guard, pr_client=api)


def sync(root, *, policy=None, at=None, launch_file=None, host_config=None,
         pr_client=None, forgejo_client=None, train_factory=None):
    """One merge-train sweep for the delivery queue; failure-isolated result.

    Order: enqueue newly proven ``verifying`` requests, run one
    ``MergeTrain.tick()`` (discovery + reconcile + serial PR publish), then
    write journal outcomes back into the queues. A project without a
    ``mergeTrain`` block is a pure no-op read.
    """
    at = lifecycle._at(at)
    normalized = delivery_queue._policy(policy, root) \
        if policy is not None else delivery_queue.resolve_policy(
            root, launch_file=launch_file, host_config=host_config)
    block = delivery_policy.merge_train_block(normalized)
    if block is None:
        return {'enabled': False}
    require(isinstance(block.get('stateDir'), str) and block['stateDir'],
            'merge_train_state_dir_missing')
    require(isinstance(block.get('plan'), str) and block['plan'],
            'merge_train_plan_missing')
    require(pr_client is None or forgejo_client is None,
            'merge_train_client_ambiguous')
    api = pr_client if pr_client is not None else forgejo_client
    plan = None
    if api is None:
        api, plan = build_pr_client(block)
    else:
        plan = _load_plan(block['plan'])
        provider = _plan_pr_provider(plan)
        injected = ('forgejo' if forgejo_client is not None
                    else 'github' if isinstance(api, GitHubPrClient)
                    else 'forgejo' if isinstance(api, ForgejoClient)
                    else None)
        require(provider is None or injected is None or provider == injected,
                'merge_train_client_provider_mismatch',
                '%s!=%s' % (provider, injected)
                if provider and injected else None)
    result = {'enabled': True, 'enqueued': [], 'settled': [], 'blocked': [],
              'train': None}
    if api is not None:
        result['enqueued'] = enqueue_verifying(
            root, policy=normalized, api=api, at=at)
    guard = publish_guard(
        root, lambda: delivery_queue.resolve_policy(
            root, launch_file=launch_file, host_config=host_config))
    try:
        train = (train_factory or _make_train)(
            block, root, api=api, guard=guard, plan=plan)
        try:
            result['train'] = train.tick()
        finally:
            close = getattr(train, 'close', None)
            if callable(close):
                close()
    except Exception as error:  # noqa: BLE001 - one bad train never fails the tick
        result['train'] = {'error': getattr(error, 'code', None)
                           or type(error).__name__}
    try:
        settled = settle_journal(root, policy=normalized, at=at, api=api)
        result['settled'] = settled.get('settled') or []
        result['blocked'] = settled.get('blocked') or []
    except Exception as error:  # noqa: BLE001
        result['settleError'] = getattr(error, 'code', None) \
            or type(error).__name__
    return result
