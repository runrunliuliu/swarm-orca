"""Problem pool and read-only admission comparison (issue #584, M3).

Daily-discovery §4: a revocable occurrence store per project scope plus a
problem key that separates same-mechanism problems by decision stage,
specific reason and stable location. The pool never publishes: the shared
issue registry keeps owning fingerprints, intents, receipts and quotas, and
the current cluster/efficiency gates keep deciding drafts. What the pool
adds is a second, explainable verdict — per problem, per kind, per target
baseline — reported next to the legacy one so a reviewer can see *why* the
two disagree before any gate change is approved.

Identity contract:

* ``occurrence_id`` = digest(scope, taskKey, attemptId, detectorId, anchor).
  The anchor is a digest of the underlying trace step (kind, at,
  clockSource, detail) — never a per-document ``seq``, so the same ledger
  event found through a session trajectory merges only when the event
  content itself is identical. Detector *version* is stored but excluded
  from identity: a rule upgrade re-judges the conclusion in place instead
  of double-counting the occurrence.
* ``problem_key`` = digest(scope, repo, mechanism, stage, reason, location).
  No dates, task keys or raw text. ``reason`` comes from the detector row
  (per-snapshot freshness reasons, delivery verdict reason, efficiency
  signature/site); a missing reason keeps the occurrence observation-only
  and it never counts toward admission.
* Counts are derived from ``status='valid'`` rows only. Suspension is not
  deletion: unreadable/pending/unenumerated sources suspend their
  occurrences, confirmed removal or a complete re-scan without the anchor
  withdraws them, and window expiry is judged on the occurrence's event
  time — never on when the pool last saw it.
"""

import json
import re
import sqlite3
from pathlib import Path

import auto_evolve_lifecycle as lifecycle

POOL_SCHEMA_VERSION = 1
#: Bumped when the live-side event extraction contract changes; the trace
#: row cache key includes it so pre-pool rows are re-derived, never
#: silently treated as "source scanned, nothing observed".
POOL_EVENTS_VERSION = 1
POOL_DIR = ('live', 'problem-pool')
POOL_NAME = 'pool.sqlite'
DEFAULT_WINDOW_DAYS = 30
MIN_WINDOW_DAYS = 1
MAX_WINDOW_DAYS = 3650
MAX_ISSUE_LOOKUPS = 5
MAX_HISTORY = 8
MAX_PROBLEMS_REPORTED = 200
_EPOCH_MS_FLOOR = 100_000_000_000
_DAY_MS = 24 * 60 * 60 * 1000
_CLOCK_SKEW_MS = 60_000

#: Decision stage per failure detector (daily-discovery §4.1 决策阶段).
#: Efficiency detectors all observe execution-stage waste.
STAGE_BY_DETECTOR = {
    'quota_admission': 'admission',
    'startup_delivery': 'delivery',
}
EFFICIENCY_STAGE = 'execution'
FAILURE_LOCATION_PREFIX = 'auto_evolve_detector:'
EFFICIENCY_LOCATION_PREFIX = 'auto_evolve_efficiency_detect:'

OCCURRENCE_VALID = 'valid'
OCCURRENCE_SUSPENDED = 'suspended'
OCCURRENCE_WITHDRAWN = 'withdrawn'

WITHDRAW_SOURCE_REMOVED = 'source_removed'
WITHDRAW_NOT_REOBSERVED = 'not_reobserved'
SUSPEND_NOT_OBSERVED = 'source_not_observed'

PROBLEM_ACTIVE = 'active'
PROBLEM_PAUSED = 'paused'
PROBLEM_COVERED = 'covered'
PROBLEM_RECURRENCE = 'recurrence_candidate'
PROBLEM_RECURRENCE_UNVERIFIED = 'recurrence_unverified'

_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(
  scope TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS occurrences(
  occurrence_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  task_key TEXT,
  attempt_id TEXT,
  detector_id TEXT NOT NULL,
  detector_version TEXT,
  kind TEXT NOT NULL,
  mechanism TEXT NOT NULL,
  stage TEXT NOT NULL,
  reason TEXT,
  location TEXT NOT NULL,
  site TEXT,
  problem_key TEXT NOT NULL,
  repo TEXT,
  baseline_sha TEXT,
  observed_baseline_sha TEXT,
  reproducible TEXT,
  baseline_result TEXT,
  baseline_reason TEXT,
  outcome TEXT,
  event_at INTEGER,
  anchor TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  trace_id TEXT,
  publish_fingerprint TEXT,
  avoidable_ms INTEGER,
  observed_ms INTEGER,
  observation_gap INTEGER NOT NULL DEFAULT 0,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  status_reason TEXT,
  conflict INTEGER NOT NULL DEFAULT 0,
  conclusion_history TEXT NOT NULL DEFAULT '[]',
  source_refs TEXT NOT NULL DEFAULT '[]',
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS occ_scope_problem
  ON occurrences(scope, problem_key);
CREATE INDEX IF NOT EXISTS occ_scope_source
  ON occurrences(scope, source_ref);
CREATE INDEX IF NOT EXISTS occ_scope_status
  ON occurrences(scope, status);
CREATE TABLE IF NOT EXISTS fingerprint_map(
  scope TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  problem_key TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY(scope, fingerprint, problem_key)
);
CREATE TABLE IF NOT EXISTS problem_state(
  scope TEXT NOT NULL,
  problem_key TEXT NOT NULL,
  first_event_at INTEGER,
  last_event_at INTEGER,
  issue_fingerprint TEXT,
  issue_number INTEGER,
  issue_state TEXT,
  issue_closed_at INTEGER,
  issue_linked_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  status_reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(scope, problem_key)
);
"""


class PoolError(ValueError):
    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise PoolError(code, detail)


def _digest(value):
    return lifecycle.digest(lifecycle.canonical(value))


def pool_path(state_dir):
    path = Path(state_dir)
    for part in POOL_DIR:
        path = path / part
    return path / POOL_NAME


def window_days_from(config):
    raw = (config or {}).get('problemPool')
    raw = raw.get('windowDays') if isinstance(raw, dict) else None
    if raw is None:
        return DEFAULT_WINDOW_DAYS
    require(type(raw) is int and MIN_WINDOW_DAYS <= raw <= MAX_WINDOW_DAYS,
            'problem_pool_window_invalid', raw)
    return raw


def enabled_from(config):
    raw = (config or {}).get('problemPool')
    if not isinstance(raw, dict):
        return True
    return raw.get('enabled') is not False


# ---------------------------------------------------------------------------
# Problem-key derivation (shared by update and tests).
# ---------------------------------------------------------------------------

def problem_key_for(*, scope, repo, mechanism, stage, reason, location):
    """Stable problem identity; never contains dates, tasks or raw text."""
    require(isinstance(mechanism, str) and mechanism, 'problem_mechanism')
    require(isinstance(location, str) and location, 'problem_location')
    return _digest(['problem', POOL_SCHEMA_VERSION, scope or 'default',
                    repo or '', mechanism, stage or 'unknown',
                    reason or '', location])


def occurrence_id_for(*, scope, task_key, attempt_id, detector_id, anchor):
    return _digest(['occurrence', POOL_SCHEMA_VERSION, scope or 'default',
                    task_key or '', attempt_id or '', detector_id, anchor])


def _repro_token(value):
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    return 'none'


def iso_ms(value):
    """GitHub ISO-8601 timestamp → epoch ms, or None when unparseable."""
    if not isinstance(value, str) or not value:
        return None
    try:
        import datetime
        return int(datetime.datetime.fromisoformat(
            value.replace('Z', '+00:00')).timestamp() * 1000)
    except (ValueError, OverflowError):
        return None


# ---------------------------------------------------------------------------
# Store
# ---------------------------------------------------------------------------

class ProblemPool:
    """Revocable occurrence store; every mutation is one IMMEDIATE txn."""

    def __init__(self, conn, *, writable, scope, window_days, path=None):
        self.conn = conn
        self.writable = writable
        self.scope = scope
        self.window_days = window_days
        self.path = path
        self._empty = conn is None

    # -- reads --------------------------------------------------------------

    def _rows(self, where='', params=()):
        if self._empty:
            return []
        try:
            return self.conn.execute(
                'SELECT * FROM occurrences WHERE scope = ? ' + where,
                (self.scope,) + tuple(params)).fetchall()
        except sqlite3.Error:
            return []

    def occurrences(self, status=None):
        if status is None:
            return self._rows()
        return self._rows('AND status = ?', (status,))

    def fingerprint_map(self):
        if self._empty:
            return []
        try:
            return self.conn.execute(
                'SELECT fingerprint, problem_key FROM fingerprint_map '
                'WHERE scope = ?', (self.scope,)).fetchall()
        except sqlite3.Error:
            return []

    def problem_states(self):
        if self._empty:
            return []
        try:
            return self.conn.execute(
                'SELECT * FROM problem_state WHERE scope = ?',
                (self.scope,)).fetchall()
        except sqlite3.Error:
            return []

    # -- writes -------------------------------------------------------------

    def update(self, occurrences, *, complete_refs, removed_refs, at):
        """Apply one run's occurrence set; returns funnel counters.

        ``occurrences`` are raw input dicts (see live._pool_occurrence_inputs).
        Idempotent: occurrence ids are content-addressed, so a crash retry
        rewrites the same rows inside one transaction.
        """
        require(self.writable and self.conn is not None, 'pool_read_only')
        at = int(at)
        complete_refs = set(complete_refs or ())
        removed_refs = set(removed_refs or ())
        stats = {'seen': 0, 'inserted': 0, 'rejudged': 0, 'conflicts': 0,
                 'suspended': 0, 'withdrawn': 0, 'mergedRefs': 0}
        conn = self.conn
        conn.execute('BEGIN IMMEDIATE')
        try:
            by_id = {}
            for raw in occurrences or []:
                occ_id = occurrence_id_for(
                    scope=self.scope,
                    task_key=raw.get('taskKey'),
                    attempt_id=raw.get('attemptId'),
                    detector_id=raw.get('detectorId'),
                    anchor=raw.get('anchor'))
                by_id.setdefault(occ_id, []).append(raw)
            for occ_id, group in by_id.items():
                first = group[0]
                conclusions = {self._conclusion(raw) for raw in group}
                conflict = len(conclusions) > 1
                merged = self._merge_refs(group)
                existing = conn.execute(
                    'SELECT * FROM occurrences WHERE occurrence_id = ?',
                    (occ_id,)).fetchone()
                if existing is None:
                    if conflict:
                        stats['conflicts'] += 1
                    conn.execute(
                        'INSERT INTO occurrences('
                        'occurrence_id,scope,task_key,attempt_id,'
                        'detector_id,detector_version,kind,mechanism,stage,'
                        'reason,location,site,problem_key,repo,'
                        'baseline_sha,observed_baseline_sha,reproducible,'
                        'baseline_result,baseline_reason,outcome,event_at,'
                        'anchor,source_ref,trace_id,publish_fingerprint,'
                        'avoidable_ms,observed_ms,observation_gap,'
                        'evidence_json,status,status_reason,conflict,'
                        'conclusion_history,source_refs,first_seen_at,'
                        'last_seen_at) VALUES('
                        '?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'
                        '?,?,?,?,?,?,?,?,?,?,?,?,?)',
                        self._insert_values(occ_id, first, merged,
                                            conflict, at))
                    stats['inserted'] += 1
                else:
                    changed = self._conclusion(first) \
                        != self._stored_conclusion(existing)
                    # Conflict is sticky: once contradictory evidence was
                    # recorded the flag stays until a human resolves it;
                    # stats count only the 0 -> 1 transition.
                    prior_conflict = bool(existing['conflict'])
                    merged_conflict = prior_conflict or conflict
                    if merged_conflict and not prior_conflict:
                        stats['conflicts'] += 1
                    history = json.loads(existing['conclusion_history']
                                         or '[]')
                    if changed:
                        history = (history + [{
                            'at': at,
                            'problemKey': existing['problem_key'],
                            'reason': existing['reason'],
                            'kind': existing['kind'],
                            'reproducible': existing['reproducible'],
                            'outcome': existing['outcome']}])[-MAX_HISTORY:]
                        stats['rejudged'] += 1
                    prior_refs = set(json.loads(existing['source_refs']
                                                or '[]'))
                    stats['mergedRefs'] += len(set(merged) - prior_refs)
                    merged = sorted(set(merged) | prior_refs)
                    conn.execute(
                        'UPDATE occurrences SET detector_version = ?,'
                        ' kind = ?, mechanism = ?, stage = ?, reason = ?,'
                        ' location = ?, site = ?, problem_key = ?,'
                        ' repo = ?, baseline_sha = ?,'
                        ' observed_baseline_sha = ?, reproducible = ?,'
                        ' baseline_result = ?, baseline_reason = ?,'
                        ' outcome = ?, event_at = ?, source_ref = ?,'
                        ' trace_id = ?, publish_fingerprint = ?,'
                        ' avoidable_ms = ?, observed_ms = ?,'
                        ' observation_gap = ?, evidence_json = ?,'
                        ' status = ?, status_reason = NULL,'
                        ' conflict = ?, conclusion_history = ?,'
                        ' source_refs = ?, last_seen_at = ? '
                        'WHERE occurrence_id = ?',
                        (*self._update_values(first, merged,
                                              merged_conflict, history, at),
                         occ_id))
                # Oscillation check: a conclusion that revisits an earlier
                # problem_key after a different one is contradictory rule
                # output — pause the problem for human review. Ordinary
                # reclassification and withdrawal stay plain replacements.
                row = conn.execute(
                    'SELECT problem_key, conclusion_history, conflict '
                    'FROM occurrences WHERE occurrence_id = ?',
                    (occ_id,)).fetchone()
                history_now = json.loads(row['conclusion_history'] or '[]') \
                    if row is not None else []
                if row is not None and not row['conflict'] \
                        and self._oscillates(history_now, row['problem_key']):
                    conn.execute(
                        'UPDATE occurrences SET conflict = 1 '
                        'WHERE occurrence_id = ?', (occ_id,))
                    stats['conflicts'] += 1
                stats['seen'] += 1
            # Revoke / suspend everything this run did not re-observe.
            seen_ids = set(by_id)
            stale = conn.execute(
                'SELECT occurrence_id, source_ref, source_refs, status '
                'FROM occurrences WHERE scope = ?', (self.scope,)).fetchall()
            for row in stale:
                if row['occurrence_id'] in seen_ids:
                    continue
                # Withdrawn is terminal; suspended may still transition to
                # withdrawn once its sources are fully accounted for.
                if row['status'] == OCCURRENCE_WITHDRAWN:
                    continue
                # Every source that ever reported this occurrence counts,
                # not just the latest one: a merged ref still in
                # removed_refs withdraws it, and not-reobserved withdrawal
                # requires ALL known refs to have been completely scanned.
                refs = set(json.loads(row['source_refs'] or '[]') or [])
                refs.add(row['source_ref'])
                if refs & removed_refs:
                    conn.execute(
                        "UPDATE occurrences SET status = ?, "
                        "status_reason = ? WHERE occurrence_id = ?",
                        (OCCURRENCE_WITHDRAWN, WITHDRAW_SOURCE_REMOVED,
                         row['occurrence_id']))
                    stats['withdrawn'] += 1
                elif refs and refs <= complete_refs:
                    conn.execute(
                        "UPDATE occurrences SET status = ?, "
                        "status_reason = ? WHERE occurrence_id = ?",
                        (OCCURRENCE_WITHDRAWN, WITHDRAW_NOT_REOBSERVED,
                         row['occurrence_id']))
                    stats['withdrawn'] += 1
                elif row['status'] != OCCURRENCE_SUSPENDED:
                    conn.execute(
                        "UPDATE occurrences SET status = ?, "
                        "status_reason = ? WHERE occurrence_id = ?",
                        (OCCURRENCE_SUSPENDED, SUSPEND_NOT_OBSERVED,
                         row['occurrence_id']))
                    stats['suspended'] += 1
            self._refresh_problem_states(conn, at)
            self._record_fingerprints(conn, occurrences or [], at)
            conn.execute('COMMIT')
        except Exception:
            try:
                conn.execute('ROLLBACK')
            except sqlite3.Error:
                pass
            raise
        return stats

    # -- internals ----------------------------------------------------------

    @staticmethod
    def _conclusion(raw):
        check = raw.get('baselineCheck') or {}
        return _digest([
            raw.get('kind'), raw.get('mechanism'), raw.get('stage'),
            raw.get('reason'), raw.get('location'), raw.get('repo'),
            raw.get('baselineSha'),
            _repro_token(raw.get('reproducibleOnBaseline')),
            check.get('result'), check.get('reason'), raw.get('outcome')])

    @staticmethod
    def _stored_conclusion(row):
        return _digest([
            row['kind'], row['mechanism'], row['stage'], row['reason'],
            row['location'], row['repo'], row['baseline_sha'],
            row['reproducible'] or 'none',
            row['baseline_result'], row['baseline_reason'], row['outcome']])

    @staticmethod
    def _merge_refs(group):
        refs = []
        for raw in group:
            members = raw.get('sourceRefs')
            if members is None:
                members = [raw.get('sourceRef')] \
                    if raw.get('sourceRef') else []
            for ref in members:
                if ref and ref not in refs:
                    refs.append(ref)
        return sorted(refs)

    def _problem_key(self, raw):
        return problem_key_for(
            scope=self.scope, repo=raw.get('repo'),
            mechanism=raw.get('mechanism'), stage=raw.get('stage'),
            reason=raw.get('reason'), location=raw.get('location'))

    def _insert_values(self, occ_id, raw, refs, conflict, at):
        return (
            occ_id, self.scope, raw.get('taskKey'), raw.get('attemptId'),
            raw.get('detectorId'), raw.get('detectorVersion'),
            raw.get('kind'), raw.get('mechanism'), raw.get('stage'),
            raw.get('reason'), raw.get('location'), raw.get('site'),
            self._problem_key(raw), raw.get('repo'), raw.get('baselineSha'),
            raw.get('observedBaselineSha'),
            _repro_token(raw.get('reproducibleOnBaseline')),
            (raw.get('baselineCheck') or {}).get('result'),
            (raw.get('baselineCheck') or {}).get('reason'),
            raw.get('outcome'), raw.get('eventAt'), raw.get('anchor'),
            raw.get('sourceRef') or '', raw.get('traceId'),
            raw.get('fingerprint'),
            raw.get('avoidableMs') if type(raw.get('avoidableMs')) is int
            else None,
            raw.get('observedAt') if type(raw.get('observedAt')) is int
            else None,
            1 if raw.get('observationGap') else 0,
            json.dumps(list(raw.get('evidence') or [])[:8],
                       sort_keys=True),
            OCCURRENCE_VALID, None, 1 if conflict else 0, '[]',
            json.dumps(refs), at, at)

    def _update_values(self, raw, refs, conflict, history, at):
        return (
            raw.get('detectorVersion'), raw.get('kind'),
            raw.get('mechanism'), raw.get('stage'), raw.get('reason'),
            raw.get('location'), raw.get('site'), self._problem_key(raw),
            raw.get('repo'), raw.get('baselineSha'),
            raw.get('observedBaselineSha'),
            _repro_token(raw.get('reproducibleOnBaseline')),
            (raw.get('baselineCheck') or {}).get('result'),
            (raw.get('baselineCheck') or {}).get('reason'),
            raw.get('outcome'), raw.get('eventAt'),
            raw.get('sourceRef') or '', raw.get('traceId'),
            raw.get('fingerprint'),
            raw.get('avoidableMs') if type(raw.get('avoidableMs')) is int
            else None,
            raw.get('observedAt') if type(raw.get('observedAt')) is int
            else None,
            1 if raw.get('observationGap') else 0,
            json.dumps(list(raw.get('evidence') or [])[:8], sort_keys=True),
            OCCURRENCE_VALID, 1 if conflict else 0,
            json.dumps(history), json.dumps(refs), at)

    @staticmethod
    def _oscillates(history, current_key):
        """A→B→A re-judgement is contradictory; a single A→B is not."""
        keys = [entry.get('problemKey') for entry in history] + [current_key]
        keys = [key for key in keys if key]
        return len(keys) >= 3 and keys[-1] in keys[:-2] \
            and keys[-1] != keys[-2]

    def _refresh_problem_states(self, conn, at):
        """Refresh aggregate event times; issue-link columns are preserved."""
        conn.execute(
            'INSERT INTO problem_state(scope, problem_key, first_event_at,'
            ' last_event_at, issue_fingerprint, issue_number, issue_state,'
            ' issue_closed_at, issue_linked_at, status, status_reason,'
            ' updated_at) '
            'SELECT scope, problem_key, MIN(event_at), MAX(event_at), '
            'NULL, NULL, NULL, NULL, NULL, ?, NULL, ? FROM occurrences '
            'WHERE scope = ? AND status = ? GROUP BY problem_key '
            'ON CONFLICT(scope, problem_key) DO UPDATE SET '
            'first_event_at = excluded.first_event_at,'
            ' last_event_at = excluded.last_event_at,'
            ' updated_at = excluded.updated_at',
            (PROBLEM_ACTIVE, at, self.scope, OCCURRENCE_VALID))

    def _record_fingerprints(self, conn, occurrences, at):
        for raw in occurrences or []:
            fp = raw.get('fingerprint')
            if not fp:
                continue
            pkey = problem_key_for(
                scope=self.scope, repo=raw.get('repo'),
                mechanism=raw.get('mechanism'), stage=raw.get('stage'),
                reason=raw.get('reason'), location=raw.get('location'))
            conn.execute(
                'INSERT OR IGNORE INTO fingerprint_map('
                'scope,fingerprint,problem_key,first_seen_at) '
                'VALUES(?,?,?,?)', (self.scope, fp, pkey, at))

    # -- evaluation (read-only comparison; never feeds the publish path) ---

    def evaluate(self, *, groups, cause_lookup=None, issue_state_fn=None,
                 config=None, at=None, fresh=None, context=None):
        """Pool verdicts per problem/kind/baseline + per-group comparison.

        ``cause_lookup(fingerprint)`` returns the registry root-cause row or
        None; ``issue_state_fn(fingerprint)`` returns
        ``{'state': 'open'|'closed', 'closedAt': epoch_ms|None}`` — both are
        injected so the pool itself never touches GitHub or the registry
        schema, and a missing lookup degrades to 'unknown', never a guess.
        Issue-link fields are persisted only on a writable pool.
        """
        at = int(at if at is not None else lifecycle.now_ms())
        window_ms = self.window_days * _DAY_MS
        valid = [dict(row) for row in self._rows("AND status = ?",
                                                (OCCURRENCE_VALID,))]
        all_rows = self._rows()
        funnel = {
            'occurrences': len(valid),
            'observationOnly': 0, 'missingEvidence': 0,
            'baselineUnverified': 0, 'timingUnknown': 0,
            'suspended': 0, 'withdrawn': 0, 'conflicts': 0,
        }
        for row in all_rows:
            if row['status'] == OCCURRENCE_SUSPENDED:
                funnel['suspended'] += 1
            elif row['status'] == OCCURRENCE_WITHDRAWN:
                funnel['withdrawn'] += 1
        for row in valid:
            if row['conflict']:
                funnel['conflicts'] += 1
            if row['reason'] is None:
                funnel['observationOnly'] += 1
                continue
            if row['event_at'] is None:
                funnel['timingUnknown'] += 1
            if row['reproducible'] in (None, '', 'none'):
                funnel['baselineUnverified'] += 1
            if row['outcome'] in (None, 'unknown'):
                funnel['missingEvidence'] += 1

        cells = {}
        for row in valid:
            if row['reason'] is None:
                continue  # observation-only never reaches admission math
            in_window = (row['event_at'] is not None
                         and at - row['event_at'] <= window_ms
                         and row['event_at'] <= at + _CLOCK_SKEW_MS)
            key = (row['problem_key'], row['kind'], row['baseline_sha'] or '')
            cell = cells.setdefault(key, {
                'problemKey': row['problem_key'], 'kind': row['kind'],
                'baselineSha': row['baseline_sha'],
                'mechanism': row['mechanism'], 'stage': row['stage'],
                'reason': row['reason'], 'location': row['location'],
                'repo': row['repo'], 'occurrences': [],
                'inWindow': [], 'timingUnknown': 0, 'conflict': False,
                'firstEventAt': None, 'lastEventAt': None})
            cell['occurrences'].append(row)
            cell['conflict'] = cell['conflict'] or bool(row['conflict'])
            if in_window:
                cell['inWindow'].append(row)
            elif row['event_at'] is None:
                cell['timingUnknown'] += 1
            for field, pick in (('firstEventAt', min), ('lastEventAt', max)):
                value = row['event_at']
                if value is None:
                    continue
                current = cell[field]
                cell[field] = value if current is None else pick(current,
                                                                 value)

        context = context or {}
        verdicts = {key: self._cell_verdict(cell, config, at)
                    for key, cell in cells.items()}
        problems = self._problem_views(verdicts, at, window_ms,
                                       cause_lookup=cause_lookup,
                                       issue_state_fn=issue_state_fn,
                                       persist=self.writable)
        comparison = self._compare_groups(groups or [], verdicts)
        funnel.update({
            'problems': len(problems),
            'poolAdmitted': sum(1 for v in verdicts.values()
                                if v['admitted']),
            'comparedGroups': len(comparison),
            'deltas': sum(1 for c in comparison if c['delta'] == 'delta'),
            'splits': sum(1 for c in comparison
                          if c['delta'] == 'split_manual_check'),
            'unmapped': sum(1 for c in comparison if c['delta'] == 'unmapped'),
            'recurrenceCandidates': sum(
                1 for p in problems
                if p['status'] == PROBLEM_RECURRENCE),
        })
        for key in ('observationOnlyRows', 'skippedRepos',
                    'baselinePending', 'groupsTotal'):
            if type(context.get(key)) is int:
                funnel[key] = context[key]
        snapshot = ('unavailable' if self._empty
                    else 'current' if fresh is True
                    else 'stale' if fresh is False else 'unknown')
        return {
            'schemaVersion': POOL_SCHEMA_VERSION,
            'scope': self.scope, 'writable': self.writable,
            'windowDays': self.window_days, 'snapshot': snapshot,
            'funnel': funnel,
            'problems': problems[:MAX_PROBLEMS_REPORTED],
            'problemsTotal': len(problems),
            'comparison': comparison,
            'zeroDraftReasons': self._zero_draft_reasons(
                groups or [], verdicts, context),
        }

    # -- verdicts -------------------------------------------------------------

    def _cell_verdict(self, cell, config, at):
        """Pool admission for one (problem, kind, baseline) cell.

        Verified = in-window, non-gap occurrence with the kind's causal
        requirement: failure needs the same attempt's confirmed_failure
        outcome plus reproduced baseline; efficiency needs reproduced
        baseline plus the benefit/quality gate. Unverified and
        observation-only rows are counted separately and never join the
        qualified set — but they do not block it either (that asymmetry is
        exactly what the comparison explains against the legacy gate).
        """
        kind = cell['kind']
        rows = cell['inWindow']
        verified, unverified, observation = [], [], []
        for row in rows:
            gap = bool(row['observation_gap'])
            if kind == 'failure':
                causal = (row['outcome'] == 'confirmed_failure'
                          and row['attempt_id']
                          and row['reproducible'] == 'true')
                if causal and not gap:
                    verified.append(row)
                elif gap or row['outcome'] in (None, 'unknown'):
                    observation.append(row)
                else:
                    unverified.append(row)
            else:
                if row['reproducible'] == 'true' and not gap:
                    verified.append(row)
                elif gap:
                    observation.append(row)
                else:
                    unverified.append(row)
        tasks = {row['task_key'] for row in verified if row['task_key']}
        reasons = []
        if cell['conflict']:
            reasons.append('conflicting_evidence')
        if len(tasks) < 2:
            reasons.append('independent_tasks_%d<2' % len(tasks))
        if not verified:
            reasons.append('no_verified_tasks')
        if kind == 'efficiency' and verified:
            gate = self._efficiency_gate(verified, config, at)
            reasons.extend(gate['reasons'])
            cell['efficiencyGate'] = gate
        elif kind == 'efficiency':
            cell['efficiencyGate'] = {'reasons': ['no_verified_tasks'],
                                      'benefit': 'unknown'}
        first_blocker = reasons[0] if reasons else None
        return {
            'problemKey': cell['problemKey'], 'kind': kind,
            'baselineSha': cell['baselineSha'], 'repo': cell['repo'],
            'mechanism': cell['mechanism'], 'stage': cell['stage'],
            'reason': cell['reason'], 'location': cell['location'],
            'admitted': not reasons, 'reasons': reasons,
            'firstBlocker': first_blocker,
            'verifiedTasks': len(tasks),
            'verifiedOccurrences': len(verified),
            'unverified': len(unverified),
            'observationOnly': len(observation),
            'timingUnknown': cell['timingUnknown'],
            'outOfWindow': max(0, len(cell['occurrences'])
                               - len(rows) - cell['timingUnknown']),
            'conflict': cell['conflict'],
            'firstEventAt': cell['firstEventAt'],
            'lastEventAt': cell['lastEventAt'],
        }

    @staticmethod
    def _efficiency_gate(verified, config, at):
        """Benefit + quality gate, reusing the live publish economics.

        Same conservative shape as ``live._efficiency_economics``: the
        policy period window on each occurrence's observed time, the
        per-task LOW avoidable estimate (min, never a mean), the
        independent-task occurrence count, and policy-unit conversion —
        then ``estimate_net_benefit`` with the configured new costs.
        Anything unproven is 'unknown' and cannot admit.
        """
        import auto_evolve_efficiency_review as eff_review
        reasons = []
        quality = ((config or {}).get('efficiencyQualityRisk') or {})
        if not (isinstance(quality.get('verificationPlan'), list)
                and quality['verificationPlan']):
            reasons.append('quality_verification_plan_missing')
        policy = (config or {}).get('efficiencyPolicy')
        gate = {'reasons': reasons, 'benefit': 'unknown'}
        normalized = None
        if policy is not None:
            try:
                normalized = eff_review.normalize_policy(policy)
            except Exception:
                normalized = {'configured': False}
        if not (normalized or {}).get('configured'):
            reasons.append('benefit_unknown')
            return gate
        period = normalized.get('period')
        days = {'daily': 1, 'weekly': 7}.get(period)
        if isinstance(period, str) \
                and re.fullmatch(r'[1-9][0-9]{0,3}d', period):
            days = int(period[:-1])
        unit = normalized.get('unit') \
            if normalized.get('primaryMetric') == 'time' else None
        known = [row for row in verified
                 if days and type(row['observed_ms']) is int
                 and at - days * 86400000 < row['observed_ms'] <= at
                 and type(row['avoidable_ms']) is int]
        tasks = {row['task_key'] for row in known if row['task_key']}
        gate['costCoverage'] = {'knownTasks': len(tasks),
                                'eligibleTasks': len(
                                    {row['task_key'] for row in verified
                                     if row['task_key']})}
        if not (known and tasks):
            reasons.append('benefit_unknown')
            return gate
        min_ms = min(row['avoidable_ms'] for row in known)
        if unit == 'minutes':
            value = min_ms / 60000.0
        elif unit == 'seconds':
            value = min_ms / 1000.0
        elif unit == 'milliseconds':
            value = float(min_ms)
        else:
            value = 'unknown'
        candidate = {
            'avoidableCost': ({'value': value, 'unit': unit,
                               'basis': 'measured_low_per_task'}
                              if value != 'unknown' else 'unknown'),
            'expectedOccurrences': {'value': len(tasks), 'unit': 'count',
                                    'basis': 'observed_independent_tasks'},
        }
        try:
            benefit = eff_review.estimate_net_benefit(
                candidate, normalized,
                new_costs=(config or {}).get('efficiencyNewCosts'))
        except Exception:
            benefit = {'status': 'unknown', 'meetsFloor': False}
        gate['benefit'] = benefit.get('status')
        gate['net'] = benefit.get('net')
        if benefit.get('status') != 'computed' \
                or benefit.get('meetsFloor') is not True:
            reasons.append('net_benefit_below_floor'
                           if benefit.get('status') == 'computed'
                           else 'benefit_unknown')
        gate['reasons'] = reasons
        return gate

    # -- problem views, issue links, recurrence -------------------------------

    def _problem_views(self, verdicts, at, window_ms, *, cause_lookup,
                       issue_state_fn, persist):
        by_problem = {}
        for verdict in verdicts.values():
            by_problem.setdefault(verdict['problemKey'], []).append(verdict)
        states = {row['problem_key']: dict(row)
                  for row in self.problem_states()}
        views = []
        link_updates = {}
        lookups = 0
        for pkey, cells in by_problem.items():
            state = states.get(pkey) or {}
            fingerprint = state.get('issue_fingerprint')
            issue_number = state.get('issue_number')
            issue_state = state.get('issue_state')
            issue_closed_at = state.get('issue_closed_at')
            issue_linked_at = state.get('issue_linked_at')
            fingerprints = self._fingerprints_for(pkey)
            if issue_number is None and cause_lookup is not None \
                    and fingerprints:
                for fp in sorted(fingerprints):
                    cause = cause_lookup(fp)
                    if cause and cause.get('issue_number'):
                        fingerprint = fp
                        issue_number = cause['issue_number']
                        issue_linked_at = at
                        break
            needs_state = issue_number is not None and issue_state_fn \
                is not None and lookups < MAX_ISSUE_LOOKUPS and (
                    issue_state in (None, 'unknown')
                    or self._needs_issue_refresh(cells, issue_closed_at))
            if needs_state:
                lookups += 1
                info = issue_state_fn(fingerprint) or {}
                issue_state = info.get('state') or 'unknown'
                closed = info.get('closedAt')
                issue_closed_at = closed if closed is not None \
                    else issue_closed_at
            status, status_reason = self._problem_status(
                cells, issue_number=issue_number, issue_state=issue_state,
                issue_closed_at=issue_closed_at,
                issue_linked_at=issue_linked_at)
            if persist and (fingerprint != state.get('issue_fingerprint')
                            or issue_number != state.get('issue_number')
                            or issue_state != state.get('issue_state')
                            or issue_closed_at != state.get('issue_closed_at')
                            or issue_linked_at != state.get('issue_linked_at')):
                link_updates[pkey] = {
                    'issue_fingerprint': fingerprint,
                    'issue_number': issue_number,
                    'issue_state': issue_state,
                    'issue_closed_at': issue_closed_at,
                    'issue_linked_at': issue_linked_at}
            kinds = {}
            for verdict in cells:
                # One cell per (kind, baselineSha): keying by kind alone
                # would silently overwrite earlier baselines.
                kinds['%s@%s' % (verdict['kind'],
                                 verdict['baselineSha'] or 'unscoped')] = {
                    'kind': verdict['kind'],
                    'baselineSha': verdict['baselineSha'],
                    'admitted': verdict['admitted'],
                    'reasons': verdict['reasons'],
                    'firstBlocker': verdict['firstBlocker'],
                    'verifiedTasks': verdict['verifiedTasks'],
                    'verifiedOccurrences': verdict['verifiedOccurrences'],
                    'unverified': verdict['unverified'],
                    'observationOnly': verdict['observationOnly'],
                    'timingUnknown': verdict['timingUnknown'],
                    'outOfWindow': verdict['outOfWindow'],
                    'conflict': verdict['conflict'],
                }
            sample = cells[0]
            views.append({
                'problemKey': pkey,
                'mechanism': sample['mechanism'], 'stage': sample['stage'],
                'reason': sample['reason'], 'location': sample['location'],
                'repo': sample['repo'],
                'kinds': kinds, 'status': status,
                'statusReason': status_reason,
                'issue': ({'fingerprint': fingerprint,
                           'number': issue_number,
                           'state': issue_state} if issue_number else None),
                'firstEventAt': min((v['firstEventAt'] for v in cells
                                     if v['firstEventAt'] is not None),
                                    default=None),
                'lastEventAt': max((v['lastEventAt'] for v in cells
                                    if v['lastEventAt'] is not None),
                                   default=None),
            })
        if persist and link_updates:
            self._persist_issue_links(link_updates, at)
        views.sort(key=lambda p: (p['lastEventAt'] or 0, p['problemKey']),
                   reverse=True)
        return views

    def _persist_issue_links(self, updates, at):
        if self._empty:
            return
        try:
            self.conn.execute('BEGIN IMMEDIATE')
            for pkey, fields in updates.items():
                self.conn.execute(
                    'UPDATE problem_state SET issue_fingerprint = ?,'
                    ' issue_number = ?, issue_state = ?,'
                    ' issue_closed_at = ?, issue_linked_at = COALESCE('
                    'issue_linked_at, ?), updated_at = ? '
                    'WHERE scope = ? AND problem_key = ?',
                    (fields['issue_fingerprint'], fields['issue_number'],
                     fields['issue_state'], fields['issue_closed_at'],
                     fields['issue_linked_at'], at, self.scope, pkey))
            self.conn.execute('COMMIT')
        except sqlite3.Error:
            try:
                self.conn.execute('ROLLBACK')
            except sqlite3.Error:
                pass

    def _fingerprints_for(self, problem_key):
        if self._empty:
            return set()
        try:
            rows = self.conn.execute(
                'SELECT fingerprint FROM fingerprint_map WHERE scope = ? '
                'AND problem_key = ?', (self.scope, problem_key)).fetchall()
            return {row[0] for row in rows}
        except sqlite3.Error:
            return set()

    @staticmethod
    def _needs_issue_refresh(cells, issue_closed_at):
        """A newer event may post-date a known closure."""
        return any(v['lastEventAt'] is not None
                   and (issue_closed_at is None
                        or v['lastEventAt'] > issue_closed_at)
                   for v in cells)

    @staticmethod
    def _problem_status(cells, *, issue_number, issue_state,
                        issue_closed_at, issue_linked_at):
        conflict = any(v['conflict'] for v in cells)
        if conflict:
            return PROBLEM_PAUSED, 'conflicting_evidence'
        if issue_number is None:
            return PROBLEM_ACTIVE, None
        if issue_state == 'closed':
            if issue_closed_at is None:
                # Closure time unknown: any recorded event could post-date
                # it, so recurrence stays unverified rather than covered.
                return (PROBLEM_RECURRENCE_UNVERIFIED,
                        'closure_time_unknown')
            post = any(v['lastEventAt'] is not None
                       and v['lastEventAt'] > issue_closed_at
                       for v in cells)
            unknown_time = any(v['lastEventAt'] is None
                               or v['timingUnknown'] for v in cells)
            if post:
                return PROBLEM_RECURRENCE, 'post_closure_events'
            if unknown_time:
                return PROBLEM_RECURRENCE_UNVERIFIED, 'event_time_unknown'
            return PROBLEM_COVERED, 'issue_closed_no_new_events'
        if issue_state == 'open':
            return PROBLEM_COVERED, 'open_issue_accumulates'
        # Closure state unknown: only events provably after the link was
        # recorded can even be candidates — and they stay unverified.
        if issue_linked_at is not None and any(
                v['lastEventAt'] is not None
                and v['lastEventAt'] > issue_linked_at for v in cells):
            return PROBLEM_RECURRENCE_UNVERIFIED, 'issue_state_unknown'
        return PROBLEM_COVERED, 'issue_state_unknown'

    # -- comparison against the actual legacy result -------------------------

    def _compare_groups(self, groups, verdicts):
        fp_to_keys = {}
        for row in self.fingerprint_map():
            fp_to_keys.setdefault(row['fingerprint'], set()).add(
                row['problem_key'])
        comparison = []
        for group in groups:
            fp = group.get('fingerprint')
            publish_kind = group.get('publishKind')
            keys = sorted(fp_to_keys.get(fp) or ())
            current = self._current_admission(group, publish_kind)
            entry = {'fingerprint': fp, 'publishKind': publish_kind,
                     'mechanism': group.get('mechanism'),
                     'repo': group.get('repo'),
                     'baselineSha': group.get('baselineSha'),
                     'current': current, 'pool': [], 'delta': None}
            if not keys:
                entry['delta'] = 'unmapped'
            elif len(keys) > 1:
                # An old coarse fingerprint covering several problems is a
                # manual-check split — never a reason to publish again.
                entry['delta'] = 'split_manual_check'
                for pkey in keys:
                    entry['pool'].extend(
                        self._pool_entries(pkey, verdicts,
                                          entry['baselineSha']))
            else:
                entry['pool'] = self._pool_entries(
                    keys[0], verdicts, entry['baselineSha'])
                relevant = [p for p in entry['pool']
                            if p['kind'] == publish_kind] \
                    if publish_kind else entry['pool']
                pool_admitted = any(p['admitted'] for p in relevant)
                current_admitted = bool(
                    current and current.get('admitted') is True)
                if pool_admitted == current_admitted:
                    entry['delta'] = 'agree'
                else:
                    entry['delta'] = 'delta'
                    entry['deltaReasons'] = {
                        'pool': sorted({r for p in relevant
                                        for r in (p['reasons'] or [])}),
                        'current': sorted(
                            (current or {}).get('reasons') or [])}
            comparison.append(entry)
        return comparison

    @staticmethod
    def _pool_entries(problem_key, verdicts, baseline_sha):
        entries = []
        for verdict in verdicts.values():
            if verdict['problemKey'] != problem_key:
                continue
            if baseline_sha and verdict['baselineSha'] != baseline_sha:
                continue
            entries.append({
                'problemKey': problem_key, 'kind': verdict['kind'],
                'baselineSha': verdict['baselineSha'],
                'admitted': verdict['admitted'],
                'reasons': verdict['reasons'],
                'firstBlocker': verdict['firstBlocker'],
                'verifiedTasks': verdict['verifiedTasks'],
                'verifiedOccurrences': verdict['verifiedOccurrences'],
                'unverified': verdict['unverified'],
                'observationOnly': verdict['observationOnly'],
            })
        return entries

    @staticmethod
    def _current_admission(group, publish_kind):
        if publish_kind == 'failure':
            return group.get('failureAdmission') \
                or group.get('admission')
        if publish_kind == 'efficiency':
            return group.get('efficiencyAdmission')
        # No publish kind: report the failure admission anyway so the
        # comparison still explains why nothing was selected.
        return group.get('admission')

    @staticmethod
    def _zero_draft_reasons(groups, verdicts, context=None):
        """Why groups did not produce a draft — the actual first blocker.

        ``context['groupOutcomes']`` maps fingerprint -> the run's real
        outcome ({action, code, reviewStatus, reviewReason, precheck});
        without it only the admission gates can be named. An admitted
        group that was not selected is 'over_group_cap', never
        'not_admitted'.
        """
        outcomes = ((context or {}).get('groupOutcomes') or {})
        reasons = {}

        def bump(key):
            reasons[key] = reasons.get(key, 0) + 1

        for group in groups or []:
            fp = group.get('fingerprint')
            outcome = outcomes.get(fp) or {}
            blocker = None
            action = outcome.get('action')
            if action == 'published':
                continue
            if action == 'exists':
                blocker = 'already_published'
            elif action == 'deferred':
                blocker = 'deferred:' + str(outcome.get('code') or 'unknown')
            elif action == 'refused':
                blocker = 'refused:' + str(outcome.get('code') or 'unknown')
            elif action == 'not_published':
                status = outcome.get('reviewStatus') or 'unknown'
                detail = outcome.get('reviewReason') or status
                blocker = 'review:' + str(detail)
            elif action == 'error':
                blocker = 'error:' + str(outcome.get('error') or 'unknown')
            elif outcome.get('precheck'):
                pre = outcome['precheck']
                if pre.get('publishable') is False:
                    blocker = 'precheck:' + str(
                        (pre.get('reasons') or ['unknown'])[0])
                else:
                    blocker = 'dry_run_only'
            elif group.get('publishKind') \
                    and (group.get('admission') or {}).get('admitted') \
                    is True:
                blocker = 'over_group_cap'
            if blocker is None:
                admission = group.get('admission') or {}
                gate_reasons = list(admission.get('reasons') or [])
                if not gate_reasons:
                    for adm in (group.get('failureAdmission'),
                                group.get('efficiencyAdmission')):
                        gate_reasons = list(
                            (adm or {}).get('reasons') or [])
                        if gate_reasons:
                            break
                blocker = ('gate:' + gate_reasons[0]
                           if gate_reasons else 'not_admitted')
            bump('group:' + blocker)
        for verdict in verdicts.values():
            if verdict['admitted']:
                continue
            reason = verdict['firstBlocker'] or 'not_admitted'
            bump('pool:' + reason)
        return dict(sorted(reasons.items(), key=lambda kv: -kv[1]))

    # -- lifecycle ------------------------------------------------------------

    def close(self):
        if self.conn is not None:
            try:
                self.conn.close()
            except sqlite3.Error:
                pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False


def open_pool(state_dir, *, scope='default', writable=False, window_days=None):
    """Open the pool; read-only callers never create files."""
    path = pool_path(state_dir)
    window_days = window_days or DEFAULT_WINDOW_DAYS
    if writable:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Same contract as IssueRegistry: explicit transactions
        # (BEGIN IMMEDIATE/COMMIT inside update/_persist_issue_links), so
        # autocommit isolation plus a bounded busy wait.
        conn = sqlite3.connect(str(path), timeout=5.0,
                               isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA busy_timeout = 5000')
        conn.executescript(_SCHEMA)
        conn.execute(
            'INSERT OR IGNORE INTO meta(scope, value) VALUES (?, ?)',
            (scope, json.dumps({'schemaVersion': POOL_SCHEMA_VERSION})))
        conn.commit()
        return ProblemPool(conn, writable=True, scope=scope,
                           window_days=window_days, path=path)
    if path.is_file():
        try:
            conn = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
            conn.row_factory = sqlite3.Row
            conn.execute('PRAGMA query_only = ON')
            has = conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' "
                "AND name = 'occurrences'").fetchone()
            if has:
                return ProblemPool(conn, writable=False, scope=scope,
                                   window_days=window_days, path=path)
            conn.close()
        except sqlite3.Error:
            pass
    return ProblemPool(None, writable=False, scope=scope,
                       window_days=window_days, path=path)
