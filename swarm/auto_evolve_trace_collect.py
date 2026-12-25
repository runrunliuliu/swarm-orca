"""Read-only trace collection for AE-13 (and the shared AE-16 contract).

Walks an auto-evolve ledger ``state-dir`` and normalizes every task into a
:mod:`auto_evolve_trace` document. The collector never writes to the ledger,
never sends RPC and never invents a value: a field the ledger does not record
stays ``None`` and is named in the step's ``missing`` list.

The same function accepts a directory of sanitized fixture traces
(``kind: fixture``) so offline replay uses exactly the same normalization as
the live path — replay cannot drift into a friendlier schema.
"""

import json
from pathlib import Path

import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace

# Event kinds that carry a step's worth of process evidence. attempt-opened is
# kept because authorization/baseline/recommendation live there.
_STEP_EVENT_KINDS = frozenset({
    'attempt-opened', 'transition', 'delivery', 'identity', 'worktree',
    'snapshot', 'evidence', 'intervention', 'intervention-summary',
})

# Payload keys copied into step.detail; everything else stays in the private
# ledger and is reachable through evidenceRef, not duplicated into the trace.
_DETAIL_KEYS = {
    'transition': ('from', 'to', 'reason', 'detail', 'termination', 'occupancy'),
    'delivery': ('verdict', 'reason'),
    'identity': ('status', 'observedStatus', 'poolId'),
    'worktree': ('worktreeId', 'createdWithAgent', 'terminalHandle',
                 'launchMode', 'workerPool', 'mentorPool',
                 'degradedToSingle', 'degradationReason',
                 'workerAgent', 'mentorAgent'),
    'snapshot': ('phase',),
    'evidence': ('evidenceKind', 'revision', 'sha256'),
    'intervention': ('entry',),
    'intervention-summary': ('count', 'source'),
    'attempt-opened': ('origin', 'authorization', 'baseline', 'recommendation',
                       'launchMode', 'workerPool', 'mentorPool',
                       'degradedToSingle', 'degradationReason',
                       'workerAgent', 'mentorAgent'),
}


def _step_for(event, task_dir):
    kind = event.get('kind')
    detail = {}
    payload = event
    if kind == 'identity':
        payload = event.get('identity') or {}
    elif kind == 'worktree':
        payload = event.get('worktree') or {}
    elif kind == 'snapshot':
        payload = event.get('snapshot') or {}
    for key in _DETAIL_KEYS.get(kind, ()):
        if key in event:
            detail[key] = event[key]
        elif key in payload:
            detail[key] = payload[key]
    if kind == 'snapshot':
        # Detectors need the normalized pool snapshot itself (freshness,
        # windows, admission); it is small and already host-shaped.
        detail['snapshot'] = event.get('snapshot')
    if kind == 'delivery':
        detail['evidence'] = event.get('evidence')
    if kind == 'transition':
        detail['occupancy'] = event.get('occupancy')
    missing = []
    if event.get('at') is None:
        missing.append('at')
    comparable_fields = []
    if kind == 'snapshot':
        snapshot = event.get('snapshot') or {}
        if snapshot.get('isStale') is None:
            missing.append('snapshot.isStale')
        if not snapshot.get('windows') and snapshot.get('windowsMissing'):
            missing.append('snapshot.windows')
    step = {
        'seq': 0,  # assigned by normalize_attempt
        'at': event.get('at'),
        'kind': kind,
        'from': event.get('from') if kind == 'transition' else None,
        'to': event.get('to') if kind == 'transition' else None,
        'tool': None,
        'object': None,
        'readScope': None,
        'contentDigest': event.get('sha256') if kind == 'evidence' else None,
        'writes': None,
        'progressDigest': None,
        'tokens': {'value': None, 'attribution': 'unrecorded'},
        'clockSource': 'epoch_ms' if event.get('at') is not None else 'unknown',
        'missing': missing,
        'comparable': False,
        'evidenceRef': None,
        'detail': detail,
    }
    if kind == 'evidence' and event.get('path'):
        step['evidenceRef'] = str(Path(task_dir) / event['path'])
    return step


def _coverage_for(task_dirs, events_seen):
    stamps = [event.get('at') for event in events_seen
              if isinstance(event.get('at'), (int, float))]
    return {
        'eventCount': len(events_seen),
        'attemptCount': len({event.get('attemptId') for event in events_seen
                             if event.get('attemptId')}),
        'taskCount': len(task_dirs),
        'sources': [{
            'kind': 'ledger',
            'ref': 'state-dir',
            'windowStart': min(stamps) if stamps else None,
            'windowEnd': max(stamps) if stamps else None,
            'records': len(events_seen),
            'truncated': 0,
            'missing': [],
        }],
        'truncated': False,
    }


def collect_task(state_dir, task_key_value):
    """One normalized trace for one ledger task; read-only."""
    root = Path(state_dir)
    task_dir = root / 'ledger' / 'tasks' / task_key_value
    task = json.loads((task_dir / 'task.json').read_bytes())
    events = lifecycle._events(task_dir)  # verified seq/prev chain or raise
    attempts = lifecycle.read_attempts(root, task_key_value)
    by_attempt = {}
    for event in events:
        if event.get('kind') not in _STEP_EVENT_KINDS:
            continue
        by_attempt.setdefault(event.get('attemptId'), []).append(event)
    trace_attempts = []
    for record in attempts:
        attempt_id = record['attemptId']
        steps = [_step_for(event, task_dir)
                 for event in by_attempt.get(attempt_id, [])]
        for position, step in enumerate(steps):
            step['seq'] = position + 1
        recovery = []
        saw_marker = False
        for step in steps:
            if step['kind'] == 'transition' and step.get('to') in (
                    'Unconfirmed', 'Reconciling', 'Blocked'):
                saw_marker = True
                recovery.append({'kind': 'marker', 'to': step['to'],
                                 'at': step.get('at'), 'seq': step['seq']})
        human = record.get('humanInterventions') or {}
        trace_attempts.append({
            'attemptId': attempt_id,
            'origin': record.get('origin'),
            'runtimeId': record.get('runtimeId'),
            'baselineSha': (record.get('baseline') or {}).get('sha'),
            'finalState': record.get('state'),
            'launchMode': record.get('launchMode'),
            'workerPool': record.get('workerPool'),
            'mentorPool': record.get('mentorPool'),
            'degradedToSingle': record.get('degradedToSingle'),
            'degradationReason': record.get('degradationReason'),
            'workerAgent': record.get('workerAgent'),
            'mentorAgent': record.get('mentorAgent'),
            'steps': steps,
            'recovery': recovery if saw_marker else [],
            'humanInterventions': {
                'count': human.get('count'),
                'durationSeconds': human.get('durationSeconds'),
                'source': human.get('source'),
            } if human else {'count': None, 'durationSeconds': None,
                             'source': 'unknown'},
            'evidenceRefs': [entry.get('path') for entry in
                             (record.get('evidence') or {}).values()
                             if isinstance(entry, dict) and entry.get('path')],
        })
    document = {
        'schemaVersion': trace.TRACE_SCHEMA_VERSION,
        'task': {
            'taskKey': task_key_value,
            'repo': task.get('repo'),
            'issue': task.get('issue'),
            'providerIdentity': task.get('providerIdentity'),
            'baselineSha': (task.get('baseline') or {}).get('sha'),
            'authorizationVersion': (task.get('authorization') or {}).get('version'),
        },
        'evidenceSource': {
            'kind': 'ledger',
            'ref': str(task_dir),
            'snapshotDigest': lifecycle.digest(lifecycle.canonical(
                [event.get('seq') for event in events])),
            'parserVersion': trace.PARSER_VERSION,
        },
        'clock': {'source': 'epoch_ms'},
        'coverage': _coverage_for([task_key_value], events),
        'attempts': trace_attempts,
    }
    normalized = trace.normalize_trace(document)
    normalized['outcome'] = trace.classify_trace(normalized)
    return normalized


def inventory(state_dir):
    """Read-only coverage record across every ledger task (stage-1 inventory)."""
    tasks_dir = Path(state_dir) / 'ledger' / 'tasks'
    rows = []
    total_events = 0
    if tasks_dir.is_dir():
        for path in sorted(tasks_dir.iterdir()):
            if not path.is_dir() or path.is_symlink():
                continue
            try:
                events = lifecycle._events(path)
            except lifecycle.LifecycleError as error:
                rows.append({'taskKey': path.name, 'records': 0,
                             'missing': ['ledger_unreadable:%s' % error.code]})
                continue
            stamps = [event.get('at') for event in events
                      if isinstance(event.get('at'), (int, float))]
            total_events += len(events)
            rows.append({'taskKey': path.name, 'records': len(events),
                         'windowStart': min(stamps) if stamps else None,
                         'windowEnd': max(stamps) if stamps else None,
                         'missing': []})
    return {'sources': [{'kind': 'ledger', 'ref': str(tasks_dir),
                         'records': total_events,
                         'taskCount': len(rows),
                         'truncated': 0, 'missing': []}],
            'tasks': rows, 'eventCount': total_events,
            'taskCount': len(rows), 'truncated': False}


def collect_traces(state_dir):
    """Every task under ``<state-dir>/ledger/tasks``; missing dir -> []."""
    tasks_dir = Path(state_dir) / 'ledger' / 'tasks'
    if not tasks_dir.is_dir():
        return []
    return [collect_task(state_dir, path.name)
            for path in sorted(tasks_dir.iterdir())
            if path.is_dir() and not path.is_symlink()]


def load_fixture(path):
    """A sanitized fixture trace; same normalization as the live path."""
    value = json.loads(Path(path).read_bytes())
    normalized = trace.normalize_trace(value)
    if 'outcome' not in normalized:
        normalized['outcome'] = trace.classify_trace(normalized)
    return normalized


def load_fixture_dataset(directory):
    """All ``*.json`` traces in a fixture directory, sorted by name."""
    directory = Path(directory)
    return [load_fixture(path) for path in sorted(directory.glob('*.json'))]
