"""Project goals config, versioned store and read-only ranking comparison (AE-14).

Goals are per-project, operator-edited configuration living beside the
scheduler store in ``<state_dir>/goals.json`` as an append-only version list.
The planner comparison is strictly read-only: it re-orders *already admitted*
candidates for display and never changes ``recommended``, ``launchable`` or any
admission decision. A missing or unparsable config falls back to the rule
baseline instead of failing the plan.

Matching is intentionally deterministic only where the facts are: a goal hits
an issue when any configured label matches (case-folded) or when the issue's
snapshot ``goalJudgement`` annotation names that goal (the agent relevance
judge's verdict, see ``auto_evolve_goal_judge``). ``match.keywords`` is kept
in the normalized shape only for backward compatibility with old
``goals.json`` documents and is marked deprecated; keywords never decide a
hit. Deferred entries use the same match shape plus a mandatory ``reason``;
a hit demotes the candidate to the bottom of the goal ranking and records why.
"""

import json
import os
import uuid
from pathlib import Path

import auto_evolve_lifecycle as lifecycle

SCHEMA_VERSION = 1
GOALS_RELATIVE = Path('goals.json')
PRIORITIES = ('P0', 'P1', 'P2', 'P3')
MAX_GOALS = 50
MAX_TEXT = 500
MAX_MATCH_TERMS = 50

# Ranking classes inside the admitted set: active-goal hits first (ordered by
# goal priority, then rule baseline), unmatched next, deferred hits last.
CLASS_ACTIVE = 0
CLASS_UNMATCHED = 1
CLASS_DEFERRED = 2

# Terminal ledger states used by the per-version outcome statistics. Anything
# else is still in flight and is reported separately, never as a failure.
COMPLETED_STATES = frozenset({'Accepted'})
FAILED_STATES = frozenset({'Failed', 'Cancelled', 'Rejected'})


class GoalsError(ValueError):
    """A refused goals operation; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise GoalsError(code, detail)


def _reject_surrogates(value):
    """Refuse lone surrogates: they pass JSON and fail later on encode."""
    if isinstance(value, str):
        try:
            value.encode('utf-8')
        except UnicodeEncodeError as error:
            raise GoalsError('goal_text_invalid', value) from error
    return value


def _text(value, code, *, maximum=MAX_TEXT):
    require(isinstance(value, str) and bool(value.strip())
            and len(value) <= maximum, code, value)
    return _reject_surrogates(value)


def _optional_text(value, code, *, maximum=MAX_TEXT):
    if value is None:
        return None
    return _text(value, code, maximum=maximum)


def _string_list(value, code, *, maximum=MAX_MATCH_TERMS):
    if value is None:
        return []
    require(isinstance(value, list) and len(value) <= maximum, code, value)
    return [_text(item, code, maximum=maximum) for item in value]


def _priority(value):
    require(isinstance(value, str) and value in PRIORITIES,
            'goal_priority_invalid', value)
    return value


def _priority_rank(priority):
    return PRIORITIES.index(priority) if priority in PRIORITIES else len(PRIORITIES)


def _authoritative(value):
    """The per-version switch: absent means observe-only, never a guess."""
    require(value is None or type(value) is bool,
            'goal_authoritative_invalid', value)
    return value is True


def normalize_match(value):
    require(isinstance(value, dict), 'goal_match_invalid')
    require(set(value) <= {'labels', 'keywords', 'deprecated'},
            'goal_match_invalid', sorted(value))
    return {
        'labels': _string_list(value.get('labels'), 'goal_match_invalid'),
        # Kept for old goals.json documents; the decision path below never
        # reads keywords again. ``deprecated`` is the normalized marker.
        'keywords': _string_list(value.get('keywords'), 'goal_match_invalid'),
        'deprecated': ['keywords'],
    }


def normalize_goal(value):
    require(isinstance(value, dict), 'goal_object_required')
    require(set(value) <= {'id', 'title', 'priority', 'match', 'metrics',
                           'deferred', 'reason'}, 'goal_fields_invalid', sorted(value))
    goal = {
        'id': _text(value.get('id'), 'goal_id_required'),
        'title': _text(value.get('title'), 'goal_title_required'),
        'priority': _priority(value.get('priority', 'P2')),
        'match': normalize_match(value.get('match') or {}),
        'metrics': _string_list(value.get('metrics'), 'goal_metrics_invalid'),
        'deferred': value.get('deferred') is True,
        'reason': _optional_text(value.get('reason'), 'goal_reason_invalid'),
    }
    if goal['deferred']:
        require(goal['reason'] is not None, 'goal_deferred_reason_required', goal['id'])
    elif goal['reason'] is not None:
        require(False, 'goal_reason_requires_deferred', goal['id'])
    return goal


def normalize_goals(value):
    """The goals list of one version; ids must be unique."""
    require(isinstance(value, list) and len(value) <= MAX_GOALS,
            'goals_list_invalid')
    goals = [normalize_goal(item) for item in value]
    ids = [goal['id'] for goal in goals]
    require(len(set(ids)) == len(ids), 'goal_id_duplicate')
    return goals


def normalize_version(value):
    """One stored version record -> the public goals document shape."""
    require(isinstance(value, dict), 'goal_version_invalid')
    version = value.get('version')
    require(type(version) is int and version >= 1, 'goal_version_invalid', version)
    at = value.get('at')
    require(type(at) is int and at >= 0, 'goal_version_time_invalid', at)
    return {'version': version, 'at': at,
            'updatedBy': _optional_text(value.get('updatedBy'),
                                        'goal_updated_by_invalid', maximum=200),
            'authoritative': _authoritative(value.get('authoritative')),
            'goals': normalize_goals(value.get('goals'))}


def normalize_document(value):
    """A caller-supplied goals document (CLI file, IPC payload).

    Accepts ``{goals: [...]}`` or a full stored-version shape; missing
    version/at stay None so a comparison can still run against a draft.
    """
    require(isinstance(value, dict), 'goals_document_invalid')
    require('goals' in value, 'goals_document_invalid', sorted(value))
    require(set(value) <= {'schemaVersion', 'version', 'at', 'updatedBy',
                           'authoritative', 'goals'},
            'goals_document_invalid', sorted(value))
    if value.get('schemaVersion') is not None:
        require(value['schemaVersion'] == SCHEMA_VERSION,
                'goals_schema_unsupported', value.get('schemaVersion'))
    version = value.get('version')
    if version is not None:
        require(type(version) is int and version >= 1, 'goal_version_invalid', version)
    at = value.get('at')
    if at is not None:
        require(type(at) is int and at >= 0, 'goal_version_time_invalid', at)
    return {'version': version, 'at': at,
            'updatedBy': _optional_text(value.get('updatedBy'),
                                        'goal_updated_by_invalid', maximum=200),
            'authoritative': _authoritative(value.get('authoritative')),
            'goals': normalize_goals(value['goals'])}


def _goals_path(root):
    return Path(root) / GOALS_RELATIVE


def _fsync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _read_store(root):
    """(repo, versions); repo is the optional project tag written at first save."""
    path = _goals_path(root)
    if not path.exists():
        return None, []
    require(not path.is_symlink(), 'goals_symlink_refused', str(path))
    try:
        value = json.loads(path.read_text())
    except (OSError, ValueError, RecursionError) as error:
        raise GoalsError('goals_file_unreadable', type(error).__name__) from error
    require(isinstance(value, dict), 'goals_file_invalid')
    require(value.get('schemaVersion') == SCHEMA_VERSION,
            'goals_schema_unsupported', value.get('schemaVersion'))
    stored = value.get('versions')
    require(isinstance(stored, list), 'goals_file_invalid')
    repo = value.get('repo')
    require(repo is None or (isinstance(repo, str) and repo.strip()),
            'goals_repo_invalid', repo)
    return repo, [normalize_version(item) for item in stored]


def stored_repo(root):
    return _read_store(root)[0]


def versions(root):
    """Every stored version, oldest first; [] when never configured."""
    return _read_store(root)[1]


def current(root):
    """The active goals document, or None when the project has none."""
    history = versions(root)
    return history[-1] if history else None


def save(root, goals, *, at=None, actor=None, repo=None, authoritative=None):
    """Append one new goals version; returns the stored document.

    ``repo`` tags the store with its project id once; a later different tag is
    refused rather than silently re-homing the history. ``authoritative`` is
    the per-version switch (AE-G3): only an explicit ``True`` lets the agent
    ranking drive the launch recommendation.
    """
    normalized = normalize_goals(goals)
    authoritative = _authoritative(authoritative)
    at = lifecycle.now_ms() if at is None else int(at)
    require(at >= 0, 'goal_version_time_invalid', at)
    if repo is not None:
        repo = _text(repo, 'goals_repo_invalid', maximum=400)
    root = Path(root)
    require(root.is_dir(), 'state_dir_missing', str(root))
    path = _goals_path(root)
    require(not path.is_symlink(), 'goals_symlink_refused', str(path))
    stored_repo, history = _read_store(root)
    if stored_repo is not None and repo is not None and stored_repo != repo:
        raise GoalsError('goals_repo_mismatch',
                         {'stored': stored_repo, 'given': repo})
    repo = stored_repo or repo
    record = normalize_version({'version': len(history) + 1, 'at': at,
                                'updatedBy': actor, 'goals': normalized,
                                'authoritative': authoritative})
    payload = {'schemaVersion': SCHEMA_VERSION,
               **({'repo': repo} if repo else {}),
               'versions': history + [record]}
    # A unique temp name in the same directory, opened exclusively: a
    # pre-existing symlink cannot be followed and concurrent saves never share
    # one temporary file. The final rename is the single publish point.
    temporary = root / ('.%s.%s.%s.tmp' % (path.name, os.getpid(), uuid.uuid4().hex))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(json.dumps(payload, ensure_ascii=False, indent=2) + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            temporary.unlink()
        except OSError:
            pass
        raise
    _fsync_dir(root)
    return record


def load_for_plan(root, *, repo=None):
    """(document, error) for ``build_plan``; a bad store never blocks a plan.

    A store tagged for a different repository is refused rather than applied:
    its goals are not this project's config.
    """
    try:
        stored, history = _read_store(root)
    except GoalsError as exc:
        return None, exc.code
    if stored is not None and repo is not None and stored != repo:
        return None, 'goals_repo_mismatch'
    return (history[-1] if history else None), None


def version_at(history, at_ms):
    """The version in effect at ``at_ms``; None before the first version."""
    chosen = None
    for record in history or []:
        if record['at'] <= at_ms:
            chosen = record
        else:
            break
    return chosen


# ------------------------------------------------------------------ matching


def match_goal(issue, goal, goals_version=None):
    """How one goal hits one issue: exact label OR snapshot judgement.

    ``via`` names the matched terms for audit. The deprecated
    ``match.keywords`` field is intentionally ignored: issue text is never a
    deterministic relevance signal, only an agent annotation is. When a
    target ``goals_version`` is supplied, a judgement stamped with a
    different version is ignored so replayed/older snapshots cannot match a
    same-named goal after the goals document was upgraded.
    """
    labels = {label.casefold() for label in issue.get('labels') or []}
    via = []
    for label in goal['match']['labels']:
        if label.casefold() in labels:
            via.append('label:%s' % label)
    judgement_version = None
    judgement = issue.get('goalJudgement')
    if isinstance(judgement, dict) and judgement.get('goalId') == goal['id']:
        annotated_version = judgement.get('goalsVersion')
        stale = (goals_version is not None and annotated_version is not None
                 and annotated_version != goals_version)
        if not stale:
            # None marks a legacy annotation with no version stamp; the UI
            # must show that attribution gap instead of implying currency.
            judgement_version = (annotated_version
                                 if type(annotated_version) is int else None)
            reason = judgement.get('reason')
            via.append('agent:%s' % (reason if isinstance(reason, str) and reason.strip()
                                     else 'judgement'))
    return {'goalId': goal['id'], 'matched': bool(via), 'via': via,
            'judgementVersion': judgement_version}


def match_goals(issue, goals, goals_version=None):
    return [match_goal(issue, goal, goals_version) for goal in goals]


# ---------------------------------------------------------------- comparison


def _goal_by_id(goals, goal_id):
    for goal in goals:
        if goal['id'] == goal_id:
            return goal
    raise GoalsError('goal_reference_missing', goal_id)


def _goal_summary(goal, match):
    summary = {'id': goal['id'], 'title': goal['title'], 'priority': goal['priority'],
               'deferred': goal['deferred'],
               **({'reason': goal['reason']} if goal['deferred'] else {}),
               'via': match['via'] if match else []}
    if match and any(term.startswith('agent:') for term in match['via']):
        # The goals version the relevance judgement was stamped with (None =
        # legacy unversioned annotation) so the UI can attribute the match.
        summary['judgementVersion'] = match.get('judgementVersion')
    return summary


def _agent_ranking(ranking, ranking_meta, goals_version, eligible_numbers):
    """The validated agent order restricted to the admitted set, or None.

    ``ranking`` is the normalized ``goalRanking`` snapshot annotation and
    ``ranking_meta`` the ``goalRank`` summary marker. An annotation stamped
    for a different goals version is stale and never displayed as current.
    Returns ``(positions, reasons)`` or None when no usable agent order
    exists; eligible issues missing from the annotation are appended by the
    caller in baseline order.
    """
    if not ranking:
        return None
    if isinstance(ranking_meta, dict):
        annotated = ranking_meta.get('goalsVersion')
        if (annotated is not None and goals_version is not None
                and annotated != goals_version):
            return None
    positions = {}
    reasons = {}
    for entry in ranking:
        number = entry.get('issue')
        if number in eligible_numbers and number not in positions:
            positions[number] = len(positions)
            reasons[number] = entry.get('reason')
    return (positions, reasons) if positions else None


def compare_items(items, snapshot_issues, document, *, error=None,
                  ranking=None, ranking_meta=None):
    """The goals comparison section for one built plan's item list.

    ``items`` are the plan rows (state/priority/reasons); ``snapshot_issues``
    maps issue number to the normalized snapshot issue carrying labels/body —
    goal matching needs fields the slim plan row does not keep. Only
    ``state == 'eligible'`` rows are re-ordered; every other row is listed as
    not admitted with its baseline reason codes. ``document`` is the
    normalized current goals document or None; ``error`` is the stable code
    when the stored config failed to parse. ``ranking``/``ranking_meta`` are
    the AE-G2 snapshot annotations: a usable agent order becomes the
    comparison order (``rankingSource: 'agent'``), a failed attempt reports
    ``'baseline_fallback'``, and anything else keeps the deterministic
    baseline ordering (``'baseline'``).
    """
    if error is not None:
        status = 'invalid'
    elif document is None:
        status = 'unconfigured'
    elif not document['goals']:
        status = 'empty'
    else:
        status = 'active'
    section = {'status': status, 'version': None, 'at': None, 'updatedBy': None,
               'authoritative': False, 'error': error, 'goals': [],
               'rankingSource': None, 'rankingReason': None,
               'counts': {'goals': 0, 'deferred': 0, 'admitted': 0,
                          'matchedAdmitted': 0, 'deferredHits': 0,
                          'headChanged': 0, 'notAdmitted': 0},
               'ranking': None}
    if status in ('unconfigured', 'invalid'):
        return section
    section.update(version=document['version'], at=document['at'],
                   updatedBy=document['updatedBy'],
                   authoritative=document.get('authoritative') is True,
                   goals=[{key: goal[key] for key in
                           ('id', 'title', 'priority', 'match', 'metrics',
                            'deferred', 'reason')} for goal in document['goals']])

    goals = document['goals']
    matches_by_issue = {}
    version = document['version']
    for number, issue in (snapshot_issues or {}).items():
        hits = [m for m in match_goals(issue, goals, version) if m['matched']]
        if hits:
            matches_by_issue[number] = hits

    eligible = []
    others = []
    baseline_eligible = {}
    eligible_seen = 0
    for index, item in enumerate(items or []):
        if item.get('state') == 'eligible':
            eligible_seen += 1
            baseline_eligible[item['issue']] = eligible_seen
            hits = matches_by_issue.get(item['issue'], [])
            active = [h for h in hits
                      if not _goal_by_id(goals, h['goalId'])['deferred']]
            deferred = [h for h in hits
                        if _goal_by_id(goals, h['goalId'])['deferred']]
            if deferred and not active:
                rank_class = (CLASS_DEFERRED, 0)
            elif active:
                rank_class = (CLASS_ACTIVE, min(
                    _priority_rank(_goal_by_id(goals, h['goalId'])['priority'])
                    for h in active))
            else:
                rank_class = (CLASS_UNMATCHED, 0)
            eligible.append({'item': item, 'index': index, 'hits': hits,
                             'rankClass': rank_class})
        else:
            others.append(item)

    agent = _agent_ranking(ranking, ranking_meta, version,
                           {row['item']['issue'] for row in eligible})
    agent_reasons = {}
    if agent is not None:
        section['rankingSource'] = 'agent'
        positions, agent_reasons = agent
        ranked = sorted((row for row in eligible
                         if row['item']['issue'] in positions),
                        key=lambda row: positions[row['item']['issue']])
        # Eligible issues the annotation does not name keep baseline order
        # at the tail, mirroring collect's completion rule.
        goal_order = ranked + [row for row in eligible
                               if row['item']['issue'] not in positions]
    else:
        section['rankingSource'] = ('baseline_fallback'
                                    if isinstance(ranking_meta, dict)
                                    and ranking_meta.get('source')
                                    in ('agent', 'baseline_fallback')
                                    else 'baseline')
        # The rank-stage marker's reason names the degradation (judge
        # timeout/invalid/unconfigured, stale version, ...); the UI shows it
        # whenever the agent order did not drive this comparison.
        section['rankingReason'] = (ranking_meta.get('reason')
                                    if isinstance(ranking_meta, dict) else None)
        goal_order = sorted(eligible,
                            key=lambda row: (*row['rankClass'], row['index']))
    ranking = []
    for goal_rank, row in enumerate(goal_order, start=1):
        item = row['item']
        hits = row['hits']
        deferred_hits = [h for h in hits
                         if _goal_by_id(goals, h['goalId'])['deferred']]
        active_hits = [h for h in hits
                       if not _goal_by_id(goals, h['goalId'])['deferred']]
        pool = active_hits or deferred_hits or hits
        primary = (min(pool, key=lambda h: _priority_rank(
            _goal_by_id(goals, h['goalId'])['priority'])) if pool else None)
        primary_goal = _goal_by_id(goals, primary['goalId']) if primary else None
        base_rank = baseline_eligible[item['issue']]
        ranking.append({
            'issue': item['issue'], 'title': item.get('title'),
            'url': item.get('url'), 'priority': item.get('priority'),
            'state': item.get('state'), 'admitted': True,
            'baselineRank': base_rank, 'goalRank': goal_rank,
            'headChange': ('promoted' if goal_rank < base_rank else
                           'demoted' if goal_rank > base_rank else 'same'),
            'goalVersion': document['version'],
            'matchedGoals': [_goal_summary(_goal_by_id(goals, h['goalId']), h)
                             for h in sorted(
                                 hits, key=lambda h: _priority_rank(
                                     _goal_by_id(goals, h['goalId'])['priority']))],
            'primaryGoal': ({'id': primary_goal['id'],
                             'title': primary_goal['title'],
                             'priority': primary_goal['priority'],
                             'deferred': primary_goal['deferred']}
                            if primary_goal else None),
            'deferred': bool(deferred_hits and not active_hits),
            'deferredReason': (_goal_by_id(goals, deferred_hits[0]['goalId'])['reason']
                               if deferred_hits and not active_hits else None),
            'rankReason': agent_reasons.get(item['issue']),
            'reasons': [],
        })
    for item in others:
        ranking.append({
            'issue': item.get('issue'), 'title': item.get('title'),
            'url': item.get('url'), 'priority': item.get('priority'),
            'state': item.get('state'), 'admitted': False,
            'baselineRank': None, 'goalRank': None, 'headChange': None,
            'goalVersion': document['version'], 'matchedGoals': [],
            'primaryGoal': None, 'deferred': False, 'deferredReason': None,
            'rankReason': None,
            'reasons': [reason.get('code')
                        for reason in item.get('reasons') or []],
        })

    section['ranking'] = ranking
    section['counts'] = {
        'goals': len(goals),
        'deferred': sum(goal['deferred'] for goal in goals),
        'admitted': len(goal_order),
        'matchedAdmitted': sum(bool(row['hits']) for row in eligible),
        'deferredHits': sum(row['rankClass'][0] == CLASS_DEFERRED
                            for row in eligible),
        'headChanged': sum(row['headChange'] in ('promoted', 'demoted')
                           for row in ranking if row['admitted']),
        'notAdmitted': len(others),
    }
    return section


def recommended_goal(ranking, issue, *, authoritative=False, ranking_source=None):
    """The goal association recorded on a launch for later statistics."""
    for row in ranking or []:
        if row['issue'] == issue and row['admitted']:
            primary = row.get('primaryGoal')
            result = {'version': row['goalVersion'],
                      'matched': primary is not None,
                      'authoritative': authoritative is True,
                      'rankingSource': ranking_source}
            if primary is not None:
                result.update(goalId=primary['id'], priority=primary['priority'],
                              deferred=primary['deferred'])
            if row.get('rankReason'):
                result['rankReason'] = row['rankReason']
            return result
    return None


def attach_comparison(plan, snapshot, document, *, error=None):
    """Fill ``plan['goals']`` from the normalized snapshot + goals document."""
    import auto_evolve_plan as planner
    normalized = planner.normalize_snapshot(snapshot)
    issues = {issue['number']: issue for issue in normalized['issues']}
    plan['goals'] = compare_items(
        plan.get('items') or [], issues, document, error=error,
        ranking=normalized.get('goalRanking'),
        ranking_meta=normalized.get('goalRank'))
    if plan['goals']['status'] == 'active' and plan.get('recommended'):
        association = recommended_goal(
            plan['goals']['ranking'], plan['recommended']['issue'],
            authoritative=(document or {}).get('authoritative') is True,
            ranking_source=plan['goals'].get('rankingSource'))
        if association is not None:
            plan['recommended']['goal'] = association
    return plan


def read_comparison(root, snapshot_document, *, at=None):
    """Current goals vs one frozen snapshot document; safe on any failure."""
    try:
        document = current(root)
        error = None
    except GoalsError as exc:
        document, error = None, exc.code
    snapshot = (snapshot_document.get('snapshot')
                if isinstance(snapshot_document, dict)
                and isinstance(snapshot_document.get('snapshot'), dict)
                else snapshot_document)
    import auto_evolve_plan as planner
    plan = planner.build_plan(snapshot)
    return attach_comparison(plan, snapshot, document, error=error)['goals']


def latest_snapshot_path(root):
    root = Path(root)
    candidates = [path for path in root.glob('snapshot-*.json') if path.is_file()]
    if not candidates:
        return None
    return max(candidates, key=lambda path: (path.stat().st_mtime, path.name))


def read_latest_comparison(root):
    """Goals comparison against the newest frozen tick snapshot, or None."""
    path = latest_snapshot_path(root)
    if path is None:
        return None
    try:
        document = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    snapshot = (document.get('snapshot')
                if isinstance(document, dict)
                and isinstance(document.get('snapshot'), dict) else document)
    if not isinstance(snapshot, dict):
        return None
    section = read_comparison(root, snapshot)
    return {'snapshotPath': path.name, 'snapshotAt': snapshot.get('at'),
            'planStatus': (document.get('plan') or {}).get('status')
            if isinstance(document, dict) else None,
            **section}


# ------------------------------------------------------------------- stats


def _ledger_task_keys(root):
    tasks_root = Path(root) / 'ledger' / 'tasks'
    if not tasks_root.is_dir():
        return []
    return [path.name for path in sorted(tasks_root.iterdir())
            if path.is_dir() and lifecycle.TASK_KEY.fullmatch(path.name)]


def _request_goal(scheduler_attempts, attempt_id):
    for row in scheduler_attempts or []:
        if row.get('attemptId') == attempt_id:
            goal = (row.get('request') or {}).get('goal')
            return goal if isinstance(goal, dict) else None
    return None


def _executed_attempts(root):
    """(task, attempt, request_goal) triples that actually launched."""
    scheduler_attempts = []
    try:
        import auto_evolve_scheduler as scheduler
        if (Path(root) / scheduler.STORE_RELATIVE).is_file():
            store = scheduler.SchedulerStore(Path(root), read_only=True)
            scheduler_attempts = store.attempts()
    except Exception:
        scheduler_attempts = []
    for key in _ledger_task_keys(root):
        try:
            report = lifecycle.status_cached(Path(root), key)
        except (lifecycle.LifecycleError, OSError, ValueError):
            continue
        task = report.get('task') or {}
        for attempt in report.get('attempts') or []:
            started = (attempt.get('timeline') or {}).get('startedAt')
            if type(started) is not int:
                continue
            yield task, attempt, _request_goal(scheduler_attempts,
                                               attempt.get('attemptId'))


def version_stats(root):
    """Per-goal-version outcomes over really executed attempts.

    An attempt counts only once its launch was sent (``startedAt``). The goal
    version is the one recorded on the scheduler request at launch, falling
    back to the version in effect at the attempt's start. Completion is the
    ledger's terminal ``Accepted``; ``Failed``/``Cancelled``/``Rejected`` count
    as not completed; every other state is still in flight and reported
    separately. Missing durations and intervention counts stay ``unknown`` —
    never zero — and ranking differences are not claimed as benefit.
    """
    history = versions(root)
    buckets = {}
    unattributed = {'version': None, 'label': 'pre-goals', 'at': None, 'sample': 0,
                    'completed': 0, 'failed': 0, 'inProgress': 0,
                    'durations': [], 'durationUnknown': 0,
                    'intervened': 0, 'interventionKnown': 0,
                    'interventionUnknown': 0, 'tasks': []}
    buckets_ordered = []
    for task, attempt, request_goal in _executed_attempts(root):
        started = attempt['timeline'].get('startedAt')
        record = None
        if isinstance(request_goal, dict):
            # A recorded goal is the launch's own attribution. An explicit
            # fallback marker (goals_error) or an unknown version must not be
            # re-guessed through version_at, or a config failure would be
            # misattributed to whatever version happened to be active.
            if type(request_goal.get('version')) is int:
                record = next((item for item in history
                               if item['version'] == request_goal['version']), None)
        else:
            record = version_at(history, started)
        state = attempt.get('state')
        duration = (attempt.get('timeline') or {}).get('durationSeconds')
        human = attempt.get('humanInterventions') or {}
        hcount = human.get('count')
        entry = {
            'taskKey': task.get('taskKey'), 'attemptId': attempt.get('attemptId'),
            'issue': task.get('issue'), 'title': task.get('title'),
            'issueUrl': task.get('issueUrl'), 'state': state,
            'startedAt': started,
            'durationMs': int(duration * 1000)
            if type(duration) in (int, float) else None,
            'interventions': hcount if type(hcount) is int else None,
        }
        if record is None:
            bucket = unattributed
        else:
            bucket = buckets.get(record['version'])
            if bucket is None:
                bucket = {'version': record['version'],
                          'label': 'v%d' % record['version'], 'at': record['at'],
                          'sample': 0, 'completed': 0, 'failed': 0,
                          'inProgress': 0, 'durations': [], 'durationUnknown': 0,
                          'intervened': 0, 'interventionKnown': 0,
                          'interventionUnknown': 0, 'tasks': []}
                buckets[record['version']] = bucket
                buckets_ordered.append(bucket)
        bucket['sample'] += 1
        if state in COMPLETED_STATES:
            bucket['completed'] += 1
        elif state in FAILED_STATES:
            bucket['failed'] += 1
        else:
            bucket['inProgress'] += 1
        if entry['durationMs'] is None:
            bucket['durationUnknown'] += 1
        else:
            bucket['durations'].append(entry['durationMs'])
        if type(hcount) is int:
            bucket['interventionKnown'] += 1
            if hcount > 0:
                bucket['intervened'] += 1
        else:
            bucket['interventionUnknown'] += 1
        bucket['tasks'].append(entry)

    def finish(bucket):
        terminal = bucket['completed'] + bucket['failed']
        durations = bucket['durations']
        return {
            'version': bucket['version'], 'label': bucket['label'],
            'at': bucket.get('at'),
            'sampleSize': bucket['sample'],
            'completed': bucket['completed'], 'failed': bucket['failed'],
            'inProgress': bucket['inProgress'],
            'completionRate': (bucket['completed'] / terminal
                               if terminal else None),
            'avgDurationMs': (sum(durations) / len(durations)
                              if durations else None),
            'durationUnknown': bucket['durationUnknown'],
            'interventionRate': (bucket['intervened'] / bucket['interventionKnown']
                                 if bucket['interventionKnown'] else None),
            'interventionUnknown': bucket['interventionUnknown'],
            'tasks': bucket['tasks'],
        }

    rows = [finish(bucket) for bucket in buckets_ordered]
    rows.sort(key=lambda row: (row['version'] is None, row['version'] or 0))
    if unattributed['sample']:
        rows.append(finish(unattributed))
    return {
        'schemaVersion': SCHEMA_VERSION,
        'configured': bool(history),
        'versions': [{'version': item['version'], 'at': item['at'],
                      'updatedBy': item['updatedBy'],
                      'authoritative': item.get('authoritative') is True,
                      'goals': len(item['goals']),
                      'deferred': sum(goal['deferred'] for goal in item['goals'])}
                     for item in history],
        'stats': rows,
        'methodology': ('executed attempts only (launch sent); version = recorded '
                        'at launch else version active at start; completion = '
                        'ledger Accepted; missing values stay unknown'),
    }


# ------------------------------------------------------------- center payload


def public_goals(document):
    if document is None:
        return None
    return {'version': document['version'], 'at': document['at'],
            'updatedBy': document['updatedBy'],
            'authoritative': document.get('authoritative') is True,
            'goals': document['goals']}


def project_summary(root, *, repo=None):
    """Everything the center snapshot needs for one state dir, read-only."""
    try:
        stored = stored_repo(root)
    except GoalsError:
        stored = None
    repo = repo or stored
    if stored is not None and repo is not None and stored != repo:
        # The store is tagged for another project: its goals must never be
        # displayed for, or stamped onto, this repository's launches.
        document, error = None, 'goals_repo_mismatch'
        status = 'invalid'
        return {'repo': repo, 'status': status, 'error': error,
                'current': None, 'comparison': None, 'stats': version_stats(root)}
    try:
        document = current(root)
        error = None
    except GoalsError as exc:
        document, error = None, exc.code
    try:
        comparison = read_latest_comparison(root)
    except (OSError, ValueError, KeyError, TypeError):
        comparison = None
    try:
        stats = version_stats(root)
    except (OSError, ValueError, KeyError, TypeError):
        stats = None
    if error is not None:
        status = 'invalid'
    elif document is None:
        status = 'unconfigured'
    elif document['goals']:
        status = 'active'
    else:
        status = 'empty'
    return {'repo': repo, 'status': status, 'error': error,
            'current': public_goals(document),
            'comparison': comparison, 'stats': stats}
