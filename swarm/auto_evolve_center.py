"""Cross-project decision center. Only explicit commands mutate the M2 stores."""

import argparse
import hashlib
import json
import os
import sqlite3
import sys
import time
import uuid
from contextlib import closing
from pathlib import Path

import auto_evolve_capacity as capacity_policy
import auto_evolve_delivery_launch as delivery_launch
import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_evidence as evidence
import auto_evolve_goals as goals_module
import auto_evolve_goals_planner as goals_planner
import auto_evolve_goals_runner as goals_runner
import auto_evolve_lifecycle as lifecycle
import auto_evolve_live_config as live_config
import auto_evolve_merge_train_view as merge_train_view
import auto_evolve_ops as ops
import auto_evolve_plan as planner
import auto_evolve_project_policy as project_policy
import auto_evolve_scheduler as scheduler
import auto_evolve_taskflow as taskflow
from auto_evolve_ops import require

DEFAULT_TICK_EVENTS_LIMIT = 50
MAX_TICK_EVENTS_LIMIT = 200
DEFAULT_DECISION_RECORDS_LIMIT = 100
MAX_DECISION_RECORDS_LIMIT = 200
MAX_PLAN_SNAPSHOTS_PER_ROOT = 5
DEFAULT_TICK_LOG_LINES = 200
MAX_TICK_LOG_LINES = 500
MAX_TICK_LOG_BYTES = 256 * 1024
HOUR_MS = 3_600_000
RENEW_DEFAULT_DURATION_HOURS = 12
RENEW_MAX_DURATION_HOURS = int(scheduler.AUTHORIZATION_MAX_MS // HOUR_MS)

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


def _latest_snapshot(root, counts=None):
    try:
        path = goals_module.latest_snapshot_path(root)
        if counts is not None:
            counts['filesScanned'] += 1
        if path is not None:
            document = json.loads(path.read_text())
            if isinstance(document, dict):
                if counts is not None:
                    counts['filesRead'] += 1
                return document, path.name
    except (OSError, ValueError):
        pass
    return {}, ''


def _snapshot_input(document):
    snapshot = document.get('snapshot')
    return snapshot if isinstance(snapshot, dict) else document


def _pool_admissions(document, snapshot_name):
    """Read-only poolId -> {admitted, observedAt, snapshotName} from the frozen quota."""
    quota = _snapshot_input(document).get('quotaDecision')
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
                'snapshotName': snapshot_name,
            }
    return result


def _launch_agents(path):
    """Read-only allowedAgents/startupAgent from the trusted launch file.

    Only those two display fields ever leave this function; the rest of the
    private launch config (paths, prompts) stays host-local.
    """
    empty = {'configured': False, 'allowedAgents': None, 'startupAgent': None,
             'error': None}
    if not path:
        return empty
    launch_path = Path(path)
    if not launch_path.is_absolute():
        return {**empty, 'error': 'launch_file_not_absolute'}
    if launch_path.is_symlink() or not launch_path.is_file():
        return {**empty, 'error': 'launch_file_unavailable'}
    try:
        document = json.loads(launch_path.read_text())
    except (OSError, ValueError):
        return {**empty, 'error': 'launch_file_invalid'}
    if not isinstance(document, dict):
        return {**empty, 'error': 'launch_file_invalid'}
    allowed = document.get('allowedAgents')
    agents = None
    if isinstance(allowed, list):
        agents = [item.strip() for item in allowed
                  if isinstance(item, str) and item.strip() and item.strip() != '*']
    startup = document.get('startupAgent')
    return {'configured': True, 'allowedAgents': agents,
            'startupAgent': startup.strip() if isinstance(startup, str) and startup.strip()
            else None,
            'error': None}


def _reconcile_error_streaks(repo_events):
    """attemptId -> contiguous recent reconcile-error streak, newest first.

    Events arrive newest first. An attempt's streak only extends through the
    leading run of ticks (from the newest) that report an error for it; the
    first newer tick that reconciles the attempt without an error closes it, so
    an old success never erases a current failure and an old failure never
    reappears after resolution.
    """
    streaks = {}
    closed = set()
    for event in repo_events:
        if event.get('kind') != 'tick':
            continue
        detail = event.get('detail') or {}
        rows = detail.get('reconciled')
        if not isinstance(rows, list):
            continue
        seen, reasons, ids = {}, {}, set()
        for row in rows:
            if not isinstance(row, dict):
                continue
            attempt_id = row.get('attemptId')
            if not (isinstance(attempt_id, str) and attempt_id):
                continue
            ids.add(attempt_id)
            if row.get('error'):
                seen[attempt_id] = str(row['error'])
                recovery = row.get('recovery')
                if isinstance(recovery, dict) and recovery.get('reason'):
                    reasons[attempt_id] = str(recovery['reason'])
        for attempt_id in ids:
            if attempt_id not in seen:
                closed.add(attempt_id)
        for attempt_id, error in seen.items():
            if attempt_id in closed:
                continue
            streak = streaks.get(attempt_id)
            if streak is None:
                streaks[attempt_id] = {'error': error, 'rounds': 1,
                                       'lastAt': event['at'],
                                       'reason': reasons.get(attempt_id, '')}
            else:
                streak['rounds'] += 1
                # Events arrive newest first: the first reason seen is the
                # latest one and older rounds must not overwrite it.
                streak['reason'] = streak.get('reason') or reasons.get(attempt_id, '')
    return streaks


def _project_health(source, repo, project, ticks, pool_admissions, frozen,
                    runtime_id, at):
    """Read-only per-project scheduler vitals for the health banner (#414)."""
    status = (source.get('scheduler') or {}).get('status') or {}
    auth = status.get('authorization')
    occupancy = status.get('occupancy') or {}
    attempts = status.get('attempts') or []
    active_stops = status.get('stops') or []
    terminal = ops.lifecycle.TERMINAL_STATES
    held = [row for row in capacity_policy.held_attempts(attempts)
            if row.get('state') not in terminal]
    by_attempt = {row.get('attemptId'): row for row in attempts}

    repo_events = [event for event in ticks if event.get('repo') == repo]
    tick_events = [event for event in repo_events if event.get('kind') == 'tick']
    last_tick = tick_events[0] if tick_events else None

    held_ids = {row.get('attemptId') for row in held}
    reconcile_errors = []
    for attempt_id, streak in _reconcile_error_streaks(repo_events).items():
        # Only attempts still holding a slot are actionable blockers; a settled
        # attempt must never offer manual takeover.
        if attempt_id not in held_ids:
            continue
        row = by_attempt.get(attempt_id) or {}
        reconcile_errors.append({
            'attemptId': attempt_id,
            'issue': row.get('issue') if isinstance(row.get('issue'), int) else None,
            'taskKey': row.get('taskKey') or '',
            'error': streak['error'],
            'reason': streak.get('reason') or '',
            'lastAt': streak['lastAt'],
            'rounds': streak['rounds'],
        })

    coverage = frozen.get('coverage') or {}
    worktree_coverage = coverage.get('worktrees') or {}
    frozen_auth = frozen.get('authorization') or {}
    limits = frozen_auth.get('concurrency') or {}
    concurrency = None
    if status:
        planned_pool = (frozen_auth.get('schedulerCapacity') or {}).get('poolId')
        quota = frozen.get('quotaDecision') or {}
        if not planned_pool:
            selected = quota.get('selectedCandidateId')
            planned_pool = next((row['poolId'] for row in quota.get('rankedCandidates', [])
                                 if row.get('candidateId') == selected), None)
        concurrency = capacity_policy.capacity(
            (auth or {}).get('scope'), held, limits,
            blocked=ops.unattributed_occupancy(source), pool_id=planned_pool if not held else None)
        pool = (quota.get('poolSnapshots') or {}).get(concurrency['poolId']) or {}
        host_limit = pool.get('maxConcurrency')
        if type(host_limit) is int and host_limit > 0:
            concurrency['maxActive'] = min(concurrency['maxActive'], host_limit)
        if concurrency['currentActive'] >= concurrency['maxActive'] and not concurrency['reason']:
            concurrency['reason'] = 'concurrency_full'
        if last_tick and last_tick['action'] in ('paused', 'no_launch'):
            concurrency['reason'] = last_tick['reason'] or concurrency['reason']
    frozen_worktrees = frozen.get('worktrees')
    active_worktrees = None
    if isinstance(frozen_worktrees, list):
        active_worktrees = sum(
            1 for item in frozen_worktrees
            if isinstance(item, dict) and not item.get('isArchived'))
    worktrees = {
        'active': active_worktrees,
        'total': worktree_coverage.get('totalCount')
        if isinstance(worktree_coverage.get('totalCount'), int) else None,
        'truncated': worktree_coverage.get('truncated')
        if isinstance(worktree_coverage.get('truncated'), bool) else None,
        'snapshotAt': frozen.get('at') if isinstance(frozen.get('at'), (int, float)) else None,
    }

    runtime_aligned = None
    if runtime_id and auth:
        runtime_aligned = auth.get('runtimeId') == runtime_id

    return {
        'repo': repo,
        'project': project,
        'schedulerPresent': bool((source.get('scheduler') or {}).get('present')),
        'lastTickAt': last_tick['at'] if last_tick else None,
        'lastTickAction': last_tick['action'] if last_tick else None,
        'lastTickReason': last_tick['reason'] if last_tick else None,
        'heldSlots': occupancy.get('heldSlots', 0),
        'activeClaims': occupancy.get('activeClaims', 0),
        'heldReservations': occupancy.get('heldReservations', 0),
        'maxActive': (concurrency or limits).get('maxActive'),
        **({'concurrency': concurrency} if concurrency is not None else {}),
        'authorization': ({
            'startsUsed': auth.get('startsUsed'),
            'maxStarts': auth.get('maxStarts'),
            'deadlineAt': auth.get('deadlineAt'),
            'status': auth.get('status'),
        } if auth else None),
        'runtimeAligned': runtime_aligned,
        'pools': pool_admissions,
        'running': [{
            'attemptId': row.get('attemptId') or '',
            'repo': repo,
            'taskKey': row.get('taskKey') or '',
            'issue': row.get('issue') if isinstance(row.get('issue'), int) else None,
            'state': row.get('state') or '',
            'claim': row.get('claim') or '',
            'lastReason': row.get('lastReason') or '',
            'updatedAt': row.get('updatedAt')
            if isinstance(row.get('updatedAt'), (int, float)) else None,
            'everStarted': bool(row.get('everStarted')),
        } for row in held],
        'reconcileErrors': reconcile_errors,
        'stops': len(active_stops),
        'worktrees': worktrees,
    }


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
        stop = detail.get('stop') if isinstance(detail.get('stop'), dict) else detail
        action = 'event' if stop.get('scope') == 'pool' else 'paused'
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
    elif kind == 'authorization_superseded':
        action = 'event'
        reason = 'authorization_renewed'
    else:
        reason = str(detail.get('reason') or kind)

    detail = _sanitize_detail(detail)
    supply = detail.get('candidateSupply')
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
        **({'candidateSupply': supply} if kind == 'tick' and reason == 'no_candidate'
           and isinstance(supply, dict) else {}),
        'detail': detail,
    }


def _read_tick_events(roots, sources, repo_by_root=None, limit=DEFAULT_TICK_EVENTS_LIMIT):
    """Read recent scheduler events across all roots without opening a write txn."""
    cap = max(1, min(int(limit), MAX_TICK_EVENTS_LIMIT))
    events = []
    for root, source in sources:
        database = root / scheduler.STORE_RELATIVE
        if not database.is_file() or database.is_symlink():
            continue
        status = source['scheduler']['status'] or {}
        auth = status.get('authorization') or {}
        # repo_by_root carries the resolved authorization (live or the
        # expired fallback) so tick labels match the snapshot rows.
        mapped = (repo_by_root or {}).get(root)
        if isinstance(mapped, dict):
            repo = mapped.get('repo') or ''
            identity = mapped.get('providerIdentity')
        else:
            repo = mapped or auth.get('repo') or ''
            identity = auth.get('providerIdentity')
        project = _project_label(repo, identity)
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


def _plan_decision_records_for_file(root, repo, project, path, counts=None):
    """Extract sanitized per-item facts from one frozen plan snapshot.

    Never infers per-issue skip reasons when only summary counts exist: legacy
    or summary-only snapshots emit a single `summary_only_unknown` record.
    """
    try:
        document = json.loads(path.read_text())
    except (OSError, ValueError):
        return []
    if counts is not None:
        counts['filesRead'] += 1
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


def _read_decision_records(roots, sources, ticks, limit=DEFAULT_DECISION_RECORDS_LIMIT,
                           counts=None):
    """Combine sanitized per-item plan facts and scheduler tick facts, bounded."""
    cap = max(1, min(int(limit), MAX_DECISION_RECORDS_LIMIT))
    records = _scheduler_decision_records(ticks)
    for root, source in sources:
        status = source['scheduler']['status'] or {}
        auth = status.get('authorization') or {}
        repo = auth.get('repo') or ''
        project = _project_label(repo, auth.get('providerIdentity'))
        paths = _recent_plan_snapshot_paths(root)
        if counts is not None:
            counts['filesScanned'] += len(paths)
        for path in paths:
            records.extend(_plan_decision_records_for_file(
                root, repo, project, path, counts=counts))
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


def _expired_authorization(root, at):
    """Read-only fallback to the latest expired authorization for display."""
    database = root / scheduler.STORE_RELATIVE
    if not database.is_file() or database.is_symlink():
        return None
    try:
        store = scheduler.SchedulerStore(root, read_only=True, clock=lambda: at)
        row = store.latest_authorization()
    except (ValueError, OSError, KeyError, TypeError, sqlite3.Error):
        return None
    return row if isinstance(row, dict) and row.get('status') == 'expired' else None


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
    launch = ops.launch_fields(entry)
    return {
        'project': _project_label(entry.get('repo'), entry.get('providerIdentity')),
        'issueUrl': entry.get('issueUrl') or '',
        'poolId': row.get('poolId') or recommendation.get('poolId') or '',
        'agent': request.get('agent') or recommendation.get('agent') or '',
        'modelId': request.get('modelId') or recommendation.get('modelId') or '',
        **launch,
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
    change_summary = ((attempt.get('evidence') or {}).get('change') or {}).get('summary') or {}
    hint = (entry.get('deliveryHint')
            if isinstance(entry.get('deliveryHint'), dict)
            else ops.summary_delivery_hint(change_summary))
    return {
        'taskKey': entry.get('taskKey') or '',
        'attemptId': attempt.get('attemptId') or '',
        'worktreeId': worktree_id,
        'reviewedHead': review_summary.get('reviewedHeadSha') or head or '',
        'restartScope': hint['restartScope'],
        'deliveryHint': hint,
    }


def _policy_for_root(root, *, launch_file_path=None, host_config_path=None,
                     single_root=False):
    """Resolve one project's policy without bleeding across stateDirs."""
    policy = project_policy.configured_for_state_dir(
        root, launch_file_path if single_root else None)
    if policy is None and single_root:
        return project_policy.for_host(root, host_config_path)
    return policy


def _delivery_policy_for_root(root, *, launch_file_path=None,
                              host_config_path=None, single_root=False):
    """(policy, configured, error_code) for one project's delivery policy.

    Same no-bleed rule as `_policy_for_root`: the shared launch/host config
    may only donate a `deliveryPolicy` when this Center serves a single
    state dir, and a host document must name this state dir as owner. A
    malformed policy file is reported as an error code instead of taking the
    whole snapshot down; the Center UI turns it into a fix entry.
    """
    try:
        configured = delivery_policy.configured_for_state_dir(
            root, launch_file_path if single_root else None)
        if configured is None and single_root:
            configured = delivery_policy.for_host(root, host_config_path)
    except delivery_policy.DeliveryPolicyError as error:
        return None, False, error.code
    if configured is None:
        return delivery_policy.default_policy(), False, None
    return configured, True, None


def _delivery_repo_id(repo):
    """Worktree-facing repo id: the Center selector `id:<repoId>` minus `id:`."""
    return repo[3:] if repo.startswith('id:') else repo


def _root_delivery_repo(root, auth_repo):
    """The repo selector a delivery policy is keyed by (authorization first)."""
    if auth_repo:
        return auth_repo
    try:
        return goals_module.stored_repo(root) or ''
    except (goals_module.GoalsError, OSError, ValueError):
        return ''


def _reconcile_terminal_fact(ticks, attempt_id):
    """The newest host-observed agent/terminal status recorded for one attempt.

    The reconcile loop is what reads the terminal, so its tick journal is the
    one host-side liveness evidence a status view can quote without a new RPC
    (issue #857). Attempt ids are unique, so no repo filter is needed; an
    attempt with no observation stays unknown, which is a blocker, not a pass.
    """
    if not isinstance(attempt_id, str) or not attempt_id:
        return None
    for event in ticks or []:
        if event.get('kind') != 'tick':
            continue
        rows = (event.get('detail') or {}).get('reconciled')
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict) or row.get('attemptId') != attempt_id:
                continue
            terminal = row.get('terminal') if isinstance(row.get('terminal'), dict) else {}
            status = row.get('agentStatus') if isinstance(row.get('agentStatus'), dict) else {}
            fact = {}
            for key in ('gone', 'exited'):
                if terminal.get(key) is True:
                    fact[key] = True
            if status:
                fact['isRunningAgent'] = status.get('isRunningAgent')
                fact['status'] = status.get('status')
            return fact
    return None


def _item(root, entry, status, revision, at, *, policy=None, retry=None, runtime_id=None, history_size=0,
          delivery_max_retries=None, terminal=None):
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
    # Once-only decisions do not depend on other projects' policy eligibility.
    if (detail.get('card') or {}).get('type') == 'mentor_escalate':
        revision = _digest(auth.get('authId'), auth.get('runtimeId'), history_size)
    captured_auth_id = captured.get('authId')
    strict_auth = bool(auth and auth.get('authId') and row
                       and auth['authId'] == row.get('authId') == captured_auth_id)
    if not strict_auth and auth and captured_auth_id and row.get('authId'):
        # A smooth renewal supersedes the recorded grant: the attempt's authId
        # and the decision-captured authId may both be older rows that resolve
        # to the same active authorization through the audited chain (#719).
        strict_auth = _authorization_chain_ok(
            root, at, row.get('authId'), captured_auth_id,
            active_auth_id=auth['authId'])
    item = {
        'id': _digest(str(root), entry['taskKey'], attempt.get('attemptId'),
                      len(attempt.get('transitions', [])), event, head, revision),
        'repo': entry['repo'] or '', 'issue': entry['issue'] or 0,
        'taskKey': entry.get('taskKey') or '',
        'attemptId': row.get('attemptId') or attempt.get('attemptId') or '',
        'title': entry['title'] or '', 'state': entry['state'] or '',
        **_item_display(entry),
        **({'occupancy': entry['occupancy']} if entry.get('occupancy') else {}),
        **({'requiresTakeover': True} if entry.get('requiresTakeover') else {}),
        'kind': 'notification', 'head': head,
        'reason': 'state_mismatch' if entry['stateMismatch'] else
                  row.get('lastReason') or event.get('reason') or entry['state'] or '',
        'baselineOk': bool(baseline and captured.get('baselineSha') == baseline
                           and captured.get('changeHeadSha') == (head or None)
                           and captured.get('worktreeHead') == (attempt.get('worktree') or {}).get('head')),
        'authorizationOk': bool(paired and auth and auth['deadlineAt'] > at
                                and auth['repo'] == entry['repo']
                                and auth['runtimeId'] == attempt['runtimeId']
                                and strict_auth
                                and not status['stops']),
        # A resume consumes its original start; M2 has no meter for custom budgets.
        'budgetOk': bool(auth and auth['budget'] is None
                         and auth['startsUsed'] <= auth['maxStarts']
                         and row.get('reservation') == 'held' and row.get('counted')),
    }
    flow = entry.get('taskFlow')
    if isinstance(flow, dict):
        # Task-level recovery/delivery state (issue #623) rides on the item so
        # the renderer can offer 重新验收 / 审查 / 同步交付状态 without a second read.
        item['taskFlow'] = flow
    elif isinstance(row, dict) and row.get('state') == 'Blocked' and attempt:
        # Issue #857: a reconcile-blocked attempt shows the same 「重新验收」
        # entry, with its live blockers spelled out so the operator can see
        # why the controlled exit is or is not open yet.
        blockers = taskflow.blocked_reverify_blockers(attempt, row, terminal=terminal)
        item['blockedReverify'] = {'eligible': not blockers, 'blockers': blockers}
    queue = entry.get('deliveryQueue')
    if isinstance(queue, dict):
        # AD6 (issue #701): the sanitized queue projection rides every kind so
        # the Delivery stream, Reviews rows, Overview and the task entry all
        # read one consistent stage for the same request.
        view = delivery_queue.delivery_view(
            queue, at=at, max_retries=delivery_max_retries)
        if view is not None:
            item['deliveryQueue'] = view
    if retry is not None:
        # Operator retry approval state (#592): eligible/authorized plus the
        # first blocking reason (missing isolation proof, stale attempt, ...)
        # so the Center can show why approval is or is not possible yet. An
        # eligible-but-unapproved row still names its gate reason.
        reason = retry.get('reason')
        if (reason is None and retry.get('eligible')
                and not retry.get('authorized')):
            reason = 'retry_not_allowed'
        item['retry'] = {key: retry.get(key) for key in
                         ('attemptId', 'eligible', 'authorized')}
        item['retry']['reason'] = reason
    if not ledger_aligned:
        return item
    flow_state = flow.get('state') if isinstance(flow, dict) else None
    if flow_state == 'pending_review':
        # A recovered task awaiting task-level review is a Reviews item even
        # though its source attempt remains Failed (#643).
        item['kind'] = 'review'
        item['head'] = flow.get('headSha') or head
        hint = (entry.get('deliveryHint')
                if isinstance(entry.get('deliveryHint'), dict)
                else ops.summary_delivery_hint(change))
        item['restartScope'] = hint['restartScope']
        item['deliveryHint'] = hint
    elif flow_state == 'pending_merge':
        # Accepted task-level review waits for the same Deliver entry as an
        # Accepted attempt; the flow head is the reviewed head, not the stale
        # Failed attempt's change head.
        item['kind'] = 'delivery'
        item['head'] = flow.get('headSha') or head
        delivery = _delivery(entry, attempt, item['head'])
        if flow.get('sourceAttemptId'):
            delivery['attemptId'] = flow['sourceAttemptId']
        if flow.get('headSha'):
            delivery['reviewedHead'] = flow['headSha']
        item['delivery'] = delivery
    elif entry['state'] == 'ReadyForReview':
        # Any classified risk level reaches the review stream once the same
        # head's latest verification passed; risk is surfaced, never a gate
        # that hides the Accept/Send back entry (#673). Missing risk stays a
        # notification: the producer did not classify the change.
        if head and change.get('risk') in ('low', 'medium', 'high'):
            try:
                ready = evidence.status(
                    root, entry['taskKey'], policy=policy)['attempts'][-1]
                if ready['attemptId'] == attempt['attemptId'] and ready['gates']['readyForReview']['ok']:
                    item['kind'] = 'review'
                    item['risk'] = change['risk']
                    item['verificationCommand'] = ops._latest_verification_summary(ready, head)['command']
                    hint = (entry.get('deliveryHint')
                            if isinstance(entry.get('deliveryHint'), dict)
                            else ops.summary_delivery_hint(change))
                    item['restartScope'] = hint['restartScope']
                    item['deliveryHint'] = hint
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
        card = detail.get('card') or {}
        # Leaving a Mentor escalation unanswered keeps the pair paused.
        mentor_continue = card.get('type') == 'mentor_escalate' and options == ['continue']
        if deadline <= at:
            item['reason'] = 'decision_expired'
        elif detail.get('question') and (mentor_continue or len(set(options)) >= 2):
            if mentor_continue:
                blocker_details = ops.mentor_resume_blocker_details(
                    scheduler.SchedulerStore(root, read_only=True,
                                             clock=lambda: at), row, attempt, detail,
                    auth, status['stops'], at, runtime_id)
                blockers = [blocker['message'] for blocker in blocker_details]
                item['authorizationOk'] = not blockers
                if any(blocker['code'] in ops.DECISION_BLOCKER_UNRECOVERABLE
                       for blocker in blocker_details):
                    item['requiresTakeover'] = True
                if not item['baselineOk']:
                    blockers.append('Baseline or head changed. Revalidate the worktree before continuing.')
                if not item['budgetOk']:
                    blockers.append('Budget or reservation unavailable. Verify start limits and held slots.')
                if blockers:
                    item['decisionBlockers'] = blockers
            item['kind'] = 'decision'
            decision = {
                **{name: card.get(name, '') for name in (
                    'type', 'impact', 'recommended', 'consequence', 'evidence',
                    'rollback', 'reversibility')},
                'comparison': card.get('comparison', {}),
                'key': _digest(detail['question'], options, card),
                'question': detail['question'], 'options': options, 'validUntil': deadline,
            }
            if isinstance(card.get('context'), dict):
                decision['context'] = card['context']
            item['decision'] = decision
    return item


def _run_summary(auth, status, project, pool_admissions, document):
    repo = auth['repo']
    stops = status.get('stops', [])
    run_stop = any(stop.get('scope') in ('global', 'user')
                   or (stop.get('scope') == 'repo' and stop.get('target') == repo)
                   for stop in stops)
    stopped_pools = {stop.get('target') for stop in stops if stop.get('scope') == 'pool'}
    available = sum(state['admitted'] and pool_id not in stopped_pools
                    for pool_id, state in pool_admissions.items())
    # A pool stop without any observation does not establish a run-wide pause.
    paused = run_stop or (available == 0 and bool(stopped_pools.intersection(pool_admissions)))
    run = {
        **{key: auth[key] for key in ('repo', 'grantedAt', 'startsUsed', 'maxStarts', 'deadlineAt')},
        'launchMode': auth.get('launchMode') or 'unknown',
        'project': project,
        'paused': paused,
        'policyBlocked': bool(stops),
        'availablePoolCount': available,
        'heldSlots': (status.get('occupancy') or {}).get('heldSlots', 0),
    }
    supply = planner.candidate_supply(document.get('plan'))
    snapshot = _snapshot_input(document)
    policy = snapshot.get('authorization')
    if supply is not None and (not isinstance(policy, dict) or policy.get('repo') == repo):
        run['candidateSupply'] = supply
        max_age = policy.get('maxSnapshotAgeMs') if isinstance(policy, dict) else None
        if type(max_age) is not int or max_age <= 0:
            max_age = scheduler.DEFAULT_MAX_SNAPSHOT_AGE_MS
        run['planExpiresAt'] = supply['planAt'] + max_age
    return run


def _global_stop_resumable(code, reason, auth, at):
    """Whether the decision center may offer an operator resume for a global stop.

    Requires an unexpired authorization and excludes codes with a dedicated
    recovery path (runtime rebind, authorization renewal) plus the transient
    snapshot-freshness stops the next tick clears itself.
    """
    if not auth or auth['deadlineAt'] <= at:
        return False
    if (code in scheduler.TRANSIENT_GLOBAL_STOP_CODES
            or code == 'authorization_expired'):
        return False
    return not (code == 'config_mismatch'
                and reason == scheduler.RUNTIME_MISMATCH_STOP_REASON)


def _snapshot(roots, history, at, *, runtime_id=None, launch=None,
              launch_file_path=None, host_config_path=None, _diag=None, once_grants=None):
    single_root = len(roots) == 1
    stage = time.perf_counter()
    policies_by_root = {
        root: _policy_for_root(
            root, launch_file_path=launch_file_path,
            host_config_path=host_config_path, single_root=single_root)
        for root in roots
    }
    sources = [(root, ops.collect_status(root, policy=policies_by_root[root], at=at))
               for root in roots]
    _diag_mark(_diag, 'snapshot.collect-status', stage, roots=len(roots))
    auth_by_root = {}
    for root, source in sources:
        status = source['scheduler']['status'] or {}
        auth_by_root[root] = (status.get('authorization')
                              or _expired_authorization(root, at))
    stage = time.perf_counter()
    ticks = _read_tick_events(roots, sources, repo_by_root=auth_by_root)
    _diag_mark(_diag, 'snapshot.tick-read', stage,
               roots=len(roots), events=len(ticks))
    runs, items, targets, grants = [], [], {}, {}
    stops, health_projects, delivery_entries = [], [], []
    merge_train_entries = []
    delivery_max_retries = {}
    file_counts = {'filesScanned': 0, 'filesRead': 0}
    stage = time.perf_counter()
    for root, source in sources:
        status = source['scheduler']['status'] or {}
        auth = auth_by_root[root]
        repo = (auth or {}).get('repo', '')
        project = _project_label(repo, (auth or {}).get('providerIdentity'))
        document, snapshot_name = _latest_snapshot(root, counts=file_counts)
        pool_admissions = _pool_admissions(document, snapshot_name)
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
            elif entry['scope'] == 'global':
                if (entry['code'] == 'config_mismatch'
                        and entry['reason'] == scheduler.RUNTIME_MISMATCH_STOP_REASON
                        and not has_other_global_stop
                        and auth and auth['deadlineAt'] > at):
                    entry['rebindable'] = True
                if _global_stop_resumable(entry['code'], entry['reason'], auth, at):
                    entry['resumable'] = True
            stops.append(entry)
        if auth:
            runs.append(_run_summary(auth, status, project, pool_admissions, document))
            if auth['deadlineAt'] > at and not status['stops']:
                grants[auth['authId']] = auth
        health = _project_health(
            source, repo, project, ticks, pool_admissions, _snapshot_input(document),
            runtime_id, at)
        health_projects.append(health)
        delivery_policy_value, delivery_configured, delivery_error = \
            _delivery_policy_for_root(
                root, launch_file_path=launch_file_path,
                host_config_path=host_config_path, single_root=single_root)
        delivery_entries.append({
            'repo': _root_delivery_repo(root, repo),
            'project': project,
            'configured': delivery_configured,
            'policy': delivery_policy_value,
            'error': delivery_error,
            'maxActive': health.get('maxActive'),
        })
        delivery_max_retries[root] = (delivery_policy_value or {}).get(
            'maxRetries')
        try:
            train_view = merge_train_view.build_view(
                root, policy=delivery_policy_value,
                repo=_root_delivery_repo(root, repo), at=at)
        except Exception:  # noqa: BLE001 - a projection never fails the snapshot
            train_view = None
        if train_view is not None:
            merge_train_entries.append(train_view)
    _diag_mark(_diag, 'snapshot.projects', stage,
               projects=len(health_projects), stops=len(stops), runs=len(runs),
               **file_counts)
    # Pin the set shown in the scope preview, not just the clicked task.
    revision = _digest(sorted(grants), len(history))
    revoked = {event['revokes'] for event in history if 'revokes' in event}
    policies = [dict(event, revoked=event['id'] in revoked) for event in history
                if event.get('scope') in ('project', 'all', 'deny')]
    for root, source in sources:
        retry_by_task = {}
        try:
            ro_store = scheduler.SchedulerStore(root, read_only=True,
                                                clock=lambda: at)
        except (ValueError, OSError, KeyError, TypeError, sqlite3.Error):
            ro_store = None
        if ro_store is not None:
            for entry in source['tasks']:
                row = entry.get('scheduler') or {}
                task_key = entry.get('taskKey')
                attempt_id = (row.get('attemptId')
                              or (entry.get('ledger') or {}).get('attemptId'))
                if not (row.get('state') in lifecycle.RETRY_AUTHORIZABLE_STATES
                        and isinstance(task_key, str) and task_key
                        and isinstance(attempt_id, str) and attempt_id):
                    continue
                try:
                    verdict = ro_store.retry_authorization(
                        task_key, attempt_id=attempt_id)
                except (ValueError, OSError, KeyError, TypeError,
                        sqlite3.Error):
                    continue
                # The verdict always names the scheduler's *latest* attempt;
                # a snapshot row showing an older one must not inherit a
                # newer row's approval state.
                if verdict.get('attemptId') != attempt_id:
                    continue
                retry_by_task[task_key] = verdict
        for entry in source['tasks']:
            row = entry['scheduler'] or {}
            item = _item(root, entry, source['scheduler']['status'] or {},
                         revision, at, policy=policies_by_root[root], runtime_id=runtime_id,
                         history_size=len(history), retry=retry_by_task.get(entry.get('taskKey')),
                         delivery_max_retries=delivery_max_retries.get(root),
                         terminal=(_reconcile_terminal_fact(ticks, row.get('attemptId'))
                                   if row.get('state') == 'Blocked' else None))
            attempt = entry['ledger'] or {}
            targets[item['id']] = (root, row.get('attemptId') or attempt.get('attemptId'),
                                   row.get('authId'))
            # A pool-local exception may fund only this explicit confirmation.
            if (once_grants is not None and _ready(item)
                    and item.get('decision', {}).get('type') == 'mentor_escalate'):
                once_grants[item['id']] = source['scheduler']['status']['authorization']
            items.append(item)
    _diag_mark(_diag, 'snapshot.items', stage, items=len(items))
    stage = time.perf_counter()
    reports = []
    for root, source in sources:
        # A report failure must not take down the whole snapshot; the overview
        # simply shows no morning-report section for that root.
        try:
            markdown = ops.morning_report(
                root, at=at, status=source, policy=policies_by_root[root])
            cockpit = ops.cockpit_stats(source, at=at)
        except (ValueError, OSError, KeyError, TypeError):
            continue
        auth = ((source['scheduler']['status'] or {}).get('authorization')) or {}
        repo = auth.get('repo') or ''
        reports.append({'repo': repo,
                        'project': _project_label(repo, auth.get('providerIdentity')),
                        'markdown': markdown,
                        'cockpit': cockpit})
    _diag_mark(_diag, 'snapshot.reports', stage, reports=len(reports))
    stage = time.perf_counter()
    goals = []
    goal_proposals = []
    goal_directions = []
    for root, source in sources:
        auth = ((source['scheduler']['status'] or {}).get('authorization')) or {}
        repo = auth.get('repo') or ''
        try:
            summary = goals_module.project_summary(root, repo=repo or None)
        except (ValueError, OSError, KeyError, TypeError):
            summary = None
        effective_repo = repo or (summary.get('repo') if isinstance(summary, dict) else None) or ''
        if not effective_repo:
            effective_repo = _goals_root_repo(root, at) or ''
        project_label = _project_label(effective_repo, auth.get('providerIdentity'))
        if summary is not None:
            goals.append({**summary, 'repo': effective_repo,
                          'project': project_label})
        try:
            prop_summary = goals_planner.project_proposals_summary(
                root, repo=effective_repo or None)
            goal_proposals.append({
                **_sanitize_detail(prop_summary),
                'evaluate': goals_runner.project_run_state(root),
                'repo': effective_repo or prop_summary.get('repo') or '',
                'project': project_label,
            })
        except (ValueError, OSError, KeyError, TypeError):
            pass
        try:
            dir_summary = goals_planner.project_direction_summary(
                root, repo=effective_repo or None)
            goal_directions.append({
                **_sanitize_detail(dir_summary),
                'repo': effective_repo or dir_summary.get('repo') or '',
                'project': project_label,
            })
        except (ValueError, OSError, KeyError, TypeError):
            pass
    _diag_mark(_diag, 'snapshot.goals', stage, goals=len(goals))
    stage = time.perf_counter()
    decision_records = _read_decision_records(
        roots, sources, ticks, counts=file_counts)
    _diag_mark(_diag, 'snapshot.decision-records', stage,
               records=len(decision_records), **file_counts)
    return {'runs': runs, 'items': items, 'policies': policies, 'stops': stops,
            'goals': goals, 'goalProposals': goal_proposals,
            'goalDirections': goal_directions,
            'ticks': ticks, 'decisionRecords': decision_records,
            'delivery': delivery_entries,
            'mergeTrain': merge_train_entries,
            'health': {'generatedAt': at, 'projects': health_projects,
                       'launch': launch},
            'report': {'generatedAt': at, 'reports': reports}}, targets, grants


def _repo_roots(roots, at):
    """repo id -> state dir, from the scheduler authorization or goals tag."""
    mapping = {}
    for root in roots:
        repo = _root_repo(root, at)
        if repo:
            mapping.setdefault(repo, root)
    return mapping


def _root_repo(root, at):
    """The repo id a state dir claims through its authorization or goals tag."""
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
    return repo or None


def _goals_root_repo(root, at):
    """Repo id for goals actions: works even when authorization is expired."""
    repo = _root_repo(root, at)
    if repo:
        return repo
    try:
        store = ops._store(root, at=at)
        latest = store.latest_authorization() if store is not None else None
    except (ValueError, OSError, KeyError, TypeError, sqlite3.Error):
        latest = None
    return (latest or {}).get('repo') or None


def _goals_repo_root(roots, repo, at, ambiguous_code):
    matches = [root for root in roots if _goals_root_repo(root, at) == repo]
    require(matches, 'project_not_found', repo)
    require(len(matches) == 1, ambiguous_code, repo)
    return matches[0]


def _repo_root(roots, repo, at, ambiguous_code):
    """The single state dir claiming ``repo``; refuse ambiguous or missing.

    ``_repo_roots`` keeps its first-wins view for the older actions, but a
    stop-clearing action must never pick one of two state dirs by order: the
    snapshot shows both dirs' stops, so a resume could clear another dir's
    stop. Refuse instead, following :func:`_renewal_target`.
    """
    matches = [root for root in roots if _root_repo(root, at) == repo]
    require(matches, 'project_not_found', repo)
    require(len(matches) == 1, ambiguous_code, repo)
    return matches[0]


def _renewal_target(roots, repo, at):
    """(root, latest authorization, store) for a repo that may be renewed.

    Only each store's single latest authorization row is a candidate: an
    older row for the same repo must never be revived after a newer one was
    revoked, and two state dirs claiming the same repo is ambiguous.
    """
    matches = []
    for root in roots:
        store = ops._store(root, at=at)
        if store is None:
            continue
        try:
            latest = store.latest_authorization()
        except (ValueError, OSError, KeyError, TypeError, sqlite3.Error):
            latest = None
        if not latest or latest.get('repo') != repo:
            continue
        matches.append((root, latest, store))
    require(matches, 'project_not_found', repo)
    require(len(matches) == 1, 'authorization_renewal_ambiguous', repo)
    root, latest, store = matches[0]
    renewable = latest.get('status') == 'expired' or (
        latest.get('status') == 'active'
        and latest.get('deadlineAt', 0) > at
        and latest.get('maxStarts', 0) > 0
        and latest.get('startsUsed', 0) >= latest.get('maxStarts', 0)
    )
    require(renewable, 'authorization_not_renewable', repo)
    return root, latest, store


def _host_authorization_document(host_config_path, root, repo):
    """Validated (path, document) for the host authorizationFile, or None."""
    if not host_config_path:
        return None
    config_path = Path(host_config_path)
    require(config_path.is_absolute(), 'host_config_path_invalid')
    if not config_path.exists():
        return None
    require(not config_path.is_symlink(), 'host_config_symlink_refused')
    try:
        host = json.loads(config_path.read_text())
    except (OSError, ValueError) as error:
        raise ops.OpsError('host_config_invalid') from error
    require(isinstance(host, dict) and host.get('schemaVersion') == 1,
            'host_config_invalid')
    file_value = host.get('authorizationFile')
    if file_value is None:
        return None
    require(isinstance(file_value, str) and file_value.strip(),
            'authorization_file_invalid')
    state = host.get('stateDir')
    require(isinstance(state, str) and state.strip() and Path(state).is_absolute(),
            'host_state_dir_invalid')
    # A host file belongs to exactly one state dir; renewing another project
    # must not rewrite this project's tick authorization.
    if Path(state).resolve() != root:
        return None
    path = Path(file_value)
    require(path.is_absolute(), 'authorization_file_not_absolute')
    require(not path.is_symlink(), 'authorization_file_symlink_refused')
    require(path.is_file(), 'authorization_file_not_found')
    try:
        document = json.loads(path.read_text())
    except (OSError, ValueError) as error:
        raise ops.OpsError('authorization_file_invalid') from error
    require(isinstance(document, dict), 'authorization_file_invalid')
    require(document.get('repo') == repo, 'authorization_file_repo_mismatch',
            document.get('repo'))
    return path, document


def _ready(item):
    return all(item[key] for key in ('baselineOk', 'authorizationOk', 'budgetOk'))


def _authorization_chain_ok(root, at, *auth_ids, active_auth_id):
    """Every recorded auth id resolves via audited superseded links to the
    active authorization (#719); revoked, expired or boundary-widened grants
    fail closed."""
    database = root / scheduler.STORE_RELATIVE
    if not database.is_file() or database.is_symlink():
        return False
    try:
        store = scheduler.SchedulerStore(root, read_only=True, clock=lambda: at)
        for auth_id in auth_ids:
            resolved = store.resolve_authorization(auth_id)
            if not resolved or resolved['authId'] != active_auth_id:
                return False
    except (ValueError, OSError, KeyError, TypeError, sqlite3.Error):
        return False
    return True


def _matching(policies, key, grant, at):
    return [p for p in policies if not p['revoked'] and p['expiresAt'] > at
            and p['key'] == key and grant in p['grants']]


def _apply(roots, request, history, now, *, runtime_id=None,
           expected_provider_identity=None, host_config_path=None, launch=None,
           launch_file_path=None, _diag=None):
    at = now()
    single_root = len(roots) == 1
    once_grants = {}
    view, targets, grants = _snapshot(
        roots, history, at, runtime_id=runtime_id, launch=launch,
        launch_file_path=launch_file_path, host_config_path=host_config_path,
        _diag=_diag, once_grants=once_grants)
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
                              actor='operator', repo=repo,
                              authoritative=request.get('authoritative'))
        except goals_module.GoalsError as error:
            raise ops.OpsError(error.code, error.detail) from error
        return None
    if action == 'goals-proposal-decide':
        # Issue #769: repo-level Goals proposal approval/dismissal. Allowed
        # even when the project is paused or its authorization is expired.
        repo = request.get('repo')
        require(isinstance(repo, str) and repo.strip(), 'goals_repo_required')
        root = _goals_repo_root(roots, repo.strip(), at, 'goals_proposal_ambiguous')
        try:
            goals_planner.decide_proposal(
                root,
                repo=repo.strip(),
                proposal_id=request.get('proposalId'),
                base_version=request.get('baseVersion'),
                mode=request.get('mode'),
                edited_goals=request.get('editedGoals'),
                at=at,
            )
        except (goals_planner.GoalsPlannerError, goals_module.GoalsError) as error:
            raise ops.OpsError(error.code, error.detail) from error
        return None
    if action == 'goals-direction-save':
        # Issue #769: persist goals-direction.json without bumping goals.version.
        repo = request.get('repo')
        require(isinstance(repo, str) and repo.strip(), 'goals_repo_required')
        root = _goals_repo_root(roots, repo.strip(), at, 'goals_direction_ambiguous')
        try:
            goals_planner.save_direction(
                root,
                doc_paths=request.get('docPaths'),
                summary=request.get('summary', ''),
                repo=repo.strip(),
                at=at,
            )
        except (goals_planner.GoalsPlannerError, goals_module.GoalsError) as error:
            raise ops.OpsError(error.code, error.detail) from error
        return None
    if action == 'goals-rollback':
        # Issue #769: append a copy of targetVersion + record Planner suppression.
        repo = request.get('repo')
        require(isinstance(repo, str) and repo.strip(), 'goals_repo_required')
        root = _goals_repo_root(roots, repo.strip(), at, 'goals_rollback_ambiguous')
        try:
            goals_planner.rollback_goals(
                root,
                repo=repo.strip(),
                target_version=request.get('targetVersion'),
                at=at,
            )
        except (goals_planner.GoalsPlannerError, goals_module.GoalsError) as error:
            raise ops.OpsError(error.code, error.detail) from error
        return None
    if action == 'goals-proposal-evaluate':
        # Issue #784: non-blocking manual re-evaluation. Spawns the guarded
        # runner child and returns immediately; running/lastResult/lastError
        # surface through the goalProposals snapshot projection. Allowed even
        # when the project is paused or its authorization is expired.
        repo = request.get('repo')
        require(isinstance(repo, str) and repo.strip(), 'goals_repo_required')
        root = _goals_repo_root(roots, repo.strip(), at, 'goals_evaluate_ambiguous')
        try:
            # repo_root stays None: the center knows the project only by its
            # Orca repo id, and the checkout path is watch-config data. The
            # planner treats it as optional; direction docPaths are skipped
            # on center-triggered passes.
            outcome = goals_runner.request_evaluate(root, repo=repo.strip())
        except goals_runner.GoalsRunnerError as error:
            raise ops.OpsError(error.code, error.detail) from error
        require(outcome.get('started'), 'goals_evaluate_running', repo)
        return None
    if action == 'delivery-save':
        # AD2 (issue #697): persist one project's delivery policy beside its
        # state dir. The revision is bumped server-side (previous + 1) so a
        # stale client can never roll the contract backwards, and the saved
        # target.repo must be this project's worktree-facing repo id. Saving
        # `enabled` never implies any `allow` flag: merge/closeIssue/
        # archiveAfter stay exactly what the operator checked.
        repo = request.get('repo')
        require(isinstance(repo, str) and repo.strip(), 'delivery_repo_required')
        raw_policy = request.get('policy')
        require(isinstance(raw_policy, dict), 'delivery_policy_required')
        root = _repo_root(roots, repo.strip(), at, 'delivery_save_ambiguous')
        previous, _, _ = _delivery_policy_for_root(
            root, launch_file_path=launch_file_path,
            host_config_path=host_config_path, single_root=single_root)
        # Issue #703 (AD8): the mergeTrain block is operator infrastructure
        # config the settings wire cannot express, so a save that does not
        # name the member keeps the effective policy's block instead of
        # silently dropping it; an explicit null still removes it.
        if 'mergeTrain' not in raw_policy \
                and isinstance(previous, dict) \
                and isinstance(previous.get('mergeTrain'), dict):
            raw_policy = {**raw_policy, 'mergeTrain': previous['mergeTrain']}
        try:
            normalized = delivery_policy.normalize_policy(raw_policy)
        except delivery_policy.DeliveryPolicyError as error:
            raise ops.OpsError(error.code, error.detail) from error
        if normalized['target'] is not None:
            expected_repo = _delivery_repo_id(repo.strip())
            require(normalized['target']['repo'] == expected_repo,
                    'delivery_target_repo_mismatch', expected_repo)
        previous_revision = previous['revision'] if isinstance(previous, dict) else 0
        normalized['revision'] = int(previous_revision) + 1
        normalized['source'] = delivery_policy.SOURCE_PROJECT
        try:
            delivery_policy.save_for_state_dir(root, normalized)
        except delivery_policy.DeliveryPolicyError as error:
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
        pool_admissions = _pool_admissions(*_latest_snapshot(root))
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
    if action == 'resume-global':
        # Controlled global resume (#499): mirrors resume-pool — explicit
        # confirmation, an active authorization, the exact active global stop,
        # then a fresh collect_facts + ops.resume recheck. Clearing the stop
        # never bypasses the next tick's admission checks.
        require(request.get('confirmed') is True, 'confirmation_required')
        repo = request.get('repo')
        reason = request.get('reason')
        target = request.get('target', '')
        require(isinstance(repo, str) and repo.strip(), 'resume_repo_required')
        require(isinstance(reason, str) and reason.strip(), 'resume_reason_required')
        require(isinstance(target, str), 'resume_target_invalid')
        root = _repo_root(roots, repo, at, 'resume_global_ambiguous')
        store = ops._store(root, required=True, at=at)
        auth = store.authorization()
        require(auth is not None and auth['deadlineAt'] > at,
                'authorization_not_active', repo)
        stop = next((s for s in store.active_stops()
                     if s.get('scope') == 'global'
                     and (s.get('target') or '') == target), None)
        require(stop is not None, 'no_active_stop', repo)
        require(_global_stop_resumable(stop.get('code'), stop.get('reason'), auth, at),
                'stop_not_resumable', stop.get('code'))
        facts = ops.collect_facts(root, at=at)
        result = ops.resume(
            root,
            scope='global',
            target=target,
            actor='operator',
            reason=reason.strip(),
            recovery_basis='operator_confirmed:%s' % (stop.get('code') or ''),
            facts=facts,
            stop_id=stop.get('stopId'),
            at=at,
        )
        require(result.get('resumed') is True,
                result.get('reason') or 'no_active_stop', target)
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
    if action == 'renew-authorization':
        # Controlled renewal (#402): explicit confirmation, trusted runtimeId
        # only, and the previous authorization's exact permission boundary.
        # Validate everything before revoking so a refused renewal never
        # destroys the still-active exhausted authorization.
        require(request.get('confirmed') is True, 'confirmation_required')
        require(
            not any(
                key in request
                for key in (
                    'runtimeId', 'runtime_id', 'authorizationFile',
                    'authorization_file', 'hostConfig', 'host_config',
                    'stateDir', 'state_dir',
                )
            ),
            'untrusted_renew_input',
        )
        require(isinstance(runtime_id, str) and runtime_id.strip(),
                'runtime_identity_required')
        repo = request.get('repo')
        require(isinstance(repo, str) and repo.strip(), 'renew_repo_required')
        require(repo.startswith('id:') and len(repo) > 3,
                'explicit_repo_id_required', repo)
        if 'maxStarts' in request:
            max_starts = request['maxStarts']
            require(type(max_starts) is int and 1 <= max_starts <= scheduler.MAX_STARTS,
                    'authorization_max_starts_invalid', max_starts)
        else:
            max_starts = None
        duration_hours = request.get('durationHours', RENEW_DEFAULT_DURATION_HOURS)
        require(type(duration_hours) is int
                and 1 <= duration_hours <= RENEW_MAX_DURATION_HOURS,
                'authorization_duration_invalid', duration_hours)
        root, previous, store = _renewal_target(roots, repo, at)
        deadline_at = at + duration_hours * HOUR_MS
        host_document = _host_authorization_document(host_config_path, root, repo)

        def publish_host_expiry(_value):
            # Runs inside the store transaction before COMMIT: a failed host
            # write rolls the revoke/insert back, leaving the prior grant intact.
            if host_document is None:
                return
            path, document = host_document
            document['expiresAt'] = deadline_at
            try:
                live_config.write_document_atomic(path, document)
            except live_config.LiveConfigError as error:
                raise ops.OpsError(error.code, error.detail) from error
            except OSError as error:
                raise ops.OpsError('host_config_write_failed', str(error)) from error

        store.renew_authorization(
            previous_auth_id=previous['authId'],
            repo=previous['repo'],
            provider_identity=previous['providerIdentity'],
            runtime_id=runtime_id.strip(),
            deadline_at=deadline_at,
            max_starts=max_starts if max_starts is not None else previous['maxStarts'],
            launch_mode=previous['launchMode'],
            write_scope=previous['writeScope'],
            budget=previous['budget'],
            scope=previous['scope'],
            at=at,
            before_commit=publish_host_expiry,
        )
        return None
    if action == 'takeover':
        # Manual takeover of a slot-holding attempt (#414): explicit
        # confirmation, a reason, and a declared original-process state. The
        # scheduler settles ManualTakeover first (releasing slot/reservation,
        # pausing the pool unless the process is proven exited); the ledger
        # records the same terminal state. Repeating is a duplicate.
        require(request.get('confirmed') is True, 'confirmation_required')
        require(
            not any(
                key in request
                for key in (
                    'runtimeId', 'runtime_id', 'stateDir', 'state_dir',
                    'authorizationFile', 'authorization_file',
                )
            ),
            'untrusted_takeover_input',
        )
        repo = request.get('repo')
        attempt_id = request.get('attemptId')
        process = request.get('process')
        reason = request.get('reason')
        task_key = request.get('taskKey')
        require(isinstance(repo, str) and repo.strip(), 'takeover_repo_required')
        require(isinstance(attempt_id, str) and attempt_id.strip(),
                'takeover_attempt_required')
        require(process in ('running', 'exited', 'unknown'),
                'takeover_process_invalid', process)
        require(isinstance(reason, str) and reason.strip(),
                'takeover_reason_required')
        if task_key is not None:
            require(isinstance(task_key, str) and task_key.strip(),
                    'takeover_task_key_invalid')
        root = _repo_roots(roots, at).get(repo.strip())
        require(root is not None, 'project_not_found', repo)
        store = ops._store(root, required=True, at=at)
        row = store.attempt(attempt_id.strip())
        require(row is not None, 'attempt_not_found', attempt_id)
        if task_key:
            require(row.get('taskKey') == task_key.strip(), 'task_key_mismatch',
                    task_key)
        ops.takeover(root, attempt_id.strip(), process=process,
                     reason=reason.strip(),
                     task_key=task_key.strip() if task_key else None, at=at)
        return None
    if action == 'authorize-retry':
        # Operator-approved single retry (#592): explicit confirmation, a
        # reason, and the exact attempt the snapshot displayed so a stale
        # click can never land on a newer terminal row. The scheduler
        # re-verifies every precondition — terminal Failed/Cancelled,
        # released claim, no pending reconcile, recorded isolation proofs —
        # and stays fail-closed on process/workspace evidence.
        require(request.get('confirmed') is True, 'confirmation_required')
        require(
            not any(
                key in request
                for key in (
                    'runtimeId', 'runtime_id', 'stateDir', 'state_dir',
                    'authorizationFile', 'authorization_file',
                )
            ),
            'untrusted_retry_input',
        )
        repo = request.get('repo')
        task_key = request.get('taskKey')
        attempt_id = request.get('attemptId')
        reason = request.get('reason')
        require(isinstance(repo, str) and repo.strip(), 'retry_repo_required')
        require(isinstance(task_key, str) and task_key.strip(),
                'retry_task_key_required')
        require(isinstance(attempt_id, str) and attempt_id.strip(),
                'retry_attempt_required')
        require(isinstance(reason, str) and reason.strip(),
                'retry_reason_required')
        root = _repo_root(roots, repo.strip(), at, 'authorize_retry_ambiguous')
        ops.authorize_retry(root, task_key.strip(), attempt_id=attempt_id.strip(),
                            reason=reason.strip(), actor='operator', at=at)
        return None
    items = {item['id']: item for item in view['items']}
    if action == 'review':
        item = items.get(request['id'])
        require(item and item['kind'] == 'review'
                and item['state'] == 'ReadyForReview', 'stale_review')
        root, attempt, _ = targets[item['id']]
        policy = _policy_for_root(
            root, launch_file_path=launch_file_path,
            host_config_path=host_config_path, single_root=single_root)
        ops.record_review(root, attempt, verdict=request['verdict'], reviewer='operator',
                          reviewed_head=item['head'], at=at, policy=policy)
        return None
    if action in ('task-reverify', 'task-review', 'task-sync-delivery'):
        # Task-level recovery and delivery facts (issue #623). The reviewed
        # head always comes from the server-derived flow, never the request;
        # remote probes and arbitrary evidence stay operator-side inputs the
        # taskflow layer validates before anything is recorded.
        item = items.get(request['id'])
        require(item is not None, 'stale_item')
        flow = item.get('taskFlow')
        delivery = item.get('delivery') \
            if isinstance(item.get('delivery'), dict) else None
        blocked = item.get('blockedReverify')
        blocked_eligible = (isinstance(blocked, dict)
                            and blocked.get('eligible') is True)
        require(isinstance(flow, dict) or delivery is not None
                or isinstance(blocked, dict), 'task_flow_unavailable')
        root, _, _ = targets[item['id']]
        policy = _policy_for_root(
            root, launch_file_path=launch_file_path,
            host_config_path=host_config_path, single_root=single_root)
        state = (flow or {}).get('state')
        if action == 'task-reverify':
            # Issue #857: a reconcile-blocked attempt converges through the
            # same 「重新验收」 entry, but only while its own recorded blockers
            # (terminal still inactive, new commits, archived evidence) hold.
            require((isinstance(flow, dict)
                     and state in ('failed', 'pending_reverify')
                     and flow.get('reverifyEligible') is True) or blocked_eligible,
                    'task_reverify_not_allowed',
                    blocked.get('blockers') if isinstance(blocked, dict)
                    else state or item.get('state'))
            ops.task_reverify(
                root, item['taskKey'], at=at, policy=policy,
                terminal=(_reconcile_terminal_fact(view['ticks'],
                                                   item.get('attemptId'))
                          if blocked_eligible else None))
        elif action == 'task-review':
            require(isinstance(flow, dict) and state == 'pending_review',
                    'task_review_not_allowed', state)
            review = {
                'verdict': request.get('verdict'),
                'reviewedHeadSha': flow.get('headSha'),
                'targetBranch': request.get('targetBranch')
                or flow.get('targetBranch'),
                'reviewer': request.get('reviewer') or 'operator',
            }
            if request.get('notes') is not None:
                review['notes'] = request['notes']
            ops.task_review(root, item['taskKey'], review, at=at, policy=policy)
        else:
            require(not isinstance(flow, dict)
                    or state in ('failed', 'pending_reverify', 'pending_review',
                                 'pending_merge'),
                    'task_sync_not_allowed', state)
            kwargs = {}
            for key, param in (('targetBranch', 'target_branch'),
                               ('headSha', 'head_sha'),
                               ('mergeCommit', 'merge_commit')):
                if request.get(key) is not None:
                    kwargs[param] = request[key]
            if not kwargs.get('head_sha'):
                declared = (flow or {}).get('headSha') \
                    or (delivery or {}).get('reviewedHead')
                if declared:
                    kwargs['head_sha'] = declared
            if request.get('pr') is not None:
                require(isinstance(request['pr'], dict), 'task_sync_pr_invalid')
                kwargs['pr'] = request['pr']
            ops.task_sync_delivery(root, item['taskKey'], at=at, policy=policy,
                                   **kwargs)
        return None

    if action == 'task-mentor-fix':
        # 「让 Mentor 继续修复」(issue #830): explicit confirmation is the
        # repair authorization — the click records a bounded fix campaign
        # on the original worktree; the background sweep performs the
        # actual mentor contact. Eligibility is re-derived server-side
        # from the flow, never trusted from the request.
        require(request.get('confirmed') is True, 'confirmation_required')
        require(
            not any(
                key in request
                for key in (
                    'runtimeId', 'runtime_id', 'stateDir', 'state_dir',
                    'authorizationFile', 'authorization_file',
                )
            ),
            'untrusted_mentor_fix_input',
        )
        item = items.get(request['id'])
        require(item is not None, 'stale_item')
        flow = item.get('taskFlow')
        require(isinstance(flow, dict) and flow.get('state') == 'failed'
                and flow.get('mentorFixEligible') is True,
                'task_mentor_fix_not_allowed',
                (flow or {}).get('state'))
        root, _, _ = targets[item['id']]
        policy = _policy_for_root(
            root, launch_file_path=launch_file_path,
            host_config_path=host_config_path, single_root=single_root)
        reason = request.get('reason')
        require(reason is None or isinstance(reason, str),
                'mentor_fix_reason_invalid')
        ops.task_mentor_fix(root, item['taskKey'], at=at, policy=policy,
                            actor='operator', reason=reason)
        return None

    if action == 'delivery-claim':
        # AD4 (issue #699): the manual delivery entry shares the queue's
        # claim mutex with the background launcher. The claim materializes
        # the pending request (enabled policy only) and takes the lease under
        # a per-click holder. A missing request is not a refusal: disabled
        # policy or no acceptance fact leaves manual delivery unqueued,
        # exactly like before the queue existed.
        item = items.get(request['id'])
        require(item is not None, 'stale_item')
        delivery = item.get('delivery') \
            if isinstance(item.get('delivery'), dict) else {}
        task_key = delivery.get('taskKey') or item.get('taskKey')
        require(isinstance(task_key, str) and task_key,
                'task_flow_unavailable')
        root, _, _ = targets[item['id']]
        delivery_cfg, _, cfg_error = _delivery_policy_for_root(
            root, launch_file_path=launch_file_path,
            host_config_path=host_config_path, single_root=single_root)
        require(cfg_error is None, cfg_error or 'delivery_policy_invalid')
        holder = 'manual:%s:%s' % (task_key, uuid.uuid4().hex[:12])
        expect = {key: delivery.get(key)
                  for key in ('attemptId', 'reviewedHead')
                  if delivery.get(key) is not None}
        try:
            claim = delivery_queue.claim_for_launch(
                root, task_key, holder=holder, at=at, policy=delivery_cfg,
                expect=expect or None)
        except (delivery_queue.DeliveryQueueError,
                lifecycle.LifecycleError) as error:
            code = getattr(error, 'code', None) or 'delivery_claim_failed'
            if code == 'delivery_request_absent':
                return {'deliveryClaim': {'claimed': False,
                                          'reason': 'no_request'}}
            raise ops.OpsError(code, getattr(error, 'detail', None)) \
                from error
        # Persist the launch intent BEFORE the renderer may create anything:
        # a lost settlement report then leaves an unresolved intent the
        # takeover reconcile observes and blocks on — it can never mint a
        # second session.
        try:
            delivery_queue.advance_delivery(
                root, task_key, generation=claim['generation'],
                op_key=claim['opKey'], stage='launching',
                detail={'launch': {
                    'phase': delivery_launch.PHASE_INTENT, 'manual': True,
                    'opKey': claim['opKey'],
                    'generation': claim['generation'],
                    'attemptId': (claim.get('request') or {}).get('attemptId'),
                    'reviewedHead': (claim.get('request') or {})
                        .get('reviewedHead')}},
                at=at)
        except (delivery_queue.DeliveryQueueError,
                lifecycle.LifecycleError) as error:
            raise ops.OpsError(getattr(error, 'code', None)
                               or 'delivery_claim_failed',
                               getattr(error, 'detail', None)) from error
        task_dir, _events = delivery_queue._task_state(root, task_key)
        archive_dir = delivery_launch._attempt_archive_dir(
            task_dir, (claim.get('request') or {}).get('attemptId'))
        return {'deliveryClaim': {
            'claimed': True, 'taskKey': task_key,
            'generation': claim['generation'], 'opKey': claim['opKey'],
            'stage': 'launching',
            **({'archiveDir': archive_dir} if archive_dir else {})}}

    if action == 'delivery-report':
        # Keyed by taskKey, not item id: the claim event itself shifts
        # snapshot ids, so the id captured at claim time is already stale
        # when the settlement lands. generation+opKey stay the fence.
        task_key = request.get('taskKey')
        require(isinstance(task_key, str) and task_key,
                'task_flow_unavailable')
        root = next((candidate for candidate in roots
                     if delivery_queue.delivery_state(candidate, task_key)
                     is not None), None)
        require(root is not None, 'stale_item')
        outcome = request.get('outcome')
        require(isinstance(outcome, dict), 'delivery_report_invalid')
        state = outcome.get('state')
        require(state in ('launched', 'uncertain', 'failed'),
                'delivery_report_invalid', state)
        generation = request.get('generation')
        op_key = request.get('opKey')
        require(type(generation) is int and generation > 0
                and isinstance(op_key, str) and op_key,
                'delivery_report_invalid')
        try:
            if state == 'launched':
                # ``submitted`` is the only settlement that claims a turn
                # began, so only it may record phase ``turn``.
                launch = {'phase': delivery_launch.PHASE_TURN, 'manual': True,
                          'opKey': op_key, 'generation': generation}
                handle = request.get('terminalHandle')
                if isinstance(handle, str) and handle:
                    launch['terminalHandle'] = handle
                delivery_queue.advance_delivery(
                    root, task_key, generation=generation, op_key=op_key,
                    stage='running', detail={'launch': launch}, at=at)
            elif state == 'uncertain':
                # written/unconfirmed/unreported/rejected: a session may
                # exist but no turn is proven — keep phase ``sent`` so a
                # lapsed lease reconciles by observation, never by trusting
                # a fabricated turn.
                launch = {'phase': delivery_launch.PHASE_SENT, 'manual': True,
                          'opKey': op_key, 'generation': generation}
                delivery_queue.advance_delivery(
                    root, task_key, generation=generation, op_key=op_key,
                    stage='launching', detail={'launch': launch}, at=at)
            else:
                reason = outcome.get('reason')
                delivery_queue.advance_delivery(
                    root, task_key, generation=generation, op_key=op_key,
                    stage='blocked',
                    error=(reason if isinstance(reason, str) and reason
                           else 'delivery_manual_failed'),
                    next_check_at=at + delivery_launch.BLOCKED_BACKOFF_MS,
                    at=at)
        except (delivery_queue.DeliveryQueueError,
                lifecycle.LifecycleError) as error:
            raise ops.OpsError(getattr(error, 'code', None)
                               or 'delivery_report_failed',
                               getattr(error, 'detail', None)) from error
        return {'deliveryReport': {'taskKey': task_key, 'state': state}}

    if action in ('delivery-promote', 'delivery-retry'):
        # AD6 (issue #701): operator queue ops on the displayed request. The
        # item id does not hash delivery-queue ops, so the request must carry
        # the requestKey the snapshot showed; the queue re-validates stage,
        # requestKey, retry budget and launch intent under the task lock.
        item = items.get(request['id'])
        require(item is not None, 'stale_item')
        delivery = item.get('delivery') \
            if isinstance(item.get('delivery'), dict) else {}
        task_key = delivery.get('taskKey') or item.get('taskKey')
        require(isinstance(task_key, str) and task_key,
                'task_flow_unavailable')
        root, _, _ = targets[item['id']]
        request_key = request.get('requestKey')
        require(isinstance(request_key, str) and request_key,
                'delivery_request_mismatch')
        expect = {'requestKey': request_key}
        delivery_cfg, _, cfg_error = _delivery_policy_for_root(
            root, launch_file_path=launch_file_path,
            host_config_path=host_config_path, single_root=single_root)
        require(cfg_error is None, cfg_error or 'delivery_policy_invalid')
        try:
            if action == 'delivery-promote':
                result = delivery_queue.promote_delivery(
                    root, task_key, at=at, expect=expect)
            else:
                result = delivery_queue.retry_delivery(
                    root, task_key, at=at,
                    max_retries=(delivery_cfg or {}).get('maxRetries'),
                    expect=expect)
        except (delivery_queue.DeliveryQueueError,
                lifecycle.LifecycleError) as error:
            raise ops.OpsError(getattr(error, 'code', None)
                               or 'delivery_queue_op_failed',
                               getattr(error, 'detail', None)) from error
        return {'deliveryQueueResult': {
            'action': action, 'taskKey': task_key, **result}}

    if action == 'merge-train':
        # AD9 (issue #717): server-validated controlled operations. The
        # projection's `operations` is a UI hint, not the gate: every op
        # re-checks the live policy, target branch and request identity here.
        op = request.get('op')
        require(op in ('reconcile', 'pause', 'resume', 'rerun', 'remove'),
                'merge_train_op_invalid', op)
        repo = request.get('repo')
        require(isinstance(repo, str) and repo.strip(),
                'merge_train_repo_required')
        root = _repo_root(roots, repo.strip(), at, 'merge_train_repo_ambiguous')
        policy_value, _configured, policy_error = _delivery_policy_for_root(
            root, launch_file_path=launch_file_path,
            host_config_path=host_config_path, single_root=single_root)
        require(policy_error is None, policy_error or 'delivery_policy_invalid')
        block = delivery_policy.merge_train_block(policy_value)
        require(block is not None, 'merge_train_disabled')
        allow = (policy_value or {}).get('allow') or {}
        require((policy_value or {}).get('integration') == 'pr'
                and allow.get('merge') is True
                and allow.get('createPr') is True, 'merge_train_disabled')
        target = ((policy_value or {}).get('target') or {}).get('branch')
        wanted_target = request.get('targetBranch')
        require(isinstance(wanted_target, str) and wanted_target,
                'merge_train_target_required')
        require(wanted_target == target, 'merge_train_target_mismatch', target)
        state_dir = block.get('stateDir')
        require(isinstance(state_dir, str) and state_dir,
                'merge_train_state_dir_missing')
        if op == 'reconcile':
            # Non-publishing reconciliation: apply journaled train outcomes to
            # the delivery queue via settle_journal. Never MergeTrain.tick/drain
            # or publish; the probe is the journal record, not a live merge.
            # Failures surface (no silent false success).
            import auto_evolve_merge_train as merge_train_sync
            merge_train_sync.settle_journal(root, policy=policy_value, at=at)
            return {}
        require(request.get('confirmed') is True,
                'merge_train_confirmation_required')
        if op in ('pause', 'resume'):
            # Fence on the policy revision the snapshot showed, so a stale UI
            # cannot pause/resume after the policy changed elsewhere.
            expected_revision = request.get('policyRevision')
            require(isinstance(expected_revision, int)
                    and not isinstance(expected_revision, bool),
                    'merge_train_revision_required')
            live_revision = (policy_value or {}).get('revision')
            require(expected_revision == live_revision,
                    'merge_train_revision_stale', live_revision)
            # Train-scope marker only; never the scheduler's global pause.
            merge_train_view.set_paused(state_dir, op == 'pause', at=at)
            return {}
        task_key = request.get('taskKey')
        request_key = request.get('requestKey')
        generation = request.get('generation')
        require(isinstance(task_key, str) and task_key,
                'merge_train_task_required')
        require(isinstance(request_key, str) and request_key,
                'merge_train_request_required')
        require(isinstance(generation, int) and not isinstance(generation, bool),
                'merge_train_generation_required')
        state = delivery_queue.delivery_state(root, task_key)
        require(isinstance(state, dict) and state.get('request') is not None,
                'delivery_request_absent')
        require(state.get('requestKey') == request_key,
                'delivery_request_mismatch', request_key)
        item_target = ((state.get('request') or {}).get('target') or {}).get('branch')
        require(isinstance(item_target, str) and item_target,
                'merge_train_target_required')
        require(item_target == target, 'merge_train_target_mismatch', target)
        # Generation fences the write under the task lock (requestKey alone
        # survives a requeue/retry).
        expect = {'requestKey': request_key, 'generation': generation}
        try:
            if op == 'rerun':
                delivery_queue.requeue_verification(
                    root, task_key, expect=expect, at=at)
            else:  # remove
                delivery_queue.cancel_delivery(
                    root, task_key, expect=expect, at=at)
                detail = state.get('detail')
                train_detail = detail.get('mergeTrain') \
                    if isinstance(detail, dict) else None
                if isinstance(train_detail, dict):
                    merge_train_view.retire_candidate(
                        state_dir, train_detail, at=at)
        except (delivery_queue.DeliveryQueueError,
                lifecycle.LifecycleError) as error:
            raise ops.OpsError(getattr(error, 'code', None)
                               or 'merge_train_op_failed',
                               getattr(error, 'detail', None)) from error
        return {}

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
        require(card['type'] != 'mentor_escalate' or scope == 'once', 'confirmation_required')
        require(choice in card['options'] and any(map(_ready, selected)), 'decision_not_ready')
        repos = {item['repo'] for item in selected}
        require(scope != 'project' or len(repos) == 1, 'project_scope_mismatch')
        selected_grants = {targets[i['id']][2] for i in selected}
        allowed = {key: auth for key, auth in grants.items()
                   if scope in ('all', 'deny') or key in selected_grants}
        if card['type'] == 'mentor_escalate':
            allowed = {auth['authId']: auth for i in ids if (auth := once_grants.get(i))}
            require(allowed, 'decision_not_ready')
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
        # A stored policy cannot authorize another Mentor cycle.
        selected = [i for i in decisions if i['decision']['type'] != 'mentor_escalate'
                    and _matching(policies, i['decision']['key'], targets[i['id']][2], at)]

    applied = []
    # Per-item verdict for the decide receipt (#394): every submitted id maps
    # to 'applied' or a stable skip reason, so a partially applied group can be
    # shown item by item instead of guessed from the refreshed snapshot.
    outcomes = {}
    for original in selected:
        # Re-read each task independently; a stale sibling never borrows a good check.
        at = now()
        root, attempt, grant = targets[original['id']]
        policy = _policy_for_root(
            root, launch_file_path=launch_file_path,
            host_config_path=host_config_path, single_root=single_root)
        source = ops.collect_status(root, policy=policy, at=at)
        entry = next((e for e in source['tasks']
                      if (e['scheduler'] or {}).get('attemptId') == attempt), None)
        if not entry:
            outcomes[original['id']] = 'missing'
            continue
        item = _item(root, entry, source['scheduler']['status'] or {},
                     _digest(sorted(grants), len(history)), at, policy=policy,
                     runtime_id=runtime_id, history_size=len(history))
        if item['id'] != original['id']:
            outcomes[original['id']] = 'changed'
            continue
        if item['kind'] != 'decision':
            outcomes[original['id']] = 'handled'
            continue
        if not _ready(item):
            outcomes[original['id']] = 'recheck_failed'
            continue
        matching = _matching(policies, item['decision']['key'], grant, at)
        denied = {p['choice'] for p in matching if p['scope'] == 'deny'}
        if event:
            if event['expiresAt'] <= at:
                outcomes[original['id']] = 'expired'
                continue
            actor = 'operator'
        else:
            choices = {p['choice'] for p in matching if p['scope'] != 'deny'}
            if len(choices) != 1 or choices & denied:
                outcomes[original['id']] = 'policy_changed'
                continue
            choice = choices.pop()
            actor = 'policy:' + next(p['id'] for p in matching if p['choice'] == choice)
        try:
            ops.decide(root, attempt, choice=choice, decided_by=actor, at=at,
                       runtime_id=runtime_id)
        except ops.OpsError:
            # A sibling can change between the re-read and commit; leave it
            # pending, keep already-applied items, and still record history.
            outcomes[original['id']] = 'apply_failed'
            continue
        outcomes[original['id']] = 'applied'
        applied.append(item['id'])
    if event:
        require(applied, 'decision_not_ready')
        event['applied'] = applied
        event['outcomes'] = outcomes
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


def _diagnostics_context():
    """Per-request sidecar target injected by the desktop main process (#651).

    Returns None unless both the correlation id and the file path are present;
    diagnostics are strictly fail-open and never affect the stdout contract.
    """
    path = os.environ.get('AUTO_EVOLVE_CENTER_DIAGNOSTICS_FILE', '').strip()
    request_id = os.environ.get('AUTO_EVOLVE_CENTER_REQUEST_ID', '').strip()
    if not path or not request_id:
        return None
    return {
        'path': path,
        'requestId': request_id,
        'trigger': os.environ.get('AUTO_EVOLVE_CENTER_TRIGGER', '').strip() or 'unknown',
    }


def _diag_mark(context, stage, started, **fields):
    if context is None:
        return
    try:
        record = {
            'type': 'auto-evolve-center.python',
            'requestId': context['requestId'],
            'trigger': context['trigger'],
            'stage': stage,
            'durationMs': round((time.perf_counter() - started) * 1000, 2),
        }
        record.update(fields)
        path = Path(context['path'])
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('a', encoding='utf-8') as handle:
            handle.write(json.dumps(record, separators=(',', ':')) + '\n')
    except Exception:
        pass


def execute(state_dirs, request, *, now=ops.lifecycle.now_ms, tick_log_path=None,
            launch_file_path=None, runtime_id=None,
            expected_provider_identity=None, host_config_path=None):
    return _execute_timed(
        state_dirs, request, _diagnostics_context(), now=now,
        tick_log_path=tick_log_path, launch_file_path=launch_file_path,
        runtime_id=runtime_id,
        expected_provider_identity=expected_provider_identity,
        host_config_path=host_config_path)


def _execute_timed(state_dirs, request, diag, *, now=ops.lifecycle.now_ms,
                   tick_log_path=None, launch_file_path=None, runtime_id=None,
                   expected_provider_identity=None, host_config_path=None):
    started = time.perf_counter()
    try:
        result = _execute_impl(
            state_dirs, request, now=now, tick_log_path=tick_log_path,
            launch_file_path=launch_file_path, runtime_id=runtime_id,
            expected_provider_identity=expected_provider_identity,
            host_config_path=host_config_path, _diag=diag)
    except Exception:
        _diag_mark(diag, 'total', started, outcome='error')
        raise
    _diag_mark(diag, 'total', started, outcome='ok')
    return result


def _serve_request(envelope):
    """One persistent-stdio request (#651): all per-request inputs travel in
    the envelope so the worker never mutates ``os.environ``."""
    diag = None
    request_id = envelope.get('requestId')
    diag_path = envelope.get('diagnosticsFile')
    if (isinstance(request_id, str) and request_id
            and isinstance(diag_path, str) and diag_path):
        diag = {'path': diag_path, 'requestId': request_id,
                'trigger': str(envelope.get('trigger') or 'unknown')}
    state_dirs = envelope.get('stateDirs')
    request = envelope.get('request')
    require(isinstance(state_dirs, list) and state_dirs
            and all(isinstance(item, str) for item in state_dirs),
            'invalid_state_dirs')
    require(isinstance(request, dict), 'invalid_request')
    identity = envelope.get('expectedProviderIdentity')
    return _execute_timed(
        state_dirs, request, diag,
        tick_log_path=envelope.get('tickLogPath'),
        launch_file_path=envelope.get('launchFilePath'),
        runtime_id=envelope.get('runtimeId'),
        expected_provider_identity=identity if isinstance(identity, dict) else None,
        host_config_path=envelope.get('hostConfigPath'))


def _serve_stdio():
    """NDJSON loop: exactly one response line per request line, always."""
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            response = {'ok': True, 'result': _serve_request(json.loads(line))}
        except Exception as exc:
            response = {'ok': False, 'error': str(exc)[:500]}
        sys.stdout.write(json.dumps(response, separators=(',', ':')) + '\n')
        sys.stdout.flush()


def _execute_impl(state_dirs, request, *, now=ops.lifecycle.now_ms, tick_log_path=None,
                  launch_file_path=None, runtime_id=None,
                  expected_provider_identity=None, host_config_path=None, _diag=None):
    roots = list(dict.fromkeys(ops.state_root(path) for path in state_dirs))
    require(roots and all(root.is_dir() for root in roots), 'state_dir_missing')
    action = request['action']
    if action == 'goals-index':
        stage = time.perf_counter()
        entries = _goals_index(roots)
        _diag_mark(_diag, 'goals-index', stage, roots=len(roots), entries=len(entries))
        return entries
    if action == 'tick-log':
        # Never accept a path from the renderer request; only the trusted
        # host-configured --tick-log argument is read.
        lines = request.get('lines', DEFAULT_TICK_LOG_LINES)
        require(isinstance(lines, int) and not isinstance(lines, bool)
                and 1 <= lines <= MAX_TICK_LOG_LINES, 'invalid_tick_log_lines')
        stage = time.perf_counter()
        result = _read_tick_log(tick_log_path, lines=lines)
        _diag_mark(_diag, 'tick-log', stage, lines=lines)
        return result
    if action == 'pause':
        for root in roots:
            if ops._store(root) is not None:
                ops.pause(root, scope='global', reason='decision_center', at=now())
    stage = time.perf_counter()
    launch = _launch_agents(launch_file_path)
    _diag_mark(_diag, 'launch-agents', stage)
    # The first configured state directory owns the shared, append-only history.
    path = roots[0] / 'decision-center.sqlite3'
    writing = action not in ('snapshot', 'pause')
    if not writing and not path.exists():
        stage = time.perf_counter()
        snapshot = _snapshot(roots, [], now(), runtime_id=runtime_id,
                             launch=launch, launch_file_path=launch_file_path,
                             host_config_path=host_config_path,
                             _diag=_diag)[0]
        _diag_mark(_diag, 'snapshot', stage, roots=len(roots), history=0)
        return snapshot
    event = None
    history = []
    with closing(sqlite3.connect(path)) as db, db:
        if writing:
            db.execute('CREATE TABLE IF NOT EXISTS history (event TEXT NOT NULL)')
            stage = time.perf_counter()
            db.execute('BEGIN IMMEDIATE')
            _diag_mark(_diag, 'db-lock', stage)
        stage = time.perf_counter()
        history = [json.loads(row[0]) for row in db.execute('SELECT event FROM history ORDER BY rowid')]
        _diag_mark(_diag, 'history-load', stage, history=len(history))
        if writing:
            stage = time.perf_counter()
            event = _apply(
                roots, request, history, now,
                runtime_id=runtime_id,
                expected_provider_identity=expected_provider_identity,
                host_config_path=host_config_path,
                launch=launch,
                launch_file_path=launch_file_path,
                _diag=_diag,
            )
            _diag_mark(_diag, 'apply', stage, action=action)
            if event:
                db.execute('INSERT INTO history VALUES (?)', (json.dumps(event),))
                history.append(event)
        stage = time.perf_counter()
        snapshot = _snapshot(roots, history, now(), runtime_id=runtime_id,
                           launch=launch, launch_file_path=launch_file_path,
                           host_config_path=host_config_path, _diag=_diag)[0]
        _diag_mark(_diag, 'snapshot', stage, roots=len(roots), history=len(history))
    if isinstance(event, dict) and isinstance(event.get('outcomes'), dict):
        # Decide receipt (#394): the renderer shows the per-item verdict instead
        # of guessing from the post-submit snapshot. deny/policy events carry
        # no per-item apply and stay out of this field.
        snapshot['decisionResult'] = {
            'ids': event['ids'], 'choice': event['choice'], 'scope': event['scope'],
            'applied': event.get('applied', []), 'outcomes': event['outcomes'],
        }
    if isinstance(event, dict) and isinstance(event.get('deliveryClaim'), dict):
        # AD4 (issue #699): the manual submit needs the claim coordinates to
        # write its settlement back; refusals never reach this field.
        snapshot['deliveryClaimResult'] = event['deliveryClaim']
    if isinstance(event, dict) and isinstance(event.get('deliveryQueueResult'), dict):
        # AD6 (issue #701): promote/retry receipts let the renderer confirm the
        # queue op landed instead of guessing from the post-submit snapshot.
        snapshot['deliveryQueueResult'] = event['deliveryQueueResult']
    return snapshot


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--state-dir', action='append')
    parser.add_argument('--request', default=None)
    parser.add_argument('--serve-stdio', action='store_true')
    parser.add_argument('--tick-log', default=None)
    parser.add_argument('--launch-file', default=None)
    parser.add_argument('--runtime-id', default=None)
    parser.add_argument('--expected-provider-identity', default=None)
    parser.add_argument('--host-config', default=None)
    args = parser.parse_args()
    if args.serve_stdio:
        _serve_stdio()
        sys.exit(0)
    if not args.request or not args.state_dir:
        parser.error('--state-dir and --request are required')
    try:
        expected_identity = (
            json.loads(args.expected_provider_identity)
            if args.expected_provider_identity else None
        )
        print(json.dumps(execute(
            args.state_dir,
            json.loads(args.request),
            tick_log_path=args.tick_log,
            launch_file_path=args.launch_file,
            runtime_id=args.runtime_id,
            expected_provider_identity=expected_identity,
            host_config_path=args.host_config,
        )))
    except (ValueError, KeyError, TypeError, OSError, sqlite3.Error) as exc:
        sys.exit(str(exc))
