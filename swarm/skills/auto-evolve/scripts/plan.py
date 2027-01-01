#!/usr/bin/env python3
"""Read-only auto-evolve plan preview (AE-04/AE-06).

Live mode performs only the read RPCs named below and feeds their frozen result
to `auto_evolve_plan.build_plan`. `--snapshot` replays a captured document with
no network. Neither mode creates a worktree, starts an agent, or writes a file;
`--emit-snapshot` prints the captured snapshot to stdout for the caller to save.
"""
import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True

from rpc_transport import RpcError, call
import task_tier

CODE_ROOT = Path(__file__).resolve().parents[3]
if str(CODE_ROOT) not in sys.path:
    sys.path.insert(0, str(CODE_ROOT))

import auto_evolve_goal_judge as goal_judge
import auto_evolve_goals as goals_module
import auto_evolve_issue_source as issue_source
import auto_evolve_live_config as live_config
import auto_evolve_plan as planner
import auto_evolve_scheduler as scheduler

_UNSET = object()
POOL_CONSTRAINT_CAPABILITY = 'agent.quota.auto-evolve-pool-constraint.v1'


def quota_params(authorization, capabilities):
    params = {'mode': 'auto'}
    explicit = planner.explicit_candidate(authorization.get('explicitCandidate'))
    if explicit is not None:
        params['autoEvolveCandidate'] = explicit
    constraint = authorization.get('parallelConstraint')
    if constraint and POOL_CONSTRAINT_CAPABILITY in capabilities:
        params['autoEvolvePoolConstraint'] = constraint
    return params

READ_METHODS = frozenset({
    'status.get', 'github.listWorkItems', 'github.workItem',
    'github.workItemDetails', 'worktree.list', 'agent.quota.recommend',
})

# Issue #534: per-collect cap on `github.workItem` dependency probes so a
# large `Depends on` graph cannot fan out into unbounded live reads in one
# round; leftovers retry on the next collect.
DEPENDENCY_REFRESH_LIMIT = 20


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


def _open_issue_numbers(issue_records):
    return {record['number'] for record in issue_records or []
            if isinstance(record, dict)
            and type(record.get('number')) is int
            and isinstance(record.get('state'), str)
            and record['state'].strip().casefold() == 'open'}


def _referenced_dependency_numbers(issue_records):
    """Dependency numbers named by the open issues' explicit/body declarations."""
    numbers = set()
    for record in issue_records or []:
        if not isinstance(record, dict):
            continue
        state = record.get('state')
        if not isinstance(state, str) or state.strip().casefold() != 'open':
            continue
        explicit = record.get('dependencies')
        if isinstance(explicit, list):
            numbers.update(number for number in explicit
                           if type(number) is int and number > 0)
        else:
            numbers.update(planner.parse_dependencies(record.get('body')))
    return numbers


def _refresh_dependency_states(transport, args, repo, issue_records, cached_states,
                               *, auth_states, at, cache_root, write_cache,
                               probe=None):
    """Probe referenced dependencies that left the open listing (issue #534).

    A prerequisite that closed disappears from ``github.listWorkItems``, so
    its stale cached ``open`` would otherwise pin downstream issues on
    ``dependency_open`` for the whole cache TTL. Each referenced number that
    is absent from the open listing and not already resolved (in the cache or
    pinned by explicit authorization) gets one bounded ``github.workItem``
    read; a failed probe records nothing — fail-closed, retried next round.

    Returns ``(states, summary)``: ``states`` is ``cached_states`` overlaid
    with the refreshed observations; ``summary`` is None when no probe ran.
    """
    referenced = _referenced_dependency_numbers(issue_records)
    open_numbers = _open_issue_numbers(issue_records)
    authorized = set()
    if isinstance(auth_states, dict):
        for key in auth_states:
            try:
                authorized.add(str(int(key)))
            except (TypeError, ValueError):
                authorized.add(str(key))
    resolved = {key for key, state in cached_states.items()
                if state in planner.RESOLVED_DEPENDENCY_STATES}
    candidates = sorted(number for number in referenced - open_numbers
                        if str(number) not in resolved
                        and str(number) not in authorized)
    if not candidates:
        return dict(cached_states), None
    if probe is None:
        def probe(number):
            return _read(transport, args, 'github.workItem',
                         {'repo': repo, 'type': 'issue', 'number': number})
    observations = []
    refreshed = {}
    failed = 0
    for number in candidates[:DEPENDENCY_REFRESH_LIMIT]:
        try:
            item = probe(number)
        except issue_source.IssueSourceError as error:
            # Issue #752: on the gitea source an auth refusal or a transport
            # failure blocks the whole collect — swallowing it into
            # failed+=1 would report "unverified" for what is really "down".
            # Per-issue 404s and malformed payloads never reach here: the
            # probe maps them to None and they count as failed below.
            if error.code in issue_source.BLOCKING_CODES:
                raise RpcError(str(error), code=error.code)
            failed += 1
            continue
        except Exception:
            # A single refused/failed probe must never break collect or
            # fabricate a state; the dep stays unverified and retries next round.
            failed += 1
            continue
        state = item.get('state') if isinstance(item, dict) else None
        lowered = state.strip().casefold() if isinstance(state, str) else ''
        if lowered not in ('open', 'closed'):
            failed += 1
            continue
        refreshed[str(number)] = lowered
        observations.append({'issue': number, 'state': lowered,
                             'source': 'dependency_refresh', 'observedAt': at})
    if observations and cache_root is not None and write_cache:
        scheduler.record_dependency_states(cache_root, repo, observations, at=at)
    states = scheduler.merge_dependency_states(refreshed, cached_states)
    summary = {'queried': min(len(candidates), DEPENDENCY_REFRESH_LIMIT),
               'refreshed': len(refreshed), 'failed': failed,
               'capped': len(candidates) > DEPENDENCY_REFRESH_LIMIT}
    return states, summary


def _pr_record(pr, repo, transport, args, state_reader=None):
    try:
        if state_reader is not None:
            item = state_reader(pr['number'])
        else:
            item = _read(transport, args, 'github.workItem',
                         {'repo': repo, 'number': pr['number'], 'type': 'pr'})
    except RpcError:
        item = None
    except issue_source.IssueSourceError as error:
        raise RpcError(str(error), code=error.code)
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


def _host_goal_judge(path):
    """Normalized live.goals.judge from an explicit host config, or None."""
    try:
        document = json.loads(Path(path).read_text())
    except (OSError, ValueError, TypeError):
        return None
    try:
        live = live_config.normalize_live(
            document.get('live') if isinstance(document, dict) else None)
    except live_config.LiveConfigError:
        return None
    judge = (live.get('goals') or {}).get('judge')
    return dict(judge) if isinstance(judge, dict) else None


def _resolve_judge_config(args, judge_config):
    """Explicit injection wins; else args attributes; else host config."""
    if judge_config is not None:
        return judge_config if callable(judge_config) else dict(judge_config)
    if args is not None:
        for name in ('judge_config', 'goal_judge', 'goals_judge', 'judge'):
            value = getattr(args, name, None)
            if callable(value):
                return value
            if isinstance(value, dict):
                return dict(value)
        for name in ('judge_command', 'goal_judge_command'):
            value = getattr(args, name, None)
            if isinstance(value, (list, tuple)) and value:
                return {
                    'command': list(value),
                    'timeoutSeconds': getattr(args, 'judge_timeout_seconds', 60),
                    'maxIssues': getattr(args, 'judge_max_issues', 20),
                    'totalBudgetSeconds': getattr(args, 'judge_budget_seconds', 180),
                }
        host_path = getattr(args, 'host_config', None)
        if host_path:
            return _host_goal_judge(host_path)
    return None


def _judge_number(config, names, default):
    if isinstance(config, dict):
        for name in names:
            value = config.get(name)
            if value is not None:
                return value
    return default


def _max_snapshot_age(authorization):
    value = (authorization or {}).get('maxSnapshotAgeMs', 5 * 60_000)
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) \
        and value > 0 else 5 * 60_000


def _judge_goals(goals):
    rows = []
    for goal in goals or []:
        rows.append({key: goal.get(key) for key in
                     ('id', 'title', 'priority', 'deferred', 'reason')
                     if key in goal})
    return rows


def _judge_issue(issue):
    body = issue.get('body') if isinstance(issue.get('body'), str) else ''
    return {
        'number': issue.get('number'),
        'title': issue.get('title') or '',
        'labels': list(issue.get('labels') or []),
        'body': body[:4000],
    }


def _checked_judge_result(raw, allowed):
    if not isinstance(raw, dict):
        return goal_judge.unknown('invalid_output')
    if goal_judge.is_unknown(raw):
        return goal_judge.unknown(raw.get('reason'))
    try:
        return goal_judge.validate_answer(raw, allowed)
    except ValueError as error:
        return goal_judge.unknown(str(error))


def _invoke_judge(config, payload, timeout, allowed):
    if callable(config):
        try:
            raw = config(payload)
        except TimeoutError:
            return goal_judge.unknown('timeout')
        except Exception as error:  # a judge crash never breaks collect
            return goal_judge.unknown('judge_failed_%s' % type(error).__name__)
        return _checked_judge_result(raw, allowed)
    command = list(config.get('command') or [])
    if not command or any(not isinstance(item, str) or not item for item in command):
        return goal_judge.unknown('judge_command_invalid')
    # The stored template mirrors live.reviewer.command; only the trusted
    # adapter itself needs the explicit --live gate when actually executed.
    if (any(Path(item).name == 'auto_evolve_goal_judge.py' for item in command)
            and '--live' not in command):
        command.append('--live')
    try:
        completed = subprocess.run(
            command, input=json.dumps(payload, ensure_ascii=False),
            text=True, capture_output=True, timeout=max(0.01, float(timeout)))
    except subprocess.TimeoutExpired:
        return goal_judge.unknown('timeout')
    except OSError:
        return goal_judge.unknown('agent_unavailable')
    if completed.returncode != 0:
        return goal_judge.unknown('exit_failed')
    try:
        raw = json.loads(completed.stdout)
    except (ValueError, TypeError, RecursionError):
        return goal_judge.unknown('invalid_output')
    return _checked_judge_result(raw, allowed)


def _cached_judgement(entry, version, repo, allowed):
    if not isinstance(entry, dict):
        return None
    if entry.get('goalsVersion') != version or entry.get('repo') != repo:
        return None
    goal_id = entry.get('goalId')
    reason = entry.get('reason')
    if goal_id is not None and (not isinstance(goal_id, str) or goal_id not in allowed):
        return None
    if not isinstance(reason, str) or not reason.strip():
        return None
    if goal_judge.is_unknown({'reason': reason}):
        return None
    judged_at = entry.get('judgedAt')
    result = {'goalId': goal_id, 'reason': reason}
    # Issue #528: entries written before the tier side output have no
    # taskTier key at all; a recorded null means the judge already declined.
    tier = entry.get('taskTier')
    if isinstance(tier, str) and tier in goal_judge.TASK_TIERS:
        result['taskTier'] = tier
        tier_reason = entry.get('tierReason')
        result['tierReason'] = (tier_reason.strip()
                                if isinstance(tier_reason, str)
                                and tier_reason.strip() else None)
    return (result,
            judged_at if type(judged_at) is int and judged_at >= 0 else None)


def _tier_recorded(entry):
    """True when a cache entry already carries a tier decision (null included)."""
    if not isinstance(entry, dict) or 'taskTier' not in entry:
        return False
    value = entry.get('taskTier')
    return value is None or value in goal_judge.TASK_TIERS


def _judgement_annotation(result, judged_at, version):
    return {'goalId': result['goalId'], 'reason': result['reason'],
            'taskTier': result.get('taskTier'),
            'tierReason': result.get('tierReason'),
            'judgedAt': judged_at, 'goalsVersion': version}


def _run_goal_judge(snapshot, *, args, transport, clock, goals, goals_error,
                    state_dir, judge_config, quota, recommend_params,
                    authorization=None, write_cache=True):
    if judge_config is None:
        return
    version = goals.get('version') if isinstance(goals, dict) else None
    summary = {
        'status': 'ok', 'goalsVersion': version, 'eligible': 0, 'calls': 0,
        'judged': 0, 'cached': 0, 'failed': 0, 'skipped': 0,
        'budgetExhausted': False, 'errors': [], 'skippedItems': [],
        # Issue #528: budgeted backfill of taskTier onto old-format cache hits.
        'tierBackfill': {'filled': 0, 'failed': 0, 'skipped': 0},
    }

    def finish(status, reason=None):
        if reason is not None:
            summary['status'] = status
            summary['reason'] = reason
        else:
            summary['status'] = status
        snapshot['goalJudge'] = summary

    if goals_error is not None:
        return finish('skipped', goals_error)
    if not isinstance(goals, dict) or not goals.get('goals'):
        return finish('skipped', 'goals_unconfigured')
    if type(version) is not int or version < 0:
        return finish('skipped', 'goals_version_invalid')
    active_goals = sum(1 for goal in goals['goals'] if not goal.get('deferred'))
    if active_goals > 10:
        return finish('skipped', 'too_many_active_goals')

    try:
        provisional = planner.build_plan(
            {**snapshot, 'authorization': authorization or snapshot['authorization']})
    except (planner.PlanError, ValueError, TypeError, KeyError):
        return finish('skipped', 'snapshot_invalid')
    eligible_numbers = [item['issue'] for item in provisional.get('items') or []
                        if item.get('state') == 'eligible']
    by_number = {}
    for issue in snapshot.get('issues') or []:
        number = issue.get('number')
        if number in eligible_numbers and number not in by_number:
            by_number[number] = issue
    ordered = [by_number[number] for number in eligible_numbers if number in by_number]
    summary['eligible'] = len(ordered)
    if not ordered:
        return finish('ok')

    allowed = {goal.get('id') for goal in goals['goals'] if isinstance(goal, dict)}
    payload_goals = _judge_goals(goals['goals'])
    repo = snapshot.get('authorization', {}).get('repo')
    root = Path(state_dir or getattr(args, 'state_dir', '')) if (
        state_dir or getattr(args, 'state_dir', None)) else None
    if root is not None and not root.is_dir():
        root = None
    entries = goal_judge.load_cache(root) if root is not None else {}
    per_issue_timeout = _judge_number(
        judge_config, ('timeoutSeconds', 'perIssueTimeoutSeconds'), 60)
    if not isinstance(per_issue_timeout, (int, float)) or isinstance(
            per_issue_timeout, bool) or per_issue_timeout <= 0:
        per_issue_timeout = 60
    max_issues = _judge_number(
        judge_config, ('maxIssues', 'maxIssuesPerCollect', 'maxIssuesPerRound',
                       'maxPerRound'), 20)
    if type(max_issues) is not int or max_issues <= 0:
        max_issues = 20
    budget = _judge_number(
        judge_config, ('totalBudgetSeconds', 'budgetSeconds', 'roundBudgetSeconds',
                       'totalBudget', 'timeBudgetSeconds'), 180)
    if not isinstance(budget, (int, float)) or isinstance(budget, bool) or budget <= 0:
        budget = 180

    start_s = clock()
    last_s = start_s
    calls = 0
    attempted = False
    budget_exhausted = False
    new_entries = False
    valid = 0
    for issue in ordered:
        key = goal_judge.content_key(issue)
        entry = entries.get(key)
        cached = _cached_judgement(entry, version, repo, allowed)
        backfill = False
        if cached is not None:
            result, judged_at = cached
            if judged_at is None:
                judged_at = int(clock() * 1000)
            issue['goalJudgement'] = _judgement_annotation(
                result, judged_at, version)
            summary['cached'] += 1
            valid += 1
            if _tier_recorded(entry):
                continue
            # Old-format cache entry without a recorded taskTier: one budgeted
            # judge call below fills it. The cached goal result stays
            # authoritative unless that call succeeds.
            backfill = True
        skip_reason = None
        if budget_exhausted:
            skip_reason = 'budget_exhausted'
        elif calls >= max_issues:
            skip_reason = 'max_issues'
        else:
            elapsed = max(0.0, last_s - start_s)
            if elapsed >= budget:
                budget_exhausted = True
                summary['budgetExhausted'] = True
                skip_reason = 'budget_exhausted'
        if skip_reason is not None:
            if backfill:
                summary['tierBackfill']['skipped'] += 1
                issue['goalTierBackfill'] = skip_reason
            else:
                summary['skipped'] += 1
                summary['skippedItems'].append({'issue': issue.get('number'),
                                                'reason': skip_reason})
                issue['goalJudgeSkipped'] = skip_reason
            continue
        timeout = min(float(per_issue_timeout),
                      float(budget) - max(0.0, last_s - start_s))
        payload = {'issue': _judge_issue(issue), 'goals': payload_goals,
                   'goalsVersion': version}
        attempted = True
        result = _invoke_judge(judge_config, payload, timeout, allowed)
        calls += 1
        summary['calls'] += 1
        after_s = clock()
        judged_at = int(after_s * 1000)
        last_s = after_s
        if goal_judge.is_unknown(result):
            summary['failed'] += 1
            if backfill:
                # A failed backfill keeps the cached goal judgement untouched;
                # only the tier fill failed, never the relevance answer.
                summary['tierBackfill']['failed'] += 1
                summary['errors'].append({'issue': issue.get('number'),
                                          'reason': result['reason'],
                                          'tierBackfill': True})
                issue['goalTierBackfill'] = result['reason']
            else:
                summary['errors'].append({'issue': issue.get('number'),
                                          'reason': result['reason']})
                issue['goalJudgeError'] = result['reason']
        else:
            issue['goalJudgement'] = _judgement_annotation(
                result, judged_at, version)
            if backfill:
                summary['tierBackfill']['filled'] += 1
            else:
                valid += 1
            if root is not None:
                entries[key] = {
                    'goalId': result['goalId'], 'reason': result['reason'],
                    'taskTier': result.get('taskTier'),
                    'tierReason': result.get('tierReason'),
                    'goalsVersion': version, 'repo': repo, 'judgedAt': judged_at,
                }
                new_entries = True
        if last_s - start_s >= budget:
            budget_exhausted = True
            summary['budgetExhausted'] = True
    summary['judged'] = valid

    if new_entries and root is not None and write_cache:
        try:
            goal_judge.save_cache(root, entries)
        except OSError as error:
            summary['cacheWriteError'] = type(error).__name__

    if attempted:
        _refresh_after_judge(snapshot, transport, args, clock, recommend_params)
    finish('ok')
    # The rank stage shares this round's budget, so it needs the stage start.
    return start_s


def _refresh_after_judge(snapshot, transport, args, clock, recommend_params):
    """Re-stamp ``at`` after judge calls; re-read quota when it went stale."""
    at_after = int(clock() * 1000)
    snapshot['at'] = at_after
    quota = snapshot.get('quotaDecision')
    decided_at = quota.get('decidedAt') if isinstance(quota, dict) else None
    max_age = _max_snapshot_age(snapshot.get('authorization'))
    if type(decided_at) is int and (
            decided_at > at_after or at_after - decided_at > max_age):
        try:
            fresh = _read(transport, args, 'agent.quota.recommend', recommend_params)
        except RpcError:
            fresh = None
        if isinstance(fresh, dict):
            snapshot['quotaDecision'] = fresh
            snapshot['at'] = int(clock() * 1000)


def _dependency_state(number, issues_by_number, dependency_states):
    state = dependency_states.get(number)
    if state is None:
        target = issues_by_number.get(number)
        state = target.get('state') if isinstance(target, dict) else None
    return state if isinstance(state, str) and state.strip() else 'unknown'


def _rank_feature_rows(snapshot, plan, goals, version):
    """§3.2 feature rows for the eligible items, in rule-baseline order."""
    issues_by_number = {}
    for issue in snapshot.get('issues') or []:
        number = issue.get('number')
        if number is not None and number not in issues_by_number:
            issues_by_number[number] = issue
    raw_states = snapshot.get('dependencyStates') or {}
    dependency_states = {}
    for key, state in raw_states.items():
        try:
            dependency_states[int(key)] = state
        except (TypeError, ValueError):
            continue
    goals_list = goals.get('goals') or []
    eligible = [item for item in plan.get('items') or []
                if item.get('state') == 'eligible']
    candidates = []
    baseline_order = []
    for baseline_rank, item in enumerate(eligible, start=1):
        number = item.get('issue')
        baseline_order.append(number)
        issue = issues_by_number.get(number) or {}
        dependencies = []
        for dep in item.get('dependencies') or issue.get('dependencies') or []:
            dependencies.append({'issue': dep, 'state': _dependency_state(
                dep, issues_by_number, dependency_states)})
        judgement = issue.get('goalJudgement')
        goal_judgement = None
        if isinstance(judgement, dict):
            goal_judgement = {key: judgement.get(key)
                              for key in ('goalId', 'reason')}
        label_hits = []
        for match in goals_module.match_goals(issue, goals_list, version):
            if any(str(via).startswith('label:') for via in match.get('via') or []):
                label_hits.append(match['goalId'])
        body = issue.get('body') if isinstance(issue.get('body'), str) else ''
        candidates.append({
            'issue': number,
            'title': issue.get('title') or item.get('title') or '',
            'url': issue.get('url') or item.get('url') or '',
            'labels': list(issue.get('labels') or []),
            'priority': item.get('priority'),
            'priorityRank': item.get('priorityRank'),
            'dependencies': dependencies,
            'goalJudgement': goal_judgement,
            'labelGoalIds': label_hits,
            'baselineRank': baseline_rank,
            'body': body[:goal_judge.RANK_BODY_LIMIT],
        })
    return candidates, baseline_order


def _rank_command(command):
    """The stored relevance template retargeted at the ``rank`` subcommand."""
    argv = list(command)
    adapter = next((index for index, item in enumerate(argv)
                    if Path(item).name == 'auto_evolve_goal_judge.py'), None)
    if adapter is None:
        return argv
    subcommand = next((index for index in range(adapter + 1, len(argv))
                       if argv[index] == 'relevance'), None)
    if subcommand is None:
        argv.insert(adapter + 1, 'rank')
    else:
        argv[subcommand] = 'rank'
    return argv


def _checked_rank_result(raw, allowed):
    if not isinstance(raw, dict):
        return goal_judge.rank_unknown('invalid_output')
    if goal_judge.is_unknown(raw):
        return goal_judge.rank_unknown(raw.get('reason'))
    try:
        return goal_judge.validate_rank_answer(raw, allowed)
    except ValueError as error:
        return goal_judge.rank_unknown(str(error))


def _invoke_rank(config, payload, timeout, allowed):
    if callable(config):
        try:
            raw = config(payload)
        except TimeoutError:
            return goal_judge.rank_unknown('timeout')
        except Exception as error:  # a judge crash never breaks collect
            return goal_judge.rank_unknown('judge_failed_%s' % type(error).__name__)
        return _checked_rank_result(raw, allowed)
    command = _rank_command(list(config.get('command') or []))
    if not command or any(not isinstance(item, str) or not item for item in command):
        return goal_judge.rank_unknown('judge_command_invalid')
    if (any(Path(item).name == 'auto_evolve_goal_judge.py' for item in command)
            and '--live' not in command):
        command.append('--live')
    try:
        completed = subprocess.run(
            command, input=json.dumps(payload, ensure_ascii=False),
            text=True, capture_output=True, timeout=max(0.01, float(timeout)))
    except subprocess.TimeoutExpired:
        return goal_judge.rank_unknown('timeout')
    except UnicodeError:
        return goal_judge.rank_unknown('invalid_output')
    except OSError:
        return goal_judge.rank_unknown('agent_unavailable')
    if completed.returncode != 0:
        return goal_judge.rank_unknown('exit_failed')
    try:
        raw = json.loads(completed.stdout)
    except (ValueError, TypeError, RecursionError):
        return goal_judge.rank_unknown('invalid_output')
    return _checked_rank_result(raw, allowed)


def _cached_rank_order(entry, version, repo, candidate_set):
    """A stored rank order re-checked against this round's candidates."""
    if not isinstance(entry, dict):
        return None
    if entry.get('goalsVersion') != version or entry.get('repo') != repo:
        return None
    order = entry.get('order')
    if not isinstance(order, list):
        return None
    seen = set()
    checked = []
    for item in order:
        if not isinstance(item, dict) or set(item) != {'issue', 'reason'}:
            return None
        number = item.get('issue')
        reason = item.get('reason')
        if type(number) is not int or number not in candidate_set \
                or number in seen \
                or not isinstance(reason, str) or not reason.strip():
            return None
        seen.add(number)
        checked.append({'issue': number, 'reason': reason})
    return checked


def _run_goal_rank(snapshot, *, args, transport, clock, goals, goals_error,
                   state_dir, judge_config, recommend_params, authorization=None,
                   round_start=None, write_cache=True):
    """AE-G2: one rank call over the eligible set; annotate ``goalRanking``.

    Runs in observe mode too — the annotation only feeds the read-only
    comparison; ``authoritative`` consumption lands with AE-G3. Any judge
    failure leaves no ``goalRanking`` and marks ``goalRank.source`` as
    ``baseline_fallback`` so the plan can say the ordering fell back.
    """
    if judge_config is None:
        return
    version = goals.get('version') if isinstance(goals, dict) else None
    summary = {'status': 'ok', 'source': None, 'goalsVersion': version,
               'reason': None, 'calls': 0, 'cached': 0}

    def finish(status, reason=None, source=None):
        summary.update(status=status, reason=reason, source=source)
        snapshot['goalRank'] = dict(summary)

    if goals_error is not None:
        return finish('skipped', goals_error)
    if not isinstance(goals, dict) or not goals.get('goals'):
        return finish('skipped', 'goals_unconfigured')
    if type(version) is not int or version < 0:
        return finish('skipped', 'goals_version_invalid')
    if sum(1 for goal in goals['goals'] if not goal.get('deferred')) > 10:
        return finish('skipped', 'too_many_active_goals')

    try:
        provisional = planner.build_plan(
            {**snapshot, 'authorization': authorization or snapshot['authorization']})
    except (planner.PlanError, ValueError, TypeError, KeyError):
        return finish('skipped', 'snapshot_invalid')
    candidates, baseline_order = _rank_feature_rows(snapshot, provisional,
                                                  goals, version)
    if not candidates:
        return finish('skipped', 'no_eligible')
    candidate_set = {row['issue'] for row in candidates}
    candidate_numbers = [row['issue'] for row in candidates]

    root = Path(state_dir or getattr(args, 'state_dir', '')) if (
        state_dir or getattr(args, 'state_dir', None)) else None
    if root is not None and not root.is_dir():
        root = None
    entries = (goal_judge.load_cache(root, goal_judge.RANK_CACHE_NAME)
               if root is not None else {})
    repo = snapshot.get('authorization', {}).get('repo')
    key = goal_judge.rank_key(candidates, version)
    cached = _cached_rank_order(entries.get(key), version, repo, candidate_set)
    if cached is not None:
        snapshot['goalRanking'] = goal_judge.complete_rank_order(
            cached, candidate_numbers, baseline_order)
        summary['cached'] = 1
        return finish('ok', source='agent')

    per_call = _judge_number(
        judge_config, ('timeoutSeconds', 'perIssueTimeoutSeconds'), 60)
    if not isinstance(per_call, (int, float)) or isinstance(per_call, bool) \
            or per_call <= 0:
        per_call = 60
    budget = _judge_number(
        judge_config, ('totalBudgetSeconds', 'budgetSeconds',
                       'roundBudgetSeconds', 'totalBudget',
                       'timeBudgetSeconds'), 180)
    if not isinstance(budget, (int, float)) or isinstance(budget, bool) \
            or budget <= 0:
        budget = 180
    remaining = float(budget)
    if round_start is not None:
        remaining = max(0.0, remaining - max(0.0, clock() - round_start))
        if remaining <= 0:
            return finish('skipped', 'budget_exhausted',
                          source='baseline_fallback')
    timeout = min(float(per_call), remaining)
    payload = {'candidates': candidates, 'goals': _judge_goals(goals['goals']),
               'goalsVersion': version, 'baselineOrder': baseline_order}
    summary['calls'] = 1
    result = _invoke_rank(judge_config, payload, timeout, candidate_set)
    if goal_judge.is_unknown(result):
        _refresh_after_judge(snapshot, transport, args, clock, recommend_params)
        return finish('failed', result.get('reason'), source='baseline_fallback')
    order = goal_judge.complete_rank_order(result['order'], candidate_numbers,
                                           baseline_order)
    snapshot['goalRanking'] = order
    judged_at = int(clock() * 1000)
    if root is not None and write_cache:
        entries[key] = {'order': order, 'goalsVersion': version, 'repo': repo,
                        'rankedAt': judged_at}
        try:
            goal_judge.save_cache(root, entries, goal_judge.RANK_CACHE_NAME)
        except OSError as error:
            summary['cacheWriteError'] = type(error).__name__
    _refresh_after_judge(snapshot, transport, args, clock, recommend_params)
    finish('ok', source='agent')


def collect_snapshot(args, transport=call, clock=time.time, goals=_UNSET,
                     goals_error=_UNSET, state_dir=None, judge_config=None,
                     judge=None, policy_resolver=None, write_cache=True):
    """Read the authorized issue/PR/worktree/quota facts.

    Never mutates Orca state. When a relevance judge is configured it may
    write the private ``goal-judgements.json`` cache in ``state_dir``.
    """
    # Authorization is checked against the real clock before the first RPC.
    # The plan timestamp is taken again after the quota read, because the host's
    # `decidedAt` is necessarily later than the pre-flight clock.
    checked_at = int(clock() * 1000)
    authorization = json.loads(Path(args.authorization_file).read_text())
    if not isinstance(authorization, dict):
        raise RpcError('authorization_object_required')
    # Issue #555: the judge-hint label backfill is an explicit opt-in; a
    # present-but-non-bool value fails closed before any RPC, in every mode.
    if 'autoLabelTaskTier' in authorization \
            and not isinstance(authorization['autoLabelTaskTier'], bool):
        raise RpcError('authorization_auto_label_task_tier_invalid')
    repo = authorization.get('repo')
    if not isinstance(repo, str) or not repo.startswith('id:'):
        raise RpcError('explicit_repo_id_required')
    identity = authorization.get('providerIdentity')
    if not isinstance(identity, dict) or not all(
            isinstance(identity.get(key), str) and identity[key].strip()
            for key in ('provider', 'host', 'owner', 'repo')):
        raise RpcError('authorization_provider_identity_required')
    # Issue #752: providerIdentity.provider selects the issue backend. Only
    # `github` (the Orca github.* RPCs, unchanged) and `gitea` (the Forgejo/
    # Gitea HTTP source) are supported; anything else refuses before any RPC.
    try:
        source = issue_source.GiteaSource.for_authorization(authorization)
    except issue_source.IssueSourceError as error:
        raise RpcError(str(error), code=error.code)
    except ValueError as error:
        raise RpcError(str(error), code=getattr(error, 'code', None))
    query = authorization.get('query')
    if source is None:
        if not isinstance(query, str) or not query.strip():
            raise RpcError('authorization_query_required')
    elif isinstance(query, str) and query.strip():
        # The GitHub search syntax has no gitea equivalent; labels, exclusions
        # and priority still filter at plan time. A non-empty query on a gitea
        # authorization is a config error, never silently ignored.
        raise RpcError('authorization_query_unsupported_for_provider')
    expires_at = authorization.get('expiresAt')
    if expires_at is not None:
        if type(expires_at) is not int:
            raise RpcError('authorization_expires_at_invalid')
        if checked_at >= expires_at:
            raise RpcError('authorization_expired')
    authorization = {key: value for key, value in authorization.items()
                     if key not in ('schedulerCapacity', 'parallelConstraint')}
    plan_authorization = (policy_resolver(authorization)
                          if policy_resolver is not None else authorization)

    cache_root = state_dir if state_dir is not None else getattr(args, 'state_dir', None)
    if goals is _UNSET:
        goals = None
        goals_error = None
        if cache_root is not None:
            goals, goals_error = goals_module.load_for_plan(cache_root, repo=repo)
    elif goals_error is _UNSET:
        goals_error = None

    status = _read(transport, args, 'status.get', {})
    issues_truncated = pulls_truncated = False
    if source is None:
        listing = _read(transport, args, 'github.listWorkItems',
                        {'repo': repo, 'query': query, 'limit': args.limit,
                         'page': args.page, 'noCache': True})
        if not isinstance(listing, dict) or not isinstance(listing.get('items'), list):
            raise RpcError('work_item_listing_invalid')
        errors = listing.get('errors') or {}
        if errors.get('issues'):
            raise RpcError('issue_query_failed: %s' % errors['issues'])
        listing_items = listing['items']
    else:
        try:
            gitea_issues, gitea_pulls, issues_truncated, pulls_truncated = \
                source.list_items()
        except issue_source.IssueSourceError as error:
            raise RpcError(str(error), code=error.code)
        listing_items = gitea_issues + gitea_pulls
    issues = [item for item in listing_items
              if isinstance(item, dict) and item.get('type') == 'issue']
    pull_requests = [item for item in listing_items
                     if isinstance(item, dict) and item.get('type') == 'pr']
    if source is None:
        issues_truncated = len(issues) >= args.limit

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
        if source is None:
            try:
                details = _read(transport, args, 'github.workItemDetails',
                                {'repo': repo, 'number': item.get('number'),
                                 'type': 'issue'})
            except RpcError:
                # A refused detail read is a fact about that one issue, not a gap in
                # the query: the record carries `detailUnavailable` and waits.
                details = None
        else:
            try:
                details = source.issue_details(item['number'])
            except issue_source.IssueSourceError as error:
                raise RpcError(str(error), code=error.code)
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
    pr_records = [_pr_record(pr, repo, transport, args,
                             state_reader=(source.pull_state if source else None))
                  if index < args.pr_limit else pr
                  for index, pr in enumerate(ordered_prs)]
    recommend_params = quota_params(plan_authorization, status.get('capabilities') or [])
    quota = _read(transport, args, 'agent.quota.recommend', recommend_params)
    at = int(clock() * 1000)

    # Dependencies parsed from an issue body are not an authorization to
    # query arbitrary issues: the refresh below only re-reads the state of
    # numbers already named as prerequisites, bounded per round (issue #534).
    # Explicit authorization entries take precedence over the scheduler's
    # persisted dependency-state cache; anything still absent stays
    # unverified.
    raw_auth_states = authorization.get('dependencyStates')
    cached_states = {}
    dependency_refresh = None
    if cache_root is not None:
        # write_cache=False (preview/dry-run) still sees the cold-start
        # backfill, merged in memory only — the cache file is never written.
        cached_states = scheduler.seeded_dependency_states(
            cache_root, repo, now=at, persist=write_cache)
        for number in _open_issue_numbers(issue_records):
            cached_states.pop(str(number), None)
        # Issue #534: a cached `open` is authoritative only while the issue is
        # visible in the open listing; once it leaves the snapshot the stale
        # entry must not keep reporting `dependency_open` for the rest of the
        # TTL. Resolved states keep their long TTL.
        for key, state in list(cached_states.items()):
            if state == 'open':
                cached_states.pop(key)
        dep_probe = None
        if source is not None:
            dep_probe = lambda number: {'state': source.issue_state(number)}
        cached_states, dependency_refresh = _refresh_dependency_states(
            transport, args, repo, issue_records, cached_states,
            auth_states=raw_auth_states, at=at, cache_root=cache_root,
            write_cache=write_cache, probe=dep_probe)
    dependency_states = scheduler.merge_dependency_states(
        raw_auth_states if raw_auth_states is not None else {}, cached_states)

    coverage = {
        'issues': {'truncated': issues_truncated, 'page': args.page,
                   'limit': args.limit,
                   'detailsTruncated': len(issues) > args.details_limit},
        # The listing query ran and its PR set is complete for that query; a
        # failed per-issue detail read is reported on the issue record instead
        # of blocking the whole plan for every candidate.
        'pullRequests': {'truncated': pulls_truncated, 'queried': True},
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
    if dependency_refresh is not None:
        snapshot['dependencyRefresh'] = dependency_refresh
    resolved_judge = judge if judge is not None else _resolve_judge_config(
        args, judge_config)
    if resolved_judge is not None:
        round_start = _run_goal_judge(
            snapshot, args=args, transport=transport, clock=clock, goals=goals,
            goals_error=goals_error, state_dir=cache_root,
            judge_config=resolved_judge, quota=quota,
            recommend_params=recommend_params, authorization=plan_authorization,
            write_cache=write_cache)
        _run_goal_rank(
            snapshot, args=args, transport=transport, clock=clock, goals=goals,
            goals_error=goals_error, state_dir=cache_root,
            judge_config=resolved_judge,
            recommend_params=recommend_params, authorization=plan_authorization,
            round_start=round_start, write_cache=write_cache)
    # Issue #525/#553: tier routing and per-issue overrides are resolved once
    # here — after the goal judge has written goalJudgement, so
    # task_tier.resolve_dispatch can consume the judge's taskTier hint — so
    # the frozen snapshot — and any replay of it — carries the same inputs
    # build_plan needs; nothing is re-derived from the launch file later.
    # `enabled: false` is the explicit opt-out and annotates nothing.
    mentored_config = (plan_authorization or {}).get('mentored')
    if mentored_config is not None and not (
            isinstance(mentored_config, dict)
            and mentored_config.get('enabled') is False):
        _annotate_launch_modes(issue_records, _launch_config(args))
    result = _with_dispatch_tier(args, transport, clock, snapshot,
                               authorization=plan_authorization,
                               goals=goals, goals_error=goals_error)
    if policy_resolver is not None:
        # Retain the policy used by the preview for reproducible replay.
        result['authorization'] = plan_authorization
    # AE-G3: the goals document this round actually used travels inside the
    # frozen snapshot, so the scheduler's launch plan binds the same version
    # without a second goals.json read.
    result['goalsDocument'] = goals
    result['goalsError'] = goals_error
    return result


def _annotate_launch_modes(issues, config):
    """Attach the resolved task tier and launch-mode override (issue #525).

    Runs only when the authorization opts into ``mentored``. The tier comes
    from ``task_tier.resolve_dispatch`` — label, then launch-file verdict,
    then ``standard`` — exactly as the dispatch path resolves it, so the plan
    never grows a second classifier. The per-issue override is the launch
    file's ``facts.<issue>.launchMode``: ``single``/``mentored`` are honored,
    any other present value fails closed to ``single``.
    """
    facts = config.get('facts')
    facts = facts if isinstance(facts, dict) else {}
    for record in issues:
        if not isinstance(record, dict):
            continue
        decision = task_tier.resolve_dispatch(
            record, task_tier.verdicts_entry(config, record))
        tier_info = {'tier': decision['tier'], 'source': decision['source']}
        if decision.get('reason'):
            tier_info['reason'] = decision['reason']
        record['taskTier'] = tier_info
        fact = facts.get(str(record.get('number')))
        override = fact.get('launchMode') if isinstance(fact, dict) else None
        if override in planner.LAUNCH_MODES:
            record['launchModeOverride'] = override
        elif override is not None:
            record['launchModeOverride'] = 'single'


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


def _with_dispatch_tier(args, transport, clock, snapshot, authorization=None,
                        goals=None, goals_error=None):
    """Re-rank quota under the dispatch tier of the plan's target issue (#260).

    ``prepare`` re-asks ``agent.quota.recommend`` with the resolved
    ``taskTier`` and refuses ``recommendation_changed`` when the candidate
    differs from the plan's. Ranking the snapshot's quota decision under the
    same tier up front keeps both reads identical; ``standard`` is the host
    default, so only a non-default tier costs a second read. The snapshot's
    ``at`` is refreshed after that read so a later ``decidedAt`` cannot look
    like a future snapshot. ``goals``/``goals_error`` are the same document
    collect used, so an authoritative agent ranking picks the same target
    issue here as in the launch plan (AE-G3).
    """
    plan = planner.build_plan({**snapshot,
                               'authorization': authorization or snapshot['authorization']},
                              goals=goals, goals_error=goals_error)
    target = _dispatch_target_issue(snapshot, plan)
    if target is None:
        return snapshot
    decision = task_tier.resolve_dispatch(target, task_tier.verdicts_entry(
        _launch_config(args), target))
    # Issue #528: the resolved tier and its source travel inside the frozen
    # snapshot so the plan output, replay and ledger all show the same answer.
    annotated = {**snapshot, 'dispatchTier': decision}
    policy = authorization or snapshot['authorization']
    params = quota_params(policy, snapshot['capabilities'])
    tier = decision['tier']
    if tier != task_tier.DEFAULT_TIER:
        quota = _read(transport, args, 'agent.quota.recommend', dict(params, taskTier=tier))
        annotated.update(quotaDecision=quota, at=int(clock() * 1000))
    parallel = 'autoEvolvePoolConstraint' in params
    if tier != 'heavy' and not parallel:
        return annotated
    target_mentored = _dispatch_mentored(policy, target)
    if tier == 'heavy' and target_mentored:
        worker_params = dict(params, taskTier=planner.mentored_worker_tier(tier))
        annotated['workerQuotaDecision'] = _read(
            transport, args, 'agent.quota.recommend', worker_params)
    if parallel:
        # A local refusal can advance the scheduler to another eligible issue
        # without collecting a second snapshot.
        eligible = {item['issue'] for item in plan['items'] if item['state'] == 'eligible'}
        if not target_mentored and not any(
                issue['number'] in eligible and _dispatch_mentored(policy, issue)
                for issue in snapshot['issues']):
            return annotated
        mentor_tier = tier if target_mentored else task_tier.DEFAULT_TIER
        # Only the Mentor can leave the occupied pool. Keep the issue-tier
        # decision constrained too, since it also supplies a single fallback.
        annotated['mentorQuotaDecision'] = _read(
            transport, args, 'agent.quota.recommend', {'mode': 'auto', 'taskTier': mentor_tier})
        annotated['at'] = int(clock() * 1000)
    return annotated


def _dispatch_mentored(authorization, target):
    mentored = authorization.get('mentored')
    if not isinstance(mentored, dict) or mentored.get('enabled') is False:
        return False
    if isinstance(authorization.get('mentoredFallback'), dict) \
            and authorization['mentoredFallback'].get('active') is True:
        return False
    if planner.explicit_candidate(authorization.get('explicitCandidate')) is not None:
        return False
    policy = planner._normalize_mentored(mentored)
    if policy is None:
        return False
    mode, _basis = planner._mentored_intent(target, policy)
    return mode == 'mentored'


def _goals_document(path):
    """An explicit --goals-file is operator input: a bad file refuses, unlike
    a corrupt stored config which falls back to the rule baseline."""
    try:
        return goals_module.normalize_document(json.loads(Path(path).read_text()))
    except (OSError, ValueError, TypeError, KeyError) as error:
        raise RpcError('goals_file_invalid: %s' % (
            getattr(error, 'code', None) or type(error).__name__)) from error


def _preview_snapshot(args, transport=call, clock=time.time):
    goals_file = getattr(args, 'goals_file', None)
    goals = _goals_document(goals_file) if goals_file else None
    root = getattr(args, 'state_dir', None)
    resolver = None
    if root is not None:
        import auto_evolve_ops as ops

        root = Path(root).resolve()
        state = ops.collect_status(root)
        blocked = ops.unattributed_occupancy(state)
        if state['scheduler']['present']:
            store = scheduler.SchedulerStore(root, clock=lambda: int(clock() * 1000),
                                             read_only=True)
            def resolver(authorization):
                return store.planning_policy(authorization, blocked=blocked, runtime_id=args.runtime_id)
        elif blocked:
            def resolver(authorization):
                return {**authorization, 'schedulerCapacity':
                        scheduler.occupancy.capacity({}, [], blocked=True)}
    return collect_snapshot(args, transport, clock, goals=goals, state_dir=root,
                            policy_resolver=resolver, write_cache=False)


def preview(args, transport=call, clock=time.time):
    snapshot = _preview_snapshot(args, transport, clock)
    return planner.build_plan(snapshot, goals=snapshot['goalsDocument'],
                              goals_error=snapshot['goalsError'])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--snapshot', help='Replay this frozen snapshot; no network')
    parser.add_argument('--emit-snapshot', action='store_true',
                        help='Print {snapshot, plan} so the caller can save the snapshot')
    parser.add_argument('--metadata', help='Explicit owner profile orca-runtime.json')
    parser.add_argument('--runtime-id', help='Runtime identity verified for this invocation')
    parser.add_argument('--authorization-file', help='Private JSON with repo/query and limits')
    parser.add_argument('--launch-file', help='Private launch JSON; its facts/taskTierVerdicts '
                        'feed mentored planning when the authorization opts in')
    parser.add_argument('--goals-file', help='AE-14 goals document JSON for the read-only comparison')
    parser.add_argument('--state-dir', help='Private state dir for the goal-judgement cache')
    parser.add_argument('--host-config', help='Host auto-evolve-host.json carrying live.goals.judge')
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
            if goals_file:
                goals = _goals_document(goals_file)
                goals_error = None
            else:
                # AE-G3: a frozen collect snapshot carries the goals document
                # it used; replay binds the same version unless --goals-file
                # overrides it.
                goals = snapshot.get('goalsDocument')
                goals_error = snapshot.get('goalsError')
            result = planner.build_plan(snapshot, goals=goals,
                                        goals_error=goals_error)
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
            snapshot = _preview_snapshot(args)
            result = planner.build_plan(snapshot, goals=snapshot['goalsDocument'],
                                        goals_error=snapshot['goalsError'])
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
