#!/usr/bin/env python3
"""Read-only auto-evolve plan preview (AE-04/AE-06).

Live mode performs only the read RPCs named below and feeds their frozen result
to `auto_evolve_plan.build_plan`. `--snapshot` replays a captured document with
no network. Neither mode creates a worktree, starts an agent, or writes a file;
`--emit-snapshot` prints the captured snapshot to stdout for the caller to save.
"""
import argparse
import json
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True

from rpc_transport import RpcError, call
import task_tier

CODE_ROOT = Path(__file__).resolve().parents[3]
if str(CODE_ROOT) not in sys.path:
    sys.path.insert(0, str(CODE_ROOT))

import auto_evolve_goals as goals_module
import auto_evolve_plan as planner

READ_METHODS = frozenset({
    'status.get', 'github.listWorkItems', 'github.workItem',
    'github.workItemDetails', 'worktree.list', 'agent.quota.recommend',
})


def _read(transport, args, method, params):
    if method not in READ_METHODS:
        raise RpcError('method_not_allowed: %s' % method)
    response = transport(args.metadata, args.runtime_id, method, params, args.timeout)
    if not isinstance(response, dict) or response.get('ok') is not True:
        error = (response or {}).get('error') or {}
        raise RpcError('%s_refused: %s' % (method, error.get('code') or 'unknown'))
    return response.get('result')


def _issue_comments(details):
    """Project the frozen comment list to the fields a brief can quote.

    Reactions, avatars and review-thread metadata stay out: the snapshot only
    needs who said what and when. Non-object entries are dropped, not fatal.
    """
    comments = []
    for item in (details or {}).get('comments') or []:
        if not isinstance(item, dict):
            continue
        comments.append({key: item[key] for key in ('author', 'body', 'createdAt', 'url')
                         if item.get(key) is not None})
    return comments


def _issue_record(item, details):
    result = {
        'number': item.get('number'),
        'title': item.get('title'),
        'url': item.get('url'),
        'state': item.get('state', 'open'),
        'labels': item.get('labels', []),
        'assignees': item.get('assignees', []),
        'body': None,
        'comments': [],
        'detailUnavailable': details is None,
    }
    if details is not None:
        result['body'] = details.get('body')
        result['comments'] = _issue_comments(details)
        result['assignees'] = details.get('assignees', item.get('assignees', []))
    return result


def _same_repository(source, identity):
    repository = source.get('repository')
    if not isinstance(repository, str) or not repository.strip():
        return True
    expected = '%s/%s' % (identity['owner'], identity['repo'])
    return repository.casefold() == expected.casefold()


def _timeline_pull_requests(details, issue_number, identity):
    rows = []
    for event in (details or {}).get('timelineItems') or []:
        source = event.get('source') if isinstance(event, dict) else None
        if event.get('event') != 'cross-referenced' or not isinstance(source, dict):
            continue
        if source.get('type') != 'pr' or type(source.get('number')) is not int:
            continue
        if not _same_repository(source, identity):
            continue
        # GitHubWorkItem has no body: keep the timeline link explicit instead of
        # inferring it from PR text later.
        rows.append({'number': source['number'], 'title': source.get('title'),
                     'url': source.get('url'), 'state': 'unknown',
                     'linkedIssues': [issue_number]})
    return rows


def _pr_record(pr, repo, transport, args):
    try:
        item = _read(transport, args, 'github.workItem',
                     {'repo': repo, 'number': pr['number'], 'type': 'pr'})
    except RpcError:
        item = None
    if isinstance(item, dict):
        return {**pr, 'title': item.get('title', pr.get('title')),
                'url': item.get('url', pr.get('url')),
                'state': item.get('state', 'unknown')}
    return pr


def _merge_pull_request(index, pr):
    existing = index.get(pr['number'])
    if existing is None:
        index[pr['number']] = {**pr, 'linkedIssues': sorted(set(pr.get('linkedIssues') or []))}
        return
    existing['linkedIssues'] = sorted(set(existing.get('linkedIssues') or [])
                                      | set(pr.get('linkedIssues') or []))


def collect_snapshot(args, transport=call, clock=time.time, policy_resolver=None):
    """Read the authorized issue/PR/worktree/quota facts; never mutate."""
    # Authorization is checked against the real clock before the first RPC.
    # The plan timestamp is taken again after the quota read, because the host's
    # `decidedAt` is necessarily later than the pre-flight clock.
    checked_at = int(clock() * 1000)
    authorization = json.loads(Path(args.authorization_file).read_text())
    if not isinstance(authorization, dict):
        raise RpcError('authorization_object_required')
    repo = authorization.get('repo')
    if not isinstance(repo, str) or not repo.startswith('id:'):
        raise RpcError('explicit_repo_id_required')
    query = authorization.get('query')
    if not isinstance(query, str) or not query.strip():
        raise RpcError('authorization_query_required')
    identity = authorization.get('providerIdentity')
    if not isinstance(identity, dict) or not all(
            isinstance(identity.get(key), str) and identity[key].strip()
            for key in ('provider', 'host', 'owner', 'repo')):
        raise RpcError('authorization_provider_identity_required')
    expires_at = authorization.get('expiresAt')
    if expires_at is not None:
        if type(expires_at) is not int:
            raise RpcError('authorization_expires_at_invalid')
        if checked_at >= expires_at:
            raise RpcError('authorization_expired')
    plan_authorization = (policy_resolver(authorization)
                          if policy_resolver is not None else authorization)

    status = _read(transport, args, 'status.get', {})
    listing = _read(transport, args, 'github.listWorkItems',
                    {'repo': repo, 'query': query, 'limit': args.limit,
                     'page': args.page, 'noCache': True})
    if not isinstance(listing, dict) or not isinstance(listing.get('items'), list):
        raise RpcError('work_item_listing_invalid')
    errors = listing.get('errors') or {}
    if errors.get('issues'):
        raise RpcError('issue_query_failed: %s' % errors['issues'])
    issues = [item for item in listing['items']
              if isinstance(item, dict) and item.get('type') == 'issue']
    pull_requests = [item for item in listing['items']
                     if isinstance(item, dict) and item.get('type') == 'pr']

    worktrees = _read(transport, args, 'worktree.list',
                      {'repo': repo, 'limit': args.worktree_limit,
                       'includeArchived': False})
    if not isinstance(worktrees, dict) or not isinstance(worktrees.get('worktrees'), list):
        raise RpcError('worktree_listing_invalid')

    issue_records = []
    pull_request_index = {}
    for item in pull_requests:
        _merge_pull_request(pull_request_index, item)
    for item in issues[:args.details_limit]:
        try:
            details = _read(transport, args, 'github.workItemDetails',
                            {'repo': repo, 'number': item.get('number'),
                             'type': 'issue'})
        except RpcError:
            # A refused detail read is a fact about that one issue, not a gap in
            # the query: the record carries `detailUnavailable` and waits.
            details = None
        issue_records.append(_issue_record(item, details))
        for pr in _timeline_pull_requests(details, item['number'], identity):
            _merge_pull_request(pull_request_index, pr)
    # Past the detail cap the issue still belongs to the authorized queue: it
    # enters the snapshot as unread detail, so the plan reports it waiting
    # instead of presenting a prefix of the queue as the whole queue.
    for item in issues[args.details_limit:]:
        issue_records.append(_issue_record(item, None))

    # State reads are capped so one preview cannot fan out into unbounded live
    # GitHub calls; an unread PR keeps its own state (timeline rows start as
    # `unknown`, which still excludes the issue rather than hiding the link).
    ordered_prs = [pr for _, pr in sorted(pull_request_index.items())]
    pr_records = [_pr_record(pr, repo, transport, args) if index < args.pr_limit else pr
                  for index, pr in enumerate(ordered_prs)]
    # Dependencies parsed from an issue body are not an authorization to query
    # those numbers. Only an explicit authorization-provided state map is used.
    dependency_states = authorization.get('dependencyStates') or {}
    recommend_params = {'mode': 'auto'}
    explicit = planner.explicit_candidate(authorization.get('explicitCandidate'))
    if explicit is not None:
        # Preview has no mutation id and cannot bind a later create.
        recommend_params['autoEvolveCandidate'] = explicit
    quota = _read(transport, args, 'agent.quota.recommend', recommend_params)
    at = int(clock() * 1000)

    coverage = {
        'issues': {'truncated': len(issues) >= args.limit, 'page': args.page,
                   'limit': args.limit,
                   'detailsTruncated': len(issues) > args.details_limit},
        # The listing query ran and its PR set is complete for that query; a
        # failed per-issue detail read is reported on the issue record instead
        # of blocking the whole plan for every candidate.
        'pullRequests': {'truncated': False, 'queried': True},
        'worktrees': {
            'truncated': bool(worktrees.get('truncated')),
            'totalCount': worktrees.get('totalCount'),
            'hostScope': worktrees.get('hostScope') or {},
        },
    }
    snapshot = {
        'schemaVersion': planner.SCHEMA_VERSION,
        'capabilities': (status or {}).get('capabilities', []),
        'at': at,
        'authorization': authorization,
        'issues': issue_records,
        'pullRequests': pr_records,
        'worktrees': worktrees['worktrees'],
        'dependencyStates': dependency_states,
        'quotaDecision': quota,
        'coverage': coverage,
    }
    return _with_dispatch_tier(args, transport, clock, snapshot,
                               authorization=plan_authorization)


def _launch_config(args):
    """The private launch file's ``taskTierVerdicts`` context, when present.

    Preview invocations have no launch file; execute ticks do. An unreadable
    file yields no verdicts here — ``prepare`` surfaces the real error at
    launch, so a bad file must not masquerade as "no classifications".
    """
    path = getattr(args, 'launch_file', None)
    if not path:
        return {}
    try:
        config = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return {}
    return config if isinstance(config, dict) else {}


def _dispatch_target_issue(snapshot, plan):
    """The issue this plan would dispatch, or the first eligible fallback.

    ``build_plan`` ranks issues independently of the selected candidate, so
    the target is stable across task tiers; when no candidate is admitted the
    first eligible item is still the issue a tiered re-rank would serve.
    """
    recommended = plan.get('recommended')
    number = recommended.get('issue') if isinstance(recommended, dict) else None
    if number is None:
        eligible = [item for item in plan.get('items') or []
                    if isinstance(item, dict) and item.get('state') == 'eligible']
        number = eligible[0].get('issue') if eligible else None
    if number is None:
        return None
    return next((issue for issue in snapshot['issues']
                 if issue.get('number') == number), None)


def _with_dispatch_tier(args, transport, clock, snapshot, authorization=None):
    """Re-rank quota under the dispatch tier of the plan's target issue (#260).

    ``prepare`` re-asks ``agent.quota.recommend`` with the resolved
    ``taskTier`` and refuses ``recommendation_changed`` when the candidate
    differs from the plan's. Ranking the snapshot's quota decision under the
    same tier up front keeps both reads identical; ``standard`` is the host
    default, so only a non-default tier costs a second read. The snapshot's
    ``at`` is refreshed after that read so a later ``decidedAt`` cannot look
    like a future snapshot.
    """
    plan = planner.build_plan({**snapshot,
                               'authorization': authorization or snapshot['authorization']})
    target = _dispatch_target_issue(snapshot, plan)
    if target is None:
        return snapshot
    decision = task_tier.resolve_dispatch(target, task_tier.verdicts_entry(
        _launch_config(args), target))
    if decision['tier'] == task_tier.DEFAULT_TIER:
        return snapshot
    recommend_params = {'mode': 'auto', 'taskTier': decision['tier']}
    explicit = planner.explicit_candidate(
        snapshot['authorization'].get('explicitCandidate'))
    if explicit is not None:
        recommend_params['autoEvolveCandidate'] = explicit
    quota = _read(transport, args, 'agent.quota.recommend', recommend_params)
    return {**snapshot, 'quotaDecision': quota, 'at': int(clock() * 1000)}


def _goals_document(path):
    """An explicit --goals-file is operator input: a bad file refuses, unlike
    a corrupt stored config which falls back to the rule baseline."""
    try:
        return goals_module.normalize_document(json.loads(Path(path).read_text()))
    except (OSError, ValueError, TypeError, KeyError) as error:
        raise RpcError('goals_file_invalid: %s' % (
            getattr(error, 'code', None) or type(error).__name__)) from error


def preview(args, transport=call, clock=time.time):
    goals_file = getattr(args, 'goals_file', None)
    goals = _goals_document(goals_file) if goals_file else None
    snapshot = collect_snapshot(args, transport, clock)
    return planner.build_plan(snapshot, goals=goals)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--snapshot', help='Replay this frozen snapshot; no network')
    parser.add_argument('--emit-snapshot', action='store_true',
                        help='Print {snapshot, plan} so the caller can save the snapshot')
    parser.add_argument('--metadata', help='Explicit owner profile orca-runtime.json')
    parser.add_argument('--runtime-id', help='Runtime identity verified for this invocation')
    parser.add_argument('--authorization-file', help='Private JSON with repo/query and limits')
    parser.add_argument('--goals-file', help='AE-14 goals document JSON for the read-only comparison')
    parser.add_argument('--at', type=int, help='Fixed replay/preview timestamp (ms)')
    parser.add_argument('--timeout', type=float, default=60)
    parser.add_argument('--limit', type=int, default=50)
    parser.add_argument('--page', type=int, default=1)
    parser.add_argument('--details-limit', type=int, default=20)
    parser.add_argument('--worktree-limit', type=int, default=200)
    parser.add_argument('--pr-limit', type=int, default=20,
                        help='Cap the linked-PR state reads; the rest stay state unknown')
    args = parser.parse_args(argv)
    try:
        if args.snapshot:
            document = json.loads(Path(args.snapshot).read_text())
            snapshot = document['snapshot'] \
                if isinstance(document, dict) and isinstance(document.get('snapshot'), dict) \
                else document
            if args.at is not None:
                snapshot['at'] = args.at
            goals_file = getattr(args, 'goals_file', None)
            goals = _goals_document(goals_file) if goals_file else None
            result = planner.build_plan(snapshot, goals=goals)
        else:
            if args.at is not None:
                raise RpcError('offline_at_only: --at requires --snapshot')
            for field in ('metadata', 'runtime_id', 'authorization_file'):
                if not getattr(args, field):
                    raise RpcError('missing_%s' % field)
            if not 0 < args.timeout <= 600:
                raise RpcError('invalid_timeout')
            if args.limit <= 0 or args.details_limit <= 0 or args.worktree_limit <= 0 \
                    or args.pr_limit <= 0:
                raise RpcError('invalid_read_limit')
            snapshot = collect_snapshot(args)
            result = planner.build_plan(snapshot)
            if args.emit_snapshot:
                result = {'snapshot': snapshot, 'plan': result}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (OSError, ValueError, TypeError, KeyError, RpcError) as error:
        code = getattr(error, 'code', None) or type(error).__name__
        message = str(error) if isinstance(error, (RpcError, OSError, planner.PlanError)) \
            else type(error).__name__
        print(json.dumps({'ok': False, 'error': {'code': code, 'message': message}},
                         ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
