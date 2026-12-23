"""Read-only session inventory scoped to one Orca repository on this host."""

import json
import os
import re
import sqlite3
import subprocess
from collections import Counter, defaultdict
from contextlib import closing
from pathlib import Path

import auto_evolve_efficiency_collect as collect
import auto_evolve_lifecycle as lifecycle
import session_retrospective as retrospective
from session_adapters import parse_devin, parse_devin_db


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


def _devin_doc_field(path, field):
    """A top-level string field of one ATIF document, without a full decode.

    Transcript files run to ~1 MB and the fields discovery needs sit in the
    header, so a bounded read answers almost every file; a document whose
    header does not carry the field falls back to one full parse.
    """
    try:
        with open(path, 'rb') as handle:
            head = handle.read(524288)
    except OSError:
        return None
    match = re.search(rb'"%s"\s*:\s*("(?:[^"\\]|\\.)*")' % field.encode('ascii'), head)
    if match:
        try:
            value = json.loads(match.group(1))
        except ValueError:
            return None
        return value if isinstance(value, str) else None
    if len(head) < 524288:
        return None
    try:
        doc = json.loads(Path(path).read_bytes())
    except (OSError, ValueError):
        return None
    value = doc.get(field) if isinstance(doc, dict) else None
    return value if isinstance(value, str) else None


def _devin_transcript_index(directories, wanted):
    """session id -> transcript path across Devin's flat export dirs.

    `transcripts/<sid>.json` is the fast path; `agent_logs` exports are not
    named by session, so the remaining files are keyed by the document's own
    `session_id`. Directories win in the order given (transcripts first),
    matching the probe order this replaces.
    """
    if not wanted:
        return {}
    transcripts = {}
    deferred = []
    for directory in directories:
        try:
            names = os.listdir(directory)
        except OSError:
            continue
        for name in names:
            if not name.endswith('.json'):
                continue
            path = Path(directory) / name
            if not path.is_file() or path.is_symlink():
                continue
            if name[:-5] in wanted:
                transcripts.setdefault(name[:-5], str(path))
            else:
                deferred.append(path)
    remaining = wanted - transcripts.keys()
    for path in deferred:
        if not remaining:
            break
        sid = _devin_doc_field(path, 'session_id')
        if sid in remaining:
            transcripts[sid] = str(path)
            remaining.discard(sid)
    return transcripts


def _session_cwd(value):
    return (value if isinstance(value, str) and os.path.isabs(value)
            and '..' not in Path(value).parts else None)


def _devin_files(paths, report, root):
    # Same index and data roots as Orca's devin-usage/devin-usage-paths.ts:
    # sessions.db at the CLI root, whole-document ATIF exports in the flat
    # transcripts/ and agent_logs/ dirs. The configured root may be the CLI
    # root or one of those dirs; both resolve to the same layout.
    root = Path(root)
    if root.name in ('transcripts', 'agent_logs'):
        root = root.parent
    db = root / 'sessions.db'
    if not root.is_absolute() or not db.is_file():
        return
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as conn:
        columns = {row[1] for row in conn.execute('PRAGMA table_info(sessions)')}
        if 'id' not in columns:
            raise sqlite3.OperationalError('no such table: sessions')
        select = ('SELECT id, working_directory FROM sessions ORDER BY id'
                  if 'working_directory' in columns
                  else 'SELECT id, NULL AS working_directory FROM sessions ORDER BY id')
        rows = conn.execute(select).fetchall()
        # Devin CLI prunes transcripts/ to a fixed cap of newest files, so a
        # session without a transcript file may still be recoverable from
        # message_nodes; only count it missing when the DB has no rows either.
        recovered = set()
        try:
            recovered = {row[0] for row in conn.execute(
                'SELECT DISTINCT session_id FROM message_nodes')}
        except sqlite3.Error:
            pass
    sessions = [(sid, cwd) for sid, cwd in rows
                if isinstance(sid, str) and sid and Path(sid).name == sid]
    transcripts = _devin_transcript_index(
        [root / 'transcripts', root / 'agent_logs'], {sid for sid, _ in sessions})
    for sid, cwd in sessions:
        file = transcripts.get(sid)
        cwd = _session_cwd(cwd)
        if cwd is None and file:
            # The transcript's own working_directory is the documented
            # fallback when the index row cannot attribute the session.
            cwd = _session_cwd(_devin_doc_field(file, 'working_directory'))
        if cwd is None:
            continue
        path = next((str(p) for p in (Path(cwd), *Path(cwd).parents) if str(p) in paths), None)
        if not path:
            continue
        if file:
            yield path, ('devin', file, {})
        elif sid in recovered:
            # The '#' suffix keeps per-session DB fallbacks distinct under the
            # discovery dedup key, which realpaths the file field.
            yield path, ('devin-db', f'{db}#{sid}', {'session_id': sid})
            report['devinRecoveredFromDb'] += 1
        else:
            report['devinMissingTranscript'] += 1


def _parse(agent, file, meta, issue):
    if agent == 'devin':
        return parse_devin(file)
    if agent == 'devin-db':
        return parse_devin_db(file, session_id=meta.get('session_id'))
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
              'devinMissingTranscript': 0, 'devinRecoveredFromDb': 0,
              'discovered': Counter(), 'agents': Counter(),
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
                bound = bool(binding and intent['match'] is True)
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
