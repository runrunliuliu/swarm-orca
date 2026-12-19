"""Cross-project decision center. Only explicit commands mutate the M2 stores."""

import argparse
import hashlib
import json
import sqlite3
import sys
from contextlib import closing

import auto_evolve_evidence as evidence
import auto_evolve_goals as goals_module
import auto_evolve_ops as ops
import auto_evolve_scheduler as scheduler
from auto_evolve_ops import require


def _digest(*values):
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()


def _project_label(repo, identity):
    """Human-readable project name; falls back to a short repo id, never a bare UUID."""
    if isinstance(identity, dict):
        owner, name = identity.get('owner'), identity.get('repo')
        if owner and name:
            return '%s/%s' % (owner, name)
    repo = repo or ''
    if repo.startswith('id:'):
        repo = repo[3:]
    return repo[:12] + '…' if len(repo) > 13 else repo


def _item_display(entry):
    """Read-only display fields for the overview: who ran it, on which pool,
    for how long, and how it ended. Missing facts stay empty, never guessed."""
    row = entry.get('scheduler') or {}
    ledger = entry.get('ledger') or {}
    request = row.get('request') or {}
    recommendation = ledger.get('recommendation') or {}
    timeline = ledger.get('timeline') or {}
    merge = ((ledger.get('evidence') or {}).get('merge') or {}).get('summary') or {}
    stamps = [row.get('createdAt'), row.get('updatedAt'),
              timeline.get('createdAt'), timeline.get('startedAt'),
              timeline.get('developmentCompletedAt'), timeline.get('validatedAt'),
              timeline.get('reviewedAt'), timeline.get('endedAt'),
              timeline.get('deliveredAt')]
    activity = [value for value in stamps if isinstance(value, (int, float))]
    started, ended = timeline.get('startedAt'), timeline.get('endedAt')
    duration = timeline.get('durationSeconds')
    if not isinstance(duration, (int, float)) and isinstance(started, (int, float)) \
            and isinstance(ended, (int, float)):
        duration = (ended - started) / 1000
    return {
        'project': _project_label(entry.get('repo'), entry.get('providerIdentity')),
        'issueUrl': entry.get('issueUrl') or '',
        'poolId': row.get('poolId') or recommendation.get('poolId') or '',
        'agent': request.get('agent') or recommendation.get('agent') or '',
        'modelId': request.get('modelId') or recommendation.get('modelId') or '',
        'startedAt': started if isinstance(started, (int, float)) else None,
        'activityAt': max(activity) if activity else None,
        'durationMs': int(duration * 1000) if isinstance(duration, (int, float)) else None,
        'merged': merge.get('merged') if isinstance(merge.get('merged'), bool) else None,
        'mergeCommit': merge.get('commit') or '',
        'mergePrUrl': merge.get('prUrl') or '',
        'interventions': ((ledger.get('humanInterventions') or {}).get('count')),
    }


def _delivery(entry, attempt, head):
    """Ledger coordinates and merge state for an Accepted item's delivery entry.

    The renderer resolves the Orca worktree from `worktreeId`; the writeback
    step uses `taskKey`/`attemptId`/`reviewedHead` against the ledger. No state
    dir or script path ever leaves this process.
    """
    review = (attempt.get('evidence') or {}).get('review') or {}
    review_summary = review.get('summary') or {}
    ledger_worktree = attempt.get('worktree') or {}
    scheduler_worktree = (entry.get('scheduler') or {}).get('worktree') or {}
    ledger_id = ledger_worktree.get('worktreeId') or ''
    scheduler_id = scheduler_worktree.get('id') or ''
    worktree_id = ''
    if ledger_id and scheduler_id:
        worktree_id = ledger_id if ledger_id == scheduler_id else ''
    elif ledger_id or scheduler_id:
        worktree_id = ledger_id or scheduler_id
    return {
        'taskKey': entry.get('taskKey') or '',
        'attemptId': attempt.get('attemptId') or '',
        'worktreeId': worktree_id,
        'reviewedHead': review_summary.get('reviewedHeadSha') or head or '',
    }


def _item(root, entry, status, revision, at):
    attempt = entry['ledger'] or {}
    row = entry['scheduler'] or {}
    auth = status.get('authorization') or {}
    change = ((attempt.get('evidence') or {}).get('change') or {}).get('summary') or {}
    head = change.get('headSha') or ''
    event = ops._last_transition(attempt) or {}
    detail = event.get('detail') if isinstance(event.get('detail'), dict) else {}
    captured = detail.get('conditions') or {}
    paired = bool(row and attempt and row['attemptId'] == attempt['attemptId']
                  and not entry['stateMismatch'])
    # Review and delivery only need the ledger attempt to be unchallenged: a
    # missing scheduler row is fine, a disagreeing one is not. Decisions still
    # require the full pairing because recovery goes through the scheduler.
    ledger_aligned = bool(attempt and not entry['stateMismatch']
                          and (not row or row['attemptId'] == attempt['attemptId']))
    baseline = (attempt.get('baseline') or {}).get('sha')
    item = {
        'id': _digest(str(root), entry['taskKey'], attempt.get('attemptId'),
                      len(attempt.get('transitions', [])), event, head, revision),
        'repo': entry['repo'] or '', 'issue': entry['issue'] or 0,
        'title': entry['title'] or '', 'state': entry['state'],
        **_item_display(entry),
        **({'occupancy': entry['occupancy']} if entry.get('occupancy') else {}),
        'kind': 'notification', 'head': head,
        'reason': 'state_mismatch' if entry['stateMismatch'] else
                  row.get('lastReason') or event.get('reason') or entry['state'],
        'baselineOk': bool(baseline and captured.get('baselineSha') == baseline
                           and captured.get('changeHeadSha') == (head or None)
                           and captured.get('worktreeHead') == (attempt.get('worktree') or {}).get('head')),
        'authorizationOk': bool(paired and auth and auth['deadlineAt'] > at
                                and auth['repo'] == entry['repo']
                                and auth['runtimeId'] == attempt['runtimeId']
                                and auth['authId'] == row['authId'] == captured.get('authId')
                                and not status['stops']),
        # A resume consumes its original start; M2 has no meter for custom budgets.
        'budgetOk': bool(auth and auth['budget'] is None
                         and auth['startsUsed'] <= auth['maxStarts']
                         and row.get('reservation') == 'held' and row.get('counted')),
    }
    if not ledger_aligned:
        return item
    if entry['state'] == 'ReadyForReview':
        if head and change.get('risk') == 'low':
            try:
                ready = evidence.status(root, entry['taskKey'])['attempts'][-1]
                if ready['attemptId'] == attempt['attemptId'] and ready['gates']['readyForReview']['ok']:
                    item['kind'] = 'review'
                    item['verificationCommand'] = ops._latest_verification_summary(ready, head)['command']
            except (ValueError, OSError):
                item['reason'] = 'evidence_unavailable'
    elif entry['state'] == 'Accepted':
        # Accepted-pending-delivery items get their own stream: they are not
        # pending review, but they do need a delivery entry and merge state.
        item['kind'] = 'delivery'
        item['delivery'] = _delivery(entry, attempt, head)
    elif entry['state'] == 'NeedsDecision' and paired \
            and event.get('reason') == 'decision_requested':
        options = detail.get('options') or []
        deadline = detail.get('validUntil') or auth.get('deadlineAt', 0)
        if deadline <= at:
            item['reason'] = 'decision_expired'
        elif len(set(options)) >= 2 and detail.get('question'):
            card = detail.get('card') or {}
            item['kind'] = 'decision'
            item['decision'] = {
                **{name: card.get(name, '') for name in (
                    'type', 'impact', 'recommended', 'consequence', 'evidence',
                    'rollback', 'reversibility')},
                'comparison': card.get('comparison', {}),
                'key': _digest(detail['question'], options, card),
                'question': detail['question'], 'options': options, 'validUntil': deadline,
            }
    return item


def _snapshot(roots, history, at):
    sources = [(root, ops.collect_status(root)) for root in roots]
    runs, items, targets, grants = [], [], {}, {}
    stops = []
    for root, source in sources:
        status = source['scheduler']['status'] or {}
        auth = status.get('authorization')
        repo = (auth or {}).get('repo', '')
        project = _project_label(repo, (auth or {}).get('providerIdentity'))
        stops.extend({'repo': repo, 'project': project, 'code': stop.get('code', ''),
                      'scope': stop.get('scope', ''), 'target': stop.get('target', ''),
                      'reason': stop.get('reason', ''),
                      'triggeredAt': stop.get('triggeredAt')}
                     for stop in status.get('stops', []))
        if auth:
            runs.append({**{key: auth[key] for key in
                            ('repo', 'startsUsed', 'maxStarts', 'deadlineAt')},
                         'project': project,
                         'paused': bool(status['stops'])})
            if auth['deadlineAt'] > at and not status['stops']:
                grants[auth['authId']] = auth
    # Pin the set shown in the scope preview, not just the clicked task.
    revision = _digest(sorted(grants), len(history))
    revoked = {event['revokes'] for event in history if 'revokes' in event}
    policies = [dict(event, revoked=event['id'] in revoked) for event in history
                if event.get('scope') in ('project', 'all', 'deny')]
    for root, source in sources:
        for entry in source['tasks']:
            item = _item(root, entry, source['scheduler']['status'] or {}, revision, at)
            row = entry['scheduler'] or {}
            attempt = entry['ledger'] or {}
            targets[item['id']] = (root, row.get('attemptId') or attempt.get('attemptId'),
                                   row.get('authId'))
            items.append(item)
    reports = []
    for root, source in sources:
        # A report failure must not take down the whole snapshot; the overview
        # simply shows no morning-report section for that root.
        try:
            markdown = ops.morning_report(root, at=at, status=source)
        except (ValueError, OSError, KeyError, TypeError):
            continue
        auth = ((source['scheduler']['status'] or {}).get('authorization')) or {}
        repo = auth.get('repo') or ''
        reports.append({'repo': repo,
                        'project': _project_label(repo, auth.get('providerIdentity')),
                        'markdown': markdown})
    goals = []
    for root, source in sources:
        auth = ((source['scheduler']['status'] or {}).get('authorization')) or {}
        repo = auth.get('repo') or ''
        try:
            summary = goals_module.project_summary(root, repo=repo or None)
        except (ValueError, OSError, KeyError, TypeError):
            continue
        goals.append({**summary, 'repo': repo or summary.get('repo') or '',
                      'project': _project_label(
                          repo or summary.get('repo') or '',
                          auth.get('providerIdentity'))})
    return {'runs': runs, 'items': items, 'policies': policies, 'stops': stops,
            'goals': goals,
            'report': {'generatedAt': at, 'reports': reports}}, targets, grants


def _repo_roots(roots, at):
    """repo id -> state dir, from the scheduler authorization or goals tag."""
    mapping = {}
    for root in roots:
        try:
            store = ops._store(root, at=at)
            auth = store.authorization() if store is not None else None
        except (ValueError, OSError, KeyError, TypeError):
            auth = None
        repo = (auth or {}).get('repo')
        if not repo:
            try:
                repo = goals_module.stored_repo(root)
            except (goals_module.GoalsError, OSError, ValueError):
                repo = None
        if repo:
            mapping.setdefault(repo, root)
    return mapping


def _ready(item):
    return all(item[key] for key in ('baselineOk', 'authorizationOk', 'budgetOk'))


def _matching(policies, key, grant, at):
    return [p for p in policies if not p['revoked'] and p['expiresAt'] > at
            and p['key'] == key and grant in p['grants']]


def _apply(roots, request, history, now):
    at = now()
    view, targets, grants = _snapshot(roots, history, at)
    action = request['action']
    policies = view['policies']
    if action == 'revoke':
        require(any(p['id'] == request['id'] and not p['revoked'] for p in policies),
                'policy_not_active')
        return {'revokes': request['id'], 'at': at}
    if action == 'goals-save':
        # AE-14: append one goals version for the named project. The goals
        # store never feeds admission; it only annotates future comparisons.
        repo = request.get('repo')
        require(isinstance(repo, str) and repo.strip(), 'goals_repo_required')
        root = _repo_roots(roots, at).get(repo)
        require(root is not None, 'project_not_found', repo)
        try:
            goals_module.save(root, request.get('goals'), at=at,
                              actor='operator', repo=repo)
        except goals_module.GoalsError as error:
            raise ops.OpsError(error.code, error.detail) from error
        return None
    items = {item['id']: item for item in view['items']}
    if action == 'review':
        item = items.get(request['id'])
        require(item and item['kind'] == 'review', 'stale_review')
        root, attempt, _ = targets[item['id']]
        ops.record_review(root, attempt, verdict=request['verdict'], reviewer='operator',
                          reviewed_head=item['head'], at=at)
        return None

    decisions = [item for item in items.values() if item['kind'] == 'decision']
    event = None
    if action == 'decide':
        ids = request['ids']
        scope = request['scope']
        choice = request['choice']
        require(request.get('confirmed') is True and scope in ('once', 'project', 'all', 'deny'),
                'confirmation_required')
        require(isinstance(ids, list) and all(isinstance(i, str) for i in ids), 'invalid_selection')
        selected = [item for item in decisions if item['id'] in ids]
        require(selected and len(selected) == len(ids)
                and len({item['decision']['key'] for item in selected}) == 1,
                'stale_decision')
        card = selected[0]['decision']
        require(choice in card['options'] and any(map(_ready, selected)), 'decision_not_ready')
        repos = {item['repo'] for item in selected}
        require(scope != 'project' or len(repos) == 1, 'project_scope_mismatch')
        selected_grants = {targets[i['id']][2] for i in selected}
        allowed = {key: auth for key, auth in grants.items()
                   if scope in ('all', 'deny') or key in selected_grants}
        event = {'id': _digest(ids, choice, scope), 'version': len(history) + 1,
                 'at': at, 'ids': ids, 'key': card['key'], 'question': card['question'],
                 'scope': scope, 'choice': choice, 'grants': sorted(allowed),
                 'projects': sorted({auth['repo'] for auth in allowed.values()}),
                 'expiresAt': min([item['decision']['validUntil'] for item in selected]
                                  + [auth['deadlineAt'] for auth in allowed.values()])}
        if scope == 'deny':
            return event
        for grant in selected_grants:
            require(not any(p['scope'] == 'deny' and p['choice'] == choice
                            for p in _matching(policies, card['key'], grant, at)), 'policy_denied')
    else:
        require(action == 'recheck', 'unknown_action')
        selected = [i for i in decisions if _matching(
            policies, i['decision']['key'], targets[i['id']][2], at)]

    applied = []
    for original in selected:
        # Re-read each task independently; a stale sibling never borrows a good check.
        at = now()
        root, attempt, grant = targets[original['id']]
        source = ops.collect_status(root)
        entry = next((e for e in source['tasks']
                      if (e['scheduler'] or {}).get('attemptId') == attempt), None)
        if not entry:
            continue
        item = _item(root, entry, source['scheduler']['status'] or {},
                     _digest(sorted(grants), len(history)), at)
        if item['id'] != original['id'] or item['kind'] != 'decision' or not _ready(item):
            continue
        matching = _matching(policies, item['decision']['key'], grant, at)
        denied = {p['choice'] for p in matching if p['scope'] == 'deny'}
        if event:
            if event['expiresAt'] <= at:
                continue
            actor = 'operator'
        else:
            choices = {p['choice'] for p in matching if p['scope'] != 'deny'}
            if len(choices) != 1 or choices & denied:
                continue
            choice = choices.pop()
            actor = 'policy:' + next(p['id'] for p in matching if p['choice'] == choice)
        try:
            ops.decide(root, attempt, choice=choice, decided_by=actor, at=at)
        except ops.OpsError:
            # A sibling can change between the re-read and commit; leave it
            # pending, keep already-applied items, and still record history.
            continue
        applied.append(item['id'])
    if event:
        require(applied, 'decision_not_ready')
        event['applied'] = applied
    return event


def _repo_identity_readonly(root):
    """(repo, providerIdentity) from the scheduler DB without a write txn."""
    database = root / scheduler.STORE_RELATIVE
    if not database.is_file() or database.is_symlink():
        return None, None
    try:
        uri = database.resolve().as_uri() + '?mode=ro'
        with closing(sqlite3.connect(uri, uri=True)) as db:
            row = db.execute(
                "SELECT repo, provider_identity FROM authorizations "
                "WHERE status = 'active' ORDER BY granted_at DESC LIMIT 1"
            ).fetchone()
    except (sqlite3.Error, OSError, ValueError):
        return None, None
    if row is None:
        return None, None
    try:
        identity = json.loads(row[1]) if row[1] else None
    except ValueError:
        identity = None
    return row[0], identity


def _goals_index(roots):
    """Cheap per-project goals presence for the sidebar icon; no ledger scan."""
    entries = []
    for root in roots:
        repo, identity = _repo_identity_readonly(root)
        try:
            stored = goals_module.stored_repo(root)
        except (goals_module.GoalsError, OSError, ValueError):
            stored = None
        repo = repo or stored
        if not repo:
            continue
        if stored is not None and repo != stored:
            document = None
        else:
            try:
                document = goals_module.current(root)
            except goals_module.GoalsError:
                document = None
        goals = (document or {}).get('goals') or []
        entries.append({
            'repo': repo,
            'project': _project_label(repo, identity),
            'goalsVersion': (document or {}).get('version'),
            'goalCount': len(goals),
            'deferredCount': sum(1 for goal in goals if goal.get('deferred')),
        })
    return entries


def execute(state_dirs, request, *, now=ops.lifecycle.now_ms):
    roots = list(dict.fromkeys(ops.state_root(path) for path in state_dirs))
    require(roots and all(root.is_dir() for root in roots), 'state_dir_missing')
    action = request['action']
    if action == 'goals-index':
        return _goals_index(roots)
    if action == 'pause':
        for root in roots:
            if ops._store(root) is not None:
                ops.pause(root, scope='global', reason='decision_center', at=now())
    # The first configured state directory owns the shared, append-only history.
    path = roots[0] / 'decision-center.sqlite3'
    writing = action not in ('snapshot', 'pause')
    if not writing and not path.exists():
        return _snapshot(roots, [], now())[0]
    with closing(sqlite3.connect(path)) as db, db:
        if writing:
            db.execute('CREATE TABLE IF NOT EXISTS history (event TEXT NOT NULL)')
            db.execute('BEGIN IMMEDIATE')
        history = [json.loads(row[0]) for row in db.execute('SELECT event FROM history ORDER BY rowid')]
        if writing:
            event = _apply(roots, request, history, now)
            if event:
                db.execute('INSERT INTO history VALUES (?)', (json.dumps(event),))
                history.append(event)
        return _snapshot(roots, history, now())[0]


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--state-dir', action='append', required=True)
    parser.add_argument('--request', required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(execute(args.state_dir, json.loads(args.request))))
    except (ValueError, KeyError, TypeError, OSError, sqlite3.Error) as exc:
        sys.exit(str(exc))
