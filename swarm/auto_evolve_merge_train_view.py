"""Issue #717 (AD9): read-only Merge Train projection for the Auto Evolve Center.

Consumes the AD8 `mergeTrain` policy block and the peer train's own on-disk
state (`integration-status.json` + `integrator.jsonl`), plus the AD6 delivery-
queue fold, and returns one sanitized view per repo/target branch. It never
writes, never publishes, and never returns a host path (`stateDir`, `plan`,
`bearerFile`, `scopePolicy`, `remoteUrl` stay in the process). The renderer only
ever sees this projection.

Read-only is deliberate: "reconcile" in the UI is a projection refresh here, not
`MergeTrain.tick()`, which would drain/publish. Controlled writes are a separate
gate (#717 M3) with their own server-side permission/generation checks.
"""

import json
from collections import deque
from pathlib import Path

import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_lifecycle as lifecycle
from peer_swarm.integrator import AppendLog, INTEGRATOR_JOURNAL, STATUS_FILE

LEDGER_LIMIT = 40
SCAN_LIMIT = 64
BATCH_LIMIT = 8
# Must match peer_swarm.merge_train.PAUSE_FILE (kept local to avoid importing
# the heavy train module at projection time).
PAUSE_FILE_NAME = 'merge-train-paused.json'
ISOLATED_CODES = frozenset({
    'merge_conflict',
    'merge_train_failed',
    'pr_closed_unmerged',
})
_SAFE_LEDGER_FIELDS = ('type', 'postId', 'prIndex', 'prUrl', 'sourceSha',
                       'sourceBranch', 'newMainSha', 'reason', 'stage',
                       'conflicts')
_SAFE_QUEUE_FIELDS = ('taskKey', 'requestKey', 'attemptId', 'generation',
                      'prIndex', 'prUrl', 'sourceSha', 'sourceBranch',
                      'baseRef', 'reviewedHead', 'via')


def _read_status(state_dir):
    path = Path(state_dir) / STATUS_FILE
    try:
        document = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return document if isinstance(document, dict) else None


def _read_ledger(state_dir, limit):
    """The last ``limit`` well-formed journal records; bounded in memory."""
    path = Path(state_dir) / INTEGRATOR_JOURNAL
    tail = deque(maxlen=max(int(limit), 1))
    try:
        with path.open(encoding='utf-8') as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if isinstance(record, dict):
                    tail.append(record)
    except OSError:
        return []
    return list(tail)


def _sanitize_ledger(records):
    clean = []
    for record in records:
        if not isinstance(record, dict) or not record.get('type'):
            continue
        clean.append({key: record[key] for key in _SAFE_LEDGER_FIELDS
                      if record.get(key) is not None})
    return clean


def _sanitize_queue(candidates):
    items = []
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        items.append({key: candidate[key] for key in _SAFE_QUEUE_FIELDS
                      if candidate.get(key) is not None})
    return items


def _conflicts_by_sha(records):
    index = {}
    for record in records:
        if record.get('type') != 'merge_conflict':
            continue
        sha = record.get('sourceSha')
        files = record.get('conflicts')
        if isinstance(sha, str) and isinstance(files, list):
            index[sha] = files
    return index


def _scan_isolated(root, ledger, limit, target_branch=None):
    """Blocked deliveries isolated by the train (conflict/failure/closed PR)."""
    tasks_root = Path(root) / 'ledger' / 'tasks'
    if not tasks_root.is_dir():
        return []
    conflicts = _conflicts_by_sha(ledger)
    isolated = []
    scanned = 0
    for path in sorted(tasks_root.iterdir()):
        if scanned >= limit:
            break
        if not (path.is_dir() and lifecycle.TASK_KEY.fullmatch(path.name)):
            continue
        scanned += 1
        state = delivery_queue.delivery_state(root, path.name)
        if not isinstance(state, dict) or state.get('request') is None:
            continue
        if state.get('stage') != 'blocked':
            continue
        view = delivery_queue.delivery_view(state)
        code = ((view or {}).get('lastError') or {}).get('code')
        if code not in ISOLATED_CODES:
            continue
        request = state.get('request') or {}
        detail = state.get('detail')
        train = detail.get('mergeTrain') if isinstance(detail, dict) else None
        train = train if isinstance(train, dict) else {}
        target = request.get('target') or {}
        branch = target.get('branch')
        if target_branch and branch and branch != target_branch:
            continue
        item = {
            'taskKey': path.name,
            'requestKey': state.get('requestKey'),
            'generation': state.get('generation'),
            'code': code,
            'reviewedHead': request.get('reviewedHead'),
            'targetBranch': branch,
            'prIndex': train.get('prIndex'),
            'sourceSha': train.get('sourceSha'),
        }
        files = conflicts.get(train.get('sourceSha'))
        if files:
            item['conflicts'] = files
        isolated.append({key: value for key, value in item.items()
                         if value is not None})
    return isolated


def _guardrails(policy, status):
    allow = (policy or {}).get('allow') or {}
    merge_train = (status or {}).get('mergeTrain')
    merge_train = merge_train if isinstance(merge_train, dict) else {}
    return {
        'integration': (policy or {}).get('integration'),
        'allowMerge': allow.get('merge') is True,
        'allowCreatePr': allow.get('createPr') is True,
        'batchSize': merge_train.get('batchSize'),
        'maxSpeculativeBatches': merge_train.get('maxSpeculativeBatches'),
        'verifierConcurrency': merge_train.get('verifierConcurrency'),
    }


def _metrics(status, queue):
    outcomes = (status or {}).get('lastOutcomes')
    outcomes = outcomes if isinstance(outcomes, dict) else {}
    pending = (status or {}).get('pendingCount')
    if not isinstance(pending, int) or isinstance(pending, bool):
        pending = len(queue)
    return {
        'pending': pending,
        'queue': len(queue),
        'journalRecords': (status or {}).get('journalRecords'),
        'merged': outcomes.get('merged'),
        'conflicts': outcomes.get('conflicts'),
        'failed': outcomes.get('failed'),
        'speculativePromoted': outcomes.get('speculativePromoted'),
        'speculativeDiscarded': outcomes.get('speculativeDiscarded'),
    }


def _enabled(policy, block):
    if block is None:
        return False
    allow = (policy or {}).get('allow') or {}
    return ((policy or {}).get('integration') == 'pr'
            and allow.get('merge') is True
            and allow.get('createPr') is True)


def _matches_target(candidate, target_branch):
    if not target_branch:
        return True
    return candidate.get('baseRef') == target_branch


def is_paused(state_dir):
    """True when the train pause marker exists (read-only)."""
    return bool(state_dir) and (Path(state_dir) / PAUSE_FILE_NAME).is_file()


def set_paused(state_dir, paused, *, at=None):
    """Write/remove the pause marker. Train scope only — never a global pause."""
    base = Path(state_dir)
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    marker = base / PAUSE_FILE_NAME
    if paused:
        marker.write_text(json.dumps({'pausedAt': at}), encoding='utf-8')
    else:
        try:
            marker.unlink()
        except FileNotFoundError:
            pass
    return bool(paused)


def retire_candidate(state_dir, detail, *, at=None):
    """Append a terminal journal record so a removed PR can never publish.

    ``merge_cancelled`` is a terminal type in ``integrator.TERMINAL_TYPES`` so
    the train's ``_queue`` retires the postId; ``settle_journal`` ignores it
    (it only acts on merge_ok/merge_fail/merge_conflict), so removal is not
    mistaken for a merge outcome.
    """
    if not isinstance(detail, dict):
        return False
    post_id = detail.get('postId')
    if not isinstance(post_id, str) or not post_id:
        return False
    base = Path(state_dir)
    if not base.is_dir():
        return False
    record = {'type': 'merge_cancelled', 'postId': post_id,
              'sourceSha': detail.get('sourceSha'),
              'prIndex': detail.get('prIndex'),
              'taskKey': detail.get('taskKey'), 'at': at}
    AppendLog(base / INTEGRATOR_JOURNAL).append(
        {key: value for key, value in record.items() if value is not None})
    return True


def build_view(root, *, policy=None, repo='', at=None):
    """One sanitized Merge Train view for ``root``'s target branch, or None.

    Visibility mirrors #717: the tab is shown when the train is enabled **or**
    the queue/isolation list is non-empty (a disabled train can still have PRs
    to drain). None means "nothing to show" — ordinary single-PR delivery is
    untouched. ``batches``/``verifierPool`` are the last tick's observation
    (``observedAt``), not a live in-progress read, and are labelled as such by
    the renderer.
    """
    block = delivery_policy.merge_train_block(policy)
    enabled = _enabled(policy, block)
    target_branch = ((policy or {}).get('target') or {}).get('branch')
    state_dir = block.get('stateDir') if isinstance(block, dict) else None
    if isinstance(state_dir, str) and state_dir:
        status = _read_status(state_dir)
        ledger = _read_ledger(state_dir, LEDGER_LIMIT)
    else:
        status = None
        ledger = []
    try:
        import auto_evolve_merge_train as merge_train
        candidates = merge_train.pending_candidates(root, SCAN_LIMIT)
    except Exception:  # noqa: BLE001 - a projection never fails the snapshot
        candidates = []
    queue = _sanitize_queue(
        [c for c in candidates if _matches_target(c, target_branch)])
    isolated = _scan_isolated(root, ledger, SCAN_LIMIT, target_branch)
    if not enabled and not queue and not isolated:
        return None
    paused = is_paused(state_dir) if isinstance(state_dir, str) and state_dir else False
    if enabled and not (isinstance(state_dir, str) and state_dir):
        return {'enabled': True, 'repo': repo, 'targetBranch': target_branch,
                'state': 'error', 'error': 'merge_train_state_dir_missing',
                'at': at, 'queue': queue, 'isolated': isolated,
                'paused': False, 'operations': []}
    batches = (status or {}).get('batches')
    batches = batches[-BATCH_LIMIT:] if isinstance(batches, list) else []
    verifier_pool = (status or {}).get('verifierPool')
    verifier_pool = verifier_pool if isinstance(verifier_pool, list) else None
    state = ('disabled' if not enabled
             else ('paused' if paused
                   else ('running' if status is not None else 'idle')))
    operations = []
    if enabled:
        operations.append('reconcile')
        operations.append('resume' if paused else 'pause')
        if queue:
            operations.append('remove')
        if isolated:
            operations.append('rerun')
    return {
        'enabled': enabled,
        'repo': repo,
        'targetBranch': target_branch or (status or {}).get('mainBranch'),
        'state': state,
        'paused': paused,
        'policyRevision': (policy or {}).get('revision'),
        'observedAt': (status or {}).get('observedAt'),
        'phase': (status or {}).get('phase'),
        'mainSha': (status or {}).get('mainSha'),
        'guardrails': _guardrails(policy, status),
        'metrics': _metrics(status, queue),
        'sources': ['auto-evolve'] + (['peer-board'] if batches else []),
        'queue': queue,
        'isolated': isolated,
        'batches': batches,
        'inFlightBatches': (status or {}).get('inFlightBatches')
        if isinstance((status or {}).get('inFlightBatches'), list) else [],
        'verifierPool': verifier_pool,
        'ledger': _sanitize_ledger(ledger),
        'operations': operations,
    }
