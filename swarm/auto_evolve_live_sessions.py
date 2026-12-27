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
import auto_evolve_incremental as incremental
import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace_mod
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


def _bindings_from_sources(ledger, sources, host, errors):
    """Legacy binding enumeration: one read_attempts pass per ledger source."""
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
    return bindings


def _binding_key(binding):
    """Stable digest of everything a session parse/trajectory depends on.

    The binding's ``meta`` is deliberately excluded: it feeds candidates at
    row-assembly time, not the parsed row or the trajectory document, so a
    ledger meta upgrade must not invalidate session artifacts.
    """
    if binding is None:
        return None
    task, _meta, sha = binding
    return incremental._digest(['binding', task.get('taskKey'),
                                task.get('issue'), sha])


def _session_source_key(agent, identity):
    """Registry key for one session file — hashed, never the real path.

    Observation-only sessions may only persist minimal de-identified
    statistics (daily-discovery §3.1); the private state index must not
    become a second copy of the session inventory's real paths.
    """
    return 'session-file:%s:%s' % (agent, incremental._digest([identity]))


def _session_row(index, agent, file, meta, issue, binding, errors):
    """Resolve one discovered session file to a parsed row.

    Returns ``(row, bound, pending)``. Trusted-revision hits reuse the stored
    parse artifact without reading content — but only when the recorded
    parser fingerprint still matches, so a parser upgrade can never serve a
    stale row. Verified-content hits recompute the artifact key from the
    revision-bracketed parse. Observation-only rows are never persisted —
    they fall back to a fresh parse every run, are exempt from the backfill
    budget (they can never be cached, so charging them would starve real
    backfill), and the skip is recorded under ``reasons.observation_only``.
    """
    stats = index.stats if index is not None else incremental.Stats()
    identity = os.path.realpath(file)
    if agent == 'devin-db':
        # Devin's sessions.db has no provable per-session revision (same-size
        # late UPDATEs are invisible to counts), so the adapter always re-reads
        # from one consistent snapshot and the run counts it as fallback.
        stats.note(incremental.STATUS_FALLBACK)
        stats.reason('db_consistent_snapshot')
        with stats.timed('parse'):
            stats.call('parse')
            row = _parse(agent, file, meta, issue)
        intent = retrospective.resolve_intent(row, issue)
        return row, bool(binding and intent['match'] is True), False
    src_key = _session_source_key(agent, identity)
    if index is not None:
        index.note_seen('session-file', src_key)
    context = incremental._digest(
        ['session-parse', agent, issue, meta, _binding_key(binding)])
    parser = incremental.parser_fingerprint()
    marker = incremental.file_marker(identity)
    prev = index.source_get('session-file', src_key) if index else None
    if (index is not None and prev is not None and marker is not None
            and prev.get('revision') == marker['revision']
            and prev.get('context') == context
            and prev.get('parser') == parser
            and prev.get('parseKey')
            and os.access(identity, os.R_OK)):
        row = index.artifact_get('session-row', prev['parseKey'])
        if row is not None:
            stats.note(incremental.STATUS_REUSED)
            if index.writable:
                # Re-register the hit so the next generation keeps the row.
                index.source_put('session-file', src_key,
                                 {**prev, 'status': incremental.STATUS_REUSED})
            intent = retrospective.resolve_intent(row, issue)
            return row, bool(binding and intent['match'] is True), False
    if index is None:
        # No index (full-scan or no state dir): the legacy unconditional
        # parse, with no caching decisions attached.
        with stats.timed('parse'):
            stats.call('parse')
            row = _parse(agent, file, meta, issue)
        intent = retrospective.resolve_intent(row, issue)
        return row, bool(binding and intent['match'] is True), False
    # Slow path: read, digest, artifact lookup and — only when a fresh parse
    # is really needed — the budgeted parse, all inside one stability
    # bracket. The parser re-reads the file itself, so the stat signature
    # must be identical at every checkpoint of the attempt: identical before
    # and after our read proves the hashed bytes are what the parser saw,
    # and identical again after the parse proves the parse consumed exactly
    # those bytes. Any drift retries the whole attempt; persistent drift
    # reports pending rather than caching a torn read.
    # Only a bound session can persist its parse artifact, so only it may
    # consume backfill budget; an unbound observation is per-run work that
    # can never be cached and must not starve real backfill.
    spendable = binding is not None
    spent = False
    row = data = marker = None
    unstable = False
    for _attempt in range(3):
        before = incremental.file_marker(identity)
        try:
            attempt_data = Path(identity).read_bytes()
        except OSError:
            raise
        stats.bytes_read += len(attempt_data)
        mid = incremental.file_marker(identity)
        if before is None or mid is None \
                or before['revision'] != mid['revision']:
            unstable = True
            continue
        content_digest = incremental.lifecycle.digest(attempt_data)
        parse_key = incremental._digest(
            ['session-row', agent, parser, content_digest, context])
        cached = index.artifact_get('session-row', parse_key) \
            if index is not None else None
        if cached is not None:
            stats.note(incremental.STATUS_REUSED)
            stats.reason('verified_by_digest'
                         if not (prev is not None
                                 and prev.get('revision') == mid['revision']
                                 and prev.get('context') == context
                                 and prev.get('parser') == parser)
                         else 'content_hit')
            if index is not None and index.writable:
                index.source_put('session-file', src_key, {
                    'revision': mid['revision'], 'context': context,
                    'parser': parser, 'parseKey': parse_key,
                    'status': incremental.STATUS_REUSED})
            intent = retrospective.resolve_intent(cached, issue)
            return cached, bool(binding and intent['match'] is True), False
        if index is not None and spendable and not spent:
            spent = stats.spend('session-parse', src_key)
            if not spent:
                stats.note(incremental.STATUS_PENDING)
                return None, False, True
        with stats.timed('parse'):
            stats.call('parse')
            stats.bytes_parsed += len(attempt_data)
            attempt_row = _parse(agent, file, meta, issue)
        after = incremental.file_marker(identity)
        if after is not None and after['revision'] == mid['revision']:
            row, data, marker = attempt_row, attempt_data, after
            break
        unstable = True
    if row is None:
        if unstable or spent or spendable:
            stats.note(incremental.STATUS_PENDING)
            stats.reason('revision_unstable' if unstable
                         else 'backfill_pending')
        if index is not None:
            stats.pending.append(src_key)
        return None, False, True
    content_digest = incremental.lifecycle.digest(data)
    parse_key = incremental._digest(
        ['session-row', agent, parser, content_digest, context])
    intent = retrospective.resolve_intent(row, issue)
    bound = bool(binding and intent['match'] is True)
    if spent and not bound:
        # The parse proved un-persistable (intent mismatch); give the budget
        # unit back so permanently-observing sessions cannot starve others.
        stats.refund()
    if index is not None and index.writable:
        if bound:
            index.artifact_put('session-row', parse_key, row)
        trusted = (prev is not None and marker is not None
                   and prev.get('revision') == marker['revision']
                   and prev.get('context') == context
                   and prev.get('parser') == parser)
        if prev is None:
            status = incremental.STATUS_ADDED
        elif not trusted:
            status = (incremental.STATUS_FALLBACK if marker is None
                      else incremental.STATUS_RECOMPUTED)
            stats.reason('revision_changed' if marker is not None
                         else 'marker_unavailable')
        else:
            # Trusted revision but no persisted artifact: observation-only.
            status = incremental.STATUS_FALLBACK
            stats.reason('observation_only')
        stats.note(status)
        index.source_put('session-file', src_key, {
            'revision': marker['revision'] if marker else None,
            'context': context, 'parser': parser,
            'parseKey': parse_key if bound else None,
            'persisted': bool(bound),
            'status': status})
    elif prev is None:
        stats.note(incremental.STATUS_ADDED)
    else:
        stats.note(incremental.STATUS_RECOMPUTED)
    return row, bound, False


def discover(ledger, sources, host, errors, *, roots, ledger_only=False,
             index=None, bindings=None):
    stats = index.stats if index is not None else incremental.Stats()
    if bindings is None:
        bindings = _bindings_from_sources(ledger, sources, host, errors)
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
        store_unreadable = False
        for agent in retrospective.AGENTS:
            for root in roots.get(agent, []):
                found, stores = retrospective.discover({agent: root}, path, agents=[agent])
                files.extend(found)
                if stores[0]['status'] == 'unreadable':
                    errors.append({'source': agent, 'error': 'store_unreadable'})
                    store_unreadable = True
        binding = bindings.get(path) or []
        binding = binding[0] if len(binding) == 1 else None
        issue = binding[0]['issue'] if binding else None
        groups = defaultdict(list)
        group_refs = defaultdict(list)
        path_pending = False
        for agent, file, meta in files + extra[path]:
            identity = os.path.realpath(file)
            if identity in seen:
                continue
            seen.add(identity)
            report['discovered'][agent] += 1
            try:
                row, bound, pending = _session_row(
                    index, agent, file, meta, issue, binding, errors)
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                errors.append({'source': agent, 'error': 'transcript_unreadable'})
                if index is not None:
                    # An unreadable member could belong to any group, so the
                    # whole worktree's session set is unproven — suspend it
                    # rather than publish a trajectory built on partial
                    # evidence. Permission loss and deletion are counted
                    # separately; neither is read as "session ended". The
                    # pending entry keeps backfill_partial suppressing new
                    # publication while coverage is incomplete.
                    stats.note(incremental.STATUS_UNREADABLE)
                    stats.reason('transcript_permission'
                                 if os.path.lexists(identity)
                                 else 'transcript_vanished')
                    stats.pending.append(
                        _session_source_key(agent, identity))
                    path_pending = True
                continue
            if pending:
                # A partial session set would produce a wrong trajectory, so
                # the whole worktree stays pending until every member parses.
                path_pending = True
                continue
            if row is None:
                continue
            if ledger_only and not bound:
                continue
            # Keep unrelated observations independent, even in a shared checkout.
            obs_key = None if bound else identity
            groups[obs_key].append(row)
            # The trajectory's pool refs carry every member session-file
            # source key, so a confirmed file removal withdraws the
            # occurrences it fed as source_removed — not a silent suspend.
            group_refs[obs_key].append(
                'session-file:' + _session_source_key(agent, identity))
        if store_unreadable and index is not None:
            # The agent store could not be listed: sessions it holds are
            # unknown, so neither bound nor observation groups are complete.
            stats.note(incremental.STATUS_UNREADABLE)
            stats.reason('store_unreadable')
            stats.pending.append('session-store:%s' % path)
            path_pending = True
        if path_pending or not groups:
            continue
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
            traj_key = None
            doc = None
            if index is not None:
                traj_key = incremental._digest([
                    'trace-doc', 'trajectory',
                    incremental.parser_fingerprint(),
                    incremental.collector_fingerprint(),
                    trace_mod.TRACE_SCHEMA_VERSION,
                    key, host['selector'],
                    issue if bound else None, host['identity'], sha, digest])
                doc = index.artifact_get('trace-doc', traj_key)
                if doc is not None:
                    stats.note(incremental.STATUS_REUSED)
                    stats.reason('trajectory_reused')
            if doc is None:
                # Only a persistable (bound) trajectory may spend backfill
                # budget; observations recompute every run by design.
                if index is not None and bound \
                        and not stats.spend('trajectory', ref):
                    stats.note(incremental.STATUS_PENDING)
                    continue
                try:
                    with stats.timed('trajectory'):
                        stats.call('trajectory')
                        doc = collect.collect_sessions(
                            sessions, task_key=key, repo=host['selector'],
                            issue=issue if bound else None,
                            provider_identity=host['identity'],
                            evidence_ref=ref, baseline_sha=sha)
                except (ValueError, TypeError, KeyError, lifecycle.LifecycleError):
                    errors.append({'source': 'sessions', 'error': 'collection_failed'})
                    continue
                if index is not None and index.writable and bound:
                    index.artifact_put('trace-doc', traj_key, doc)
                if not bound:
                    stats.reason('trajectory_observation')
            counts = Counter(r['agent'] for r in sessions)
            report['agents'].update(counts)
            report['ledgerBound' if bound else 'observationOnly'].update(counts)
            slot = 'sessions:%s' % lifecycle.digest(
                lifecycle.canonical(['pool', key, os.path.realpath(path)]))
            member_refs = sorted(set(group_refs.get(observation) or []))
            traces.append({'kind': 'session', 'ref': ref, 'inputDigest': digest,
                           'trace': doc, 'meta': meta,
                           # Stable pool source slot: bound trajectory per
                           # (task, worktree); content edits keep the slot
                           # so vanished anchors withdraw, never suspend.
                           # Member session-file keys join the ref set so
                           # index-reported removals match source_removed.
                           'poolRef': slot,
                           'poolRefs': [slot] + member_refs})
    report['count'] = sum(report['agents'].values())
    report['scope'] = 'ledger' if ledger_only else 'repository'
    return traces, report
