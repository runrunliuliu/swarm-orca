"""Read-only candidate queue and launch plan for auto-evolve (AE-04, AE-06).

The planner is pure: it consumes one frozen snapshot and a fixed `at`, and never
reads the network or writes a file. The live entry (`skills/auto-evolve/scripts/
plan.py`) performs the read RPCs that fill the snapshot; replay feeds the same
document back to `build_plan`.

Filtering is fail-closed. An issue is excluded only for a fact the snapshot
proves (closed, excluded label, bound worktree, open PR, duplicate); a fact the
snapshot cannot prove (dependency state, missing detail) keeps it waiting.
Quota admission is the host's `agent.quota.recommend` decision, not a second
window algorithm: this module checks the frozen decision is recent and reads
the admission verdicts it already carries. A plan may contain zero launchable
items.
"""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

import auto_evolve_capacity as occupancy
import auto_evolve_issue_publish as publish
import auto_evolve_lifecycle as lifecycle

SCHEMA_VERSION = 1
PRIORITY_ORDER = ('P0', 'P1', 'P2', 'P3')
RESOLVED_DEPENDENCY_STATES = frozenset({'closed', 'merged'})

# AE-15: an explicit launch candidate is exactly these five fields, all
# non-empty strings. The host ranks the requested path itself; this module
# only checks the host's selection against the operator's named candidate.
CANDIDATE_FIELDS = lifecycle.LAUNCH_IDENTITY_FIELDS
CANDIDATE_KEYS = frozenset(CANDIDATE_FIELDS)

DEPENDENCY = re.compile(
    r'(?:depends\s+on|blocked\s+by|requires|after|依赖(?:于)?)\s*:?\s*'
    r'(?:(?:[A-Za-z0-9_.-]+)/(?:[A-Za-z0-9_.-]+))?#(\d+)', re.IGNORECASE)
PR_REFERENCE = re.compile(
    r'(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|ref(?:erence)?s?|part\s+of)'
    r'\s*:?\s*#(\d+)', re.IGNORECASE)
ACCEPTANCE_HEADING = re.compile(
    r'(?im)^\s{0,3}#{1,6}\s+[^\n]*'
    r'(?:\bacceptance\b|\bdone\s+when\b|\bverification\b|验收|'
    r'验证(?=\s|命令|标准|方式|步骤|要求|[：:]|$))[^\n]*$')
ACCEPTANCE_LINE = re.compile(
    r'(?im)^\s*(?:acceptance(?:\s+criteria)?|done\s+when|verification)\s*'
    r'(?::[^\n]*)?$|'
    r'^\s*(?:实施范围与验收标准|验收标准|验收条件|验收要求|'
    r'建议的验收|共用验收要求|验收)\s*(?::[^\n]*)?$')


class PlanError(ValueError):
    """A refused plan input; `code` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise PlanError(code, detail)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'),
                      ensure_ascii=False, allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(value).hexdigest()


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _integer(value, code, *, minimum=None, maximum=None):
    require(type(value) is int, code, value)
    if minimum is not None:
        require(value >= minimum, code, value)
    if maximum is not None:
        require(value <= maximum, code, value)
    return value


def _optional_integer(value, code, *, minimum=None):
    return None if value is None else _integer(value, code, minimum=minimum)


def _text(value, code, *, default=None):
    if value is None and default is not None:
        return default
    require(isinstance(value, str) and bool(value.strip()), code, value)
    return value


def _optional_text(value, code):
    return None if value is None else _text(value, code)


def _string_list(value, code):
    require(isinstance(value, list), code, value)
    result = []
    for item in value:
        require(isinstance(item, str) and bool(item.strip()), code, item)
        result.append(item)
    return result


def _integer_list(value, code):
    require(isinstance(value, list), code, value)
    return [_integer(item, code, minimum=1) for item in value]


def _assignee_names(value):
    if value is None:
        return []
    require(isinstance(value, list), 'issue_assignees_invalid')
    names = []
    for item in value:
        if isinstance(item, str) and item.strip():
            names.append(item)
        elif isinstance(item, dict) and isinstance(item.get('login'), str) \
                and item['login'].strip():
            names.append(item['login'])
        else:
            require(False, 'issue_assignees_invalid', item)
    return names


def _provider_identity(value):
    if value is None:
        return None
    require(isinstance(value, dict), 'authorization_provider_identity_invalid')
    result = {}
    for key in ('provider', 'host', 'owner', 'repo'):
        result[key] = _text(value.get(key), 'authorization_provider_identity_invalid')
    return result


def parse_dependencies(body):
    """Issue numbers named as prerequisites; `Fixes #N` is not a dependency."""
    if not isinstance(body, str):
        return []
    return sorted({int(match.group(1)) for match in DEPENDENCY.finditer(body)})


def has_acceptance(value):
    explicit = value.get('acceptance')
    if explicit is True or (isinstance(explicit, (list, str)) and explicit):
        return True
    title = value.get('title')
    if isinstance(title, str) and title.lstrip().casefold().startswith('[epic]'):
        return False
    body = value.get('body')
    return isinstance(body, str) and bool(
        ACCEPTANCE_HEADING.search(body) or ACCEPTANCE_LINE.search(body))


def explicit_candidate(value):
    """The operator's explicit Profile/Model choice, or None for the default path."""
    if value is None:
        return None
    require(isinstance(value, dict), 'explicit_candidate_invalid')
    require(set(value) == CANDIDATE_KEYS, 'explicit_candidate_fields', sorted(value))
    return {key: _text(value.get(key), 'explicit_candidate_invalid')
            for key in CANDIDATE_FIELDS}


def concurrency_limits(value):
    concurrency = value.get('concurrency', {})
    require(isinstance(concurrency, dict), 'authorization_concurrency_invalid')
    return {key: _integer(concurrency[key], 'authorization_concurrency_invalid', minimum=0)
            for key in ('maxActive', 'currentActive') if key in concurrency}


def _normalize_authorization(value):
    require(isinstance(value, dict), 'authorization_object_required')
    concurrency = concurrency_limits(value)
    priority_labels = value.get('priorityLabels') or {}
    require(isinstance(priority_labels, dict), 'authorization_priority_labels_invalid')
    normalized_priority = {}
    for priority, labels in priority_labels.items():
        normalized_priority[_text(priority, 'authorization_priority_label_invalid')] = \
            _string_list(labels, 'authorization_priority_label_invalid')
    order = _string_list(value.get('priorityOrder', list(PRIORITY_ORDER)),
                         'authorization_priority_order_invalid')
    require(order, 'authorization_priority_order_invalid')
    normalized = {
        'repo': _optional_text(value.get('repo'), 'authorization_repo_invalid'),
        'providerIdentity': _provider_identity(value.get('providerIdentity')),
        'query': _optional_text(value.get('query'), 'authorization_query_invalid'),
        'labels': _string_list(value.get('labels', []), 'authorization_labels_invalid'),
        'excludeLabels': _string_list(value.get('excludeLabels', []),
                                      'authorization_exclude_labels_invalid'),
        'excludeIssues': _integer_list(value.get('excludeIssues', []),
                                       'authorization_exclude_issues_invalid'),
        'priorityLabels': normalized_priority,
        'priorityOrder': order,
        'defaultPriority': _text(value.get('defaultPriority', order[-1]),
                                 'authorization_default_priority_invalid'),
        'requireAcceptance': bool(value.get('requireAcceptance', True)),
        'excludeAssigned': bool(value.get('excludeAssigned', False)),
        'maxSnapshotAgeMs': _integer(value.get('maxSnapshotAgeMs', 5 * 60_000),
                                     'authorization_max_snapshot_age_invalid', minimum=1),
        'expiresAt': _optional_integer(value.get('expiresAt'),
                                       'authorization_expires_at_invalid', minimum=0),
        'maxLaunchable': _integer(value.get('maxLaunchable', 1),
                                  'authorization_max_launchable_invalid', minimum=0),
        'concurrency': {
            'maxActive': concurrency.get('maxActive', 1),
            'currentActive': concurrency.get('currentActive', 0),
        },
        'writeScope': _text(value.get('writeScope', 'worktree'),
                            'authorization_write_scope_invalid'),
    }
    if 'schedulerCapacity' in value:
        normalized['schedulerCapacity'] = value['schedulerCapacity']
        normalized['parallelConstraint'] = value.get('parallelConstraint')
    # AE-15: the key exists only on the explicit path so the default path keeps
    # the pre-AE-15 normalized shape (and its inputDigest) unchanged.
    explicit = explicit_candidate(value.get('explicitCandidate'))
    if explicit is not None:
        normalized['explicitCandidate'] = explicit
    return normalized


def _normalize_goal_judgement(value):
    require(isinstance(value, dict), 'issue_goal_judgement_invalid')
    goal_id = value.get('goalId')
    require(goal_id is None or (isinstance(goal_id, str) and bool(goal_id.strip())),
            'issue_goal_judgement_invalid', goal_id)
    reason = _text(value.get('reason'), 'issue_goal_judgement_invalid')
    result = {'goalId': goal_id, 'reason': reason}
    if value.get('judgedAt') is not None:
        result['judgedAt'] = _integer(value.get('judgedAt'),
                                      'issue_goal_judgement_invalid', minimum=0)
    if value.get('goalsVersion') is not None:
        result['goalsVersion'] = _integer(value.get('goalsVersion'),
                                          'issue_goal_judgement_invalid', minimum=0)
    # Issue #528: the relevance judge's optional tier side output. Kept raw;
    # task_tier.resolve_dispatch whitelists the value at consumption time.
    if 'taskTier' in value:
        result['taskTier'] = _optional_text(value.get('taskTier'),
                                            'issue_goal_judgement_invalid')
    if 'tierReason' in value:
        result['tierReason'] = _optional_text(value.get('tierReason'),
                                              'issue_goal_judgement_invalid')
    return result


def _normalize_dispatch_tier(value):
    """The collect-time dispatch-tier decision echoed into plan output (#528)."""
    require(isinstance(value, dict), 'dispatch_tier_invalid')
    result = {'tier': _text(value.get('tier'), 'dispatch_tier_invalid'),
              'source': _text(value.get('source'), 'dispatch_tier_invalid')}
    if value.get('reason') is not None:
        result['reason'] = _text(value.get('reason'), 'dispatch_tier_invalid')
    return result


def _normalize_goal_ranking(value):
    """The AE-G2 agent ordering annotation: ``[{issue, reason}, ...]``.

    Entries must be unique positive issue numbers; collect writes the list
    only after the eligible-set permutation check, so a duplicate here is a
    corrupt snapshot, not a recoverable input.
    """
    require(isinstance(value, list), 'snapshot_goal_ranking_invalid')
    result = []
    seen = set()
    for item in value:
        require(isinstance(item, dict), 'snapshot_goal_ranking_invalid')
        require(set(item) <= {'issue', 'reason'}, 'snapshot_goal_ranking_invalid')
        number = _integer(item.get('issue'), 'snapshot_goal_ranking_invalid',
                          minimum=1)
        require(number not in seen, 'snapshot_goal_ranking_invalid', number)
        seen.add(number)
        result.append({'issue': number,
                       'reason': _text(item.get('reason'),
                                       'snapshot_goal_ranking_invalid')})
    return result


def _normalize_goal_rank(value):
    """The rank-stage summary marker; ``source`` is agent or baseline_fallback."""
    require(isinstance(value, dict), 'snapshot_goal_rank_invalid')
    require(set(value) <= {'status', 'source', 'goalsVersion', 'reason',
                           'calls', 'cached', 'cacheWriteError'},
            'snapshot_goal_rank_invalid')
    status = _text(value.get('status'), 'snapshot_goal_rank_invalid')
    source = value.get('source')
    require(source is None or source in ('agent', 'baseline_fallback'),
            'snapshot_goal_rank_invalid', source)
    result = {'status': status, 'source': source}
    if value.get('cacheWriteError') is not None:
        result['cacheWriteError'] = _text(value.get('cacheWriteError'),
                                          'snapshot_goal_rank_invalid')
    if value.get('goalsVersion') is not None:
        result['goalsVersion'] = _integer(value.get('goalsVersion'),
                                          'snapshot_goal_rank_invalid',
                                          minimum=0)
    if value.get('reason') is not None:
        result['reason'] = _text(value.get('reason'), 'snapshot_goal_rank_invalid')
    for key in ('calls', 'cached'):
        if value.get(key) is not None:
            result[key] = _integer(value.get(key), 'snapshot_goal_rank_invalid',
                                   minimum=0)
    return result


def _normalize_issue(value, index):
    require(isinstance(value, dict), 'issue_object_required')
    number = _integer(value.get('number'), 'issue_number_required', minimum=1)
    title = _text(value.get('title'), 'issue_title_required')
    url = _text(value.get('url'), 'issue_url_required')
    state = _text(value.get('state', 'open'), 'issue_state_invalid')
    body = value.get('body')
    require(body is None or isinstance(body, str), 'issue_body_invalid')
    explicit = value.get('dependencies')
    dependencies = (_integer_list(explicit, 'issue_dependencies_invalid')
                    if explicit is not None else parse_dependencies(body))
    issue = {
        'index': index,
        'number': number,
        'title': title,
        'url': url,
        'state': state,
        'labels': _string_list(value.get('labels', []), 'issue_labels_invalid'),
        'body': body,
        'assignees': _assignee_names(value.get('assignees')),
        'dependencies': sorted(set(dependencies)),
        'createdAt': value.get('createdAt'),
        'detailUnavailable': bool(value.get('detailUnavailable', False)),
        'acceptance': has_acceptance(value),
    }
    # AE-G1: the snapshot annotation is optional so pre-judge snapshots keep
    # their previous normalized shape and inputDigest.
    if value.get('goalJudgement') is not None:
        issue['goalJudgement'] = _normalize_goal_judgement(value['goalJudgement'])
    return issue


def _normalize_pull_request(value):
    require(isinstance(value, dict), 'pull_request_object_required')
    number = _integer(value.get('number'), 'pull_request_number_required', minimum=1)
    body = value.get('body')
    require(body is None or isinstance(body, str), 'pull_request_body_invalid')
    explicit = value.get('linkedIssues')
    linked = (_integer_list(explicit, 'pull_request_linked_issues_invalid')
              if explicit is not None
              else sorted({int(match.group(1)) for match in PR_REFERENCE.finditer(body or '')}))
    return {
        'number': number,
        'title': _text(value.get('title', 'PR #%d' % number), 'pull_request_title_invalid'),
        'url': _text(value.get('url', 'https://example.invalid/pr/%d' % number),
                     'pull_request_url_invalid'),
        'state': _text(value.get('state', 'open'), 'pull_request_state_invalid'),
        'body': body,
        'headRefName': _optional_text(value.get('headRefName'),
                                      'pull_request_head_ref_invalid'),
        'linkedIssues': sorted(set(linked)),
    }


def _worktree_issue_number(worktree):
    item = worktree.get('linkedWorkItem')
    if isinstance(item, dict) and item.get('provider') == 'github' \
            and item.get('type') == 'issue' and type(item.get('number')) is int:
        return item['number']
    return worktree.get('linkedIssue')


def _worktree_pr_number(worktree):
    item = worktree.get('linkedWorkItem')
    if isinstance(item, dict) and item.get('provider') == 'github' \
            and item.get('type') == 'pr' and type(item.get('number')) is int:
        return item['number']
    return worktree.get('linkedPR')


def _normalize_worktree(value):
    require(isinstance(value, dict), 'worktree_object_required')
    return {
        'id': _text(value.get('id'), 'worktree_id_required'),
        'repoId': _optional_text(value.get('repoId'), 'worktree_repo_id_invalid'),
        'path': _optional_text(value.get('path'), 'worktree_path_invalid'),
        'hostId': _optional_text(value.get('hostId'), 'worktree_host_id_invalid'),
        'linkedIssue': _optional_integer(value.get('linkedIssue'),
                                         'worktree_linked_issue_invalid', minimum=1),
        'linkedPR': _optional_integer(value.get('linkedPR'),
                                      'worktree_linked_pr_invalid', minimum=1),
        'linkedWorkItem': value.get('linkedWorkItem'),
        'isArchived': bool(value.get('isArchived', False)),
    }


def _normalize_dependency_states(value):
    if value is None:
        return {}
    require(isinstance(value, dict), 'dependency_states_invalid')
    result = {}
    for key, state in value.items():
        try:
            number = int(key)
        except (TypeError, ValueError):
            require(False, 'dependency_states_invalid', key)
        require(number > 0, 'dependency_states_invalid', key)
        result[number] = _text(state, 'dependency_states_invalid').casefold()
    return result


def _normalize_coverage(value):
    value = value or {}
    require(isinstance(value, dict), 'coverage_invalid')
    issues = value.get('issues') or {}
    pull_requests = value.get('pullRequests') or {}
    worktrees = value.get('worktrees') or {}
    for item, code in ((issues, 'coverage_issues_invalid'),
                       (pull_requests, 'coverage_pull_requests_invalid'),
                       (worktrees, 'coverage_worktrees_invalid')):
        require(isinstance(item, dict), code)
    host_scope = worktrees.get('hostScope') or {}
    require(isinstance(host_scope, dict), 'coverage_worktrees_invalid')
    return {
        'issues': {'truncated': bool(issues.get('truncated', False)),
                   'detailsTruncated': bool(issues.get('detailsTruncated', False)),
                   'page': issues.get('page'), 'limit': issues.get('limit')},
        'pullRequests': {'truncated': bool(pull_requests.get('truncated', False)),
                         'queried': bool(pull_requests.get('queried', True))},
        'worktrees': {
            'truncated': bool(worktrees.get('truncated', False)),
            'totalCount': worktrees.get('totalCount'),
            'hostScope': {
                'hostIds': _string_list(host_scope.get('hostIds', []),
                                        'coverage_worktrees_invalid'),
                'omittedHostIds': _string_list(host_scope.get('omittedHostIds', []),
                                               'coverage_worktrees_invalid'),
            },
        },
    }


def _normalize_quota(value):
    require(isinstance(value, dict), 'quota_decision_object_required')
    require(value.get('mode') == 'auto', 'quota_decision_not_auto', value.get('mode'))
    decided_at = _integer(value.get('decidedAt'), 'quota_decision_time_required', minimum=0)
    rows = value.get('rankedCandidates')
    require(isinstance(rows, list), 'quota_ranked_candidates_required')
    candidates = []
    for row in rows:
        require(isinstance(row, dict), 'quota_candidate_invalid')
        candidates.append({
            'candidateId': _text(row.get('candidateId'), 'quota_candidate_invalid'),
            'agent': _text(row.get('agent'), 'quota_candidate_invalid'),
            'profile': _text(row.get('profile'), 'quota_candidate_invalid'),
            'modelId': _optional_text(row.get('modelId'), 'quota_candidate_invalid'),
            'poolId': _text(row.get('poolId'), 'quota_candidate_invalid'),
            'eligible': row.get('eligible') is True,
            'skipReasons': _string_list(row.get('skipReasons', []),
                                        'quota_candidate_skip_reasons_invalid'),
            'summary': _optional_text(row.get('summary'), 'quota_candidate_summary_invalid'),
        })
    snapshots = value.get('poolSnapshots') or {}
    require(isinstance(snapshots, dict), 'quota_pool_snapshots_required')
    pools = {}
    for pool_id, snapshot in snapshots.items():
        require(isinstance(snapshot, dict), 'quota_pool_snapshot_invalid', pool_id)
        normalized = lifecycle.normalize_snapshot(snapshot)
        require(isinstance(normalized, dict), 'quota_pool_snapshot_invalid', pool_id)
        normalized['poolId'] = normalized.get('poolId') or pool_id
        for key in ('autoEvolveInFlight', 'maxConcurrency'):
            if key in snapshot:
                normalized[key] = snapshot[key]
        # The original snapshot distinguishes an omitted attribution flag from null.
        if 'autoEvolveInFlight' in snapshot and 'observationIsAttributed' not in snapshot:
            normalized.pop('observationIsAttributed', None)
        pools[pool_id] = normalized
    normalized = {
        'decisionId': _optional_text(value.get('decisionId'), 'quota_decision_id_invalid'),
        'decidedAt': decided_at,
        'selectedCandidateId': _optional_text(value.get('selectedCandidateId'),
                                              'quota_selected_candidate_invalid'),
        'rankedCandidates': candidates,
        'poolSnapshots': pools,
    }
    # AE-15: the host's echo of a requested autoEvolveCandidate, kept raw;
    # build_plan compares it field-by-field with the authorized choice. Like
    # authorization.explicitCandidate, the key is omitted on the default path
    # so its digest stays identical to the pre-AE-15 baseline.
    if value.get('autoEvolveCandidate') is not None:
        normalized['autoEvolveCandidate'] = value.get('autoEvolveCandidate')
    # Issue #260: the tier the host ranked under. Kept raw like the explicit
    # candidate echo so a replayed or tiered decision stays inspectable; the
    # key is omitted when the host did not report one.
    if value.get('taskTier') is not None:
        normalized['taskTier'] = _optional_text(value.get('taskTier'),
                                              'quota_task_tier_invalid')
    return normalized


def normalize_snapshot(value):
    require(isinstance(value, dict), 'snapshot_object_required')
    require(value.get('schemaVersion') == SCHEMA_VERSION, 'snapshot_schema_unsupported',
            value.get('schemaVersion'))
    at = _integer(value.get('at'), 'snapshot_time_required', minimum=0)
    issues = value.get('issues')
    require(isinstance(issues, list), 'snapshot_issues_required')
    pull_requests = value.get('pullRequests', [])
    require(isinstance(pull_requests, list), 'snapshot_pull_requests_invalid')
    worktrees = value.get('worktrees', [])
    require(isinstance(worktrees, list), 'snapshot_worktrees_invalid')
    snapshot = {
        'schemaVersion': SCHEMA_VERSION,
        'at': at,
        'authorization': _normalize_authorization(value.get('authorization')),
        'issues': [_normalize_issue(item, index) for index, item in enumerate(issues)],
        'pullRequests': [_normalize_pull_request(item) for item in pull_requests],
        'worktrees': [_normalize_worktree(item) for item in worktrees],
        'dependencyStates': _normalize_dependency_states(value.get('dependencyStates')),
        'quotaDecision': _normalize_quota(value.get('quotaDecision')),
        'coverage': _normalize_coverage(value.get('coverage')),
    }
    # AE-G2: optional rank annotations; absent on pre-judge snapshots, which
    # keep their previous normalized shape and inputDigest.
    if value.get('goalRanking') is not None:
        snapshot['goalRanking'] = _normalize_goal_ranking(value['goalRanking'])
    if value.get('goalRank') is not None:
        snapshot['goalRank'] = _normalize_goal_rank(value['goalRank'])
    # Issue #528: the dispatch-tier decision collect resolved for the target
    # issue; absent on pre-#528 snapshots, which keep their old digest.
    if value.get('dispatchTier') is not None:
        snapshot['dispatchTier'] = _normalize_dispatch_tier(value['dispatchTier'])
    return snapshot


def _reason(code, detail=None):
    return {'code': code, **({'detail': detail} if detail is not None else {})}


def _priority(issue, authorization):
    labels = {label.casefold() for label in issue['labels']}
    for priority in authorization['priorityOrder']:
        names = authorization['priorityLabels'].get(priority, [])
        if any(name.casefold() in labels for name in names):
            return priority
    return authorization['defaultPriority']


def _priority_rank(priority, authorization):
    order = authorization['priorityOrder']
    return order.index(priority) if priority in order else len(order)


def _fifo_key(issue):
    """FIFO among equal priorities: creation time when the snapshot has one,
    otherwise the issue number.

    The live entry does not capture `createdAt` (the GitHub work item exposes
    `updatedAt`, which moves on every comment), so live FIFO is issue-number
    order; numbers are allocated in creation order, which is the same queue.
    """
    created = issue.get('createdAt')
    if _number(created):
        return (created, issue['number'])
    return (issue['number'], issue['number'])


def _candidate_reasons(row, pools, now, max_age):
    reasons = []
    if row['skipReasons']:
        reasons.extend(_reason('quota_skip', code) for code in row['skipReasons'])
    if not row['eligible']:
        reasons.append(_reason('quota_candidate_ineligible'))
    snapshot = pools.get(row['poolId'])
    if snapshot is None:
        reasons.append(_reason('pool_snapshot_missing', row['poolId']))
        return reasons
    if snapshot.get('isStale'):
        reasons.append(_reason('pool_snapshot_stale', row['poolId']))
    observed = snapshot.get('observedAt')
    if _number(observed):
        if observed > now:
            reasons.append(_reason('pool_snapshot_from_future', row['poolId']))
        elif now - observed > max_age:
            reasons.append(_reason('pool_snapshot_expired', row['poolId']))
    admission = snapshot.get('admission')
    if not isinstance(admission, dict):
        reasons.append(_reason('admission_unverified', row['poolId']))
    elif admission.get('status') == 'held':
        reasons.append(_reason('pool_held', admission.get('reason') or 'unknown'))
    elif admission.get('status') != 'admitted':
        reasons.append(_reason('admission_unverified', row['poolId']))
    return reasons


def _select_agent(quota, now, max_age):
    evaluated = []
    for row in quota['rankedCandidates']:
        reasons = _candidate_reasons(row, quota['poolSnapshots'], now, max_age)
        evaluated.append({**row, 'admitted': not reasons, 'reasons': reasons})
    selected_id = quota['selectedCandidateId']
    # A null selection means the host admitted no candidate. Picking the first
    # admitted row here would invent a recommendation the host did not make.
    selected = None
    if selected_id is not None:
        matches = [row for row in evaluated if row['candidateId'] == selected_id]
        if len(matches) == 1 and matches[0]['admitted']:
            selected = matches[0]
    return evaluated, selected


def _worktree_index(worktrees):
    by_issue = {}
    by_pr = {}
    for worktree in worktrees:
        if worktree['isArchived']:
            continue
        issue = _worktree_issue_number(worktree)
        if type(issue) is int and issue > 0:
            by_issue.setdefault(issue, []).append(worktree)
        pr = _worktree_pr_number(worktree)
        if type(pr) is int and pr > 0:
            by_pr.setdefault(pr, []).append(worktree)
    return by_issue, by_pr


def _pull_request_index(pull_requests):
    by_issue = {}
    for pull_request in pull_requests:
        for issue in pull_request['linkedIssues']:
            by_issue.setdefault(issue, []).append(pull_request)
    return by_issue


def _dependency_reasons(issue, issues_by_number, dependency_states):
    open_dependencies = []
    unverified = []
    for number in issue['dependencies']:
        if number == issue['number']:
            continue
        state = dependency_states.get(number)
        if state is None:
            target = issues_by_number.get(number)
            state = target['state'] if target is not None else None
        if state is None or state.casefold() == 'unknown':
            unverified.append(number)
        elif state.casefold() not in RESOLVED_DEPENDENCY_STATES:
            open_dependencies.append(number)
    reasons = []
    if open_dependencies:
        reasons.append(_reason('dependency_open', open_dependencies))
    if unverified:
        reasons.append(_reason('dependency_unverified', unverified))
    return reasons


def _evaluate_issue(issue, authorization, indexes):
    by_issue_worktree, by_pr_worktree = indexes['worktrees']
    prs_by_issue = indexes['pull_requests']
    issues_by_number = indexes['issues']
    dependency_states = indexes['dependency_states']
    excluded = []
    waiting = []
    labels = {label.casefold() for label in issue['labels']}
    for label in authorization['excludeLabels']:
        if label.casefold() in labels:
            excluded.append(_reason('excluded_label', label))
    for label in authorization['labels']:
        if label.casefold() not in labels:
            excluded.append(_reason('missing_label', label))
    if issue['number'] in authorization['excludeIssues']:
        excluded.append(_reason('excluded_issue', issue['number']))
    # Auto-discovered issues (AE-13/AE-16) stay out of the launch queue until
    # a human applies the explicit `triaged` label. Detection uses the ae-fp
    # body marker as well as the label, so a failed label write cannot admit
    # an untriaged issue.
    if publish.issue_is_auto_discovered(issue) \
            and publish.triage_state_for_issue(issue) != 'triaged':
        excluded.append(_reason('auto_discovered_untriaged', issue['number']))
    if issue['state'].casefold() != 'open':
        excluded.append(_reason('issue_not_open', issue['state']))
    # An unreadable detail is not a missing criterion: it keeps the candidate
    # waiting below, because excluding it would turn "unknown" into "ineligible".
    if authorization['requireAcceptance'] and not issue['acceptance'] \
            and not issue['detailUnavailable']:
        excluded.append(_reason('acceptance_missing'))
    worktrees = by_issue_worktree.get(issue['number'], [])
    if worktrees:
        excluded.append(_reason('already_bound', sorted(item['id'] for item in worktrees)))
    pull_requests = prs_by_issue.get(issue['number'], [])
    open_pull_requests = [item for item in pull_requests
                          if item['state'].casefold() in ('open', 'draft', 'unknown')]
    if open_pull_requests:
        excluded.append(_reason('existing_pull_request',
                                sorted(item['number'] for item in open_pull_requests)))
    linked_pull_requests = set(worktree['linkedPR'] for worktree in worktrees
                               if type(worktree['linkedPR']) is int)
    if linked_pull_requests & {item['number'] for item in open_pull_requests}:
        excluded.append(_reason('existing_pull_request_linked_worktree',
                                sorted(linked_pull_requests)))
    if issue['assignees']:
        if authorization['excludeAssigned']:
            excluded.append(_reason('assigned_to_human', issue['assignees']))
        else:
            waiting.append(_reason('assigned_to_human', issue['assignees']))
    if issue['detailUnavailable']:
        waiting.append(_reason('detail_unavailable'))
    waiting.extend(_dependency_reasons(issue, issues_by_number, dependency_states))
    return excluded, waiting


def candidate_supply(plan):
    """Summarize issue-level admission reasons from a built or stored plan."""
    if not isinstance(plan, dict):
        return None
    counts, items, at = plan.get('counts'), plan.get('items'), plan.get('at')
    keys = ('authorized', 'launchable', 'waiting', 'excluded')
    if (type(at) is not int or at < 0 or not isinstance(counts, dict)
            or not isinstance(items, list)
            or any(type(counts.get(key)) is not int or counts[key] < 0 for key in keys)):
        return None

    groups = {}
    for item in items:
        if not isinstance(item, dict) or item.get('state') not in ('excluded', 'waiting'):
            continue
        reasons = item.get('reasons')
        if not isinstance(reasons, list):
            continue
        codes = {reason['code'] for reason in reasons if isinstance(reason, dict)
                 and isinstance(reason.get('code'), str) and reason['code']}
        for code in codes:
            group = groups.setdefault(code, {'code': code, 'count': 0, 'issues': []})
            group['count'] += 1
            if (len(group['issues']) < 3 and type(item.get('issue')) is int
                    and isinstance(item.get('title'), str) and isinstance(item.get('url'), str)):
                group['issues'].append({key: item[key] for key in ('issue', 'title', 'url')})
    return {
        'planAt': at,
        **{key: counts[key] for key in keys},
        'reasons': sorted(groups.values(), key=lambda group: (-group['count'], group['code'])),
    }


def build_plan(value, goals=None, goals_error=None):
    """Build the read-only plan; ``goals`` is the AE-14 comparison input.

    ``goals`` is the normalized current goals document (or None for
    unconfigured); ``goals_error`` carries the stable code when the stored
    config failed to parse. The comparison annotates the output; only a
    goals version marked ``authoritative`` lets the validated agent ranking
    pick ``recommended`` — every other state keeps the rule baseline.
    """
    snapshot = normalize_snapshot(value)
    at = snapshot['at']
    authorization = snapshot['authorization']
    blocking = []
    waiting = []

    if authorization['expiresAt'] is not None and at >= authorization['expiresAt']:
        blocking.append(_reason('authorization_expired', authorization['expiresAt']))
    quota = snapshot['quotaDecision']
    age = at - quota['decidedAt']
    if age < 0:
        blocking.append(_reason('snapshot_from_future', quota['decidedAt']))
    elif age > authorization['maxSnapshotAgeMs']:
        blocking.append(_reason('snapshot_expired', age))
    coverage = snapshot['coverage']
    if coverage['worktrees']['truncated'] \
            or coverage['worktrees']['hostScope']['omittedHostIds']:
        blocking.append(_reason('worktree_scope_incomplete',
                                coverage['worktrees']['hostScope']['omittedHostIds']))
    if coverage['pullRequests']['truncated'] or not coverage['pullRequests']['queried']:
        blocking.append(_reason('pull_request_scope_incomplete'))

    scheduler_capacity = authorization.get('schedulerCapacity')
    concurrency = scheduler_capacity or authorization['concurrency']
    capacity = concurrency['maxActive'] - concurrency['currentActive']
    capacity_reason = concurrency.get('reason') or ('concurrency_full' if capacity <= 0 else None)
    if capacity_reason:
        waiting.append(_reason(capacity_reason, scheduler_capacity or concurrency))
    if authorization['maxLaunchable'] == 0:
        waiting.append(_reason('launch_limit_zero'))

    unique = []
    duplicates = []
    seen_numbers = {}
    seen_urls = {}
    for issue in snapshot['issues']:
        number = issue['number']
        url = issue['url']
        duplicate_of = seen_numbers.get(number) or seen_urls.get(url)
        if duplicate_of is not None:
            duplicates.append({'issue': number, 'title': issue['title'],
                               'duplicateOf': duplicate_of,
                               'reason': 'duplicate_candidate'})
            continue
        seen_numbers[number] = number
        seen_urls[url] = number
        unique.append(issue)

    issues_by_number = {issue['number']: issue for issue in unique}
    indexes = {
        'issues': issues_by_number,
        'worktrees': _worktree_index(snapshot['worktrees']),
        'pull_requests': _pull_request_index(snapshot['pullRequests']),
        'dependency_states': snapshot['dependencyStates'],
    }

    items = []
    for issue in unique:
        priority = _priority(issue, authorization)
        excluded, item_waiting = _evaluate_issue(issue, authorization, indexes)
        state = 'excluded' if excluded else ('waiting' if item_waiting else 'eligible')
        items.append({
            'issue': issue['number'],
            'title': issue['title'],
            'url': issue['url'],
            'priority': priority,
            'priorityRank': _priority_rank(priority, authorization),
            'fifo': list(_fifo_key(issue)),
            'state': state,
            'reasons': excluded + item_waiting,
            'dependencies': issue['dependencies'],
        })
    items.sort(key=lambda item: (item['priorityRank'], tuple(item['fifo']), item['issue']))

    eligible = [item for item in items if item['state'] == 'eligible']
    agents, selected_agent = _select_agent(quota, at, authorization['maxSnapshotAgeMs'])
    explicit = authorization.get('explicitCandidate')
    if explicit is not None:
        # The echo negotiates support; only the host can select an admitted row.
        echo = quota.get('autoEvolveCandidate')
        if not isinstance(echo, dict) or set(echo) != CANDIDATE_KEYS:
            waiting.append(_reason('explicit_candidate_unsupported'))
        elif echo != explicit or (selected_agent is not None and any(
                selected_agent[key] != explicit[key] for key in CANDIDATE_FIELDS)):
            waiting.append(_reason('explicit_candidate_mismatch'))
    constraint = authorization.get('parallelConstraint')
    if scheduler_capacity and not scheduler_capacity.get('poolId') and selected_agent is not None:
        pool_id = selected_agent['poolId']
        limit = concurrency.get('poolLimits', {}).get(pool_id, concurrency['maxActive'])
        host_limit = quota['poolSnapshots'][pool_id].get('maxConcurrency')
        if type(host_limit) is int and host_limit > 0:
            limit = min(limit, host_limit)
        concurrency = {**concurrency, 'poolId': pool_id, 'maxActive': limit}
        capacity = limit - concurrency['currentActive']
    if constraint and not capacity_reason:
        pool_id = constraint['poolId']
        pool = quota['poolSnapshots'].get(pool_id, {})
        host_limit = pool.get('maxConcurrency')
        if type(host_limit) is int and host_limit > 0:
            concurrency = {**concurrency, 'maxActive': min(concurrency['maxActive'], host_limit)}
            capacity = concurrency['maxActive'] - concurrency['currentActive']
            if capacity <= 0:
                waiting.append(_reason('concurrency_full', concurrency))
        if (not occupancy.in_flight_verified(pool, constraint)
                or (selected_agent is not None and selected_agent['poolId'] != pool_id)):
            capacity_reason = 'in_flight_unattributed'
            waiting.append(_reason(capacity_reason, pool_id))
    if selected_agent is None and not blocking:
        waiting.append(_reason('no_admitted_agent'))

    launchable = 0
    if not blocking and not waiting and eligible and selected_agent is not None:
        launchable = min(capacity, authorization['maxLaunchable'], 1)

    # AE-G3: only an authoritative goals version lets the validated agent
    # ranking pick the recommended issue. Observe mode, a missing/invalid
    # annotation and every fallback keep the rule baseline.
    import auto_evolve_goals as goals_module
    selection_source = 'baseline'
    agent_positions = None
    if (goals_error is None and isinstance(goals, dict)
            and goals.get('authoritative') is True and eligible):
        agent = goals_module._agent_ranking(
            snapshot.get('goalRanking'), snapshot.get('goalRank'),
            goals.get('version'), {item['issue'] for item in eligible})
        if agent is not None:
            selection_source = 'agent'
            agent_positions = agent[0]
        elif (isinstance(snapshot.get('goalRank'), dict)
              and snapshot['goalRank'].get('source')
              in ('agent', 'baseline_fallback')):
            selection_source = 'baseline_fallback'

    recommended = None
    if launchable > 0:
        if agent_positions is not None:
            baseline_index = {item['issue']: index
                              for index, item in enumerate(eligible)}
            chosen = min(eligible, key=lambda item: (
                agent_positions.get(item['issue'],
                                    len(agent_positions)
                                    + baseline_index[item['issue']]),
                baseline_index[item['issue']]))
        else:
            chosen = eligible[0]
        recommended = {
            'issue': chosen['issue'],
            'title': chosen['title'],
            'url': chosen['url'],
            'priority': chosen['priority'],
            'candidateId': selected_agent['candidateId'],
            'agent': selected_agent['agent'],
            'profile': selected_agent['profile'],
            'modelId': selected_agent['modelId'],
            'poolId': selected_agent['poolId'],
            'reason': {'agent': 'goal_ranking_agent',
                       'baseline_fallback': 'goal_ranking_baseline_fallback',
                       'baseline': 'highest_priority_fifo_with_admitted_agent'
                       }[selection_source],
            **({'selection': 'explicit'} if explicit else {}),
        }

    plan_reasons = blocking + waiting
    for item in items:
        if item['state'] != 'eligible':
            continue
        if recommended is not None and item['issue'] == recommended['issue']:
            item['reasons'] = []
        elif plan_reasons:
            item['reasons'] = [_reason('launch_hold', [reason['code']
                                                       for reason in plan_reasons])]
        elif selection_source == 'agent':
            item['reasons'] = [_reason('not_selected', 'lower_agent_goal_rank')]
        else:
            item['reasons'] = [_reason('not_selected', 'higher_priority_or_earlier_fifo')]

    if blocking:
        status = 'blocked'
    elif launchable > 0:
        status = 'ready'
    elif eligible or any(item['state'] == 'waiting' for item in items):
        status = 'waiting'
    else:
        status = 'empty'

    output = {
        'schemaVersion': SCHEMA_VERSION,
        'mode': 'preview',
        'readOnly': True,
        'writes': False,
        'status': status,
        'at': at,
        'inputDigest': digest(canonical(snapshot)),
        'counts': {
            'authorized': len(unique),
            'excluded': sum(item['state'] == 'excluded' for item in items),
            'waiting': sum(item['state'] == 'waiting' for item in items),
            'eligible': len(eligible),
            'launchable': launchable,
            'duplicates': len(duplicates),
        },
        'launchable': launchable,
        'recommended': recommended,
        'reasons': plan_reasons,
        'items': items,
        'duplicates': duplicates,
        'agents': [dict({key: row[key] for key in
                         ('candidateId', 'agent', 'profile', 'modelId', 'poolId',
                          'eligible', 'admitted', 'skipReasons', 'summary')},
                        selected=selected_agent is not None
                        and row['candidateId'] == selected_agent['candidateId'],
                        reasons=row['reasons'])
                   for row in agents],
        'quota': {
            'decisionId': quota['decisionId'],
            'decidedAt': quota['decidedAt'],
            'ageMs': age,
            'mode': 'auto',
            'selectedCandidateId': quota['selectedCandidateId'],
            'pools': [{key: snapshot[key] for key in
                       ('poolId', 'observedAt', 'source', 'isStale', 'activeInFlight',
                        'admission')}
                      for _, snapshot in sorted(quota['poolSnapshots'].items())],
        },
        'concurrency': {
            'maxActive': concurrency['maxActive'],
            'currentActive': concurrency['currentActive'],
            'available': max(0, capacity) if not capacity_reason else 0,
            **({'poolId': concurrency.get('poolId') or (
                selected_agent['poolId'] if selected_agent else None),
                'reason': next((reason['code'] for reason in blocking + waiting), None)}
               if scheduler_capacity is not None else {}),
        },
        'scope': {
            'authorization': {
                'repo': authorization['repo'],
                'query': authorization['query'],
                'labels': authorization['labels'],
                'excludeLabels': authorization['excludeLabels'],
                'excludeIssues': authorization['excludeIssues'],
                'requireAcceptance': authorization['requireAcceptance'],
                'expiresAt': authorization['expiresAt'],
            },
            'issues': coverage['issues'],
            'pullRequests': coverage['pullRequests'],
            'worktrees': coverage['worktrees'],
        },
    }
    # AE-14/AE-G3: the goals comparison is a read-only side channel. It runs
    # after every admission decision is final; the agent ranking only picks
    # ``recommended`` when the goals version is authoritative, and a broken
    # config stamps an explicit fallback marker instead of a guessed version.
    goals_section = goals_module.compare_items(
        items, issues_by_number, goals, error=goals_error,
        ranking=snapshot.get('goalRanking'),
        ranking_meta=snapshot.get('goalRank'))
    output['goals'] = goals_section
    if recommended is not None:
        if goals_section['status'] == 'active':
            association = goals_module.recommended_goal(
                goals_section['ranking'], recommended['issue'],
                authoritative=isinstance(goals, dict)
                and goals.get('authoritative') is True,
                ranking_source=selection_source)
            if association is not None:
                recommended['goal'] = association
        elif goals_error is not None:
            recommended['goal'] = {'version': None, 'fallback': goals_error,
                                   'authoritative': False}

    # Issue #528: surface the resolved dispatch tier and where it came from
    # (label / reclassify / judge / default / manual) for the dry-run reader.
    if snapshot.get('dispatchTier') is not None:
        output['taskTier'] = snapshot['dispatchTier']
    output['planDigest'] = digest(canonical(output))
    return output


def main(argv=None):
    parser = argparse.ArgumentParser(description='Replay a frozen auto-evolve plan snapshot')
    parser.add_argument('--snapshot', required=True, help='Frozen snapshot JSON; no network')
    parser.add_argument('--goals-file', help='AE-14 goals document JSON for the comparison')
    parser.add_argument('--at', type=int, help='Override the snapshot timestamp for replay')
    args = parser.parse_args(argv)
    document = json.loads(Path(args.snapshot).read_text())
    snapshot = document['snapshot'] \
        if isinstance(document, dict) and isinstance(document.get('snapshot'), dict) \
        else document
    if args.at is not None:
        snapshot['at'] = args.at
    goals = None
    goals_error = None
    if args.goals_file:
        import auto_evolve_goals as goals_module
        goals = goals_module.normalize_document(
            json.loads(Path(args.goals_file).read_text()))
    else:
        # AE-G3: a frozen snapshot carries the goals document collect used,
        # so replay binds the same version unless --goals-file overrides it.
        goals = snapshot.get('goalsDocument')
        goals_error = snapshot.get('goalsError')
    print(json.dumps(build_plan(snapshot, goals=goals, goals_error=goals_error),
                     ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
