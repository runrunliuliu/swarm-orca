"""Live discovery & auto-publish runner for AE-13/AE-16 (issue #339).

This is the independent CLI the M2 tick loop does not own. One ``run``:

1. freezes the declared inputs (ledger state dir, parsed session manifests,
   retrospective facts, or explicit normalized traces) into a content digest;
2. mines traces through the existing detectors, clusters by the shared
   mechanism fingerprint and computes baseline reproduction from the recorded
   baseline versus the configured/current source baseline — never from a
   fixture whitelist;
3. in ``--execute`` mode with valid authorization, runs the persisted
   two-round independent review through a bounded reviewer subprocess and
   publishes through the injected ``gh`` adapter with the shared registry's
   dedup, daily cap and marker reconciliation.

Default is ``--dry-run``: mining, clustering, draft and gate pre-check only —
no reviewer subprocess, no ``gh`` call, no registry write.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
from collections import defaultdict
from contextlib import ExitStack
from pathlib import Path

import auto_evolve_cluster as cluster
import auto_evolve_detector as detector
import auto_evolve_efficiency as efficiency
import auto_evolve_efficiency_collect as eff_collect
import auto_evolve_efficiency_detect as eff_detect
import auto_evolve_efficiency_mining as eff_mining
import auto_evolve_efficiency_review as eff_review
import auto_evolve_issue_draft as draft
import auto_evolve_issue_publish as publish
import auto_evolve_issue_registry as registry
import auto_evolve_issue_review as review
import auto_evolve_incremental as incremental
import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace
import auto_evolve_trace_collect as trace_collect
import auto_evolve_live_adapters as adapters
import auto_evolve_live_config as live_config
import auto_evolve_live_sessions as live_sessions
import auto_evolve_problem_pool as problem_pool
import auto_evolve_scheduler_fault as scheduler_fault

LIVE_SCHEMA_VERSION = 1
LIVE_DIR = 'live'
RUNNER_NAME = 'auto-evolve-live'
FAILURE_REVIEWER_PROMPT_V1 = """\
You are the independent failure reviewer for auto-evolve AE-13.

Round 1 — read only the raw evidence (ledger/trace events, detector results,
coverage and gaps). Independently judge whether the mechanism is a real,
repeated failure lead; record counterexamples. Do not see the draft.

Round 2 — only then see the draft. Check impact, existing coverage,
current-baseline reproduction, acceptance criteria and public safety. Never
suggest bypassing verification, human authorization or safety checks.

Return a structured verdict per the review contract: PASS only when the
evidence supports the claim; REJECT when disproved; UNKNOWN when it cannot be
proven. Cite evidence references for every finding."""

COMPARABILITY_KEYS = eff_detect.COMPARABILITY_KEYS
TASK_SPEC_KEYS = ('taskKey', 'repo', 'issue', 'baselineSha', 'repoPath',
                  'taskType', 'scale', 'model', 'environment',
                  'acceptanceScope', 'providerIdentity', 'outcome')
SHA40 = re.compile(r'^[0-9a-f]{40}$')


class LiveError(ValueError):
    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise LiveError(code, detail)


def _read_json(path):
    return json.loads(Path(path).read_bytes())


def _sha256_file(path):
    return lifecycle.digest(Path(path).read_bytes())


def _write_json_immutable(path, value):
    lifecycle._write_new(Path(path), value)


def _write_json_latest(path, value):
    path = Path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_bytes(lifecycle.canonical(value) + b'\n')
    tmp.replace(path)


def _live_dir(state_dir, *parts):
    path = Path(state_dir) / LIVE_DIR
    for part in parts:
        path = path / part
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


# ---------------------------------------------------------------------------
# Runtime configuration
# ---------------------------------------------------------------------------

def _host_settings(args):
    """Explicit state directories remain isolated from ambient host profiles."""
    if args.state_dir and not getattr(args, 'host_config', None):
        return None
    path = getattr(args, 'host_config', None)
    if not path:
        root = os.environ.get('ORCA_USER_DATA_PATH')
        require(root and Path(root).is_absolute(), 'host_config_required')
        path = Path(root) / 'auto-evolve-host.json'
    raw = Path(path).read_bytes()
    host = json.loads(raw)
    require(isinstance(host, dict) and host.get('schemaVersion') == 1,
            'host_config_invalid')
    state = host.get('stateDir')
    require(isinstance(state, str) and Path(state).is_absolute(), 'host_state_dir')
    if args.state_dir:
        require(Path(args.state_dir).resolve() == Path(state).resolve(),
                'host_state_mismatch')
    identity = host.get('providerIdentity') or {}
    require(isinstance(identity, dict) and identity.get('provider') == 'github'
            and identity.get('host') == 'github.com'
            and all(isinstance(identity.get(k), str) and identity[k]
                    for k in ('owner', 'repo')), 'host_github_identity')
    repo = identity['owner'] + '/' + identity['repo']
    require(host.get('projectId') == 'github:' + repo
            and str(host.get('repo', '')).startswith('id:'), 'host_repo_mismatch')
    return {'stateDir': state, 'repo': repo, 'selector': host['repo'],
            'identity': identity, 'branch': host.get('defaultBaseBranch'),
            'path': str(path), 'digest': lifecycle.digest(raw), 'live': host.get('live', {})}


def load_config(path, host=None):
    # Only the live section can authorize publishing. The launch authorization
    # and launch command are intentionally never opened by this runner.
    if host and not path:
        value, path, digest = host['live'], host['path'], host['digest']
    else:
        raw = Path(path).read_bytes() if path else b'{}'
        value, digest = json.loads(raw), lifecycle.digest(raw)
    require(isinstance(value, dict), 'config_invalid')
    require(value.get('schemaVersion', LIVE_SCHEMA_VERSION)
            == LIVE_SCHEMA_VERSION, 'config_schema_version')
    runner = value.get('runner') or {}
    require(isinstance(runner, dict), 'config_runner_invalid')
    drafter = runner.get('drafter') or RUNNER_NAME
    reviewer_name = runner.get('reviewer') or 'reviewer-subprocess'
    require(isinstance(drafter, str) and drafter.strip(), 'config_drafter')
    require(isinstance(reviewer_name, str) and reviewer_name.strip(),
            'config_reviewer')
    require(drafter.strip() != reviewer_name.strip(),
            'reviewer_not_independent')
    reviewer_cfg = value.get('reviewer') or {}
    github_cfg = value.get('github') or {}
    efficiency_cfg = value.get('efficiency') or {}
    sources_cfg = value.get('sources') or {}
    for name, section in (('reviewer', reviewer_cfg), ('github', github_cfg),
                          ('efficiency', efficiency_cfg),
                          ('sources', sources_cfg)):
        require(isinstance(section, dict), 'config_%s_invalid' % name)
    roots = None
    if host and sources_cfg.get('discoverSessions', True) is True:
        try:
            host_sources = host['live'].get('sources', {})
            roots = live_sessions.session_roots(host_sources.get('sessionRoots', {}),
                                                sources_cfg.get('sessionRoots', {}))
        except (AttributeError, ValueError) as error:
            raise LiveError('config_session_roots_invalid') from error
    allowed = sources_cfg.get('allowedRepos')
    if allowed is not None:
        require(isinstance(allowed, list)
                and all(isinstance(item, str) and item for item in allowed),
                'config_allowed_repos')
    if host:
        repo = host['repo']
        require(github_cfg.get('repo', repo) == repo, 'host_repo_mismatch')
        github_cfg = dict(github_cfg, repo=repo)
        if allowed is None:
            allowed = [repo]
    baselines = sources_cfg.get('baselines') or {}
    require(isinstance(baselines, dict), 'config_baselines')
    for repo, entry in baselines.items():
        require(isinstance(repo, str) and isinstance(entry, dict),
                'config_baseline_repo')
    reviewer_command = reviewer_cfg.get('command')
    if reviewer_cfg.get('agent'):
        # Regenerate the trusted local adapter argv, even if the page saved
        # an absolute path to a different checkout.
        try:
            reviewer_cfg = live_config.normalize_live(
                {'reviewer': reviewer_cfg}, strict=True)['reviewer']
        except live_config.LiveConfigError as error:
            raise LiveError(error.code) from error
        reviewer_command = reviewer_cfg['command'] + ['--live']
        reviewer_name = reviewer_cfg['agent']
        require(reviewer_name != drafter, 'reviewer_not_independent')
    if reviewer_command is not None:
        require(isinstance(reviewer_command, (list, tuple))
                and reviewer_command
                and all(isinstance(item, str) and item
                        for item in reviewer_command),
                'reviewer_command_invalid')
    github_command = github_cfg.get('command')
    if github_command is not None:
        require(isinstance(github_command, (list, tuple)) and github_command
                and all(isinstance(item, str) and item for item in github_command),
                'github_command_invalid')
    limits = value.get('limits') or {}
    require(isinstance(limits, dict), 'config_limits_invalid')
    max_groups = limits.get('maxGroupsPerRun', 20)
    require(type(max_groups) is int and 1 <= max_groups <= 500,
            'config_max_groups')
    detector_policy = efficiency_cfg.get('detectorPolicy') or {}
    require(isinstance(detector_policy, dict), 'config_detector_policy')
    pool_cfg = value.get('problemPool')
    if pool_cfg is not None:
        require(isinstance(pool_cfg, dict), 'config_problem_pool')
        if 'enabled' in pool_cfg:
            require(type(pool_cfg['enabled']) is bool,
                    'config_problem_pool_enabled')
        if 'windowDays' in pool_cfg:
            require(type(pool_cfg['windowDays']) is int
                    and problem_pool.MIN_WINDOW_DAYS
                    <= pool_cfg['windowDays']
                    <= problem_pool.MAX_WINDOW_DAYS,
                    'config_problem_pool_window')
    backfill_budget = sources_cfg.get(
        'backfillBudget', incremental.DEFAULT_BACKFILL_BUDGET)
    require(type(backfill_budget) is int
            and 1 <= backfill_budget <= incremental.MAX_BACKFILL_BUDGET,
            'config_backfill_budget')
    long_session = efficiency_cfg.get('longSession')
    if long_session is not None:
        require(isinstance(long_session, dict), 'config_long_session')
        _long_session_policy(long_session)
    # The judge command is always regenerated from metadata: a config file may
    # name any argv, but the runner only ever executes the trusted adapter.
    # The efficiency policy period feeds the mining windowDays default, so it
    # is forwarded (period only) into the same normalization pass.
    efficiency_policy = efficiency_cfg.get('policy')
    efficiency_period = efficiency_policy.get('period') \
        if isinstance(efficiency_policy, dict) else None
    mining_normalize = {'efficiencyMining': value.get('efficiencyMining')}
    if isinstance(efficiency_period, str):
        mining_normalize['efficiency'] = {'policy': {'period': efficiency_period}}
    try:
        efficiency_mining = live_config.normalize_live(
            mining_normalize, strict=True)['efficiencyMining']
    except live_config.LiveConfigError as error:
        raise LiveError(error.code) from error
    return {
        'schemaVersion': LIVE_SCHEMA_VERSION,
        'path': str(path) if path else None, 'configDigest': digest,
        'drafter': drafter.strip(), 'reviewerName': reviewer_name.strip(),
        'reviewerCommand': list(reviewer_command) if reviewer_command else None,
        'reviewerTimeout': reviewer_cfg.get('timeoutSeconds', 30),
        'maxRevisions': reviewer_cfg.get('maxRevisions', 2),
        'githubRepo': github_cfg.get('repo'),
        'githubCommand': (list(github_command) if github_command else ['gh']),
        'githubTimeout': github_cfg.get('timeoutSeconds', 30),
        'authorization': value.get('authorization'),
        'paused': value.get('paused', False) is not False,
        'allowedRepos': list(allowed or []),
        'baselines': baselines,
        'host': host,
        'sessionRoots': roots,
        'discoverSessions': sources_cfg.get('discoverSessions', True) is True,
        'ledgerOnly': sources_cfg.get('sessionScope', 'repository') != 'repository',
        'efficiencyPolicy': efficiency_cfg.get('policy'),
        'efficiencyNewCosts': efficiency_cfg.get('newCosts'),
        'efficiencyQualityRisk': efficiency_cfg.get('qualityRisk'),
        'detectorPolicy': detector_policy,
        'problemPool': pool_cfg,
        'backfillBudget': backfill_budget,
        'longSession': long_session,
        'efficiencyMining': efficiency_mining,
        'baselineMinSamples': efficiency_cfg.get('baselineMinSamples', 2),
        'maxGroupsPerRun': max_groups,
    }


def _clock_from_args(args):
    if not args.execute and getattr(args, 'at', None) is not None:
        at = int(args.at)
        return lambda: at
    return lifecycle.now_ms


# ---------------------------------------------------------------------------
# Input loaders: explicit files + ledger; every trace keeps its source meta.
# ---------------------------------------------------------------------------

def _meta_from(raw_meta, doc):
    task = doc.get('task') or {}
    identity = task.get('providerIdentity') or {}
    repo = None
    if isinstance(identity, dict):
        owner, name = identity.get('owner'), identity.get('repo')
        if isinstance(owner, str) and isinstance(name, str):
            repo = '%s/%s' % (owner, name)
    if repo is None:
        repo = raw_meta.get('repo') or task.get('repo')
    derived = any(publish.is_recursive_candidate(item)
                  for item in [raw_meta, task, *doc.get('attempts', [])])
    return {'repo': repo, 'sourceIssueAutoDiscovered': derived,
            'repoPath': (raw_meta or {}).get('repoPath'),
            'observedBaselineSha': ((raw_meta or {}).get('baselineSha')
                                    or task.get('baselineSha')),
            'taskKey': task.get('taskKey'),
            'issue': task.get('issue')}


def _finish_trace(document):
    # Recompute labels locally, including for previously classified traces.
    document = dict(document)
    document.pop('outcome', None)
    document = trace.normalize_trace(document)
    document['outcome'] = trace.classify_trace(document)
    return document


def _trace_documents_from_file(path, raw=None):
    """Accept a trace object, ``{'traces': [...]}`` or a bare list."""
    if raw is None:
        raw = Path(path).read_bytes()
    raw = json.loads(raw)
    if isinstance(raw, dict) and isinstance(raw.get('traces'), list):
        rows = raw['traces']
    elif isinstance(raw, list):
        rows = raw
    else:
        rows = [raw]
    out = []
    for index, item in enumerate(rows):
        if not isinstance(item, dict):
            raise LiveError('trace_input_invalid', '%s[%d]' % (path, index))
        if isinstance(item.get('trace'), dict):
            meta = item.get('live') or item.get('meta') or {}
            document = item['trace']
        else:
            meta = item.get('live') or item.get('meta') or {}
            document = {key: value for key, value in item.items()
                        if key not in ('live', 'meta')}
        doc = _finish_trace(document)
        out.append((doc, meta))
    return out


def _load_trace_file(path, raw=None):
    if raw is None:
        raw = Path(path).read_bytes()
    digest = lifecycle.digest(raw)
    sources = []
    for index, (doc, meta) in enumerate(_trace_documents_from_file(path, raw)):
        sources.append({
            'kind': 'trace', 'ref': 'trace:%s:%d' % (digest, index),
            'inputDigest': digest, 'trace': doc,
            'meta': _meta_from(meta, doc),
        })
    return sources


def _session_manifests(raw):
    if isinstance(raw, list):
        return raw
    if isinstance(raw, dict) and isinstance(raw.get('sessions'), list):
        return [raw]
    if isinstance(raw, dict) and isinstance(raw.get('tasks'), list):
        return raw['tasks']
    return [raw]


def _load_session_file(path, raw=None):
    if raw is None:
        raw = Path(path).read_bytes()
    digest = lifecycle.digest(raw)
    raw = json.loads(raw)
    manifests = _session_manifests(raw)
    sources = []
    for index, entry in enumerate(manifests):
        require(isinstance(entry, dict), 'session_manifest_invalid',
                '%s[%d]' % (path, index))
        task = dict(entry.get('task') or {})
        for key in TASK_SPEC_KEYS:
            if key in entry and key not in task:
                task[key] = entry[key]
        sessions = entry.get('sessions')
        require(isinstance(sessions, list) and sessions
                and all(isinstance(item, dict) for item in sessions),
                'sessions_required', '%s[%d]' % (path, index))
        task_key = task.get('taskKey')
        require(isinstance(task_key, str) and task_key.strip(),
                'task_key_required', '%s[%d]' % (path, index))
        extra = {key: task[key] for key in COMPARABILITY_KEYS
                 if task.get(key) is not None}
        outcome = task.get('outcome')
        if outcome not in trace.OUTCOME_LABELS:
            outcome = None
        ref = 'session:%s:%d' % (digest, index)
        doc = eff_collect.collect_sessions(
            sessions, task_key=task_key.strip(), repo=task.get('repo'),
            issue=task.get('issue'),
            provider_identity=task.get('providerIdentity'),
            baseline_sha=task.get('baselineSha'), outcome=outcome,
            extra_task=extra, evidence_ref=ref)
        meta = _meta_from(task, doc)
        sources.append({'kind': 'session', 'ref': ref, 'inputDigest': digest,
                        'trace': doc, 'meta': meta})
    return sources


def _load_facts_file(path, raw=None):
    if raw is None:
        raw = Path(path).read_bytes()
    facts = json.loads(raw)
    digest = lifecycle.digest(raw)
    key = (facts.get('taskKey') if isinstance(facts, dict) else None) \
        or ('facts-%s' % digest)
    doc = eff_collect.collect_facts(
        facts, task_key=str(key), evidence_ref='facts:%s' % digest)
    # The facts row's worktree is a private path; keep it out of the task
    # identity, then recompute the trace id over the sanitized document.
    doc['task']['repo'] = None
    doc = _finish_trace(doc)
    meta = {'repo': None, 'repoPath': facts.get('repoPath')
            if isinstance(facts, dict) else None,
            'observedBaselineSha': (facts.get('baselineSha')
                                    or facts.get('baseline_sha'))
            if isinstance(facts, dict) else None,
            'taskKey': doc['task'].get('taskKey'),
            'issue': doc['task'].get('issue')}
    return [{'kind': 'facts', 'ref': 'facts:%s' % digest,
             'inputDigest': digest, 'trace': doc, 'meta': meta}]


def _scan_ledger_bindings(task_dir):
    """Per-attempt worktree bindings + inventory row, without collect_task.

    Reads ``task.json`` and the event chain once — the enumeration half of a
    ledger collect — and folds only the fields session binding needs
    (attempt-opened baseline, latest worktree event). The full normalize +
    classify pass stays behind the backfill budget.
    """
    task_json = _read_json(Path(task_dir) / 'task.json')
    events = lifecycle._events(Path(task_dir))
    attempts = {}
    order = []
    stamps = []
    for event in events:
        if isinstance(event.get('at'), (int, float)) \
                and not isinstance(event.get('at'), bool):
            stamps.append(event['at'])
        attempt_id = event.get('attemptId')
        if event.get('kind') == 'attempt-opened' and attempt_id not in attempts:
            attempts[attempt_id] = {'baseline': event.get('baseline'),
                                    'worktree': None}
            order.append(attempt_id)
        record = attempts.get(attempt_id)
        if record is not None and event.get('kind') == 'worktree' \
                and event.get('worktree') is not None:
            record['worktree'] = event.get('worktree')
    rows = [{'attemptId': attempt_id,
             'path': (attempts[attempt_id]['worktree'] or {}).get('path'),
             'worktreeId': (attempts[attempt_id]['worktree'] or {})
             .get('worktreeId'),
             'sha': ((attempts[attempt_id]['baseline'] or {})
                     .get('sha'))}
            for attempt_id in order]
    counts = {'records': len(events),
              'windowStart': min(stamps) if stamps else None,
              'windowEnd': max(stamps) if stamps else None,
              'missing': []}
    return task_json, rows, counts


def _minimal_task(task_json, task_key):
    """Task identity fields a pending ledger task can still prove."""
    baseline = task_json.get('baseline')
    return {'taskKey': task_key,
            'issue': task_json.get('issue'),
            'repo': task_json.get('repo'),
            'providerIdentity': task_json.get('providerIdentity'),
            'baselineSha': (baseline.get('sha')
                            if isinstance(baseline, dict) else None)}


def _pending_meta(task_json, task_key):
    """Conservative meta for a task whose trace is still backfilling.

    ``sourceIssueAutoDiscovered`` stays True so nothing bound to incomplete
    evidence can look publishable; the exact meta replaces it once the
    collect commits.
    """
    identity = task_json.get('providerIdentity') or {}
    repo = None
    if isinstance(identity.get('owner'), str) \
            and isinstance(identity.get('repo'), str):
        repo = '%s/%s' % (identity['owner'], identity['repo'])
    if repo is None:
        repo = task_json.get('repo')
    baseline = task_json.get('baseline')
    return {'repo': repo, 'sourceIssueAutoDiscovered': True,
            'repoPath': task_json.get('repoPath'),
            'observedBaselineSha': (task_json.get('baselineSha')
                                    or (baseline.get('sha')
                                        if isinstance(baseline, dict)
                                        else None)),
            'taskKey': task_key, 'issue': task_json.get('issue')}


def _ledger_scan_failure(task_dir):
    """Classify a failed binding scan: permission loss vs deletion vs corrupt."""
    try:
        task_dir = Path(task_dir)
        if not task_dir.is_dir():
            return 'ledger_vanished'
        task_json = task_dir / 'task.json'
        if not task_json.is_file():
            return 'ledger_vanished'
        if not os.access(task_json, os.R_OK):
            return 'ledger_permission'
    except OSError:
        return 'ledger_vanished'
    return 'ledger_scan_failed'


def _load_ledger_dir(state_dir, host, index=None):
    stats = index.stats if index is not None else incremental.Stats()
    sources, errors = [], []
    bindings = defaultdict(list)
    bindings_complete = True
    inventory = {'sources': [], 'tasks': [], 'eventCount': 0,
                 'taskCount': 0, 'truncated': False,
                 'bindingsComplete': True}
    tasks_dir = Path(state_dir) / 'ledger' / 'tasks'
    version = incremental.live_pipeline_fingerprint()
    if tasks_dir.is_dir():
        for task_dir in sorted(tasks_dir.iterdir()):
            if not task_dir.is_dir() or task_dir.is_symlink():
                continue
            name = task_dir.name
            if index is not None:
                index.note_seen('ledger', name)
            marker = incremental.dir_marker(task_dir)
            prev = index.source_get('ledger', name) if index else None
            doc = meta = None
            binding_rows, counts = [], {'records': 0, 'missing': []}
            task_json = None
            outcome = None
            # Trusted reuse requires all three: the directory revision is
            # unchanged, the pipeline that produced the stored trace and
            # bindings is the same code, and the task is still readable.
            prev_stable = (index is not None and marker is not None
                           and prev is not None
                           and prev.get('revision') == marker['revision']
                           and prev.get('version') == version
                           and incremental.ledger_readable(task_dir))
            if prev_stable and prev.get('traceKey'):
                candidate = index.artifact_get('trace-doc',
                                               prev['traceKey'])
                post = incremental.dir_marker(task_dir)
                if candidate is not None and post is not None \
                        and post['revision'] == marker['revision']:
                    doc = candidate
                    meta = prev.get('meta')
                    binding_rows = prev.get('bindings') or []
                    counts = prev.get('counts') or counts
                    outcome = 'reused'
                    stats.note(incremental.STATUS_REUSED)
                    if index.writable:
                        index.source_put('ledger', name,
                                         {**prev, 'status': 'reused'})
            if outcome is None:
                # Fresh path: the binding scan and the collect must see one
                # consistent directory — the stat signature is bracketed
                # around both, and drift retries the whole attempt. A task
                # whose bindings cannot be proven stable marks the entire
                # binding inventory incomplete: a dropped task could have
                # shared a worktree, so no binding may look uniquely held.
                spent = None
                for _attempt in range(2):
                    m1 = incremental.dir_marker(task_dir)
                    try:
                        with stats.timed('enumerate'):
                            stats.call('enumerate')
                            stats.bytes_read += (m1 or {}).get('bytes', 0)
                        task_json, binding_rows, counts = \
                            _scan_ledger_bindings(task_dir)
                    except Exception as error:
                        errors.append(
                            {'source': 'ledger:%s' % name,
                             'error': getattr(error, 'code',
                                              type(error).__name__)})
                        stats.note(incremental.STATUS_UNREADABLE)
                        stats.reason(_ledger_scan_failure(task_dir))
                        inventory['tasks'].append(
                            {'taskKey': name, 'records': 0,
                             'missing': ['ledger_unreadable']})
                        outcome = 'scan_failed'
                        break
                    if spent is None:
                        spent = stats.spend('ledger-collect',
                                            'ledger:%s' % name)
                    collect_error = None
                    if spent:
                        try:
                            with stats.timed('collect'):
                                stats.call('collect')
                                stats.bytes_parsed += (m1 or {}).get(
                                    'bytes', 0)
                                doc = trace_collect.collect_task(
                                    state_dir, name)
                        except Exception as error:
                            collect_error = error
                            doc = None
                    m2 = incremental.dir_marker(task_dir)
                    if m1 is None or m2 is None \
                            or m1['revision'] != m2['revision']:
                        doc = None
                        continue
                    if collect_error is not None:
                        errors.append(
                            {'source': 'ledger:%s' % name,
                             'error': getattr(collect_error, 'code',
                                              type(collect_error).__name__)})
                        stats.note(incremental.STATUS_UNREADABLE)
                        stats.reason('ledger_collect_failed')
                        inventory['tasks'].append(
                            {'taskKey': name,
                             'records': counts.get('records', 0),
                             'missing': counts.get('missing', [])
                             + ['ledger_unreadable']})
                        meta = _pending_meta(task_json, name)
                        outcome = 'collect_failed'
                    elif doc is not None:
                        meta = _meta_from(task_json, doc)
                        outcome = 'collected'
                        stats.note(incremental.STATUS_ADDED
                                   if prev is None
                                   else incremental.STATUS_RECOMPUTED)
                        if index is not None and index.writable:
                            index.artifact_put('trace-doc',
                                               doc['traceId'], doc)
                            index.source_put('ledger', name, {
                                'revision': m2['revision'],
                                'markerKind': m2['kind'],
                                'version': version,
                                'traceKey': doc['traceId'],
                                'meta': meta, 'bindings': binding_rows,
                                'counts': counts,
                                'status': 'recomputed'})
                    else:
                        stats.note(incremental.STATUS_PENDING)
                        meta = _pending_meta(task_json, name)
                        if index is not None and index.writable:
                            index.source_put('ledger', name, {
                                'revision': m2['revision'],
                                'markerKind': m2['kind'],
                                'version': version,
                                'traceKey': None, 'meta': meta,
                                'bindings': binding_rows, 'counts': counts,
                                'status': 'pending'})
                        outcome = 'pending'
                    break
                if outcome is None:
                    # Every attempt drifted mid-scan: the binding rows are
                    # unproven, so the whole inventory fails closed.
                    stats.note(incremental.STATUS_PENDING)
                    stats.reason('revision_unstable')
                    stats.pending.append('ledger:%s' % name)
                    inventory['tasks'].append(
                        {'taskKey': name, 'records': 0,
                         'missing': ['ledger_unstable']})
                    bindings_complete = False
                    continue
                if outcome == 'scan_failed':
                    bindings_complete = False
                    continue
            task_for_binding = (doc['task'] if doc is not None
                                else _minimal_task(task_json or {}, name))
            for row in binding_rows if host is not None else []:
                path = row.get('path')
                if live_sessions._bound(path, row.get('worktreeId'), host):
                    bindings[path].append(
                        (task_for_binding, meta, row.get('sha')))
                elif path:
                    errors.append({'source': 'ledger',
                                   'error': 'worktree_binding_invalid'})
            if doc is not None:
                sources.append({'kind': 'ledger',
                                'ref': 'ledger:%s' % name,
                                'inputDigest': doc['traceId'],
                                'trace': doc, 'meta': meta})
            if outcome != 'collect_failed':
                inventory['eventCount'] += counts.get('records', 0)
                inventory['tasks'].append(
                    {'taskKey': name, 'records': counts.get('records', 0),
                     'windowStart': counts.get('windowStart'),
                     'windowEnd': counts.get('windowEnd'),
                     'missing': counts.get('missing', [])})
    inventory['taskCount'] = len(inventory['tasks'])
    inventory['sources'] = [{'kind': 'ledger', 'ref': str(tasks_dir),
                             'records': inventory['eventCount'],
                             'taskCount': inventory['taskCount'],
                             'truncated': 0, 'missing': []}]
    inventory['bindingsComplete'] = bindings_complete
    return sources, inventory, errors, bindings


def _load_explicit(kind, path, loader, index, stats):
    """One explicit input file: content digest is the trusted revision."""
    raw = Path(path).read_bytes()
    digest = lifecycle.digest(raw)
    stats.bytes_read += len(raw)
    key = incremental._digest(
        ['explicit', kind, digest, LIVE_SCHEMA_VERSION,
         trace.TRACE_SCHEMA_VERSION,
         incremental.live_pipeline_fingerprint()])
    loaded = index.artifact_get('file-sources', key) if index else None
    if loaded is not None:
        stats.note(incremental.STATUS_REUSED)
        stats.reason('verified_by_digest')
        slot = 'file:%s:%s' % (kind, os.path.realpath(path))
        for item in loaded:
            item['poolRef'] = slot
            item['poolRefs'] = [slot]
        return loaded
    if index is not None and not stats.spend('file-parse', '%s:%s' % (kind, path)):
        stats.note(incremental.STATUS_PENDING)
        return []
    with stats.timed('parse'):
        stats.call('parse')
        stats.bytes_parsed += len(raw)
        loaded = loader(path, raw=raw)
    if index is not None and index.writable:
        index.artifact_put('file-sources', key, loaded)
    # The pool's source identity is the stable input slot (kind + real
    # path), never the content digest: an edited file keeps its slot so
    # vanished anchors withdraw as not-reobserved instead of suspending
    # forever under a dead digest ref.
    slot = 'file:%s:%s' % (kind, os.path.realpath(path))
    for item in loaded:
        item['poolRef'] = slot
        item['poolRefs'] = [slot]
    stats.note(incremental.STATUS_ADDED)
    return loaded


def load_sources(args, config, index=None):
    stats = index.stats if index is not None else incremental.Stats()
    sources, summaries, errors = [], [], []
    ledger = args.ledger_state_dir or args.state_dir or config['host']['stateDir']
    host = config.get('host')
    ledger_sources = []
    bindings = None
    if args.ledger_state_dir or (Path(ledger) / 'ledger' / 'tasks').is_dir():
        ledger_sources, inventory, ledger_errors, bindings = _load_ledger_dir(
            ledger, host, index=index)
        if not inventory.get('bindingsComplete', True):
            # A task whose binding inventory could not be proven stable may
            # share any worktree: no session binding may look uniquely held,
            # so every session degrades to observation-only this run.
            bindings = {}
            errors.append({'source': 'ledger',
                           'error': 'bindings_incomplete'})
        if host:
            ledger_sources = [source for source in ledger_sources
                              if source['trace']['task'].get('repo') == host['selector']
                              and source['trace']['task'].get('providerIdentity') == host['identity']]
            # Session binding sees the same host scope as the ledger rows:
            # a task outside this host's repo/provider never binds a session.
            bindings = {path: [entry for entry in rows
                               if entry[0].get('repo') == host['selector']
                               and entry[0].get('providerIdentity')
                               == host['identity']]
                        for path, rows in (bindings or {}).items()}
            bindings = {path: rows for path, rows in bindings.items() if rows}
        sources.extend(ledger_sources)
        errors.extend(ledger_errors)
        summaries.append({'kind': 'ledger', 'ref': ledger,
                          'taskCount': inventory.get('taskCount'),
                          'eventCount': inventory.get('eventCount'),
                          'truncated': inventory.get('truncated')})
    if host and config['discoverSessions'] and not (args.session or args.facts or args.trace):
        native, summary = live_sessions.discover(
            ledger, ledger_sources, host, errors, roots=config['sessionRoots'],
            ledger_only=config['ledgerOnly'], index=index, bindings=bindings)
        sources.extend(native)
        summaries.append(summary)
    for path in args.trace or []:
        try:
            loaded = _load_explicit('trace', path, _load_trace_file,
                                    index, stats)
        except Exception as error:
            errors.append({'source': 'trace:%s' % path,
                           'error': getattr(error, 'code',
                                            type(error).__name__)})
            continue
        sources.extend(loaded)
        summaries.append({'kind': 'trace', 'ref': path,
                          'count': len(loaded),
                          'digest': lifecycle.digest(Path(path).read_bytes())})
    for path in args.session or []:
        try:
            loaded = _load_explicit('session', path, _load_session_file,
                                    index, stats)
        except Exception as error:
            errors.append({'source': 'session:%s' % path,
                           'error': getattr(error, 'code',
                                            type(error).__name__)})
            continue
        sources.extend(loaded)
        summaries.append({'kind': 'session', 'ref': path,
                          'count': len(loaded),
                          'digest': lifecycle.digest(Path(path).read_bytes())})
    for path in args.facts or []:
        try:
            loaded = _load_explicit('facts', path, _load_facts_file,
                                    index, stats)
        except Exception as error:
            errors.append({'source': 'facts:%s' % path,
                           'error': getattr(error, 'code',
                                            type(error).__name__)})
            continue
        sources.extend(loaded)
        summaries.append({'kind': 'facts', 'ref': path, 'count': len(loaded),
                          'digest': lifecycle.digest(Path(path).read_bytes())})
    return sources, summaries, errors


# ---------------------------------------------------------------------------
# Analysis cache: one immutable row per traceId; unchanged inputs are not
# re-mined, changed inputs get a new traceId and a fresh row.
# ---------------------------------------------------------------------------

def _step_index(doc):
    index = {}
    for attempt in doc.get('attempts') or []:
        for step in attempt.get('steps') or []:
            index[(attempt.get('attemptId'), step.get('seq'))] = step
    return index


def _step_duration_ms(step):
    detail = (step or {}).get('detail') or {}
    for key in ('durationMs', 'toolWallMs', 'innerToolWallMs'):
        value = detail.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) \
                and value >= 0:
            return int(value)
    exec_info = detail.get('exec') or {}
    start, end = exec_info.get('start'), exec_info.get('end')
    if isinstance(start, (int, float)) and isinstance(end, (int, float)) \
            and end >= start:
        return int(end - start)
    return None


def _entry_avoidable_ms(entry, index):
    """Conservative per-occurrence avoidable milliseconds for one hit entry."""
    evidence = entry.get('evidence') or []
    if len(evidence) < 2:
        return None, None
    durations = []
    for ref in evidence[1:]:
        step = index.get((ref.get('attemptId'), ref.get('seq')))
        duration = _step_duration_ms(step)
        if (duration is not None and step.get('clockSource') == 'epoch_ms'
                and isinstance(step.get('at'), (float, int))):
            durations.append((duration, step['at']))
    if not durations:
        return None, None
    # Low estimate: the cheapest redundant observation, not the sum, so an
    # unmeasured expensive repeat cannot inflate the benefit.
    return min(durations)


def _observed_baseline(doc, evidence):
    """Baseline SHA proven by the cited attempts only — never borrowed.

    The task-level baseline is a fallback only for a lone, non-placeholder
    attempt that recorded none; ``quota-blocked:`` placeholders and
    multi-attempt traces stay unknown rather than merging another attempt's
    SHA into the evidence.
    """
    attempts = {a.get('attemptId'): a.get('baselineSha')
                for a in doc.get('attempts', [])}
    ids = {item.get('attemptId') for item in evidence
           if isinstance(item, dict) and item.get('attemptId')}
    cited = ids or set(attempts)
    values = {attempts.get(key) for key in cited}
    present = {value for value in values
               if isinstance(value, str) and value}
    if len(values) == 1 and len(present) == 1:
        return present.pop()
    if values and not present and len(attempts) == 1 \
            and cited == set(attempts):
        only = next(iter(attempts))
        if not (isinstance(only, str) and only.startswith('quota-blocked:')):
            return (doc.get('task') or {}).get('baselineSha')
    return None


def _attempt_outcome_label(doc, attempt_id, fallback):
    """The attempt's own outcome label; task label only when unrecorded."""
    for row in ((doc.get('outcome') or {}).get('attempts') or []):
        if row.get('attemptId') == attempt_id:
            label = (row.get('outcome') or {}).get('label')
            if label:
                return label
    return fallback


def _pool_event_reason(detector_id, item, result):
    """The specific per-event cause a problem key groups by (M3).

    Read from the detector row itself — never from the legacy candidate's
    mechanism-only fields. ``None`` keeps the occurrence observation-only.
    """
    if detector_id == detector.QUOTA_ADMISSION:
        reasons = item.get('reasons')
        if isinstance(reasons, list) and reasons:
            return ';'.join(sorted(str(reason) for reason in reasons))
        mechanism = item.get('mechanism') or result.get('mechanism')
        if mechanism == 'quota_below_reserve':
            return 'windows_below_reserve'
        return None
    if detector_id == detector.STARTUP_DELIVERY:
        match = re.search(r'reason=(\S+)', item.get('note') or '')
        return match.group(1) if match else None
    reason = item.get('reason')
    return reason if isinstance(reason, str) and reason else None


def _pool_events(doc, detector_id, result, items, *, site=None):
    """Resolve detector evidence items to stable per-event anchors.

    The anchor digests the underlying step's (kind, at, clockSource,
    detail) — content identity, not the per-document ``seq`` — so the same
    event reached through two sources merges only when the event itself is
    identical. ``eventAt`` is epoch-ms only; anything else stays None and
    can never prove within-window eligibility.
    """
    index = _step_index(doc)
    task_label = ((doc.get('outcome') or {}).get('task') or {}).get('label')
    events = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        attempt_id = item.get('attemptId')
        step = index.get((attempt_id, item.get('seq')))
        if step is not None:
            anchor = lifecycle.digest(lifecycle.canonical({
                'kind': step.get('kind'), 'at': step.get('at'),
                'clockSource': step.get('clockSource'),
                'detail': step.get('detail')}))
            at = step.get('at')
            event_at = int(at) if step.get('clockSource') == 'epoch_ms' \
                and isinstance(at, (int, float)) \
                and not isinstance(at, bool) and at >= 100_000_000_000 \
                else None
        else:
            anchor = lifecycle.digest(lifecycle.canonical({
                'item': {key: item.get(key) for key in
                         ('attemptId', 'seq', 'kind', 'note', 'mechanism',
                          'reasons')}}))
            event_at = None
        events.append({
            'attemptId': attempt_id,
            'anchor': anchor,
            'eventAt': event_at,
            'reason': _pool_event_reason(detector_id, item, result),
            'mechanism': item.get('mechanism') or result.get('mechanism'),
            'outcome': _attempt_outcome_label(doc, attempt_id, task_label),
            'site': site,
            'evidence': [{key: item.get(key) for key in
                          ('attemptId', 'seq', 'kind', 'note', 'mechanism',
                           'reasons', 'phase') if item.get(key) is not None}],
        })
    return events


def _efficiency_site(entry):
    """Stable digest of the efficiency entry's read site (path+range)."""
    return lifecycle.digest(lifecycle.canonical(
        [entry.get('path'), entry.get('range')]))[:16]


def _failure_candidate(doc, detector_id, result, mechanism, evidence,
                       task, repo, meta, label, events=None):
    first = evidence[0] if evidence and isinstance(evidence[0], dict) else {}
    signature = detector.MECHANISM_SIGNATURES.get(mechanism) \
        or result.get('signature')
    attempt_id = first.get('attemptId')
    outcome = _attempt_outcome_label(doc, attempt_id, label)
    candidate = {
        'kind': 'failure', 'outcome': outcome, 'taskKey': task.get('taskKey'),
        'attemptId': attempt_id,
        'case': 'trace:%s' % str(doc.get('traceId'))[:12],
        'mechanism': mechanism,
        'detector': detector_id,
        'detectorVersion': result.get('detectorVersion'),
        'location': 'auto-evolve.%s' % mechanism,
        'signature': signature,
        'repo': repo,
        'observedBaselineSha': _observed_baseline(doc, evidence),
        'reproducibleOnBaseline': None,
        'origin': meta.get('origin') or task.get('origin'),
        'sourceIssueAutoDiscovered': (
            meta.get('sourceIssueAutoDiscovered')
            or task.get('sourceIssueAutoDiscovered')) is True,
        'evidenceRefs': ['trace:%s' % doc.get('traceId')],
        'observationGap': outcome == 'unknown',
    }
    if events:
        candidate['poolEvents'] = events
    return candidate


def _failure_candidates(doc, detections, meta):
    task = doc.get('task') or {}
    label = ((doc.get('outcome') or {}).get('task') or {}).get('label')
    repo = meta.get('repo') or _meta_from({}, doc)['repo']
    candidates = []
    for detector_id in sorted(detections):
        result = detections[detector_id] or {}
        if result.get('status') != 'hit':
            continue
        evidence = [item for item in (result.get('evidence') or [])
                    if isinstance(item, dict)]
        if detector_id == detector.QUOTA_ADMISSION and any(
                item.get('mechanism') for item in evidence):
            # Each snapshot is judged independently: split the merged hit
            # back into per-(attempt, mechanism) candidates so a
            # no-baseline quota placeholder and a later development attempt
            # are evidenced — and baselined — separately.
            groups = {}
            for item in evidence:
                key = (item.get('attemptId'),
                       item.get('mechanism') or result.get('mechanism'))
                groups.setdefault(key, []).append(item)
            for (_attempt_id, mechanism), rows in groups.items():
                candidates.append(_failure_candidate(
                    doc, detector_id, result, mechanism, rows,
                    task, repo, meta, label,
                    events=_pool_events(doc, detector_id, result, rows)))
            continue
        candidates.append(_failure_candidate(
            doc, detector_id, result, result.get('mechanism'), evidence,
            task, repo, meta, label,
            events=_pool_events(doc, detector_id, result, evidence)))
    return candidates


def _efficiency_pool_event(doc, detector_id, result, entry):
    """One occurrence per verified efficiency entry (the read-group event).

    The anchor binds the entry's stable content — detector, read site,
    content digest, member attempts and read count — never per-document
    seqs, so a re-collected trajectory of the same task re-judges the same
    occurrence instead of double-counting it.
    """
    site = _efficiency_site(entry)
    attempt_ids = sorted({
        item.get('attemptId') for item in (entry.get('evidence') or [])
        if isinstance(item, dict) and item.get('attemptId')})
    step_index = _step_index(doc)
    stamps = []
    for item in entry.get('evidence') or []:
        if not isinstance(item, dict):
            continue
        step = step_index.get((item.get('attemptId'), item.get('seq')))
        at = (step or {}).get('at')
        if (step or {}).get('clockSource') == 'epoch_ms' \
                and isinstance(at, (int, float)) \
                and not isinstance(at, bool) and at >= 100_000_000_000:
            stamps.append(int(at))
    # Event times are part of the anchor: two read groups over the same
    # site with identical content but different timestamps (e.g. the same
    # segment re-read across a write) are different events, not one.
    anchor = lifecycle.digest(lifecycle.canonical([
        'efficiency-entry', detector_id, site,
        entry.get('contentDigest'), attempt_ids, entry.get('reads'),
        sorted(set(stamps))]))
    first = ((entry.get('evidence') or [{}])[0] or {})
    return {
        'attemptId': first.get('attemptId'),
        'anchor': anchor,
        'eventAt': max(stamps) if stamps else None,
        'reason': result.get('signature'),
        'mechanism': result.get('mechanism'),
        'outcome': ((doc.get('outcome') or {}).get('task') or {})
        .get('label'),
        'site': site,
        'evidence': [{'path': entry.get('path'),
                      'range': entry.get('range'),
                      'reads': entry.get('reads'),
                      'contentDigest': entry.get('contentDigest')}],
    }


def _efficiency_candidates(doc, detections, meta):
    task = doc.get('task') or {}
    index = _step_index(doc)
    repo = meta.get('repo') or _meta_from({}, doc)['repo']
    candidates = []
    for detector_id in sorted(detections):
        if detector_id in eff_detect.OBSERVER_DETECTORS:
            continue
        result = detections[detector_id] or {}
        if result.get('status') != 'hit':
            continue
        for position, entry in enumerate(result.get('candidates') or []):
            avoidable, observed_at = _entry_avoidable_ms(entry, index)
            candidate = {
                'kind': 'efficiency',
                'outcome': ((doc.get('outcome') or {}).get('task') or {})
                .get('label'),
                'taskKey': task.get('taskKey'),
                'attemptId': ((entry.get('evidence') or [{}])[0] or {})
                .get('attemptId'),
                'case': 'trace:%s#%s:%d' % (str(doc.get('traceId'))[:12],
                                          detector_id, position),
                'mechanism': result.get('mechanism'),
                'detector': detector_id,
                'detectorVersion': result.get('detectorVersion'),
                'location': 'auto-evolve.%s' % result.get('mechanism'),
                'signature': result.get('signature'),
                'repo': repo,
                'observedBaselineSha': _observed_baseline(doc, entry.get('evidence') or []),
                'reproducibleOnBaseline': None,
                'origin': meta.get('origin') or task.get('origin'),
                'sourceIssueAutoDiscovered': (
                    meta.get('sourceIssueAutoDiscovered')
                    or task.get('sourceIssueAutoDiscovered')) is True,
                'avoidableMs': avoidable, 'observedAt': observed_at,
                'observationGap': bool(entry.get('gaps')),
                'evidenceRefs': ['trace:%s' % doc.get('traceId')],
            }
            candidate['poolEvents'] = [
                _efficiency_pool_event(doc, detector_id, result, entry)]
            candidates.append(candidate)
    return candidates


def _trace_row(state_dir, source, index=None, use_cache=True):
    doc = source['trace']
    trace_id = doc.get('traceId')
    require(isinstance(trace_id, str) and trace_id, 'trace_id_required')
    policy = source.get('detectorPolicy') or {}
    meta = source.get('meta') or {}
    persist = bool(source.get('persist'))
    stats = index.stats if index is not None else None
    # The row cache key covers every input that can change the row: schema,
    # trace content id, declared input digest, source meta, detector policy,
    # both detector registries, the analysis schema and the analysis code
    # fingerprint — a single detector upgrade invalidates only its own
    # detection artifacts, never the whole row silently.
    cache_key = lifecycle.digest(lifecycle.canonical(
        [LIVE_SCHEMA_VERSION, trace_id, source.get('inputDigest'), meta,
         policy, detector.detector_versions(),
         eff_detect.detector_versions(), efficiency.EFFICIENCY_SCHEMA_VERSION,
         problem_pool.POOL_EVENTS_VERSION,
         incremental.efficiency_fingerprint()]))
    cache = Path(state_dir) / LIVE_DIR / 'traces' / (cache_key + '.json')
    if use_cache and cache.is_file():
        return _read_json(cache)
    failure = {}
    policy_fingerprint = lifecycle.digest(lifecycle.canonical(policy or {}))
    for detector_id in sorted(detector.detector_versions()):
        version = detector.detector_versions()[detector_id]
        key = incremental._digest(
            ['detection', 'failure', trace_id, detector_id, version, ''])
        result = index.artifact_get('detection', key) if index else None
        if result is None:
            if stats is not None:
                stats.call('detect')
                with stats.timed('detect'):
                    result = detector.detect(detector_id, doc)
            else:
                result = detector.detect(detector_id, doc)
            if index is not None and persist:
                index.artifact_put('detection', key, result)
        failure[detector_id] = result
    efficiency_detections = {}
    for detector_id in sorted(eff_detect.detector_versions()):
        version = eff_detect.detector_versions()[detector_id]
        key = incremental._digest(
            ['detection', 'efficiency', trace_id, detector_id, version,
             policy_fingerprint])
        result = index.artifact_get('detection', key) if index else None
        if result is None:
            if stats is not None:
                stats.call('detect')
                with stats.timed('detect'):
                    result = eff_detect.detect(detector_id, doc,
                                               policy=policy)
            else:
                result = eff_detect.detect(detector_id, doc, policy=policy)
            if index is not None and persist:
                index.artifact_put('detection', key, result)
        efficiency_detections[detector_id] = result
    analysis_key = incremental._digest(
        ['analysis', trace_id, efficiency.EFFICIENCY_SCHEMA_VERSION,
         incremental.efficiency_fingerprint()])
    analysis = index.artifact_get('analysis', analysis_key) if index else None
    if analysis is None:
        if stats is not None:
            stats.call('analysis')
            with stats.timed('analysis'):
                analysis = efficiency.analyze(doc)
        else:
            analysis = efficiency.analyze(doc)
        if index is not None and persist:
            index.artifact_put('analysis', analysis_key, analysis)
    row = {
        'schemaVersion': LIVE_SCHEMA_VERSION,
        'traceId': trace_id,
        'kind': source.get('kind'), 'ref': source.get('ref'),
        'poolRef': source.get('poolRef'),
        'poolRefs': source.get('poolRefs'),
        'inputDigest': source.get('inputDigest'),
        'task': {
            'taskKey': (doc.get('task') or {}).get('taskKey'),
            'repo': (doc.get('task') or {}).get('repo'),
            'issue': (doc.get('task') or {}).get('issue'),
            'baselineSha': (doc.get('task') or {}).get('baselineSha'),
            'providerIdentity': (doc.get('task') or {}).get('providerIdentity'),
        },
        'meta': meta,
        'outcome': ((doc.get('outcome') or {}).get('task') or {}).get('label'),
        'evidenceSource': {'kind': (doc.get('evidenceSource') or {}).get('kind'),
                           'parserVersion': (doc.get('evidenceSource') or {})
                           .get('parserVersion')},
        'failureDetections': failure,
        'efficiencyDetections': efficiency_detections,
        'analysis': analysis,
        'candidates': (_failure_candidates(doc, failure, meta)
                       + _efficiency_candidates(doc, efficiency_detections,
                                                meta)),
    }
    if persist and use_cache:
        _live_dir(state_dir, 'traces')
        try:
            _write_json_immutable(cache, row)
        except FileExistsError:
            pass
    return row


# ---------------------------------------------------------------------------
# Baseline reproduction: observed baseline vs configured/current baseline.
# ---------------------------------------------------------------------------

def _git_head(repo_path, ref='HEAD'):
    try:
        completed = subprocess.run(
            ['git', '-C', str(repo_path), 'rev-parse', '--verify', ref],
            capture_output=True, text=True, timeout=10, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0:
        return None
    head = completed.stdout.strip()
    return head if SHA40.match(head) else None


def current_baseline(repo, meta, config):
    """The baseline reproduction is judged against, or None when unknown."""
    entry = (config.get('baselines') or {}).get(repo) or {}
    # A trace cannot choose the checkout against which it is verified.
    if entry.get('repoPath'):
        return _git_head(entry['repoPath'])
    host = config.get('host')
    if not entry and host and host['repo'] == repo and host.get('branch'):
        # Only use the local default branch of this target's own checkout.
        checkout = Path(__file__).resolve().parent
        try:
            remote = subprocess.check_output(
                ['git', '-C', str(checkout), 'remote', 'get-url', 'origin'],
                text=True, stderr=subprocess.DEVNULL, timeout=10).strip()
        except (OSError, subprocess.SubprocessError):
            return None
        if remote.removesuffix('.git') in ('https://github.com/' + repo,
                                         'git@github.com:' + repo):
            return _git_head(checkout, 'refs/heads/' + host['branch'])
    value = entry.get('baselineSha')
    return value if isinstance(value, str) and SHA40.fullmatch(value) else None


# swarm-orca self-diagnostic defaults: repo-relative path prefixes whose change
# can plausibly fix or mask each verified mechanism. The ancestor check diffs
# only this controlled set. Another project injects its own mapping through
# config `mechanismPaths` (mechanism -> list of repo-relative prefixes); a
# mechanism missing from both never promotes across baselines and stays
# fail-closed (None -> baseline_reproduction_unverified).
_DELIVERY_PATHS = (
    'swarm/skills/auto-evolve/',
    'swarm/auto_evolve_lifecycle.py',
    'swarm/auto_evolve_scheduler.py',
    'swarm/auto_evolve_scheduler_attempts.py',
    'swarm/auto_evolve_scheduler_common.py',
    'swarm/auto_evolve_scheduler_authorization.py',
    'swarm/auto_evolve_scheduler_emergency.py',
    'swarm/auto_evolve_scheduler_round.py',
    'swarm/auto_evolve_scheduler_store.py',
)
_QUOTA_PATHS = (
    'swarm/skills/auto-evolve/',
    'swarm/auto_evolve_capacity.py',
    'swarm/auto_evolve_center.py',
    'swarm/auto_evolve_lifecycle.py',
    'swarm/auto_evolve_plan.py',
    'swarm/auto_evolve_scheduler.py',
    'swarm/auto_evolve_scheduler_attempts.py',
    'swarm/auto_evolve_scheduler_common.py',
    'swarm/auto_evolve_scheduler_authorization.py',
    'swarm/auto_evolve_scheduler_emergency.py',
    'swarm/auto_evolve_scheduler_round.py',
    'swarm/auto_evolve_scheduler_store.py',
)
_SESSION_PATHS = (
    'swarm/skills/',
    'swarm/session_retrospective.py',
    'swarm/auto_evolve_efficiency_collect.py',
    'swarm/auto_evolve_trace_collect.py',
)
# Repeated test execution is changed by the runner scripts themselves. The
# detector/analysis code that *notices* the waste — session_taxonomy.py,
# auto_evolve_efficiency_mining.py, the efficiency detectors — is deliberately
# absent: upgrading the observer must never mark every historical task fixed
# (issue #682). A mechanism without a mapping stays fail-closed.
_TEST_COST_PATHS = (
    'swarm/tests/run_offline.sh',
    'swarm/tests/run_blast.sh',
)
# Poll/sleep waiting is agent behaviour shaped by the skills that instruct it;
# blocking low-output commands and repeated command failures are additionally
# owned by the test runners agents keep re-invoking.
_OBSERVATION_PATHS = (
    'swarm/skills/',
)
_COMMAND_WASTE_PATHS = (
    'swarm/skills/',
    'swarm/tests/run_offline.sh',
    'swarm/tests/run_blast.sh',
)
MECHANISM_PATHS = {
    'launch_command_ineffective': _DELIVERY_PATHS,
    'task_delivery_unconfirmed': _DELIVERY_PATHS,
    'status_reporting_gap': _DELIVERY_PATHS,
    'delivery_evidence_missing': _DELIVERY_PATHS,
    'quota_below_reserve': _QUOTA_PATHS,
    'stale_activity_evidence': _QUOTA_PATHS,
    'quota_evidence_missing': _QUOTA_PATHS,
    'repeated_identical_read': _SESSION_PATHS,
    'no_progress_polling': _SESSION_PATHS,
    eff_mining.MECHANISM: _TEST_COST_PATHS,
    eff_mining.EXCESSIVE_POLLING: _OBSERVATION_PATHS,
    eff_mining.EXPLICIT_SLEEP_WAIT: _OBSERVATION_PATHS,
    eff_mining.BLOCKING_LOW_OUTPUT: _COMMAND_WASTE_PATHS,
    eff_mining.REPEATED_COMMAND_FAILURE: _COMMAND_WASTE_PATHS,
}


def _git_run(repo_path, args, timeout=10):
    """(returncode, stdout); (None, None) when git itself cannot run."""
    try:
        completed = subprocess.run(
            ['git', '-C', str(repo_path)] + list(args),
            capture_output=True, text=True, timeout=timeout, check=False)
    except (OSError, subprocess.SubprocessError):
        return None, None
    return completed.returncode, completed.stdout


def _repo_toplevel(repo_path):
    """The checkout's repo root, or None when it is not a git worktree."""
    code, out = _git_run(repo_path, ['rev-parse', '--show-toplevel'])
    if code != 0 or not out:
        return None
    top = out.strip()
    return top or None


def _baseline_repo_paths(repo, meta, config):
    """Checkouts that may hold the baseline commits, most trusted first."""
    paths = []
    entry = (config.get('baselines') or {}).get(repo) or {}
    repo_path = entry.get('repoPath')
    if isinstance(repo_path, str) and repo_path:
        paths.append(repo_path)
    meta_path = (meta or {}).get('repoPath')
    if isinstance(meta_path, str) and meta_path:
        paths.append(meta_path)
    host = config.get('host')
    if host and host['repo'] == repo and host.get('branch'):
        checkout = Path(__file__).resolve().parent
        try:
            remote = subprocess.check_output(
                ['git', '-C', str(checkout), 'remote', 'get-url', 'origin'],
                text=True, stderr=subprocess.DEVNULL, timeout=10).strip()
        except (OSError, subprocess.SubprocessError):
            remote = None
        if remote and remote.removesuffix('.git') in (
                'https://github.com/' + repo, 'git@github.com:' + repo):
            paths.append(str(checkout))
    return paths


def _ancestor_reproduction(repo_path, observed, current, paths):
    """(verdict, reason): True/False/None plus why the check landed there.

    The diff always runs from the repository root resolved through
    ``rev-parse --show-toplevel``: a checkout pointing into a subdirectory
    must produce the same verdict as the root, because git pathspecs are
    prefix-relative to the ``-C`` directory.
    """
    if not Path(repo_path).is_dir():
        return None, 'no_checkout'
    top = _repo_toplevel(repo_path)
    if top is None:
        return None, 'no_checkout'
    work = top
    for sha in (observed, current):
        code, _ = _git_run(work, ['rev-parse', '--verify', '--quiet',
                                  '%s^{commit}' % sha])
        if code is None:
            return None, 'git_error'
        if code != 0:
            return None, 'object_missing'
    code, _ = _git_run(work, ['merge-base', '--is-ancestor',
                              observed, current])
    if code is None:
        return None, 'git_error'
    if code == 1:
        return None, 'not_ancestor'
    if code != 0:
        return None, 'git_error'
    code, out = _git_run(work, ['diff', '--name-only',
                                '%s..%s' % (observed, current), '--']
                         + list(paths))
    if code != 0:
        return None, 'git_error'
    changed = [line for line in (out or '').splitlines() if line.strip()]
    if changed:
        return False, 'paths_changed'
    return True, 'static_equivalent'


def _valid_mechanism_path(prefix):
    """A repo-relative pathspec prefix, or None when it could escape the diff."""
    if not isinstance(prefix, str) or not prefix:
        return False
    if prefix.startswith('/') or prefix.startswith(':'):
        return False
    parts = prefix.split('/')
    return '..' not in parts


def _mechanism_path_mapping(mechanism, config):
    """(path prefixes, mapping source) or (None, reason) when unusable."""
    injected = (config or {}).get('mechanismPaths') if isinstance(config, dict) else None
    if isinstance(injected, dict) and mechanism in injected:
        value = injected[mechanism]
        if (isinstance(value, (list, tuple)) and value
                and all(_valid_mechanism_path(item) for item in value)):
            return tuple(value), 'config'
        return None, 'mechanism_paths_invalid'
    paths = MECHANISM_PATHS.get(mechanism)
    if paths is None:
        return None, 'mechanism_mapping_missing'
    if not all(_valid_mechanism_path(item) for item in paths):
        return None, 'mechanism_paths_invalid'
    return paths, 'default'


#: Reproduction reasons stable enough to persist: fixed SHAs make ancestry
#: and the controlled path diff immutable; checkout absence, missing objects
#: and git errors are transient and are never cached.
_REPRODUCTION_PERSIST_REASONS = frozenset({'not_ancestor'})


def _reproduction_verdict(candidate, observed, current, meta, config, cache,
                          index=None, stats=None):
    """(True/False/None, check record) for reproducibleOnBaseline.

    None stays fail-closed; the check record names the reason code so
    unverified baselines are counted by cause, never silently merged.
    """
    check = {'observedBaselineSha': observed, 'baselineSha': current,
             'mechanism': candidate.get('mechanism'), 'repo': None,
             'result': 'unverified', 'reason': None, 'mapping': None}

    def done(verdict, reason, mapping=None):
        check['result'] = {True: 'reproduced', False: 'changed',
                           None: 'unverified'}[verdict]
        check['reason'] = reason
        check['mapping'] = mapping
        return verdict, check

    if not observed or not current:
        return done(None, 'baseline_sha_missing')
    if observed == current:
        return done(True, 'same_baseline')
    if not (isinstance(observed, str) and isinstance(current, str)
            and SHA40.fullmatch(observed) and SHA40.fullmatch(current)):
        return done(None, 'baseline_sha_invalid')
    paths, mapping = _mechanism_path_mapping(candidate.get('mechanism'), config)
    if paths is None:
        return done(None, mapping, None)
    repo = candidate.get('repo') or meta.get('repo')
    check['repo'] = repo
    key = (repo, observed, current, candidate.get('mechanism'))
    if cache is not None and key in cache:
        verdict, reason = cache[key]
        return done(verdict, reason, mapping)
    repo_paths = _baseline_repo_paths(repo, meta, config)
    artifact_key = None
    if index is not None:
        artifact_key = incremental._digest(
            ['reproduction', repo, observed, current,
             candidate.get('mechanism'), tuple(paths), tuple(repo_paths)])
        stored = index.artifact_get('reproduction', artifact_key)
        if stored is not None:
            verdict, reason = stored['verdict'], stored['reason']
            if cache is not None:
                cache[key] = (verdict, reason)
            return done(verdict, reason, mapping)
    verdict, reason = None, 'no_checkout'
    if not repo_paths:
        verdict, reason = None, 'no_checkout'
    else:
        if stats is not None:
            stats.call('reproduction')
            with stats.timed('reproduction'):
                for repo_path in repo_paths:
                    verdict, reason = _ancestor_reproduction(
                        repo_path, observed, current, paths)
                    if verdict is not None:
                        break
        else:
            for repo_path in repo_paths:
                verdict, reason = _ancestor_reproduction(repo_path, observed,
                                                         current, paths)
                if verdict is not None:
                    break
    # All candidate checkouts failed: keep the last checkout's reason so the
    # count reflects the most trusted lookup that actually ran git.
    if cache is not None:
        cache[key] = (verdict, reason)
    if index is not None and artifact_key is not None and (
            verdict is not None or reason in _REPRODUCTION_PERSIST_REASONS):
        index.artifact_put('reproduction', artifact_key,
                           {'verdict': verdict, 'reason': reason})
    return done(verdict, reason, mapping)


def _with_reproduction(candidate, row, config, cache=None, index=None,
                       stats=None):
    candidate = dict(candidate)
    meta = row.get('meta') or {}
    repo = candidate.get('repo') or meta.get('repo')
    observed = candidate.get('observedBaselineSha')
    current = current_baseline(repo, meta, config)
    candidate['repo'] = repo
    candidate['baselineSha'] = current or observed
    verdict, check = _reproduction_verdict(
        candidate, observed, current, meta, config, cache,
        index=index, stats=stats)
    candidate['reproducibleOnBaseline'] = verdict
    candidate['baselineCheck'] = check
    return candidate


def _pool_occurrence_inputs(candidates):
    """Expand post-reproduction candidates into pool occurrence inputs.

    One input per (candidate, poolEvent): the candidate carries the shared
    reproduction verdict and publish fingerprint, the event carries the
    per-occurrence anchor, event time, specific reason and attempt outcome.
    Candidates without detector-row events contribute nothing — the pool
    never guesses evidence the detectors did not record.
    """
    inputs = []
    for candidate in candidates or []:
        events = candidate.get('poolEvents') or []
        if not events:
            continue
        kind = candidate.get('kind')
        detector_id = candidate.get('detector')
        mechanism = candidate.get('mechanism')
        if not mechanism or not detector_id:
            continue
        stage = (problem_pool.STAGE_BY_DETECTOR.get(detector_id)
                 or (problem_pool.EFFICIENCY_STAGE
                     if kind == 'efficiency' else 'unknown'))
        fingerprint = None
        signature = candidate.get('signature')
        location_legacy = 'auto-evolve.%s' % mechanism
        if signature:
            try:
                fingerprint = cluster.fingerprint_for({
                    'mechanism': mechanism, 'location': location_legacy,
                    'signature': signature})
            except lifecycle.LifecycleError:
                fingerprint = None
        check = candidate.get('baselineCheck') or {}
        source_refs = candidate.get('poolSourceRefs') \
            or ([candidate['poolSourceRef']]
                if candidate.get('poolSourceRef') else [])
        for event in events:
            if kind == 'efficiency':
                location = '%s%s#%s' % (
                    problem_pool.EFFICIENCY_LOCATION_PREFIX, detector_id,
                    event.get('site') or '')
            else:
                location = '%s%s' % (problem_pool.FAILURE_LOCATION_PREFIX,
                                     detector_id)
            inputs.append({
                'kind': kind, 'detectorId': detector_id,
                'detectorVersion': candidate.get('detectorVersion'),
                'mechanism': event.get('mechanism') or mechanism,
                'stage': stage, 'reason': event.get('reason'),
                'location': location, 'site': event.get('site'),
                'repo': candidate.get('repo'),
                'baselineSha': candidate.get('baselineSha'),
                'observedBaselineSha': candidate.get('observedBaselineSha'),
                'reproducibleOnBaseline':
                    candidate.get('reproducibleOnBaseline'),
                'baselineCheck': check,
                'outcome': event.get('outcome')
                or candidate.get('outcome'),
                'eventAt': event.get('eventAt'),
                'anchor': event.get('anchor'),
                'taskKey': candidate.get('taskKey'),
                'attemptId': event.get('attemptId')
                or candidate.get('attemptId'),
                'sourceRef': source_refs[0] if source_refs else None,
                'sourceRefs': list(source_refs),
                'traceId': candidate.get('poolTraceId'),
                'fingerprint': fingerprint,
                'avoidableMs': candidate.get('avoidableMs'),
                'observedAt': candidate.get('observedAt'),
                'observationGap': candidate.get('observationGap'),
                'evidence': event.get('evidence'),
            })
    return inputs


def _pool_issue_state_fn(gh_adapter):
    """Bounded issue-state lookup for recurrence checks (execute only).

    The marker is the publish fingerprint; the adapter's read-only
    ``find_by_marker`` already scans open and closed issues. Any failure
    degrades to 'unknown' — never a guessed closure.
    """
    def lookup(marker):
        try:
            receipt = gh_adapter.find_by_marker(marker)
        except Exception:
            return {'state': 'unknown', 'closedAt': None}
        if not receipt:
            return {'state': 'unknown', 'closedAt': None}
        raw_state = receipt.get('state')
        state = (raw_state.lower() if isinstance(raw_state, str)
                 else 'unknown')
        if state not in ('open', 'closed'):
            state = 'unknown'
        return {'state': state,
                'closedAt': problem_pool.iso_ms(receipt.get('closedAt'))}
    return lookup


# ---------------------------------------------------------------------------
# Grouping, admission and kind selection (failure wins a shared fingerprint).
# ---------------------------------------------------------------------------

def _select_publish_kind(group):
    failure_admission = group.get('admission') or {}
    efficiency_admission = eff_review.efficiency_admission(
        group.get('candidates') or [])
    group['failureAdmission'] = failure_admission
    group['efficiencyAdmission'] = efficiency_admission
    if any(publish.is_recursive_candidate(c) for c in group['candidates']):
        group['publishKind'] = None
        group['admission'] = {'admitted': False, 'reasons': ['recursive_candidate']}
    elif failure_admission.get('admitted') is True:
        group['publishKind'] = 'failure'
        group['admission'] = failure_admission
    elif efficiency_admission.get('admitted') is True:
        group['publishKind'] = 'efficiency'
        group['admission'] = efficiency_admission
    else:
        group['publishKind'] = None
        group['admission'] = failure_admission
    return group


def _efficiency_economics(group, config, at):
    """Group-level conservative cost inputs for the net-benefit gate."""
    candidates = [c for c in group.get('candidates') or []
                  if c.get('kind') == 'efficiency'
                  and c.get('reproducibleOnBaseline') is True
                  and not c.get('observationGap')]
    policy = config.get('efficiencyPolicy') or {}
    period = policy.get('period')
    days = {'daily': 1, 'weekly': 7}.get(period)
    if isinstance(period, str) and re.fullmatch(r'[1-9][0-9]{0,3}d', period):
        days = int(period[:-1])
    known = [c for c in candidates
             if days and isinstance(c.get('observedAt'), (int, float))
             and at - days * 86400000 < c['observedAt'] <= at
             and isinstance(c.get('avoidableMs'), (int, float))
             and not isinstance(c.get('avoidableMs'), bool)]
    tasks = {c.get('taskKey') for c in known if c.get('taskKey')}
    unit = policy.get('unit') if policy.get('primaryMetric') == 'time' else None
    if known and tasks:
        min_ms = min(c['avoidableMs'] for c in known)
        if unit == 'minutes':
            value = min_ms / 60000.0
        elif unit == 'seconds':
            value = min_ms / 1000.0
        elif unit == 'milliseconds':
            value = float(min_ms)
        else:
            value = 'unknown'
        group['avoidableCost'] = {'value': value, 'unit': unit,
                                  'basis': 'measured_low_per_task'} \
            if value != 'unknown' else 'unknown'
        group['expectedOccurrences'] = {
            'value': len(tasks), 'unit': 'count',
            'basis': 'observed_independent_tasks'}
        group['costCoverage'] = {'knownTasks': len(tasks),
                                 'eligibleTasks': len(
                                     {c.get('taskKey') for c in candidates
                                      if c.get('taskKey')})}
    else:
        group['avoidableCost'] = 'unknown'
        group['expectedOccurrences'] = 'unknown'
        group['costCoverage'] = {'knownTasks': 0, 'eligibleTasks': 0}
    return group


_POOL_ONLY_KEYS = frozenset(
    {'poolEvents', 'poolSourceRef', 'poolSourceRefs', 'poolTraceId'})


def _publish_group(group, kind):
    """The kind-pure candidate view the publisher/reviewer may see."""
    merged = {k: v for k, v in group.items() if k != '_rows'}
    merged['candidates'] = [
        {key: value for key, value in c.items()
         if key not in _POOL_ONLY_KEYS}
        for c in group.get('candidates') or []
        if c.get('kind') == kind]
    merged['kinds'] = [kind]
    merged['admission'] = (group.get('failureAdmission')
                           if kind == 'failure'
                           else group.get('efficiencyAdmission'))
    return merged


# ---------------------------------------------------------------------------
# Sanitized evidence snapshots: resolvable refs, no raw paths/session text.
# ---------------------------------------------------------------------------

def _detector_summary(result):
    """Project only detector-owned fields and numeric observations."""
    out = {name: result.get(name) for name in
           ('detector', 'detectorVersion', 'status', 'mechanism', 'signature')}
    out['gapCount'] = len(result.get('gaps') or [])
    out['evidence'] = [{'seq': item.get('seq'), 'kind': item.get('kind')}
                       for item in result.get('evidence') or []]
    out['candidates'] = [
        {k: v for k, v in item.items()
         if k in ('reads', 'queries', 'firstSeq', 'lastSeq', 'unchanged',
                  'requiredCadence', 'normalWait', 'deadlineProof')
         and isinstance(v, (int, float, bool))}
        for item in result.get('candidates') or []]
    return out


def _evidence_snapshot(state_dir, group, rows_by_trace):
    fingerprint = group['fingerprint']
    snapshot = {
        'schemaVersion': LIVE_SCHEMA_VERSION,
        'fingerprint': fingerprint,
        'mechanism': group.get('mechanism'),
        'location': group.get('location'),
        'signature': group.get('signature'),
        'kinds': group.get('kinds'),
        'publishKind': group.get('publishKind'),
        'costCoverage': group.get('costCoverage'),
        'baselineSha': group.get('baselineSha'),
        'sharedEvidence': group.get('sharedEvidence'),
        'cases': [],
    }
    seen = set()
    for candidate in group.get('candidates') or []:
        trace_id = None
        for ref in candidate.get('evidenceRefs') or []:
            if isinstance(ref, str) and ref.startswith('trace:'):
                trace_id = ref.split(':', 1)[1]
        row = rows_by_trace.get(trace_id) or {}
        key = (candidate.get('kind'), candidate.get('taskKey'), trace_id)
        if key in seen:
            continue
        seen.add(key)
        task = row.get('task') or {}
        snapshot['cases'].append({
            'kind': candidate.get('kind'),
            'detector': candidate.get('detector'),
            'detectorVersion': candidate.get('detectorVersion'),
            'outcome': candidate.get('outcome'),
            'baselineSha': task.get('baselineSha'),
            'repo': candidate.get('repo'),
            'taskDigest': lifecycle.digest(lifecycle.canonical(task.get('taskKey'))),
            'traceId': trace_id,
            'observationGap': candidate.get('observationGap'),
            'avoidableMs': candidate.get('avoidableMs'),
            'observedAt': candidate.get('observedAt'),
            'failureDetections': {
                k: _detector_summary(v)
                for k, v in (row.get('failureDetections') or {}).items()
                if (v or {}).get('status') == 'hit'},
            'efficiencyDetections': {
                k: _detector_summary(v)
                for k, v in (row.get('efficiencyDetections') or {}).items()
                if (v or {}).get('status') == 'hit'},
        })
    content = lifecycle.canonical(snapshot) + b'\n'
    digest = lifecycle.digest(content)
    ref = 'ev-%s' % digest
    path = _live_dir(state_dir, 'evidence') / ('%s.json' % digest)
    if not path.exists():
        try:
            _write_json_immutable(path, snapshot)
        except FileExistsError:
            pass
    return {'ref': ref, 'digest': digest, 'path': path,
            'summary': 'sanitized evidence snapshot', 'snapshot': snapshot}


def _evidence_resolver(state_dir):
    root = _live_dir(state_dir, 'evidence')

    def resolve(ref):
        require(isinstance(ref, str) and ref.startswith('ev-'),
                'evidence_ref_invalid', ref)
        digest = ref[3:]
        path = root / ('%s.json' % digest)
        require(path.is_file() and not path.is_symlink(),
                'evidence_ref_missing', ref)
        return lifecycle.digest(path.read_bytes())

    return resolve


# ---------------------------------------------------------------------------
# Review + publish for one draft-worthy group.
# ---------------------------------------------------------------------------

def _task_requirement(group, kind):
    admission = group.get('admission') or {}
    return ('Auto-evolve %s candidate %s: mechanism %s at %s. Independently '
            'verify the sanitized evidence before any draft is considered.'
            % (kind, group.get('fingerprint'), group.get('mechanism'),
               group.get('location')))


def _review_candidate(group, kind, evidence_version, baseline_sha, config):
    """The only candidate projection round 2 may send to the reviewer."""
    safe = {
        'fingerprint': group.get('fingerprint'),
        'kind': kind,
        'mechanism': group.get('mechanism'),
        'location': group.get('location'),
        'signature': group.get('signature'),
        'kinds': [kind],
        'baselineSha': baseline_sha,
        'repo': config.get('githubRepo') or next(
            (c.get('repo') for c in group.get('candidates') or []
             if c.get('repo')), None),
        'evidenceVersion': evidence_version,
        'sharedEvidence': group.get('sharedEvidence'),
        'admission': {
            'admitted': (group.get('admission') or {}).get('admitted'),
            'independentTasks': (group.get('admission') or {})
            .get('independentTasks'),
            'reasons': (group.get('admission') or {}).get('reasons'),
        },
        'candidateSummary': {
            'count': len(group.get('candidates') or []),
            'independentTasks': ((group.get('admission') or {})
                                 .get('independentTasks')),
        },
    }
    if kind == 'efficiency':
        safe['baseline'] = group.get('baseline')
        safe['costCoverage'] = group.get('costCoverage')
        try:
            gate = eff_review.evaluate_gates(
                candidate=_publish_group(group, kind),
                policy=config.get('efficiencyPolicy'),
                new_costs=config.get('efficiencyNewCosts'),
                quality_risk=config.get('efficiencyQualityRisk'),
                pass_record=None)
            safe['netBenefit'] = gate.get('netBenefit')
            safe['qualityRisk'] = {'verificationPlan': (config.get(
                'efficiencyQualityRisk') or {}).get('verificationPlan')}
            safe['policyVersion'] = gate.get('policyVersion')
        except lifecycle.LifecycleError as error:
            safe['netBenefit'] = None
            safe['gateError'] = error.code
    return safe


def _round1_bundle(group, kind, evidence_items):
    if kind == 'efficiency':
        return eff_review.round1_bundle(
            task_requirement=_task_requirement(group, kind),
            evidence=evidence_items)
    if kind == 'scheduler_fault':
        return scheduler_fault.round1_bundle(
            task_requirement=_task_requirement(group, kind),
            evidence=evidence_items)
    bundle = {'taskRequirement': _task_requirement(group, kind),
              'evidence': evidence_items,
              'reviewerPromptVersion': 'failure-reviewer/1',
              'prompt': FAILURE_REVIEWER_PROMPT_V1}
    review.assert_round1_isolated(bundle)
    return bundle


def _review_key(group, kind, evidence_version, config):
    body = {'fingerprint': group.get('fingerprint'), 'kind': kind,
            'evidenceVersion': evidence_version,
            'drafter': config.get('drafter'),
            'reviewer': config.get('reviewerName'),
            'configDigest': config.get('configDigest')}
    return lifecycle.digest(lifecycle.canonical(body))


def _run_review(state_dir, group, kind, config, clock, reviewer_fn):
    publish_group = _publish_group(group, kind)
    snapshot = _evidence_snapshot(state_dir, group,
                                  {r['traceId']: r for r in
                                   group.get('_rows', [])})
    evidence_items = [{'ref': snapshot['ref'], 'digest': snapshot['digest'],
                       'summary': snapshot['summary'],
                       'snapshot': snapshot.get('snapshot')}]
    evidence_version = lifecycle.digest(lifecycle.canonical(evidence_items))
    baseline_sha = publish_group.get('baselineSha')
    key = _review_key(group, kind, evidence_version, config)
    session = review.ReviewSession(
        state_dir, key, drafter=config['drafter'],
        reviewer=config['reviewerName'], resolver=_evidence_resolver(state_dir),
        clock=lambda: clock() / 1000.0)
    session.bind_reviewer(reviewer_fn)
    outcome = None
    steps = []
    while True:
        status = session.state.get('status')
        if status == 'passed':
            if review.check_evidence_refs({'evidence': evidence_items}, session.resolver):
                outcome = {'status': 'manual_pending', 'reason': 'evidence_unresolvable'}
                break
            pass_record = dict(session.state.get('passRecord') or {})
            # The publish gate re-reads this session; the fingerprint is the
            # pointer, never the proof.
            pass_record['reviewFingerprint'] = key
            outcome = {'status': 'passed', 'passRecord': pass_record}
            break
        if status in ('rejected', 'manual_pending'):
            outcome = {'status': status,
                       'reason': session.state.get('pendingReason')
                       or session.state.get('rejectReason')}
            break
        if status == 'revising':
            # A revision counter alone cannot resolve a review finding.
            reason = ('revision_limit' if session.state['revision'] > config['maxRevisions']
                      else 'draft_revision_required')
            session.state.update(status='manual_pending', pendingReason=reason)
            session._save()
            outcome = {'status': 'manual_pending', 'reason': reason}
            break
        revision = session.state.get('revision', 0) + 1
        draft_doc = draft.build_draft(
            publish_group, revision=revision, author=config['drafter'],
            kind=kind)
        # Private evidence refs stay private; all kinds' sanitized refs are
        # attached so a failure publish still records efficiency evidence.
        all_refs = sorted({ref for c in group.get('candidates') or []
                           for ref in c.get('evidenceRefs') or []}
                          | {snapshot['ref']})
        draft_doc['privateEvidence'] = all_refs
        if status == 'round1':
            bundle = _round1_bundle(group, kind, evidence_items)
            outcome = session.round1(bundle)
            steps.append({'action': 'round1',
                          'result': outcome.get('status'),
                          'reason': outcome.get('reason')})
            continue
        if status == 'round2':
            candidate_view = _review_candidate(
                group, kind, evidence_version, baseline_sha, config)
            candidate_view['evidenceRefs'] = [snapshot['ref']]
            candidate_view['evidence'] = evidence_items
            outcome = session.round2(
                draft_doc, candidate_view,
                evidence_version=evidence_version, baseline_sha=baseline_sha)
            steps.append({'action': 'round2',
                          'result': outcome.get('status'),
                          'reason': outcome.get('reason'),
                          'revision': session.state.get('revision')})
            continue
        outcome = {'status': 'manual_pending', 'reason': 'review_state_%s'
                   % status}
        break
    draft_doc = draft.build_draft(
        publish_group, revision=session.state.get('revision', 0) + 1,
        author=config['drafter'], kind=kind)
    all_refs = sorted({ref for c in group.get('candidates') or []
                       for ref in c.get('evidenceRefs') or []}
                      | {snapshot['ref']})
    draft_doc['privateEvidence'] = all_refs
    return {'session': session, 'outcome': outcome, 'steps': steps,
            'draft': draft_doc, 'evidenceItems': evidence_items,
            'evidenceVersion': evidence_version,
            'baselineSha': baseline_sha,
            'reviewKey': key, 'publishGroup': publish_group}


def _publisher_for(state_dir, kind, config, clock):
    if kind == 'efficiency':
        return eff_review.EfficiencyPublisher(
            state_dir, policy=config.get('efficiencyPolicy'),
            new_costs=config.get('efficiencyNewCosts'),
            quality_risk=config.get('efficiencyQualityRisk'), clock=clock)
    if kind == 'scheduler_fault':
        return scheduler_fault.SchedulerFaultPublisher(state_dir, clock=clock)
    return publish.Publisher(state_dir, clock=clock)


def _attach_secondary_evidence(state_dir, group, kind, published, config,
                               clock):
    """Failure-over-efficiency: the losing kind's refs join the shared row."""
    other = 'efficiency' if kind == 'failure' else 'failure'
    refs = sorted({ref for c in group.get('candidates') or []
                   if c.get('kind') == other
                   for ref in c.get('evidenceRefs') or []})
    if not refs or published.get('action') not in ('published', 'exists'):
        return None
    try:
        store = registry.IssueRegistry(state_dir, clock=clock)
        store.attach_evidence(
            group['fingerprint'], other, refs,
            mechanism=group.get('mechanism'), location=group.get('location'),
            signature=group.get('signature'),
            issue_number=published.get('issueNumber'),
            issue_url=published.get('issueUrl'), at=clock())
        return {'kind': other, 'refs': len(refs)}
    except Exception as error:
        return {'kind': other, 'error': getattr(error, 'code',
                                                type(error).__name__)}


def _dry_run_precheck(state_dir, group, kind, config, clock):
    publish_group = _publish_group(group, kind)
    revision = 1
    try:
        draft_doc = draft.build_draft(publish_group, revision=revision,
                                      author=config['drafter'], kind=kind)
        draft.verify_draft(draft_doc)
        draft_doc['privateEvidence'] = sorted(
            {ref for c in group.get('candidates') or []
             for ref in c.get('evidenceRefs') or []})
        payload = draft.public_issue_payload(
            draft_doc, repo=config.get('githubRepo')
            or 'dry-run.invalid', marker=group['fingerprint'])
        precheck = {'draftDigest': draft_doc.get('draftDigest'),
                    'payloadFields': sorted(payload),
                    'sensitiveFindings': []}
    except lifecycle.LifecycleError as error:
        return {'publishable': False, 'reasons': [error.code],
                'detail': error.detail}
    reasons = _execute_blockers(config, _authorization_status(config, clock))
    if kind == 'efficiency':
        try:
            gate = eff_review.evaluate_gates(
                candidate=publish_group, policy=config.get('efficiencyPolicy'),
                new_costs=config.get('efficiencyNewCosts'),
                quality_risk=config.get('efficiencyQualityRisk'),
                pass_record=None)
            precheck['efficiencyGate'] = {
                'publishable': gate.get('publishable'),
                'reasons': gate.get('reasons')}
            reasons.extend('efficiency_%s' % reason
                           for reason in gate.get('reasons') or [])
        except lifecycle.LifecycleError as error:
            precheck['efficiencyGate'] = {'publishable': False,
                                          'reasons': [error.code]}
            reasons.append('efficiency_%s' % error.code)
    else:
        reasons.append('review_pass_missing')
    return {'publishable': not reasons, 'reasons': reasons,
            'draft': draft_doc['publicPayload'],
            'draftDigest': precheck.get('draftDigest'),
            'payloadFields': precheck.get('payloadFields'),
            'efficiencyGate': precheck.get('efficiencyGate')}


# ---------------------------------------------------------------------------
# Run orchestration.
# ---------------------------------------------------------------------------

def _authorization_status(config, clock):
    try:
        auth = publish.normalize_authorization(config.get('authorization'),
                                               now=clock())
    except publish.PublishRefused as error:
        return {'enabled': False, 'reasons': [error.code]}
    reasons = []
    if config.get('paused'):
        reasons.append('runner_paused')
    if not auth.get('enabled'):
        reasons.append(auth.get('reason') or 'authorization_disabled')
    if not config.get('allowedRepos'):
        reasons.append('repo_whitelist_missing')
    elif auth.get('repo') and auth['repo'] not in config['allowedRepos']:
        reasons.append('repo_not_whitelisted')
    if auth.get('repo') and auth['repo'] != config.get('githubRepo'):
        reasons.append('authorization_repo_mismatch')
    return {'enabled': not reasons, 'repo': auth.get('repo'),
            'dailyCap': auth.get('dailyCap'), 'expiresAt': auth.get('expiresAt'),
            'reasons': reasons}


def _execute_blockers(config, auth_status):
    blockers = list(auth_status['reasons'])
    if config.get('loadError'):
        blockers.append(config['loadError'])
    if not config.get('reviewerCommand'):
        blockers.append('reviewer_command_missing')
    if not config.get('githubRepo'):
        blockers.append('github_repo_missing')
    try:
        policy = eff_review.normalize_policy(config.get('efficiencyPolicy'))
        if not policy['configured']:
            blockers.append(policy['reason'])
    except (lifecycle.LifecycleError, TypeError) as error:
        blockers.append(getattr(error, 'code', 'policy_invalid'))
    return blockers


def _brief_trace_ids(briefs):
    return {brief['taskKey']: {item['traceId']
                               for entry in list(brief.get('groups') or [])
                               + list(brief.get('signals') or [])
                               for item in entry.get('evidence') or []
                               if item.get('traceId')}
            for brief in briefs}


def _mining_cache_key(task_key, payload, judge):
    """(taskKey, brief payload, judge config, schema) -> cache file stem."""
    return lifecycle.digest(lifecycle.canonical([
        'mining-judge', eff_mining.MINING_SCHEMA_VERSION, task_key, payload,
        {key: judge.get(key) for key in
         ('agent', 'model', 'reasoningEffort', 'timeoutSeconds',
          'totalBudgetSeconds')}]))


def _mining_cache_read(cache_dir, key):
    try:
        data = json.loads(
            (Path(cache_dir) / (key + '.json')).read_text())
    except (OSError, ValueError, RecursionError):
        return None
    reply = data.get('reply') if isinstance(data, dict) else None
    if isinstance(reply, dict) and isinstance(reply.get('findings'), list):
        return reply
    return None


def _mining_cache_write(cache_dir, key, reply):
    directory = Path(cache_dir)
    try:
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / (key + '.json')
        tmp = directory / (key + '.tmp')
        tmp.write_text(json.dumps({'reply': reply}, ensure_ascii=False,
                                  sort_keys=True))
        os.replace(tmp, target)
    except OSError:
        pass


def _mining_judge_reply(judge, payload):
    """One bounded trusted-adapter call; any failure is data, never a finding."""
    command = list(judge['command']) + ['--live']
    timeout = judge.get('callTimeoutSeconds')
    if timeout is None:
        timeout = min(judge['timeoutSeconds'], judge['totalBudgetSeconds'])
    timeout = max(0.01, float(timeout))
    if '--timeout-seconds' in command:
        idx = command.index('--timeout-seconds')
        if idx + 1 < len(command):
            try:
                configured = int(command[idx + 1])
            except ValueError:
                configured = None
            bounded = max(1, int(timeout))
            if configured is None or bounded < configured:
                command[idx + 1] = str(bounded)
    try:
        completed = subprocess.run(
            command, input=json.dumps(payload, ensure_ascii=False),
            capture_output=True, text=True,
            timeout=timeout,
            check=False)
    except subprocess.TimeoutExpired:
        return None, 'timeout', 'timeout'
    except (OSError, subprocess.SubprocessError) as error:
        return None, 'judge_transport', getattr(error, 'strerror', None) or type(error).__name__
    try:
        reply = json.loads(completed.stdout or '{}')
    except (ValueError, RecursionError):
        return None, 'judge_invalid_output', None
    reason = reply.get('reason') if isinstance(reply, dict) else None
    if isinstance(reason, str) and reason.startswith('UNKNOWN:'):
        return None, 'judge_degraded', reason
    if completed.returncode != 0:
        return None, 'judge_failed', completed.returncode
    if not isinstance(reply, dict) or not isinstance(reply.get('findings'), list):
        return None, 'judge_invalid_output', None
    return reply, None, None


def _mining_pass(config, sources, rows_by_trace, execute, *, clock=None,
                 at=None, state_dir=None):
    """Deterministic briefs plus per-brief bounded judge calls; findings re-enter the pipeline.

    Returns ``(section, candidates_by_trace)``. With no configured section the
    section only states ``enabled: false`` and nothing else runs. The judge is
    only invoked on an effective execute run: dry-run never starts a model and
    never touches the judge cache. ``at`` (epoch ms) bounds the rolling
    ``windowDays`` competition; ``state_dir`` enables the per-brief judge
    cache so an unchanged brief is not re-judged.
    """
    section = {'enabled': False, 'scannedTasks': 0, 'briefs': 0, 'findings': 0}
    mining = config.get('efficiencyMining')
    if mining is None:
        return section, {}
    docs = [source.get('trace') for source in sources
            if isinstance(source.get('trace'), dict)
            and not (source.get('meta') or {}).get('observationOnly')]
    detections = {trace_id: (row.get('efficiencyDetections') or {})
                  for trace_id, row in rows_by_trace.items()}
    briefs = eff_mining.build_briefs(
        docs, threshold_ms=mining['thresholdMs'], top_n=mining['topN'],
        detections=detections, window_days=mining.get('windowDays'), at=at)
    judge = mining.get('judge')
    section = {
        'enabled': True,
        'scannedTasks': len({(doc.get('task') or {}).get('taskKey') for doc in docs
                             if (doc.get('task') or {}).get('taskKey')}),
        'briefs': len(briefs), 'findings': 0, 'items': [], 'rejected': [],
        'windowDays': mining.get('windowDays'),
        'cacheHits': 0, 'cacheMisses': 0,
        'judge': {'configured': judge is not None, 'state': 'not_run', 'reason': None},
    }
    if not briefs:
        section['judge']['state'] = 'no_briefs'
        return section, {}
    if judge is None:
        section['judge']['state'] = 'briefs_only'
        return section, {}
    if not execute:
        section['judge']['state'] = 'dry_run'
        return section, {}
    per_brief_timeout = judge.get('timeoutSeconds')
    if (isinstance(per_brief_timeout, bool)
            or not isinstance(per_brief_timeout, (int, float))
            or per_brief_timeout <= 0):
        per_brief_timeout = 120.0
    total_budget = judge.get('totalBudgetSeconds')
    if (isinstance(total_budget, bool)
            or not isinstance(total_budget, (int, float))
            or total_budget <= 0):
        total_budget = 180.0
    now_fn = clock if clock is not None else time.monotonic
    started = now_fn()
    known = _brief_trace_ids(briefs)
    # Resolvability means "this run actually loaded that trace", not "the brief
    # cited itself": intersect with the rows before validating.
    trace_ids = {task_key: {trace_id for trace_id in ids if trace_id in rows_by_trace}
                 for task_key, ids in known.items()}
    brief_by_task = {brief['taskKey']: brief for brief in briefs}
    cache_dir = (Path(state_dir) / LIVE_DIR / 'mining-judge'
                 if state_dir else None)
    candidates = {}
    calls = 0
    succeeded = 0
    failed = 0
    skipped = 0
    budget_exhausted = False
    failures = []
    skipped_tasks = []
    for brief in briefs:
        task_key = brief['taskKey']
        elapsed = max(0.0, now_fn() - started)
        if elapsed >= total_budget:
            budget_exhausted = True
            skipped += 1
            skipped_tasks.append(task_key)
            continue
        payload = eff_mining.judge_input([brief])
        if eff_mining.leaks_absolute_path(payload):
            failed += 1
            failures.append({
                'taskKey': task_key,
                'error': 'payload_leak',
                'reason': 'payload_leak',
            })
            continue
        cache_key = _mining_cache_key(task_key, payload, judge) \
            if cache_dir is not None else None
        reply = _mining_cache_read(cache_dir, cache_key) \
            if cache_key is not None else None
        if reply is not None:
            section['cacheHits'] += 1
        else:
            if cache_key is not None:
                section['cacheMisses'] += 1
            call_judge = dict(judge)
            call_judge['callTimeoutSeconds'] = min(float(per_brief_timeout),
                                                   float(total_budget) - elapsed)
            calls += 1
            reply, error, detail = _mining_judge_reply(call_judge, payload)
            if error is not None:
                failed += 1
                failures.append({
                    'taskKey': task_key,
                    'error': error,
                    'reason': str(detail or error),
                })
                continue
            if (cache_key is not None and isinstance(reply, dict)
                    and isinstance(reply.get('findings'), list)):
                _mining_cache_write(cache_dir, cache_key, reply)
        if not isinstance(reply, dict) or not isinstance(reply.get('findings'), list):
            failed += 1
            failures.append({
                'taskKey': task_key,
                'error': 'judge_invalid_output',
                'reason': 'judge_invalid_output',
            })
            continue
        succeeded += 1
        findings, rejected = eff_mining.validate_findings(reply, [brief], trace_ids)
        for item in rejected:
            entry = dict(item)
            entry.setdefault('taskKey', task_key)
            section['rejected'].append(entry)
        for finding in findings:
            trace_id = finding['evidenceRefs'][0].split(':', 1)[1] if finding[
                'evidenceRefs'] else None
            row = rows_by_trace.get(trace_id)
            if row is None:
                section['rejected'].append({'taskKey': finding['taskKey'],
                                            'reason': 'evidence_unresolvable'})
                continue
            candidate = eff_mining.candidate_from_finding(
                finding, brief_by_task[finding['taskKey']], row, row.get('meta'))
            candidates.setdefault(trace_id, []).append(candidate)
            section['items'].append({
                'taskKey': finding['taskKey'], 'issue': finding['issue'],
                'mechanism': finding['mechanism'],
                'site': finding['site'], 'phaseSpan': finding['phaseSpan'],
                'wasteMsLow': finding['wasteMsLow'], 'wasteMsHigh': finding['wasteMsHigh'],
                'confidence': finding['confidence'],
                'evidenceRefs': finding['evidenceRefs'],
                'fingerprint': cluster.fingerprint_for(candidate),
            })
    if succeeded == 0:
        state = 'degraded'
        reason = (failures[0]['reason'] if failures
                  else 'budget_exhausted' if budget_exhausted
                  else 'judge_failed')
    elif failed > 0 or budget_exhausted or section['rejected']:
        state = 'partial'
        reason = ('budget_exhausted' if budget_exhausted
                  else failures[0]['reason'] if failures
                  else section['rejected'][0].get('reason'))
    else:
        state = 'ok'
        reason = None
    section['judge'].update({
        'state': state,
        'reason': reason,
        'calls': calls,
        'succeeded': succeeded,
        'failed': failed,
        'skipped': skipped,
        'budgetExhausted': budget_exhausted,
        'failures': failures,
        'skippedTasks': skipped_tasks,
    })
    section['findings'] = len(section['items'])
    return section, candidates


def _attach_mining_gate(section, groups, filtered=None):
    """Every finding gets the real efficiency-gate verdict and first blocker."""
    gates = {group.get('fingerprint'): group.get('efficiencyAdmission') or {}
             for group in groups}
    for item in section.get('items') or []:
        # A filtered trace can share a fingerprint with an admitted group.
        trace_id = item['evidenceRefs'][0].split(':', 1)[1]
        blocker = (filtered or {}).get(trace_id)
        gate = {} if blocker else gates.get(item['fingerprint'], {})
        reasons = list(gate['reasons']) if gate else [blocker or 'group_not_found']
        item['gate'] = {'admitted': gate.get('admitted') is True,
                        'reasons': reasons,
                        'firstBlocker': reasons[0] if reasons else None}
    return section


def run_once(args):
    with ExitStack() as stack:
        return _run_once(args, stack)


def _run_once(args, stack):
    clock = _clock_from_args(args)
    at = clock()
    host = _host_settings(args)
    state_dir = Path(args.state_dir or host['stateDir']).resolve()
    try:
        config = load_config(args.config, host)
    except (LiveError, OSError, ValueError) as error:
        config = load_config(None)
        config['host'] = host
        config['discoverSessions'] = False
        config['loadError'] = getattr(error, 'code', 'config_unreadable')
    auth_status = _authorization_status(config, clock)
    requested_execute = bool(getattr(args, 'execute', False))
    blockers = _execute_blockers(config, auth_status)
    effective_execute = requested_execute and not blockers
    if effective_execute:
        stack.enter_context(lifecycle._lock(_live_dir(state_dir)))
    full_scan = bool(getattr(args, 'full_scan', False))
    index = None
    if not full_scan:
        index = incremental.open_index(
            state_dir, writable=effective_execute,
            scope=config.get('githubRepo') or 'default',
            budget=config.get('backfillBudget'))
        stack.enter_context(index)
    authorization = config.get('authorization')
    kinds = (authorization.get('kinds', {'failure': True, 'efficiency': True})
             if isinstance(authorization, dict) else {})
    mode = 'execute' if effective_execute else (
        'dry-run-degraded' if requested_execute else 'dry-run')

    if any(reason.startswith('policy_') for reason in blockers):
        config['efficiencyPolicy'] = None
    sources, input_summaries, input_errors = load_sources(
        args, config, index=index)
    input_digest = lifecycle.digest(lifecycle.canonical(
        [s.get('inputDigest') for s in sources]))

    rows = []
    row_errors = []
    for source in sources:
        source['persist'] = effective_execute and not source['meta'].get('observationOnly')
        source['detectorPolicy'] = config.get('detectorPolicy')
        try:
            rows.append(_trace_row(state_dir, source, index=index,
                                   use_cache=not full_scan))
        except Exception as error:
            row_errors.append({'source': source.get('ref'),
                               'traceId': (source.get('trace') or {})
                               .get('traceId'),
                               'error': getattr(error, 'code',
                                                type(error).__name__)})
    rows_by_trace = {row['traceId']: row for row in rows}
    mining_section, mining_candidates = _mining_pass(
        config, sources, rows_by_trace, effective_execute,
        at=at, state_dir=state_dir)
    candidates = []
    skipped_repos = 0
    mining_filtered = {}
    allowed = set(config.get('allowedRepos') or [])
    repro_cache = {}
    for row in rows:
        if row['meta'].get('observationOnly'):
            mining_filtered[row['traceId']] = 'observation_only'
            continue
        for candidate in (list(row.get('candidates') or [])
                          + mining_candidates.get(row['traceId'], [])):
            candidate = _with_reproduction(
                candidate, row, config, repro_cache, index=index,
                stats=index.stats if index is not None else None)
            candidate['poolSourceRef'] = row.get('poolRef') or row.get('ref')
            candidate['poolSourceRefs'] = row.get('poolRefs') \
                or ([candidate['poolSourceRef']]
                    if candidate['poolSourceRef'] else [])
            candidate['poolTraceId'] = row.get('traceId')
            repo = candidate.get('repo')
            blocker = None
            if allowed and repo not in allowed:
                blocker = 'repo_not_allowed'
            elif config.get('githubRepo') and repo != config['githubRepo']:
                blocker = 'github_repo_mismatch'
            if blocker:
                if candidate.get('mining'):
                    mining_filtered[row['traceId']] = blocker
                skipped_repos += 1
                continue
            candidates.append(candidate)
    groups = cluster.cluster_candidates(candidates) if candidates else []
    groups = cluster.dedup_across_sources(groups)
    # Attach the trace rows each group cites for evidence snapshots.
    for group in groups:
        trace_ids = set()
        for candidate in group.get('candidates') or []:
            for ref in candidate.get('evidenceRefs') or []:
                if isinstance(ref, str) and ref.startswith('trace:'):
                    trace_ids.add(ref.split(':', 1)[1])
        group['_rows'] = [rows_by_trace[tid] for tid in sorted(trace_ids)
                          if tid in rows_by_trace]
        _select_publish_kind(group)
        identities = {(c['repo'], c['baselineSha']) for c in group['candidates']
                      if c['kind'] == group['publishKind']
                      and c.get('reproducibleOnBaseline') is True}
        if len(identities) == 1:
            group['repo'], group['baselineSha'] = identities.pop()
        elif group['publishKind']:
            group['publishKind'] = None
            group['admission'] = {'admitted': False, 'reasons': ['ambiguous_baseline']}
        if group.get('publishKind') == 'efficiency':
            _efficiency_economics(group, config, at)
            analyses = {r['task']['taskKey']: r['analysis'] for r in group['_rows']
                        if r.get('analysis')}
            baseline = eff_detect.build_baseline(
                analyses.values(), min_samples=config['baselineMinSamples'])
            # Only aggregate statistics go to the reviewer.
            group['baseline'] = {
                'incomparableCount': len(baseline['incomparable']),
                'samples': [{k: v for k, v in sample.items()
                             if k not in ('comparability', 'outliers')}
                            for sample in baseline['baselines']]}
    _attach_mining_gate(mining_section, groups, mining_filtered)

    # M3 problem pool (issue #584): revocable occurrence store plus a
    # read-only admission comparison. Writes happen only on an effective
    # execute run — same contract as the incremental index — and the pool
    # never feeds the publish path; evaluate() runs after the remote block.
    pool = None
    pool_update = None
    pool_error = None
    if problem_pool.enabled_from(config):
        try:
            pool = problem_pool.open_pool(
                state_dir,
                scope=config.get('githubRepo') or 'default',
                writable=effective_execute,
                window_days=problem_pool.window_days_from(config))
        except Exception as error:
            pool_error = getattr(error, 'code', type(error).__name__)
    if pool is not None:
        stack.enter_context(pool)
        if pool.writable:
            try:
                complete_refs = set()
                for row in rows:
                    if (row.get('meta') or {}).get('observationOnly'):
                        continue
                    members = row.get('poolRefs') \
                        or ([row['poolRef']] if row.get('poolRef') else []) \
                        or ([row['ref']] if row.get('ref') else [])
                    complete_refs.update(m for m in members if m)
                removed_refs = set()
                if index is not None:
                    removed_refs = {
                        '%s:%s' % (adapter, key)
                        for adapter, key in index.removed_sources()}
                pool_update = pool.update(
                    _pool_occurrence_inputs(candidates),
                    complete_refs=complete_refs, removed_refs=removed_refs,
                    at=at)
            except Exception as error:
                pool_error = getattr(error, 'code', type(error).__name__)
                pool_update = None

    long_sessions = _long_sessions(rows)
    long_session_summary = _long_session_summary(long_sessions)
    long_session_phase_summary = _long_session_phase_summary(long_sessions)
    swm_proposals = _swm_proposals(
        long_session_summary, config.get('longSession'))
    launch_mode_summary = _launch_mode_summary(rows)

    report = {
        'schemaVersion': LIVE_SCHEMA_VERSION,
        'runId': None, 'at': at, 'mode': mode,
        'executeRequested': requested_execute,
        'degradedReasons': blockers if requested_execute or config.get('loadError') else [],
        'stateDir': str(state_dir), 'config': {
            'path': config.get('path'), 'digest': config.get('configDigest'),
            'drafter': config.get('drafter'),
            'reviewer': config.get('reviewerName'),
        },
        'inputs': input_summaries, 'inputDigest': input_digest,
        'inputErrors': input_errors + row_errors,
        'traces': len(rows), 'candidates': len(candidates),
        'skippedRepos': skipped_repos,
        'groups': len(groups), 'detectionCounts': _detection_counts(rows),
        'longSessions': long_sessions,
        'longSessionSummary': long_session_summary,
        'longSessionPhaseSummary': long_session_phase_summary,
        'swmProposals': swm_proposals,
        'launchModeSummary': launch_mode_summary,
        'efficiencyMining': mining_section,
        'authorization': {k: v for k, v in auth_status.items()
                          if k != 'authorization'},
        'groupsDetail': [], 'reviews': [], 'publish': [],
        'reconcile': None, 'errors': [],
    }

    # Commit the index generation + scan cursor before any remote call:
    # review/publication must never observe a half-written registry, and a
    # crash here rolls the whole batch back for an idempotent retry.
    incremental_report = None
    backfill_partial = False
    if index is not None:
        removed = index.removed_sources()
        index.stats.note(incremental.STATUS_REMOVED, len(removed))
        index.stats.reason('source_removed', len(removed))
        backfill_partial = index.stats.pending_count > 0
        if index.writable:
            index.meta_put('cursor', {
                'pending': index.stats.pending_count,
                'pendingDigest': lifecycle.digest(lifecycle.canonical(
                    sorted(index.stats.pending))),
                'at': at})
        index.commit()
        incremental_report = index.stats.snapshot(
            index_kind='sqlite' if index.conn is not None else 'memory',
            writable=index.writable)
        incremental_report['removed'] = removed[:50]
        incremental_report['removedTotal'] = len(removed)
    report['incremental'] = incremental_report
    if backfill_partial and effective_execute:
        # Incomplete evidence suppresses NEW publication only; receipt
        # reconciliation below still runs independently of the backfill.
        report['degradedReasons'] = list(report.get('degradedReasons') or []) \
            + ['backfill_incomplete']

    # Every run — even with zero new hits — reconciles receipt_unknown
    # intents first when execute is effective. Dry-run never calls gh.
    gh_adapter = None
    if effective_execute:
        stage = 'github_adapter'
        try:
            gh_adapter = adapters.GhCliAdapter(
                config['githubRepo'], gh_argv=config['githubCommand'],
                timeout_seconds=config['githubTimeout'])
            stage = 'reviewer_adapter'
            reviewer_fn = adapters.SubprocessReviewer(
                config['reviewerCommand'], timeout_seconds=config['reviewerTimeout'],
                name=config['reviewerName'])
            stage = 'reconcile'
            probe = publish.Publisher(state_dir, clock=clock)
            report['reconcile'] = probe.reconcile(gh_adapter.find_by_marker)
        except Exception as error:
            report['errors'].append({'stage': stage, 'error': getattr(
                error, 'code', type(error).__name__)})
            effective_execute = False
            report['mode'] = 'dry-run-degraded'
            report['degradedReasons'] = [stage + '_failed']

    draft_worthy = [g for g in groups if g.get('publishKind')
                    and (g.get('admission') or {}).get('admitted') is True]
    draft_worthy.sort(key=lambda g: (g['publishKind'] != 'failure', g['fingerprint']))
    report['draftWorthy'] = len(draft_worthy)

    selected = {g['fingerprint'] for g in draft_worthy[:config['maxGroupsPerRun']]}
    for group in sorted(groups, key=lambda g: g.get('publishKind') != 'failure'):
        detail = {'fingerprint': group.get('fingerprint'),
                  'mechanism': group.get('mechanism'),
                  'location': group.get('location'),
                  'signature': group.get('signature'),
                  'kinds': group.get('kinds'),
                  'publishKind': group.get('publishKind'),
                  'admission': group.get('admission'),
                  'failureAdmission': group.get('failureAdmission'),
                  'efficiencyAdmission': group.get('efficiencyAdmission'),
                  'candidateCount': len(group.get('candidates') or []),
                  'sharedEvidence': group.get('sharedEvidence'),
                  'costCoverage': group.get('costCoverage')}
        if 'recursive_candidate' in group['admission'].get('reasons', []):
            detail['publish'] = {'action': 'refused', 'code': 'recursive_candidate',
                                 'fingerprint': group['fingerprint']}
            if effective_execute:
                report['publish'].append(detail['publish'])
        elif group.get('publishKind') and (
                not isinstance(kinds, dict) or kinds.get(group['publishKind']) is not True):
            detail['publish'] = {'action': 'refused', 'code': 'kind_disabled',
                                 'fingerprint': group['fingerprint']}
            if effective_execute:
                report['publish'].append(detail['publish'])
        elif group['fingerprint'] in selected:
            kind = group['publishKind']
            if backfill_partial and effective_execute:
                detail['publish'] = {'action': 'deferred',
                                     'code': 'backfill_incomplete',
                                     'fingerprint': group['fingerprint']}
            elif effective_execute:
                try:
                    reviewed = _run_review(state_dir, group, kind, config,
                                           clock, reviewer_fn)
                    report['reviews'].append({
                        'fingerprint': group['fingerprint'], 'kind': kind,
                        'reviewKey': reviewed['reviewKey'],
                        'status': reviewed['outcome'].get('status'),
                        'reason': reviewed['outcome'].get('reason'),
                        'steps': reviewed['steps'],
                        'draftDigest': reviewed['draft'].get('draftDigest'),
                        'evidenceVersion': reviewed['evidenceVersion'],
                        'baselineSha': reviewed['baselineSha']})
                    if reviewed['outcome'].get('status') == 'passed':
                        owner = _publisher_for(state_dir, kind, config, clock)
                        try:
                            def before_claim(issues):
                                source_issues = {row['task']['issue'] for row in group['_rows']}
                                for issue in issues:
                                    if issue.get('number') in source_issues and (
                                            '<!-- ae-fp:' in (issue.get('body') or '')
                                            or 'auto-discovered' in adapters._label_names(issue.get('labels'))):
                                        raise publish.PublishRefused('recursive_candidate')
                                auth = _authorization_status(config, clock)
                                if not auth['enabled']:
                                    raise publish.PublishRefused(auth['reasons'][0])
                                if host and _sha256_file(host['path']) != host['digest']:
                                    raise publish.PublishRefused('host_configuration_changed')
                                if config.get('path') and _sha256_file(
                                        config['path']) != config['configDigest']:
                                    raise publish.PublishRefused('configuration_changed')
                                if not reviewed['baselineSha'] or reviewed['baselineSha'] != current_baseline(
                                        group.get('repo'), {}, config):
                                    raise publish.PublishRefused('baseline_changed')

                            before_claim([])
                            gh_adapter.before_claim = before_claim
                            result = owner.publish(
                                candidate=reviewed['publishGroup'],
                                draft_document=reviewed['draft'],
                                pass_record=reviewed['outcome']
                                .get('passRecord'),
                                authorization=config.get('authorization'),
                                adapter=gh_adapter,
                                evidence_version=reviewed['evidenceVersion'],
                                baseline_sha=reviewed['baselineSha'],
                                kind=kind)
                        except publish.PublishRefused as error:
                            result = {'action': 'refused', 'code': error.code,
                                      'detail': error.detail}
                        except lifecycle.LifecycleError as error:
                            result = {'action': 'refused', 'code': error.code,
                                      'detail': error.detail}
                        result['fingerprint'] = group['fingerprint']
                        result['kind'] = kind
                        report['publish'].append(result)
                        detail['publish'] = result
                        detail['secondaryEvidence'] = _attach_secondary_evidence(
                            state_dir, group, kind, result, config, clock)
                    else:
                        detail['publish'] = {'action': 'not_published',
                                             'review': reviewed['outcome']}
                except Exception as error:
                    detail['publish'] = {'action': 'error',
                                         'error': getattr(error, 'code',
                                                          type(error).__name__)}
                    report['errors'].append({'stage': 'review',
                                             'fingerprint': group['fingerprint'],
                                             'error': detail['publish']['error']})
            else:
                detail['precheck'] = _dry_run_precheck(
                    state_dir, group, kind, config, clock)
        report['groupsDetail'].append(detail)

    # Keep the per-group loop bounded for pathological inputs.
    if len(draft_worthy) > config.get('maxGroupsPerRun', 20):
        report['errors'].append({'stage': 'limit',
                                 'error': 'max_groups_exceeded',
                                 'detail': len(draft_worthy)})

    # M3 read-only comparison: pool verdicts next to the actual legacy
    # admission AND publish outcome — zeroDraftReasons names the real
    # blocker per group (gate, cap, review, refusal, dry-run precheck).
    # Issue links resolve only through the shared registry; issue state
    # only through the already-authorized gh adapter and only for bounded
    # recurrence candidates. Dry-run gets no remote lookups, no registry
    # writes, and the snapshot is marked stale rather than compared as
    # current.
    group_outcomes = {}
    for detail in report.get('groupsDetail') or []:
        publish_result = detail.get('publish') or {}
        review_outcome = publish_result.get('review') or {}
        entry = {'action': publish_result.get('action'),
                 'code': publish_result.get('code'),
                 'error': publish_result.get('error'),
                 'reviewStatus': review_outcome.get('status'),
                 'reviewReason': review_outcome.get('reason')}
        if detail.get('precheck') is not None:
            entry['precheck'] = detail['precheck']
        if detail.get('fingerprint'):
            group_outcomes[detail['fingerprint']] = entry
    pool_context = {
        'groupOutcomes': group_outcomes,
        'groupsTotal': len(groups),
        'observationOnlyRows': sum(
            1 for row in rows
            if (row.get('meta') or {}).get('observationOnly')),
        'skippedRepos': skipped_repos,
        'baselinePending': sum(
            1 for c in candidates
            if c.get('reproducibleOnBaseline') is None),
    }
    if pool is not None:
        cause_lookup = None
        issue_state_fn = None
        if effective_execute:
            try:
                cause_registry = registry.IssueRegistry(state_dir)

                def cause_lookup(fingerprint,
                                 _reg=cause_registry):
                    cause = _reg.root_cause(fingerprint)
                    if not cause:
                        return None
                    return {'issue_number': cause.get('issueNumber')}
            except Exception:
                cause_lookup = None
            if gh_adapter is not None:
                issue_state_fn = _pool_issue_state_fn(gh_adapter)
        try:
            report['problemPool'] = pool.evaluate(
                groups=groups, cause_lookup=cause_lookup,
                issue_state_fn=issue_state_fn, config=config, at=at,
                fresh=pool_update is not None, context=pool_context)
        except Exception as error:
            report['problemPool'] = {
                'schemaVersion': problem_pool.POOL_SCHEMA_VERSION,
                'error': getattr(error, 'code', type(error).__name__)}
        report['problemPool']['update'] = pool_update
        if pool_error is not None:
            report['problemPool']['error'] = pool_error
    elif pool_error is not None:
        report['problemPool'] = {
            'schemaVersion': problem_pool.POOL_SCHEMA_VERSION,
            'enabled': True, 'error': pool_error}
    else:
        report['problemPool'] = {
            'schemaVersion': problem_pool.POOL_SCHEMA_VERSION,
            'enabled': False}
    report['problemPool'].setdefault(
        'enabled', problem_pool.enabled_from(config))
    report['problemPool'].setdefault(
        'windowDays', problem_pool.window_days_from(config))

    summary = _summary(report)
    report['summary'] = summary
    if not effective_execute:
        return report
    run_id = lifecycle.digest(lifecycle.canonical(
        {'at': at, 'mode': mode, 'inputDigest': input_digest,
         'nonce': time.time_ns()}))[:24]
    report['runId'] = run_id
    runs_dir = _live_dir(state_dir, 'runs')
    _write_json_immutable(runs_dir / ('%s.json' % run_id), report)
    _write_json_latest(_live_dir(state_dir) / 'latest.json', report)
    return report


def _session_tokens(value):
    """Recorded token counts → {inputTokens, outputTokens, totalTokens}.

    Anything absent stays None; unknown is never recorded as zero.
    """
    source = value if isinstance(value, dict) else {}
    result = {}
    for field in ('inputTokens', 'outputTokens', 'totalTokens'):
        number = source.get(field)
        result[field] = (number if isinstance(number, (int, float))
                         and not isinstance(number, bool) else None)
    return result


def _long_sessions(rows):
    """long_session_span observer rows → the timed report's session list.

    One entry per measured attempt, longest span first: which session ran
    long and the attributed causes of its top segments. Observation only —
    the observer never emits candidates, so this list feeds the report and
    nothing downstream.
    """
    sessions = []
    for row in rows:
        result = (row.get('efficiencyDetections') or {}).get(
            eff_detect.LONG_SESSION_SPAN) or {}
        if result.get('status') != 'observed':
            continue
        task_key = (row.get('task') or {}).get('taskKey')
        for entry in result.get('candidates') or []:
            span = entry.get('sessionSpanMs')
            if not isinstance(span, (int, float)) or isinstance(span, bool):
                continue
            causes = {}
            for segment in entry.get('segments') or []:
                cause = segment.get('cause')
                if not cause:
                    continue
                causes[cause] = causes.get(cause, 0) + (
                    segment.get('durationMs') or 0)
            phase = entry.get('phase')
            if phase not in eff_detect.SESSION_PHASES:
                phase = 'unknown'
            sessions.append({
                'taskKey': task_key,
                'attemptId': entry.get('attemptId'),
                'agent': entry.get('agent'),
                'phase': phase,
                'tokens': _session_tokens(entry.get('tokens')),
                'spanMs': span,
                'topCauses': [{'cause': cause, 'durationMs': ms}
                              for cause, ms in sorted(
                                  causes.items(), key=lambda kv: -kv[1])],
            })
    sessions.sort(key=lambda item: -item['spanMs'])
    return sessions[:50]


# ---------------------------------------------------------------------------
# Cross-task long-session aggregation and read-only SWM proposals (#484).
# Observation only: neither feeds candidates, draftWorthy, review or publish.
# ---------------------------------------------------------------------------

LONG_SESSION_POLICY_DEFAULTS = {'minSessions': 2, 'minTasks': 2,
                                'minTotalMs': 0}
LONG_SESSION_TOP_SESSIONS = 3

# Attribution bucket → the SWM action a human reviewer would weigh. Buckets
# absent here never produce a proposal (fail-closed on unknown categories).
_SWM_ACTION_BY_CATEGORY = {
    'poll_series': 'extract_script',
    'delegated_agent_wait': 'add_guardrail',
    'explicit_sleep_wait': 'add_guardrail',
    'permission_request': 'add_guardrail',
    'long_low_output': 'add_guardrail',
    'long_wait': 'add_guardrail',
    'unexplained_duration': 'update_map',
    'model_or_unattributed': 'update_map',
}

_SWM_COMPRESSION_CHECK = {
    'extract_script': {
        'why_compression': 'repeated deterministic waiting compresses into a '
                           'script instead of per-session re-derivation',
        'replaces': ['hand-rolled polling loops in session transcripts',
                     'polling guidance duplicated across skills/*/SKILL.md']},
    'add_guardrail': {
        'why_compression': 'a code-level guardrail replaces prose rules every '
                           'session must re-read and re-apply',
        'replaces': ['per-skill wait/delegation notes in skills/*/SKILL.md',
                     'ad-hoc wait conventions in docs/']},
    'update_map': {
        'why_compression': 'map pointers replace repeated symbol/fault '
                           'rediscovery, shrinking search turns without new prose',
        'replaces': ['repeated rediscovery steps described in field-guide '
                     'entries and skill prose']},
    'prune_doc': {
        'why_compression': 'removing or thinning stale prose is pure '
                           'compression with no expansion',
        'replaces': ['stale or duplicated Markdown guidance']},
}


def _long_session_policy(raw):
    policy = dict(LONG_SESSION_POLICY_DEFAULTS)
    for key, value in (raw or {}).items():
        require(key in policy, 'config_long_session_key', key)
        if key == 'minTotalMs':
            require(isinstance(value, (int, float))
                    and not isinstance(value, bool) and value >= 0,
                    'config_long_session_min_total_ms')
        else:
            require(type(value) is int and value >= 1,
                    'config_long_session_%s' % key)
        policy[key] = value
    return policy


def _long_session_summary(sessions):
    """Aggregate ``_long_sessions`` output by attribution bucket.

    Each bucket counts distinct taskKeys separately from session samples, so
    one task repeating long sessions cannot masquerade as a cross-task
    pattern. Sorted by cumulative ``totalMs`` descending, category ascending.
    """
    buckets = {}
    for session in sessions or []:
        task_key = session.get('taskKey')
        for cause in session.get('topCauses') or []:
            name = cause.get('cause')
            ms = cause.get('durationMs')
            if (not name
                    or not isinstance(ms, (int, float))
                    or isinstance(ms, bool)):
                continue
            bucket = buckets.setdefault(name, {
                'category': name, 'totalMs': 0, 'taskKeys': set(),
                'sessionCount': 0, 'samples': []})
            bucket['totalMs'] += ms
            bucket['sessionCount'] += 1
            if task_key:
                bucket['taskKeys'].add(task_key)
            bucket['samples'].append({
                'taskKey': task_key,
                'attemptId': session.get('attemptId'),
                'agent': session.get('agent'),
                'durationMs': ms})
    summary = []
    for bucket in buckets.values():
        samples = sorted(bucket['samples'],
                         key=lambda item: (-item['durationMs'],
                                           item.get('taskKey') or '',
                                           item.get('attemptId') or ''))
        summary.append({
            'category': bucket['category'],
            'totalMs': bucket['totalMs'],
            'taskCount': len(bucket['taskKeys']),
            'sessionCount': bucket['sessionCount'],
            'topSessions': samples[:LONG_SESSION_TOP_SESSIONS],
        })
    summary.sort(key=lambda item: (-item['totalMs'], item['category']))
    return summary


def _long_session_phase_summary(sessions):
    """Per-phase time and token totals over ``_long_sessions`` output.

    ``phase`` comes from the detector's recorded entry evidence; rows without
    it stay ``unknown``. Token sums ignore absent values (never zero-filled)
    and ``tokenCoverage`` reports how many sessions had any recorded count.
    Sorted by total span descending, phase ascending.
    """
    buckets = {}
    for session in sessions or []:
        phase = session.get('phase')
        if phase not in eff_detect.SESSION_PHASES:
            phase = 'unknown'
        bucket = buckets.setdefault(phase, {
            'phase': phase, 'totalMs': 0, 'taskKeys': set(),
            'sessionCount': 0, 'knownTokenSessions': 0,
            'tokens': {'inputTokens': None, 'outputTokens': None,
                       'totalTokens': None}})
        bucket['sessionCount'] += 1
        span = session.get('spanMs')
        if (isinstance(span, (int, float)) and not isinstance(span, bool)):
            bucket['totalMs'] += span
        task_key = session.get('taskKey')
        if task_key:
            bucket['taskKeys'].add(task_key)
        tokens = _session_tokens(session.get('tokens'))
        if any(value is not None for value in tokens.values()):
            bucket['knownTokenSessions'] += 1
        for field, value in tokens.items():
            if value is None:
                continue
            current = bucket['tokens'][field]
            bucket['tokens'][field] = (value if current is None
                                       else current + value)
    summary = []
    for bucket in buckets.values():
        summary.append({
            'phase': bucket['phase'],
            'totalMs': bucket['totalMs'],
            'taskCount': len(bucket['taskKeys']),
            'sessionCount': bucket['sessionCount'],
            'tokens': bucket['tokens'],
            'tokenCoverage': {
                'knownSessions': bucket['knownTokenSessions'],
                'eligibleSessions': bucket['sessionCount'],
            },
        })
    summary.sort(key=lambda item: (-item['totalMs'], item['phase']))
    return summary


def _swm_proposals(summary, policy):
    """Read-only SWM compression proposals for buckets over threshold.

    Fail-closed: below ``minSessions``/``minTasks``/``minTotalMs`` or an
    unmapped category yields no proposal. ``not_applied`` is fixed — these
    never reach ``draftWorthy``, issue creation or any file write.
    """
    policy = _long_session_policy(policy)
    proposals = []
    for bucket in summary or []:
        if (bucket['sessionCount'] < policy['minSessions']
                or bucket['taskCount'] < policy['minTasks']
                or bucket['totalMs'] < policy['minTotalMs']):
            continue
        action = _SWM_ACTION_BY_CATEGORY.get(bucket['category'])
        if action is None:
            continue
        check = _SWM_COMPRESSION_CHECK[action]
        proposals.append({
            'not_applied': True,
            'category': bucket['category'],
            'swm_action': action,
            'compression_check': {
                'why_compression': check['why_compression'],
                'replaces': list(check['replaces'])},
            'evidence': {'totalMs': bucket['totalMs'],
                         'taskCount': bucket['taskCount'],
                         'sessionCount': bucket['sessionCount']},
            'topSessions': bucket['topSessions'],
        })
    proposals.sort(key=lambda item: (-item['evidence']['totalMs'],
                                     item['category']))
    return proposals


def _launch_attempts(row):
    """Attempt reports for launch-mode grouping from a live row."""
    analysis = row.get('analysis') if isinstance(row.get('analysis'), dict) else {}
    attempts = analysis.get('attempts')
    if isinstance(attempts, list):
        return attempts
    trace_doc = row.get('trace') if isinstance(row.get('trace'), dict) else None
    if trace_doc:
        try:
            return efficiency.analyze(trace_doc).get('attempts') or []
        except (ValueError, TypeError, KeyError):
            return []
    return []


def _development_ms(attempt):
    for key in ('developmentDurationMs', 'pureDevelopmentMs',
                'pureDevelopmentDurationMs'):
        value = attempt.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) \
                and value >= 0:
            return int(value)
    return None


def _empty_role_tokens():
    return {'status': 'unknown', 'attemptsWithUsage': 0,
            'recorded': None, 'estimated': None, 'unattributed': None,
            'unrecorded': None, 'total': None}


def _rollup_role_tokens(acc):
    if not acc['attemptsWithUsage']:
        return _empty_role_tokens()
    result = {'status': acc['status'], 'attemptsWithUsage': acc['attemptsWithUsage']}
    for key in ('recorded', 'estimated', 'unattributed', 'unrecorded'):
        result[key] = acc[key] if acc['seen'][key] else None
    known = [result[key] for key in ('recorded', 'estimated') if result[key] is not None]
    result['total'] = sum(known) if known else None
    return result


def _launch_mode_summary(rows):
    """Group lifecycle attempts by launchMode (issue #527).

    Reports pure development time (Starting -> Validating), first-review
    acceptance rate with failure/pending buckets, and Worker/Mentor token
    totals. First acceptance is per task: only the task's first lifecycle
    attempt decides its first-review outcome. degradedCount makes launches
    that recorded degradedToSingle explicit in the group. A missing measurement
    stays ``unknown``/``None`` — never zero. Observation only.
    """
    groups = {}

    def new_role():
        return {
            'status': 'unknown', 'attemptsWithUsage': 0,
            'lifecycleAttempts': 0, 'observedLifecycle': 0,
            'partialFlag': False,
            'seen': {key: False for key in
                     ('recorded', 'estimated', 'unattributed', 'unrecorded')},
            'recorded': 0, 'estimated': 0, 'unattributed': 0, 'unrecorded': 0,
        }

    def group(mode):
        return groups.setdefault(mode, {
            'launchMode': mode,
            'attemptIds': set(),
            'taskKeys': set(),
            'attemptCount': 0,
            'degradedCount': 0,
            'durations': [],
            'accepted': 0, 'rejected': 0, 'failed': 0, 'lost': 0,
            'notSubmitted': 0, 'pending': 0,
            'tokens': {'worker': new_role(), 'mentor': new_role()},
        })

    task_modes = {}
    task_actors = {}
    parsed_rows = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        task = row.get('task') if isinstance(row.get('task'), dict) else {}
        task_key = task.get('taskKey') or row.get('taskKey')
        attempts = _launch_attempts(row)
        parsed_rows.append((row, task_key, attempts))
        for attempt in attempts:
            if not isinstance(attempt, dict):
                continue
            mode = attempt.get('launchMode')
            if mode not in ('single', 'mentored'):
                continue
            if task_key and attempt.get('finalState') is not None:
                task_modes[task_key] = mode
            actor = task_actors.setdefault(task_key, {}) if task_key else {}
            if isinstance(attempt.get('mentorAgent'), str):
                actor['mentorAgent'] = attempt['mentorAgent']
            if isinstance(attempt.get('workerAgent'), str):
                actor['workerAgent'] = attempt['workerAgent']

    first_attempts = {}
    synthetic_index = 0
    for row, task_key, attempts in parsed_rows:
        row_mode = row.get('launchMode') \
            if row.get('launchMode') in ('single', 'mentored') else None
        for attempt in attempts:
            if not isinstance(attempt, dict):
                continue
            synthetic_index += 1
            mode = attempt.get('launchMode')
            if mode not in ('single', 'mentored'):
                mode = task_modes.get(task_key) or row_mode or 'unknown'
            aid = attempt.get('attemptId')
            final_state = attempt.get('finalState')
            if final_state is not None:
                item = group(mode)
                is_new = aid is None or aid not in item['attemptIds']
                if is_new:
                    if aid is not None:
                        item['attemptIds'].add(aid)
                    item['attemptCount'] += 1
                    if task_key:
                        item['taskKeys'].add(task_key)
                    if attempt.get('degradedToSingle') is True:
                        item['degradedCount'] += 1
                    duration = _development_ms(attempt)
                    if duration is not None:
                        item['durations'].append(duration)
                    first_key = task_key if task_key else ('attempt:%s' % (
                        aid if aid is not None else synthetic_index))
                    if first_key not in first_attempts:
                        first_attempts[first_key] = (mode, final_state)
                if not is_new:
                    continue

            dimensions = attempt.get('dimensions') \
                if isinstance(attempt.get('dimensions'), dict) else {}
            tokens_dim = dimensions.get('tokens_cost') \
                if isinstance(dimensions.get('tokens_cost'), dict) else {}
            token_status = tokens_dim.get('status')
            has_usage = token_status in ('observed', 'partial')
            role = attempt.get('role')
            if role not in ('worker', 'mentor'):
                actors = task_actors.get(task_key) or {}
                origin = attempt.get('origin')
                if mode == 'mentored' and origin and origin == actors.get('mentorAgent'):
                    role = 'mentor'
                else:
                    role = 'worker'
            item = group(mode)
            bucket = item['tokens'][role]
            if final_state is not None:
                bucket['lifecycleAttempts'] += 1
                if has_usage:
                    bucket['observedLifecycle'] += 1
            if not has_usage:
                continue
            bucket['attemptsWithUsage'] += 1
            if token_status == 'partial' or tokens_dim.get('gaps'):
                bucket['partialFlag'] = True
            totals = tokens_dim.get('totals') \
                if isinstance(tokens_dim.get('totals'), dict) else {}
            for key in ('recorded', 'estimated', 'unattributed', 'unrecorded'):
                value = totals.get(key)
                if isinstance(value, (int, float)) and not isinstance(value, bool) \
                        and value > 0:
                    bucket[key] += value
                    bucket['seen'][key] = True

    for mode, final_state in first_attempts.values():
        item = group(mode)
        if final_state == 'Accepted':
            item['accepted'] += 1
        elif final_state == 'Rejected':
            item['rejected'] += 1
        elif final_state in ('Failed', 'Cancelled'):
            item['failed'] += 1
        elif final_state in ('Blocked', 'Unconfirmed', 'Reconciling'):
            item['lost'] += 1
        elif final_state == 'ReadyForReview':
            item['pending'] += 1
        else:
            item['notSubmitted'] += 1

    def role_status(acc):
        if not acc['attemptsWithUsage']:
            return 'unknown'
        missing_lifecycle = acc['lifecycleAttempts'] > acc['observedLifecycle']
        if acc['partialFlag'] or missing_lifecycle:
            return 'partial'
        return 'observed'

    def rollup_role_tokens(acc, status):
        if not acc['attemptsWithUsage']:
            return _empty_role_tokens()
        result = {'status': status, 'attemptsWithUsage': acc['attemptsWithUsage']}
        for key in ('recorded', 'estimated', 'unattributed', 'unrecorded'):
            result[key] = acc[key] if acc['seen'][key] else None
        known = [result[key] for key in ('recorded', 'estimated')
                 if result[key] is not None]
        result['total'] = sum(known) if known else None
        return result

    summary = {}
    for mode, item in groups.items():
        count = item['attemptCount']
        durations = item['durations']
        reviewed = item['accepted'] + item['rejected']
        rate = (item['accepted'] / reviewed) if reviewed else None
        total_ms = sum(durations) if durations else None
        average_ms = (total_ms / len(durations)) if durations else None
        project_status = ('unknown' if not durations
                          else 'observed' if len(durations) == count else 'partial')
        worker_status = role_status(item['tokens']['worker'])
        mentor_status = role_status(item['tokens']['mentor'])
        workers = rollup_role_tokens(item['tokens']['worker'], worker_status)
        mentors = rollup_role_tokens(item['tokens']['mentor'], mentor_status)
        if mode == 'single':
            tokens_status = worker_status
        else:
            token_statuses = {worker_status, mentor_status}
            if token_statuses == {'unknown'}:
                tokens_status = 'unknown'
            elif token_statuses == {'observed'}:
                tokens_status = 'observed'
            else:
                tokens_status = 'partial'
        summary[mode] = {
            'launchMode': mode,
            'attemptCount': count,
            'taskCount': len(item['taskKeys']),
            'degradedCount': item['degradedCount'],
            'pureDevelopment': {
                'status': project_status,
                'attemptsWithDuration': len(durations),
                'totalMs': total_ms,
                'averageMs': average_ms,
            },
            'pureDevelopmentMs': total_ms,
            'pureDevelopmentAverageMs': average_ms,
            'firstAcceptance': {
                'status': 'observed' if reviewed else 'unknown',
                'reviewed': reviewed,
                'accepted': item['accepted'],
                'rejected': item['rejected'],
                'rate': rate,
                'failed': item['failed'],
                'lost': item['lost'],
                'notSubmitted': item['notSubmitted'],
                'pending': item['pending'],
            },
            'firstAcceptanceRate': rate,
            'tokens': {
                'status': tokens_status,
                'worker': workers,
                'mentor': mentors,
            },
        }
    return summary


def _detection_counts(rows):
    counts = {'failureHit': 0, 'failureResults': 0,
              'statuses': {}, 'pendingReadGroups': 0, 'pollSeries': 0,
              'efficiencyHit': 0, 'efficiencyResults': 0,
              'observers': {}}
    for row in rows:
        for result in (row.get('failureDetections') or {}).values():
            counts['failureResults'] += 1
            if (result or {}).get('status') == 'hit':
                counts['failureHit'] += 1
        for detector_id, result in (row.get('efficiencyDetections') or
                                    {}).items():
            counts['efficiencyResults'] += 1
            statuses = counts['statuses'].setdefault(detector_id, {})
            status = result.get('status', 'unknown')
            statuses[status] = statuses.get(status, 0) + 1
            metrics = result.get('counts') or {}
            counts['pendingReadGroups'] += metrics.get('pendingGroups', 0)
            counts['pollSeries'] += metrics.get('series', 0)
            if detector_id in eff_detect.OBSERVER_DETECTORS:
                counts['observers'][detector_id] = counts['observers'] \
                    .get(detector_id, 0) + 1
            elif (result or {}).get('status') == 'hit':
                counts['efficiencyHit'] += 1
    return counts


def _summary(report):
    publish = report.get('publish') or []
    reviews = report.get('reviews') or []
    sessions = next((item for item in report['inputs'] if item['kind'] == 'nativeSessions'), {})
    return {
        'mode': report.get('mode'),
        'agentSessions': sessions.get('agents', {}),
        'sessionsObservedOnly': sum(sessions.get('observationOnly', {}).values()),
        'sessionsLedgerBound': sum(sessions.get('ledgerBound', {}).values()),
        'devinMissingTranscript': sessions.get('devinMissingTranscript', 0),
        'degradedReasons': report.get('degradedReasons'),
        'issueUrls': [p['issueUrl'] for p in publish if p.get('issueUrl')],
        'pending': [r['fingerprint'] for r in reviews
                    if r.get('status') == 'manual_pending'],
        'traces': report.get('traces'),
        'pendingReadGroups': report['detectionCounts']['pendingReadGroups'],
        'pollSeries': report['detectionCounts']['pollSeries'],
        'longSessions': report.get('longSessions'),
        'longSessionSummary': report.get('longSessionSummary'),
        'longSessionPhaseSummary': report.get('longSessionPhaseSummary'),
        'swmProposals': report.get('swmProposals'),
        'launchModeSummary': report.get('launchModeSummary'),
        'efficiencyMining': {key: value for key, value in
                             (report.get('efficiencyMining') or {}).items()
                             if key != 'items'},
        'candidates': report.get('candidates'),
        'groups': report.get('groups'),
        'draftWorthy': report.get('draftWorthy'),
        'problemPool': (report.get('problemPool') or {}).get('funnel'),
        'reviewed': len(reviews),
        'passed': sum(1 for r in reviews if r.get('status') == 'passed'),
        'manualPending': sum(1 for r in reviews
                             if r.get('status') == 'manual_pending'),
        'published': sum(1 for p in publish if p.get('action') == 'published'),
        'exists': sum(1 for p in publish if p.get('action') == 'exists'),
        'inFlight': sum(1 for p in publish if p.get('action') == 'in_flight'),
        'receiptUnknown': sum(1 for p in publish
                              if p.get('action') == 'receipt_unknown'),
        'refused': sum(1 for p in publish if p.get('action') == 'refused'),
        'reconciled': len((report.get('reconcile') or [])
                          if isinstance(report.get('reconcile'), list) else []),
        'errors': len(report.get('errors') or []) + len(report.get('inputErrors') or []),
    }


def _print_json(value):
    sys.stdout.write(json.dumps(value, indent=2, sort_keys=True,
                                ensure_ascii=False) + '\n')


def build_parser():
    parser = argparse.ArgumentParser(
        prog='auto_evolve_live.py',
        description='AE-13/AE-16 live discovery runner (dry-run by default)')
    sub = parser.add_subparsers(dest='command', required=True)
    run = sub.add_parser('run', help='mine inputs, review and maybe publish')
    mode = run.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', dest='execute', action='store_false',
                      default=False, help='read-only mining report (default)')
    mode.add_argument('--execute', dest='execute', action='store_true',
                      help='allow reviewer subprocess + gh publish')
    run.add_argument('--host-config', help='Orca auto-evolve-host.json')
    run.add_argument('--state-dir',
                     help='private runner state directory')
    run.add_argument('--config', help='runtime JSON config')
    run.add_argument('--ledger-state-dir',
                     help='auto-evolve ledger state dir to mine')
    run.add_argument('--trace', action='append',
                     help='normalized trace JSON file (repeatable)')
    run.add_argument('--session', action='append',
                     help='parsed-session manifest JSON (repeatable)')
    run.add_argument('--facts', action='append',
                     help='retrospective facts JSON (repeatable)')
    run.add_argument('--at', type=int, help='dry-run only, fixed epoch-ms clock')
    run.add_argument('--full-scan', dest='full_scan', action='store_true',
                     help='bypass the incremental index and row cache entirely')
    run.add_argument('--report', action='store_true',
                     help='print the full run report')
    summary = sub.add_parser('summary', help='print the latest run summary')
    summary.add_argument('--host-config')
    summary.add_argument('--state-dir')
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == 'run':
            report = run_once(args)
            if args.report:
                _print_json(report)
            else:
                _print_json(report.get('summary'))
            return 0
        if args.command == 'summary':
            host = _host_settings(args)
            latest = _read_json(Path(args.state_dir or host['stateDir']) / LIVE_DIR / 'latest.json')
            _print_json(latest.get('summary'))
            return 0
    except (LiveError, lifecycle.LifecycleError,
            publish.PublishRefused, incremental.IncrementalError) as error:
        _print_json({'ok': False, 'code': getattr(error, 'code', 'error'),
                     'detail': getattr(error, 'detail', str(error))})
        return 2
    except Exception as error:  # keep the CLI total; report, never traceback-leak
        _print_json({'ok': False, 'code': 'runner_error',
                     'detail': type(error).__name__})
        return 1
    return 2


if __name__ == '__main__':
    raise SystemExit(main())
