"""Read-only session inventory scoped to one Orca repository on this host."""

import json
import os
import sqlite3
import subprocess
from collections import Counter, defaultdict
from contextlib import closing
from pathlib import Path

import auto_evolve_efficiency_collect as collect
import auto_evolve_lifecycle as lifecycle
import session_retrospective as retrospective


def _bound(path, worktree_id, host):
    return (isinstance(path, str) and os.path.isabs(path)
            and os.path.normpath(path) == path and Path(path).parent != Path(path)
            and worktree_id == host['selector'][3:] + '::' + path)


def _worktrees(host):
    raw = subprocess.check_output(
        [os.environ.get('ORCA_CLI_COMMAND') or 'orca', 'worktree', 'list',
         '--repo', host['selector'], '--limit', '2000', '--json'],
        stderr=subprocess.PIPE, timeout=30)
    result = json.loads(raw)['result']
    paths = {w['path'] for w in result['worktrees']
             if w.get('hostId') == 'local' and w.get('repoId') == host['selector'][3:]
             and w.get('projectId') == 'github:' + host['repo']
             and _bound(w.get('path'), w.get('id'), host)}
    return paths, result.get('truncated', False)


def default_roots():
    roots = retrospective.default_roots()
    data = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share')
    roots['devin'] = os.environ.get('DEVIN_HOME') or str(data / 'devin/cli')
    return roots


def session_roots(*overrides):
    """Merge per agent. A configured agent never falls back to another account."""
    roots = default_roots()
    for override in overrides:
        if not isinstance(override, dict) or not override.keys() <= roots.keys():
            raise ValueError('session_roots_invalid')
        roots.update(override)
    for agent, value in roots.items():
        paths = value if isinstance(value, list) else [value]
        if not paths:
            roots[agent] = []
            continue
        paths = [os.path.expanduser(p) if isinstance(p, str) and p.startswith('~/') else p
                 for p in paths]
        if not all(isinstance(p, str) and os.path.isabs(p)
                                and '..' not in Path(p).parts and Path(p).parent != Path(p)
                                and '\x00' not in p for p in paths):
            raise ValueError('session_root_invalid')
        if agent == 'agy':
            paths = [str(Path(p).parent) if Path(p).name == 'brain' else p for p in paths]
        roots[agent] = list(dict.fromkeys(paths))
    return roots


def _devin_files(paths, report, root):
    # Same index and data roots as Orca's devin-usage/devin-usage-paths.ts.
    root = Path(root)
    folders = ('transcripts', 'agent_logs')
    if root.name in folders:
        folders = (root.name,)
        root = root.parent
    db = root / 'sessions.db'
    if not root.is_absolute() or not db.is_file():
        return
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as conn:
        for sid, cwd in conn.execute('SELECT id, working_directory FROM sessions ORDER BY id'):
            if (not isinstance(cwd, str) or not os.path.isabs(cwd) or '..' in Path(cwd).parts
                    or not isinstance(sid, str) or not sid or Path(sid).name != sid):
                continue
            path = next((str(p) for p in (Path(cwd), *Path(cwd).parents) if str(p) in paths), None)
            if not path:
                continue
            for folder in folders:
                file = root / folder / (sid + '.json')
                if file.is_file() and not file.is_symlink():
                    yield path, ('devin', str(file), {})
                    break
            else:
                report['devinMissingTranscript'] += 1


def _parse_devin(file):
    """ATIF step times are observations, never inferred tool durations."""
    raw = Path(file).read_bytes()
    doc = json.loads(raw)
    if (doc.get('session_id') != Path(file).stem
            or not str(doc.get('schema_version')).startswith('ATIF-v1.')):
        raise ValueError('devin_contract')
    steps = doc['steps']
    times = [s['timestamp'] for s in steps if s.get('timestamp')]
    calls = [{'timestamp': step.get('timestamp'), 'name': call.get('function_name'),
              'kind': 'unknown'} for step in steps for call in step.get('tool_calls') or []]
    metrics = doc.get('final_metrics') or {}
    prompt, output = metrics.get('total_prompt_tokens'), metrics.get('total_completion_tokens')
    known = all(type(n) is int and n >= 0 for n in (prompt, output))
    return {'agent': 'devin', 'session_id': doc['session_id'], 'contract': doc['schema_version'],
            'first_at': times[0] if times else None, 'last_at': times[-1] if times else None,
            'sha256': lifecycle.digest(raw), 'tool_calls': calls,
            'usage': {'known': known, 'counter_semantics': 'session_total',
                      'total_tokens': prompt + output if known else None,
                      'input': prompt, 'output': output},
            'gaps': [{'kind': 'tool_results_unverified'}]}


def _parse(agent, file, meta, issue):
    if agent == 'devin':
        return _parse_devin(file)
    if agent == 'pi':
        return retrospective.parse_pi(file, issue=issue)
    if agent == 'agy':
        return retrospective.parse_agy(file, workspace=meta['workspace'], issue=issue)
    if agent == 'codebuddy':
        return retrospective.parse_codebuddy(file, issue=issue)
    return retrospective.parse_codex_rollout(file, agent, issue=issue)


def discover(ledger, sources, host, errors, *, roots, ledger_only=False):
    bindings = defaultdict(list)
    for source in sources:
        task = source['trace']['task']
        for attempt in lifecycle.read_attempts(Path(ledger), task['taskKey']):
            binding = attempt.get('worktree') or {}
            path = binding.get('path')
            if _bound(path, binding.get('worktreeId'), host):
                bindings[path].append((task, source['meta'], (attempt.get('baseline') or {}).get('sha')))
            elif path:
                errors.append({'source': 'ledger', 'error': 'worktree_binding_invalid'})
    paths = set(bindings)
    if not ledger_only:
        try:
            registered, truncated = _worktrees(host)
            paths.update(registered)
            if truncated:
                errors.append({'source': 'orca', 'error': 'worktree_list_truncated'})
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            errors.append({'source': 'orca', 'error': 'worktree_list_unavailable'})
    report = {'kind': 'nativeSessions', 'worktrees': len(paths), 'matchedWorktrees': 0,
              'devinMissingTranscript': 0, 'discovered': Counter(), 'agents': Counter(),
              'observationOnly': Counter(), 'ledgerBound': Counter()}
    extra = defaultdict(list)
    for root in roots['devin']:
        try:
            for path, entry in _devin_files(paths, report, root):
                extra[path].append(entry)
        except (OSError, sqlite3.Error):
            errors.append({'source': 'devin', 'error': 'session_index_unreadable'})
    seen = set()
    traces = []
    for path in sorted(paths, key=lambda p: (-len(p), p)):
        files = []
        for agent in retrospective.AGENTS:
            for root in roots.get(agent, []):
                found, stores = retrospective.discover({agent: root}, path, agents=[agent])
                files.extend(found)
                if stores[0]['status'] == 'unreadable':
                    errors.append({'source': agent, 'error': 'store_unreadable'})
        binding = bindings[path][0] if len(bindings[path]) == 1 else None
        issue = binding[0]['issue'] if binding else None
        groups = defaultdict(list)
        for agent, file, meta in files + extra[path]:
            identity = os.path.realpath(file)
            if identity in seen:
                continue
            seen.add(identity)
            report['discovered'][agent] += 1
            try:
                row = _parse(agent, file, meta, issue)
                intent = retrospective.resolve_intent(row, issue)
                bound = bool(binding and agent != 'devin' and intent['match'] is True)
                if ledger_only and not bound:
                    continue
                # Keep unrelated observations independent, even in a shared checkout.
                groups[None if bound else identity].append(row)
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                errors.append({'source': agent, 'error': 'transcript_unreadable'})
        if groups:
            report['matchedWorktrees'] += 1
        for observation, sessions in groups.items():
            bound = observation is None
            if bound:
                task, meta, sha = binding
                key = task['taskKey']
            else:
                # No task or baseline inferred from a workspace, title or timestamp.
                key = lifecycle.digest(lifecycle.canonical(['observation', sessions[0]['sha256']]))
                meta, sha = {'repo': host['repo'], 'observationOnly': True}, None
            digest = lifecycle.digest(lifecycle.canonical([r['sha256'] for r in sessions]))
            ref = 'sessions:' + digest
            try:
                doc = collect.collect_sessions(
                    sessions, task_key=key, repo=host['selector'], issue=issue if bound else None,
                    provider_identity=host['identity'], evidence_ref=ref, baseline_sha=sha)
            except (ValueError, TypeError, KeyError, lifecycle.LifecycleError):
                errors.append({'source': 'sessions', 'error': 'collection_failed'})
                continue
            counts = Counter(r['agent'] for r in sessions)
            report['agents'].update(counts)
            report['ledgerBound' if bound else 'observationOnly'].update(counts)
            traces.append({'kind': 'session', 'ref': ref, 'inputDigest': digest,
                           'trace': doc, 'meta': meta})
    report['count'] = sum(report['agents'].values())
    report['scope'] = 'ledger' if ledger_only else 'repository'
    return traces, report
