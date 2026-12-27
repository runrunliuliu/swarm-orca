"""Shared root-cause registry, exclusive claim and daily cap for issue filing.

One SQLite store per execution environment, shared by the failure analyzer
(AE-13), the efficiency analyzer (AE-16) and the scheduler-fault publisher
(#568). The registry answers, inside a
single ``BEGIN IMMEDIATE`` transaction:

* has this root-cause fingerprint already produced an issue (open or
  closed)? → associate internal evidence only, never a second issue;
* is there already an open publish intent for it? → the existing intent
  wins; a *failure* intent may supersede a not-yet-submitted efficiency one
  (failure issues take precedence, efficiency evidence stays internal);
* does the shared daily cap still have room? → reserve atomically *before*
  any external call, so concurrent analyzers cannot both spend the last slot.

A lost create receipt never triggers a resend: intents stay ``receipt_unknown``
until :func:`reconcile` matches them against the adapter's marker lookup.
"""

import json
import os
import sqlite3
import time
from pathlib import Path

import auto_evolve_lifecycle as lifecycle

REGISTRY_SCHEMA_VERSION = 1
STORE_RELATIVE = Path('issue-registry') / 'state.sqlite3'

INTENT_OPEN = frozenset({'intent', 'submitted', 'receipt_unknown'})
INTENT_DONE = frozenset({'published', 'failed', 'rejected', 'superseded'})
KINDS = frozenset({'failure', 'efficiency', 'scheduler_fault'})

_SCHEMA = """
CREATE TABLE IF NOT EXISTS root_causes (
  fingerprint TEXT PRIMARY KEY,
  mechanism TEXT NOT NULL,
  location TEXT,
  signature TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  kinds TEXT NOT NULL DEFAULT '[]',
  issue_number INTEGER,
  issue_url TEXT,
  status TEXT NOT NULL DEFAULT 'open'
);
CREATE TABLE IF NOT EXISTS intents (
  intent_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  kind TEXT NOT NULL,
  draft_digest TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  marker TEXT NOT NULL,
  status TEXT NOT NULL,
  issue_number INTEGER,
  issue_url TEXT,
  day TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  receipt_json TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS daily (
  day TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);
"""

INDEX_SQL = """
CREATE INDEX IF NOT EXISTS intents_fingerprint ON intents(fingerprint);
CREATE INDEX IF NOT EXISTS intents_marker ON intents(marker);
CREATE INDEX IF NOT EXISTS intents_status ON intents(status);
"""


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _day(at_ms):
    return time.strftime('%Y-%m-%d', time.gmtime(at_ms / 1000))


class IssueRegistry:
    """The shared store; every mutation is one IMMEDIATE transaction."""

    def __init__(self, state_dir, *, clock=None):
        self.state_dir = Path(state_dir)
        require(self.state_dir.is_absolute(), 'absolute_state_dir_required')
        self.state_dir = self.state_dir.resolve()
        self.clock = clock or lifecycle.now_ms
        directory = self.state_dir / STORE_RELATIVE.parent
        require(not directory.is_symlink(), 'registry_symlink_refused')
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = directory / STORE_RELATIVE.name
        require(not self.path.is_symlink(), 'registry_symlink_refused')
        existed = self.path.exists()
        connection = sqlite3.connect(str(self.path), timeout=5.0,
                                     isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute('PRAGMA busy_timeout = 5000')
        connection.execute('PRAGMA synchronous = FULL')
        connection.execute('PRAGMA foreign_keys = ON')
        connection.executescript(_SCHEMA)
        connection.executescript(INDEX_SQL)
        connection.close()
        if not existed:
            for parent in (directory, directory.parent):
                fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)

    def _connect(self):
        connection = sqlite3.connect(str(self.path), timeout=5.0,
                                     isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute('PRAGMA busy_timeout = 5000')
        connection.execute('PRAGMA synchronous = FULL')
        connection.execute('PRAGMA foreign_keys = ON')
        return connection

    # ------------------------------------------------------------- queries

    def root_cause(self, fingerprint):
        connection = self._connect()
        try:
            row = connection.execute(
                'SELECT * FROM root_causes WHERE fingerprint=?',
                (fingerprint,)).fetchone()
            return self._cause(row) if row else None
        finally:
            connection.close()

    def intents_for(self, fingerprint):
        connection = self._connect()
        try:
            rows = connection.execute(
                'SELECT * FROM intents WHERE fingerprint=? ORDER BY created_at',
                (fingerprint,)).fetchall()
            return [self._intent(row) for row in rows]
        finally:
            connection.close()

    def open_intents(self):
        connection = self._connect()
        try:
            rows = connection.execute(
                "SELECT * FROM intents WHERE status IN "
                "('intent','submitted','receipt_unknown')").fetchall()
            return [self._intent(row) for row in rows]
        finally:
            connection.close()

    def daily_count(self, day=None):
        day = day or _day(self.clock())
        connection = self._connect()
        try:
            row = connection.execute('SELECT count FROM daily WHERE day=?',
                                     (day,)).fetchone()
            return row['count'] if row else 0
        finally:
            connection.close()

    def find_by_marker(self, marker):
        connection = self._connect()
        try:
            rows = connection.execute(
                'SELECT * FROM intents WHERE marker=?', (marker,)).fetchall()
            return [self._intent(row) for row in rows]
        finally:
            connection.close()

    # ------------------------------------------------------------- writes

    def claim(self, fingerprint, *, kind, mechanism=None, location=None,
              signature=None, draft_digest, payload_digest, marker,
              daily_cap, evidence_refs=None, at=None):
        """Atomically dedup + reserve one daily slot for a publish intent.

        Returns ``{'action': ...}``:
          ``exists``       — an issue already covers this fingerprint;
          ``in_flight``    — an open intent already owns it (failure wins over
                             a not-yet-submitted efficiency intent);
          ``reserved``     — this call owns the intent; publish may proceed;
          ``cap_reached``  — dedup passed but the shared daily cap is spent.
        """
        require(kind in KINDS, 'intent_kind', kind)
        require(type(daily_cap) is int and daily_cap >= 0, 'daily_cap_invalid')
        at = self.clock() if at is None else int(at)
        day = _day(at)
        connection = self._connect()
        try:
            connection.execute('BEGIN IMMEDIATE')
            # A terminal intent row (failed/superseded) stays in the table as
            # evidence; a retry of the same fingerprint must get a fresh
            # intent_id instead of colliding with the old primary key.
            sequence = connection.execute(
                'SELECT COUNT(*) AS n FROM intents WHERE fingerprint=?',
                (fingerprint,)).fetchone()['n']
            intent_id = lifecycle.digest(lifecycle.canonical(
                [fingerprint, kind, draft_digest, marker, sequence, at]))[:32]
            cause = connection.execute(
                'SELECT * FROM root_causes WHERE fingerprint=?',
                (fingerprint,)).fetchone()
            if cause is not None and cause['issue_number'] is not None:
                connection.execute('ROLLBACK')
                return {'action': 'exists', 'issueNumber': cause['issue_number'],
                        'issueUrl': cause['issue_url'], 'fingerprint': fingerprint}
            open_rows = connection.execute(
                "SELECT * FROM intents WHERE fingerprint=? AND status IN "
                "('intent','submitted','receipt_unknown') ORDER BY created_at",
                (fingerprint,)).fetchall()
            takeover = None
            if open_rows:
                # Failure takes precedence over a pending efficiency intent —
                # but only while it has never reached the adapter (status
                # 'intent', not 'submitted'). A same-day takeover rewrites the
                # reservation row in place: a fresh intent_id invalidates the
                # old owner's mark_submitted, and the already-reserved daily
                # slot is reused instead of charged twice. A reservation from
                # an earlier day is superseded and a fresh slot is reserved
                # under today's cap, so yesterday's slot cannot leak into
                # today's quota.
                if (kind == 'failure'
                        and all(row['kind'] == 'efficiency'
                                and row['status'] == 'intent'
                                for row in open_rows)):
                    if open_rows[0]['day'] == day:
                        takeover = open_rows[0]
                        rest = open_rows[1:]
                    else:
                        rest = open_rows
                    for row in rest:
                        connection.execute(
                            "UPDATE intents SET status='superseded' "
                            "WHERE intent_id=?", (row['intent_id'],))
                else:
                    connection.execute('ROLLBACK')
                    return {'action': 'in_flight',
                            'intentId': open_rows[0]['intent_id'],
                            'kind': open_rows[0]['kind'],
                            'fingerprint': fingerprint}
            used = 0
            if takeover is None:
                used_row = connection.execute(
                    'SELECT count FROM daily WHERE day=?', (day,)).fetchone()
                used = used_row['count'] if used_row else 0
                if used >= daily_cap:
                    connection.execute('ROLLBACK')
                    return {'action': 'cap_reached', 'day': day, 'used': used,
                            'cap': daily_cap}
                connection.execute(
                    'INSERT INTO daily(day,count) VALUES(?,1) '
                    'ON CONFLICT(day) DO UPDATE SET count=count+1', (day,))
                connection.execute(
                    'INSERT INTO intents(intent_id,fingerprint,kind,'
                    'draft_digest,payload_digest,marker,status,day,'
                    'created_at,evidence_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
                    (intent_id, fingerprint, kind, draft_digest, payload_digest,
                     marker, 'intent', day, at,
                     json.dumps(list(evidence_refs or []), sort_keys=True)))
                used += 1
            else:
                used_row = connection.execute(
                    'SELECT count FROM daily WHERE day=?', (day,)).fetchone()
                used = used_row['count'] if used_row else 0
                connection.execute(
                    'UPDATE intents SET intent_id=?, kind=?, draft_digest=?,'
                    'payload_digest=?, marker=?, evidence_json=?,'
                    'created_at=? WHERE intent_id=?',
                    (intent_id, kind, draft_digest, payload_digest, marker,
                     json.dumps(list(evidence_refs or []), sort_keys=True),
                     at, takeover['intent_id']))
            kinds = set(json.loads(cause['kinds'])) if cause else set()
            kinds.add(kind)
            if cause is None:
                connection.execute(
                    'INSERT INTO root_causes(fingerprint,mechanism,location,'
                    'signature,first_seen_at,last_seen_at,kinds,status) '
                    'VALUES(?,?,?,?,?,?,?,?)',
                    (fingerprint, mechanism or '', location, signature, at, at,
                     json.dumps(sorted(kinds)), 'open'))
            else:
                connection.execute(
                    'UPDATE root_causes SET last_seen_at=?, kinds=?, '
                    'mechanism=COALESCE(NULLIF(?,\'\'),mechanism) WHERE fingerprint=?',
                    (at, json.dumps(sorted(kinds)), mechanism or '', fingerprint))
            connection.execute('COMMIT')
            return {'action': 'reserved', 'intentId': intent_id,
                    'day': takeover['day'] if takeover else day,
                    'used': used, 'cap': daily_cap,
                    'takeover': takeover is not None}
        except Exception:
            try:
                connection.execute('ROLLBACK')
            except sqlite3.Error:
                pass
            raise
        finally:
            connection.close()

    def mark_submitted(self, intent_id):
        """The adapter call is about to start: the intent leaves the
        supersede-able ``intent`` state. A failure claim may only preempt an
        efficiency intent that never reached the wire; once submitted, the
        in-flight create owns the fingerprint until its receipt resolves.

        Returns False when the intent already left ``intent`` (superseded or
        resolved) — the caller must not make the external call.
        """
        connection = self._connect()
        try:
            connection.execute('BEGIN IMMEDIATE')
            cursor = connection.execute(
                "UPDATE intents SET status='submitted' WHERE intent_id=? "
                "AND status='intent'", (intent_id,))
            connection.execute('COMMIT')
            return cursor.rowcount == 1
        except Exception:
            try:
                connection.execute('ROLLBACK')
            except sqlite3.Error:
                pass
            raise
        finally:
            connection.close()

    def record_receipt(self, intent_id, receipt):
        """Adapter returned a created issue: persist number/url/labels."""
        require(isinstance(receipt, dict), 'receipt_invalid')
        number = receipt.get('number')
        require(type(number) is int and number > 0, 'receipt_number_required')
        connection = self._connect()
        try:
            connection.execute('BEGIN IMMEDIATE')
            row = connection.execute(
                'SELECT * FROM intents WHERE intent_id=?', (intent_id,)).fetchone()
            require(row is not None, 'intent_not_found', intent_id)
            connection.execute(
                'UPDATE intents SET status=?, issue_number=?, issue_url=?, '
                'receipt_json=? WHERE intent_id=?',
                ('published', number, receipt.get('url'),
                 json.dumps(receipt, sort_keys=True), intent_id))
            connection.execute(
                'UPDATE root_causes SET issue_number=?, issue_url=?, '
                'status=? WHERE fingerprint=?',
                (number, receipt.get('url'), 'published', row['fingerprint']))
            connection.execute('COMMIT')
        except Exception:
            try:
                connection.execute('ROLLBACK')
            except sqlite3.Error:
                pass
            raise
        finally:
            connection.close()
        return {'status': 'published', 'issueNumber': number,
                'issueUrl': receipt.get('url')}

    def mark_receipt_unknown(self, intent_id, detail=None):
        """Create call timed out / connection lost: never resend blindly."""
        connection = self._connect()
        try:
            connection.execute('BEGIN IMMEDIATE')
            row = connection.execute(
                'SELECT status FROM intents WHERE intent_id=?',
                (intent_id,)).fetchone()
            require(row is not None, 'intent_not_found', intent_id)
            if row['status'] in ('intent', 'submitted'):
                connection.execute(
                    "UPDATE intents SET status='receipt_unknown' WHERE intent_id=?",
                    (intent_id,))
            connection.execute('COMMIT')
        finally:
            connection.close()
        return {'status': 'receipt_unknown', 'intentId': intent_id,
                'detail': detail}

    def fail_intent(self, intent_id, reason):
        connection = self._connect()
        try:
            connection.execute('BEGIN IMMEDIATE')
            connection.execute(
                "UPDATE intents SET status='failed' WHERE intent_id=? "
                "AND status IN ('intent','submitted','receipt_unknown')",
                (intent_id,))
            connection.execute('COMMIT')
        finally:
            connection.close()
        return {'status': 'failed', 'intentId': intent_id, 'reason': reason}

    def attach_evidence(self, fingerprint, kind, refs, *, mechanism=None,
                        location=None, signature=None, issue_number=None,
                        issue_url=None, at=None):
        """Associate additional analyzer evidence with an existing cause.

        A marker-bearing issue found on GitHub may predate this host's local
        registry (remote issue exists, local store is fresh or was reset).
        Then the root-cause row is created here as coverage rather than
        raising, so dedup still links the evidence and never creates again.
        """
        at = self.clock() if at is None else int(at)
        connection = self._connect()
        try:
            connection.execute('BEGIN IMMEDIATE')
            row = connection.execute(
                'SELECT kinds FROM root_causes WHERE fingerprint=?',
                (fingerprint,)).fetchone()
            if row is None:
                connection.execute(
                    'INSERT INTO root_causes(fingerprint,mechanism,location,'
                    'signature,first_seen_at,last_seen_at,kinds,issue_number,'
                    'issue_url,status) VALUES(?,?,?,?,?,?,?,?,?,?)',
                    (fingerprint, mechanism or '', location, signature, at, at,
                     json.dumps([kind]), issue_number, issue_url, 'covered'))
            else:
                kinds = set(json.loads(row['kinds']))
                kinds.add(kind)
                connection.execute(
                    'UPDATE root_causes SET kinds=?, last_seen_at=? '
                    'WHERE fingerprint=?',
                    (json.dumps(sorted(kinds)), at, fingerprint))
            for intent in connection.execute(
                    'SELECT intent_id,evidence_json FROM intents '
                    'WHERE fingerprint=? AND status=?', (fingerprint, 'published')):
                merged = set(json.loads(intent['evidence_json']))
                merged.update(refs or [])
                connection.execute(
                    'UPDATE intents SET evidence_json=? WHERE intent_id=?',
                    (json.dumps(sorted(merged)), intent['intent_id']))
            connection.execute('COMMIT')
        except Exception:
            try:
                connection.execute('ROLLBACK')
            except sqlite3.Error:
                pass
            raise
        finally:
            connection.close()

    def reconcile(self, adapter_find):
        """Resolve receipt_unknown intents via marker lookup — read-only-ish.

        ``adapter_find(marker) -> receipt|None`` is the injected GitHub read.
        A found receipt publishes the intent; still-missing stays unknown.
        """
        resolved = []
        for intent in self.open_intents():
            if intent['status'] != 'receipt_unknown':
                continue
            receipt = adapter_find(intent['marker'])
            if receipt:
                self.record_receipt(intent['intentId'], receipt)
                resolved.append({'intentId': intent['intentId'],
                                 'issueNumber': receipt.get('number')})
        return resolved

    @staticmethod
    def _cause(row):
        return {'fingerprint': row['fingerprint'], 'mechanism': row['mechanism'],
                'location': row['location'], 'signature': row['signature'],
                'firstSeenAt': row['first_seen_at'], 'lastSeenAt': row['last_seen_at'],
                'kinds': json.loads(row['kinds']),
                'issueNumber': row['issue_number'], 'issueUrl': row['issue_url'],
                'status': row['status']}

    @staticmethod
    def _intent(row):
        return {'intentId': row['intent_id'], 'fingerprint': row['fingerprint'],
                'kind': row['kind'], 'draftDigest': row['draft_digest'],
                'payloadDigest': row['payload_digest'], 'marker': row['marker'],
                'status': row['status'], 'issueNumber': row['issue_number'],
                'issueUrl': row['issue_url'], 'day': row['day'],
                'createdAt': row['created_at'],
                'receipt': json.loads(row['receipt_json']) if row['receipt_json'] else None,
                'evidenceRefs': json.loads(row['evidence_json'])}
