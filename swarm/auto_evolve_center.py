"""Cross-project decision center. Only explicit commands mutate the M2 stores."""

import argparse
import hashlib
import json
import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

import auto_evolve_evidence as evidence
import auto_evolve_goals as goals_module
import auto_evolve_ops as ops
import auto_evolve_scheduler as scheduler
from auto_evolve_ops import require

DEFAULT_TICK_EVENTS_LIMIT = 50
MAX_TICK_EVENTS_LIMIT = 200
DEFAULT_DECISION_RECORDS_LIMIT = 100
MAX_DECISION_RECORDS_LIMIT = 200
MAX_PLAN_SNAPSHOTS_PER_ROOT = 5
DEFAULT_TICK_LOG_LINES = 200
MAX_TICK_LOG_LINES = 500
MAX_TICK_LOG_BYTES = 256 * 1024

_PATH_KEYS = frozenset({
    'snapshotPath', 'stateDir', 'archiveDir', 'workDir', 'issueBrief', 'store', 'path',
})


def _sanitize_detail(value):
    """Strip host filesystem paths from nested JSON before returning to UI."""
    if isinstance(value, dict):
        return {
            key: _sanitize_detail(item)
            for key, item in value.items()
            if key not in _PATH_KEYS
        }
    if isinstance(value, list):
        return [_sanitize_detail(item) for item in value]
    return value


def _latest_pool_admissions(root):
    """Read-only poolId -> {admitted, observedAt, snapshotName} from latest snapshot."""
    path = goals_module.latest_snapshot_path(root)
    if path is None:
        return {}
    try:
        document = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    if not isinstance(document, dict):
        return {}
    snapshot = document.get('snapshot') if isinstance(document.get('snapshot'), dict) else document
    quota = (snapshot.get('quotaDecision') or {}) if isinstance(snapshot, dict) else {}
    pools = quota.get('poolSnapshots') if isinstance(quota, dict) else None
    result = {}
    if isinstance(pools, dict):
        for pool_id, entry in pools.items():
            if not isinstance(entry, dict):
                continue
            admission = entry.get('admission') if isinstance(entry.get('admission'), dict) else {}
            admitted = admission.get('status') == 'admitted' and entry.get('isStale') is not True
            observed = entry.get('observedAt')
            result[pool_id] = {
                'admitted': admitted,
                'observedAt': observed if isinstance(observed, (int, float)) else None,
                'snapshotName': path.name,
            }
    return result


def _reconcile_summary(detail):
    settled = detail.get('settled') if isinstance(detail.get('settled'), list) else []
    reconciled = detail.get('reconciled') if isinstance(detail.get('reconciled'), list) else []
    parts = []
    if settled:
        parts.append('%d settled' % len(settled))
    if reconciled:
        errors = sum(1 for row in reconciled if isinstance(row, dict) and row.get('error'))
        if errors:
            parts.append('%d reconciled (%d errors)' % (len(reconciled), errors))
        else:
            parts.append('%d reconciled' % len(reconciled))
    return ', '.join(parts)


def _normalize_tick_event(root, repo, project, row):
    seq, at, kind, attempt_id, detail_raw = row
    try:
        detail = json.loads(detail_raw) if detail_raw else {}
    except ValueError:
        detail = {}
    if not isinstance(detail, dict):
        detail = {}
    issue = detail.get('issue') if isinstance(detail.get('issue'), int) else None
    pool_id = detail.get('poolId') if isinstance(detail.get('poolId'), str) else ''
    mode = 'scheduler'
    action = 'event'
    reason = ''
    reconcile_summary = ''

    if kind == 'tick':
        mode = str(detail.get('mode') or 'execute')
        raw_action = str(detail.get('action') or 'no_launch')
        action = raw_action if raw_action in (
            'launched', 'reconciled', 'paused', 'no_launch', 'resumed', 'failed'
        ) else 'event'
        reason = str(detail.get('reason') or '')
        stop = detail.get('stop') if isinstance(detail.get('stop'), dict) else {}
        if not pool_id and stop.get('scope') == 'pool' and isinstance(stop.get('target'), str):
            pool_id = stop['target']
        reconcile_summary = _reconcile_summary(detail)
    elif kind in ('paused', 'additional-stop'):
        action = 'paused'
        stop = detail.get('stop') if isinstance(detail.get('stop'), dict) else detail
        reason = str(stop.get('code') or stop.get('reason') or kind)
        if not pool_id and stop.get('scope') == 'pool' and isinstance(stop.get('target'), str):
            pool_id = stop['target']
    elif kind == 'resumed':
        action = 'resumed'
        reason = str(detail.get('reason') or detail.get('code') or 'resumed')
        if not pool_id and detail.get('scope') == 'pool' and isinstance(detail.get('target'), str):
            pool_id = detail['target']
    elif kind == 'settled':
        target_state = str(detail.get('to') or '')
        action = 'failed' if target_state in ('Failed', 'Rejected', 'Blocked', 'Unconfirmed') else 'reconciled'
        reason = str(detail.get('reason') or target_state or 'settled')
        frm = detail.get('from')
        if frm and target_state:
            reconcile_summary = '%s -> %s' % (frm, target_state)
    elif kind in ('reserved', 'started'):
        action = 'launched'
        reason = str(detail.get('reason') or kind)
    elif kind == 'aborted':
        action = 'no_launch'
        reason = str(detail.get('reason') or 'aborted')
    elif kind == 'authorization-expired':
        action = 'paused'
        reason = 'authorization_expired'
    elif kind == 'authorization_revoked':
        action = 'paused'
        reason = 'authorization_revoked'
    elif kind == 'authorization_runtime_rebound':
        action = 'resumed'
        reason = 'runtime_rebound'
    else:
        reason = str(detail.get('reason') or kind)

    return {
        'id': _digest(str(root), seq, at, kind),
        'repo': repo,
        'project': project,
        'at': int(at) if isinstance(at, (int, float)) else 0,
        'mode': mode,
        'action': action,
        'kind': kind,
        'reason': reason,
        'issue': issue,
        'poolId': pool_id,
        'attemptId': attempt_id or (detail.get('attemptId') if isinstance(detail.get('attemptId'), str) else '') or '',
        'reconcileSummary': reconcile_summary,
        'detail': _sanitize_detail(detail),
    }


def _read_tick_events(roots, sources, limit=DEFAULT_TICK_EVENTS_LIMIT):
    """Read recent scheduler events across all roots without opening a write txn."""
    cap = max(1, min(int(limit), MAX_TICK_EVENTS_LIMIT))
    events = []
    for root, source in sources:
        database = root / scheduler.STORE_RELATIVE
        if not database.is_file() or database.is_symlink():
            continue
        status = source['scheduler']['status'] or {}
        auth = status.get('authorization') or {}
        repo = auth.get('repo') or ''
        project = _project_label(repo, auth.get('providerIdentity'))
        try:
            uri = database.resolve().as_uri() + '?mode=ro'
            with closing(sqlite3.connect(uri, uri=True)) as db:
                rows = db.execute(
                    'SELECT seq, at, kind, attempt_id, detail FROM events '
                    'ORDER BY seq DESC LIMIT ?',
                    (cap,),
                ).fetchall()
        except (sqlite3.Error, OSError, ValueError):
            continue
        for row in rows:
            events.append(_normalize_tick_event(root, repo, project, row))
    events.sort(key=lambda item: (item['at'], item['id']), reverse=True)
    return events[:cap]


def _clip_summary(text, limit=200):
    """Sanitize a short UI summary string; strip control chars and cap length."""
    if not isinstance(text, str):
        return ''
    cleaned = ' '.join(text.split())
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[:limit - 1] + '…'


def _first_reason_code(reasons):
    if not isinstance(reasons, list):
        return ''
    for entry in reasons:
        if isinstance(entry, dict) and isinstance(entry.get('code'), str) and entry['code'].strip():
            return entry['code'].strip()
        if isinstance(entry, str) and entry.strip():
            return entry.strip()
    return ''


def _recent_plan_snapshot_paths(root, limit=MAX_PLAN_SNAPSHOTS_PER_ROOT):
    """Newest non-symlink snapshot-*.json files under root, newest first."""
    candidates = []
    for path in Path(root).glob('snapshot-*.json'):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            mtime = path.stat().st_mtime
        except OSError:
            continue
        candidates.append((mtime, path.name, path))
    candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [item[2] for item in candidates[:limit]]


def _plan_decision_records_for_file(root, repo, project, path):
    """Extract sanitized per-item facts from one frozen plan snapshot.

    Never infers per-issue skip reasons when only summary counts exist: legacy
    or summary-only snapshots emit a single `summary_only_unknown` record.
    """
    try:
        document = json.loads(path.read_text())
    except (OSError, ValueError):
        return []
    if not isinstance(document, dict):
        return []
    plan = document.get('plan')
    if not isinstance(plan, dict):
        return []
    snapshot = document.get('snapshot') if isinstance(document.get('snapshot'), dict) else {}
    raw_at = plan.get('at')
    if not isinstance(raw_at, (int, float)):
        raw_at = snapshot.get('at')
    at = int(raw_at) if isinstance(raw_at, (int, float)) else 0
    plan_digest = plan.get('planDigest') if isinstance(plan.get('planDigest'), str) else ''
    plan_status = plan.get('status') if isinstance(plan.get('status'), str) else ''
    evidence_id = plan_digest or path.name
    evidence_ref = {
        'kind': 'plan',
        'id': evidence_id,
        'at': at,
        'snapshotName': path.name,
        **({'planDigest': plan_digest} if plan_digest else {}),
        **({'planStatus': plan_status} if plan_status else {}),
    }

    records = []
    recommended = plan.get('recommended')
    recommended_issue = None
    if isinstance(recommended, dict) and isinstance(recommended.get('issue'), int):
        recommended_issue = recommended['issue']
        rec_reason = (recommended.get('reason')
                      if isinstance(recommended.get('reason'), str) and recommended['reason'].strip()
                      else 'plan_recommended')
        agent = recommended.get('agent') if isinstance(recommended.get('agent'), str) else ''
        pool_id = recommended.get('poolId') if isinstance(recommended.get('poolId'), str) else ''
        via_parts = [part for part in (agent, pool_id) if part]
        summary = ('Plan recommended #%d (%s)' % (recommended_issue, ' / '.join(via_parts))
                   if via_parts else 'Plan recommended #%d' % recommended_issue)
        records.append({
            'id': _digest(str(root), 'plan', evidence_id, recommended_issue, 'plan_recommended', rec_reason, at),
            'source': 'plan',
            'at': at,
            'repo': repo,
            'project': project,
            'issue': recommended_issue,
            'title': _clip_summary(recommended.get('title')),
            'attemptId': '',
            'action': 'plan_recommended',
            'reasonCode': rec_reason,
            'summary': _clip_summary(summary),
            'evidenceRef': evidence_ref,
        })

    items = plan.get('items')
    has_item_facts = isinstance(items, list)
    if has_item_facts:
        for entry in items:
            if not isinstance(entry, dict) or not isinstance(entry.get('issue'), int):
                continue
            issue_num = entry['issue']
            state = entry.get('state') if isinstance(entry.get('state'), str) else ''
            reasons = entry.get('reasons') if isinstance(entry.get('reasons'), list) else []
            if issue_num == recommended_issue and state == 'eligible' and not reasons:
                continue
            reason_code = _first_reason_code(reasons) or 'unknown'
            if state == 'excluded':
                action = 'skipped'
            elif state == 'waiting':
                action = 'waiting'
            elif state == 'eligible':
                action = 'waiting' if reason_code == 'launch_hold' else 'skipped'
            else:
                action = 'unknown'
            extra = len(reasons) - 1 if len(reasons) > 1 else 0
            summary = reason_code if extra <= 0 else '%s (+%d more)' % (reason_code, extra)
            records.append({
                'id': _digest(str(root), 'plan', evidence_id, issue_num, action, reason_code, at),
                'source': 'plan',
                'at': at,
                'repo': repo,
                'project': project,
                'issue': issue_num,
                'title': _clip_summary(entry.get('title')),
                'attemptId': '',
                'action': action,
                'reasonCode': reason_code,
                'summary': _clip_summary(summary),
                'evidenceRef': evidence_ref,
            })

    duplicates = plan.get('duplicates')
    if isinstance(duplicates, list):
        for dup in duplicates:
            if not isinstance(dup, dict) or not isinstance(dup.get('issue'), int):
                continue
            issue_num = dup['issue']
            reason_code = (dup.get('reason')
                           if isinstance(dup.get('reason'), str) and dup['reason'].strip()
                           else 'duplicate_candidate')
            records.append({
                'id': _digest(str(root), 'plan', evidence_id, issue_num, 'skipped', reason_code, at),
                'source': 'plan',
                'at': at,
                'repo': repo,
                'project': project,
                'issue': issue_num,
                'title': _clip_summary(dup.get('title')),
                'attemptId': '',
                'action': 'skipped',
                'reasonCode': reason_code,
                'summary': _clip_summary(reason_code),
                'evidenceRef': evidence_ref,
            })

    if not has_item_facts:
        counts = plan.get('counts') if isinstance(plan.get('counts'), dict) else {}
        excluded_count = counts.get('excluded') if isinstance(counts.get('excluded'), int) else 0
        waiting_count = counts.get('waiting') if isinstance(counts.get('waiting'), int) else 0
        dup_count = counts.get('duplicates') if isinstance(counts.get('duplicates'), int) else 0
        if excluded_count > 0 or waiting_count > 0 or dup_count > 0:
            records.append({
                'id': _digest(str(root), 'plan', evidence_id, None, 'unknown', 'summary_only_unknown', at),
                'source': 'plan',
                'at': at,
                'repo': repo,
                'project': project,
                'issue': None,
                'title': '',
                'attemptId': '',
                'action': 'unknown',
                'reasonCode': 'summary_only_unknown',
                'summary': _clip_summary(
                    'Summary counts only (excluded=%d, waiting=%d, duplicates=%d); per-issue reasons unknown'
                    % (excluded_count, waiting_count, dup_count)
                ),
                'evidenceRef': evidence_ref,
            })

    plan_reasons = plan.get('reasons') if isinstance(plan.get('reasons'), list) else []
    if plan_reasons and recommended_issue is None:
        reason_code = _first_reason_code(plan_reasons) or 'unknown'
        action = 'paused' if plan_status == 'blocked' else 'waiting'
        records.append({
            'id': _digest(str(root), 'plan', evidence_id, None, action, reason_code, at),
            'source': 'plan',
            'at': at,
            'repo': repo,
            'project': project,
            'issue': None,
            'title': '',
            'attemptId': '',
            'action': action,
            'reasonCode': reason_code,
            'summary': _clip_summary(reason_code),
            'evidenceRef': evidence_ref,
        })

    return records


def _scheduler_decision_records(ticks):
    """Project normalized scheduler tick events into unified decision records."""
    records = []
    for tick in ticks:
        raw_action = tick.get('action')
        action = raw_action if raw_action in (
            'launched', 'paused', 'resumed', 'no_launch', 'failed', 'reconciled'
        ) else 'unknown'
        reason_code = tick.get('reason') or tick.get('kind') or 'unknown'
        parts = []
        if tick.get('reconcileSummary'):
            parts.append(str(tick['reconcileSummary']))
        if tick.get('poolId'):
            parts.append('pool %s' % tick['poolId'])
        summary = ' · '.join(parts) if parts else reason_code
        tick_id = tick.get('id') or ''
        records.append({
            'id': _digest('scheduler', tick_id, action, reason_code),
            'source': 'scheduler',
            'at': tick.get('at') or 0,
            'repo': tick.get('repo') or '',
            'project': tick.get('project') or '',
            'issue': tick.get('issue') if isinstance(tick.get('issue'), int) else None,
            'title': '',
            'attemptId': tick.get('attemptId') or '',
            'action': action,
            'reasonCode': reason_code,
            'summary': _clip_summary(summary),
            'evidenceRef': {
                'kind': 'tick',
                'id': tick_id,
                'at': tick.get('at') or 0,
                'tickEventId': tick_id,
            },
        })
    return records


def _read_decision_records(roots, sources, ticks, limit=DEFAULT_DECISION_RECORDS_LIMIT):
    """Combine sanitized per-item plan facts and scheduler tick facts, bounded."""
    cap = max(1, min(int(limit), MAX_DECISION_RECORDS_LIMIT))
    records = _scheduler_decision_records(ticks)
    for root, source in sources:
        status = source['scheduler']['status'] or {}
        auth = status.get('authorization') or {}
        repo = auth.get('repo') or ''
        project = _project_label(repo, auth.get('providerIdentity'))
        for path in _recent_plan_snapshot_paths(root):
            records.extend(_plan_decision_records_for_file(root, repo, project, path))
    records.sort(
        key=lambda item: (item['at'], 1 if item['source'] == 'scheduler' else 0, item['id']),
        reverse=True,
    )
    return records[:cap]


def _read_tick_log(tick_log_path, lines=DEFAULT_TICK_LOG_LINES):
    """Tail a trusted host-configured tick log file; never reveals its path."""
    if not tick_log_path:
        return {
            'configured': False,
            'available': False,
            'truncated': False,
            'updatedAt': None,
            'error': None,
            'entries': [],
        }
    cap = max(1, min(int(lines), MAX_TICK_LOG_LINES))
    path = Path(tick_log_path)
    if not path.is_absolute():
        return {
            'configured': True,
            'available': False,
            'truncated': False,
            'updatedAt': None,
            'error': 'tick_log_path_not_absolute',
            'entries': [],
        }
    if path.is_symlink():
        return {
            'configured': True,
            'available': False,
            'truncated': False,
            'updatedAt': None,
            'error': 'tick_log_symlink_refused',
            'entries': [],
        }
    if not path.is_file():
        return {
            'configured': True,
            'available': False,
            'truncated': False,
            'updatedAt': None,
            'error': 'tick_log_not_found',
            'entries': [],
        }
    try:
        stat = path.stat()
        size = stat.st_size
        truncated = size > MAX_TICK_LOG_BYTES
        with path.open('rb') as handle:
            if truncated:
                handle.seek(size - MAX_TICK_LOG_BYTES)
            raw_bytes = handle.read(MAX_TICK_LOG_BYTES)
    except OSError:
        return {
            'configured': True,
            'available': False,
            'truncated': False,
            'updatedAt': None,
            'error': 'tick_log_read_failed',
            'entries': [],
        }
    text = raw_bytes.decode('utf-8', errors='replace')
    all_lines = text.splitlines()
    if truncated and all_lines:
        # First line after seeking into the middle of the file may be partial.
        all_lines = all_lines[1:]
    if len(all_lines) > cap:
        truncated = True
        tail = all_lines[-cap:]
    else:
        tail = all_lines
    start_line = max(1, len(all_lines) - len(tail) + 1)
    entries = []
    for offset, raw_line in enumerate(tail):
        stripped = raw_line.strip()
        parsed = None
        if stripped.startswith('{') and stripped.endswith('}'):
            try:
                candidate = json.loads(stripped)
                if isinstance(candidate, dict):
                    parsed = _sanitize_detail(candidate)
            except ValueError:
                parsed = None
        entries.append({
            'lineNumber': start_line + offset,
            'raw': raw_line[:4000],
            'parsed': parsed,
        })
    return {
        'configured': True,
        'available': True,
        'truncated': truncated,
        'updatedAt': int(stat.st_mtime * 1000),
        'error': None,
        'entries': entries,
    }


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
        pool_admissions = _latest_pool_admissions(root)
        active_stops = status.get('stops', [])
        has_other_global_stop = any(
            s.get('scope') == 'global'
            and not (
                s.get('code') == 'config_mismatch'
                and s.get('reason') == scheduler.RUNTIME_MISMATCH_STOP_REASON
            )
            for s in active_stops
        )
        for stop in active_stops:
            entry = {'repo': repo, 'project': project, 'code': stop.get('code', ''),
                     'scope': stop.get('scope', ''), 'target': stop.get('target', ''),
                     'reason': stop.get('reason', ''),
                     'triggeredAt': stop.get('triggeredAt')}
            if entry['scope'] == 'pool' and entry['target']:
                pool_state = pool_admissions.get(entry['target'])
                if pool_state is not None:
                    entry['poolAdmitted'] = pool_state['admitted']
                    entry['poolObservedAt'] = pool_state['observedAt']
                else:
                    entry['poolAdmitted'] = False
                    entry['poolObservedAt'] = None
            elif (entry['scope'] == 'global'
                  and entry['code'] == 'config_mismatch'
                  and entry['reason'] == scheduler.RUNTIME_MISMATCH_STOP_REASON
                  and not has_other_global_stop
                  and auth and auth['deadlineAt'] > at):
                entry['rebindable'] = True
            stops.append(entry)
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
    ticks = _read_tick_events(roots, sources)
    decision_records = _read_decision_records(roots, sources, ticks)
    return {'runs': runs, 'items': items, 'policies': policies, 'stops': stops,
            'goals': goals, 'ticks': ticks, 'decisionRecords': decision_records,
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


def _apply(roots, request, history, now, *, runtime_id=None,
           expected_provider_identity=None):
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
    if action == 'resume-pool':
        # Controlled pool-level resume (#365): requires explicit confirmation,
        # an active pool stop, a latest snapshot confirming the pool is
        # admitted and non-stale, and a fresh ops.collect_facts + ops.resume
        # recheck. Never bypasses global/repo/user stops or scheduler gates.
        require(request.get('confirmed') is True, 'confirmation_required')
        repo = request.get('repo')
        pool_id = request.get('poolId')
        reason = request.get('reason')
        require(isinstance(repo, str) and repo.strip(), 'resume_repo_required')
        require(isinstance(pool_id, str) and pool_id.strip(), 'resume_pool_required')
        require(isinstance(reason, str) and reason.strip(), 'resume_reason_required')
        root = _repo_roots(roots, at).get(repo)
        require(root is not None, 'project_not_found', repo)
        pool_admissions = _latest_pool_admissions(root)
        pool_state = pool_admissions.get(pool_id)
        require(pool_state is not None and pool_state.get('admitted') is True,
                'pool_not_admitted', pool_id)
        facts = ops.collect_facts(root, at=at)
        result = ops.resume(
            root,
            scope='pool',
            target=pool_id,
            actor='operator',
            reason=reason.strip(),
            recovery_basis='pool_admitted:%s' % pool_state['snapshotName'],
            facts=facts,
            at=at,
        )
        require(result.get('resumed') is True, result.get('reason') or 'no_active_stop', pool_id)
        return None
    if action == 'rebind-runtime':
        # Controlled runtime rebind (#373): requires explicit confirmation,
        # an active global config_mismatch (runtime differs from authorization)
        # stop, and trusted host-supplied runtime_id + expected_provider_identity
        # (never accepted from the renderer request JSON).
        require(request.get('confirmed') is True, 'confirmation_required')
        require(
            not any(
                key in request
                for key in (
                    'runtimeId',
                    'runtime_id',
                    'expectedProviderIdentity',
                    'expected_provider_identity',
                )
            ),
            'untrusted_rebind_input',
        )
        require(isinstance(runtime_id, str) and runtime_id.strip(),
                'runtime_identity_required')
        require(isinstance(expected_provider_identity, dict),
                'authorization_provider_identity_invalid')
        repo = request.get('repo')
        reason = request.get('reason')
        require(isinstance(repo, str) and repo.strip(), 'rebind_repo_required')
        require(isinstance(reason, str) and reason.strip(), 'rebind_reason_required')
        root = _repo_roots(roots, at).get(repo)
        require(root is not None, 'project_not_found', repo)
        store = ops._store(root, required=True, at=at)
        has_mismatch_stop = any(
            stop.get('scope') == 'global'
            and stop.get('code') == 'config_mismatch'
            and stop.get('reason') == scheduler.RUNTIME_MISMATCH_STOP_REASON
            for stop in store.active_stops()
        )
        require(has_mismatch_stop, 'runtime_mismatch_stop_not_active', repo)
        ops.rebind_runtime(
            root,
            runtime_id=runtime_id.strip(),
            actor='operator',
            reason=reason.strip(),
            expected_repo=repo,
            expected_provider_identity=expected_provider_identity,
            at=at,
        )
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


def execute(state_dirs, request, *, now=ops.lifecycle.now_ms, tick_log_path=None,
            runtime_id=None, expected_provider_identity=None):
    roots = list(dict.fromkeys(ops.state_root(path) for path in state_dirs))
    require(roots and all(root.is_dir() for root in roots), 'state_dir_missing')
    action = request['action']
    if action == 'goals-index':
        return _goals_index(roots)
    if action == 'tick-log':
        # Never accept a path from the renderer request; only the trusted
        # host-configured --tick-log argument is read.
        lines = request.get('lines', DEFAULT_TICK_LOG_LINES)
        require(isinstance(lines, int) and not isinstance(lines, bool)
                and 1 <= lines <= MAX_TICK_LOG_LINES, 'invalid_tick_log_lines')
        return _read_tick_log(tick_log_path, lines=lines)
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
            event = _apply(
                roots, request, history, now,
                runtime_id=runtime_id,
                expected_provider_identity=expected_provider_identity,
            )
            if event:
                db.execute('INSERT INTO history VALUES (?)', (json.dumps(event),))
                history.append(event)
        return _snapshot(roots, history, now())[0]


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--state-dir', action='append', required=True)
    parser.add_argument('--request', required=True)
    parser.add_argument('--tick-log', default=None)
    parser.add_argument('--runtime-id', default=None)
    parser.add_argument('--expected-provider-identity', default=None)
    args = parser.parse_args()
    try:
        expected_identity = (
            json.loads(args.expected_provider_identity)
            if args.expected_provider_identity else None
        )
        print(json.dumps(execute(
            args.state_dir,
            json.loads(args.request),
            tick_log_path=args.tick_log,
            runtime_id=args.runtime_id,
            expected_provider_identity=expected_identity,
        )))
    except (ValueError, KeyError, TypeError, OSError, sqlite3.Error) as exc:
        sys.exit(str(exc))
