"""Shared store for the central Model Proxy: metering, tokens, admission, budget, audit.

The Proxy is *stateless*: a replica keeps no counters in memory that another replica needs.
Everything a second instance must agree on lives here, and the two operations that must be
atomic across instances run inside `BEGIN IMMEDIATE`:

* `admit(...)` — pooled RPM/TPM admission. In one transaction it skips cooling accounts,
  counts the samples inside each window, reserves one sample on the first account with
  capacity, and commits. Two replicas over the same file therefore cannot both take the
  last slot; a 429 cooldown written by one is immediately visible to the other.
* `record_usage(...)` — metered tokens per `usage_id`. The row is upserted to the *fullest*
  observation (a partial stream then its final chunk collapse to one row), and the trial
  budget's 70/90/100 crossings are flipped once, in the same transaction, so a burst cannot
  double-notify the Control Plane.

Unknown usage is `NULL`, never `0`: the aggregate skips it so "not observed" never reads as
"free". Only logical identifiers are stored (`trial_id`/`node_id`/`slot_id`/`generation`), no
host paths or executor names (§4.2).
"""

import json
import re
import secrets
import sqlite3
import threading
from datetime import datetime, timedelta, timezone

TOKEN_SCOPES = ("proxy",)
DEFAULT_TOKEN_TTL_SECONDS = 900
MAX_TOKEN_TTL_SECONDS = 86_400
DEFAULT_RPM_WINDOW_MS = 60_000
DEFAULT_TPM_WINDOW_MS = 60_000
DEFAULT_INFLIGHT_TTL_MS = 120_000

_IDENTITY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$")
_BUDGET_WARN_70 = 0.70
_BUDGET_WARN_90 = 0.90

_USAGE_COLUMNS = ("input_tokens", "output_tokens", "cache_read_tokens",
                  "cache_write_tokens", "total_tokens")

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS proxy_usage(
         usage_id TEXT PRIMARY KEY,
         trial_id TEXT NOT NULL,
         node_id TEXT NOT NULL,
         slot_id TEXT NOT NULL,
         provider TEXT NOT NULL,
         model TEXT,
         input_tokens INTEGER,
         output_tokens INTEGER,
         cache_read_tokens INTEGER,
         cache_write_tokens INTEGER,
         total_tokens INTEGER,
         complete INTEGER NOT NULL DEFAULT 0,
         success INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL)""",
    """CREATE INDEX IF NOT EXISTS proxy_usage_trial
         ON proxy_usage(trial_id, node_id, slot_id)""",
    """CREATE TABLE IF NOT EXISTS proxy_tokens(
         token_hash TEXT PRIMARY KEY,
         trial_id TEXT NOT NULL,
         node_id TEXT NOT NULL,
         slot_id TEXT NOT NULL,
         scopes TEXT NOT NULL,
         expires_at TEXT NOT NULL,
         revoked INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS proxy_budget(
         trial_id TEXT PRIMARY KEY,
         limit_tokens INTEGER NOT NULL,
         warned70 INTEGER NOT NULL DEFAULT 0,
         warned90 INTEGER NOT NULL DEFAULT 0,
         exhausted INTEGER NOT NULL DEFAULT 0,
         updated_at TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS proxy_admission(
         sample_id INTEGER PRIMARY KEY AUTOINCREMENT,
         account_id TEXT NOT NULL,
         at_ms INTEGER NOT NULL,
         tokens INTEGER NOT NULL)""",
    """CREATE INDEX IF NOT EXISTS proxy_admission_window
         ON proxy_admission(account_id, at_ms)""",
    """CREATE TABLE IF NOT EXISTS proxy_cooldown(
         account_id TEXT PRIMARY KEY,
         until_ms INTEGER NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS proxy_inflight(
         inflight_id INTEGER PRIMARY KEY AUTOINCREMENT,
         account_id TEXT NOT NULL,
         expires_ms INTEGER NOT NULL)""",
    """CREATE INDEX IF NOT EXISTS proxy_inflight_account
         ON proxy_inflight(account_id)""",
)


def _utcnow():
    return datetime.now(timezone.utc)


def _iso(value):
    return value.isoformat()


def _identity_ok(*values):
    return all(isinstance(value, str) and _IDENTITY_RE.match(value)
               for value in values)


class ProxyStore:
    """One DB-API store; SQLite is the tested reference (Postgres dialect omitted)."""

    dialect = "sqlite"

    def __init__(self, connect):
        self._lock = threading.RLock()
        self._conn = connect()
        try:
            self._conn.isolation_level = None
        except (AttributeError, TypeError):
            pass
        self._migrate()

    # -- plumbing ---------------------------------------------------------------------

    def _execute(self, statement, params=()):
        return self._conn.execute(statement, tuple(params))

    def _migrate(self):
        with self._lock:
            for statement in _SCHEMA:
                self._conn.execute(statement)
            self._conn.commit()

    def close(self):
        with self._lock:
            self._conn.close()

    def ping(self):
        with self._lock:
            self._execute("SELECT 1").fetchone()
        return True

    # -- tokens -----------------------------------------------------------------------

    @staticmethod
    def _token_hash(raw):
        import hashlib
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def mint_token(self, trial_id, *, node_id, slot_id, scopes=TOKEN_SCOPES,
                   ttl_seconds=DEFAULT_TOKEN_TTL_SECONDS, now=None):
        """Create a short-lived Proxy Token bound to (trialId, nodeId, slotId).

        Only the sha256 is stored; the raw secret is returned once (provisioning writes it
        to a Worker-owned 0600 file). The Worker holds this token, never an upstream key.
        """
        now = now or _utcnow()
        if not _identity_ok(trial_id, node_id, slot_id):
            raise ValueError("token identity outside logical charset")
        if not isinstance(scopes, (list, tuple)) or not scopes \
                or any(scope not in TOKEN_SCOPES for scope in scopes):
            raise ValueError("invalid token scopes")
        ttl = int(ttl_seconds)
        if not 1 <= ttl <= MAX_TOKEN_TTL_SECONDS:
            raise ValueError("token ttl out of range")
        raw = secrets.token_urlsafe(32)
        expires = now + timedelta(seconds=ttl)
        with self._lock:
            self._execute(
                "INSERT INTO proxy_tokens(token_hash, trial_id, node_id, slot_id,"
                " scopes, expires_at, revoked, created_at) VALUES(?,?,?,?,?,?,0,?)",
                (self._token_hash(raw), trial_id, node_id, slot_id,
                 json.dumps(sorted(set(scopes))), _iso(expires), _iso(now)))
            self._conn.commit()
        return raw

    def resolve_token(self, raw, *, now=None):
        if not isinstance(raw, str) or not raw.strip():
            return None
        now = now or _utcnow()
        with self._lock:
            row = self._execute(
                "SELECT trial_id, node_id, slot_id, scopes, expires_at, revoked"
                " FROM proxy_tokens WHERE token_hash=?",
                (self._token_hash(raw.strip()),)).fetchone()
        if not row or row[5]:
            return None
        try:
            expires = datetime.fromisoformat(row[4])
        except ValueError:
            return None
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        if now >= expires:
            return None
        try:
            scopes = json.loads(row[3])
        except ValueError:
            return None
        if not _identity_ok(row[0], row[1], row[2]):
            return None
        return {"trialId": row[0], "nodeId": row[1], "slotId": row[2],
                "scopes": scopes if isinstance(scopes, list) else []}

    def revoke_token(self, raw):
        with self._lock:
            cur = self._execute(
                "UPDATE proxy_tokens SET revoked=1 WHERE token_hash=?",
                (self._token_hash(raw.strip()),))
            self._conn.commit()
        return bool(cur.rowcount)

    # -- metering ---------------------------------------------------------------------

    def _merge_row(self, existing, record):
        merged = {}
        for column in _USAGE_COLUMNS:
            key = _column_key(column)
            incoming = record.get(key)
            if existing is not None:
                prior = existing[column]
                if incoming is None:
                    merged[column] = prior
                    continue
                merged[column] = incoming if prior is None else max(prior, incoming)
            else:
                merged[column] = incoming
        complete = bool(record.get("complete")) or bool(existing and existing["complete"])
        success = bool(record.get("success")) or bool(existing and existing["success"])
        return merged, complete, success

    def record_usage(self, record, *, trial_id, node_id, slot_id, now=None):
        """Upsert one metered record; update the trial budget atomically.

        The row key is namespaced by `trial_id`, so the *same* upstream `usageId` seen in two
        trials never overwrites across trials. A repeat inside one trial with a different
        node/slot owner is reported as `ownershipConflict` and left untouched (no token is
        moved under the wrong slot). `newlyWarned` lists thresholds first crossed on *this*
        call, so the caller notifies exactly once even across concurrent replicas.
        """
        now = now or _utcnow()
        usage_id = record.get("usageId")
        if not isinstance(usage_id, str) or not usage_id:
            raise ValueError("usage_id required")
        if not _identity_ok(trial_id, node_id, slot_id):
            raise ValueError("usage identity outside logical charset")
        usage_key = trial_id + "\x1f" + usage_id
        with self._lock:
            try:
                self._execute("BEGIN IMMEDIATE")
                owner = self._execute(
                    "SELECT node_id, slot_id FROM proxy_usage WHERE usage_id=?",
                    (usage_key,)).fetchone()
                if owner is not None and (owner[0] != node_id or owner[1] != slot_id):
                    budget, newly = self._bump_budget_locked(trial_id, now)
                    self._conn.commit()
                    return {"stored": False, "duplicate": True,
                            "ownershipConflict": True, "budget": budget,
                            "newlyWarned": []}
                existing_row = self._execute(
                    "SELECT " + ", ".join(_USAGE_COLUMNS)
                    + ", complete, success FROM proxy_usage WHERE usage_id=?",
                    (usage_key,)).fetchone()
                existing = _row_dict(existing_row) if existing_row else None
                merged, complete, success = self._merge_row(existing, record)
                duplicate = existing is not None
                self._execute(
                    "INSERT OR REPLACE INTO proxy_usage(usage_id, trial_id, node_id,"
                    " slot_id, provider, model, " + ", ".join(_USAGE_COLUMNS)
                    + ", complete, success, created_at)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (usage_key, trial_id, node_id, slot_id,
                     record.get("provider") or "unknown", record.get("model"),
                     merged["input_tokens"], merged["output_tokens"],
                     merged["cache_read_tokens"], merged["cache_write_tokens"],
                     merged["total_tokens"], 1 if complete else 0,
                     1 if success else 0, _iso(now)))
                budget, newly = self._bump_budget_locked(trial_id, now)
                self._conn.commit()
            except Exception:
                self._conn.rollback()
                raise
        return {"stored": True, "duplicate": duplicate, "ownershipConflict": False,
                "budget": budget, "newlyWarned": newly}

    def _trial_used_locked(self, trial_id):
        row = self._execute(
            "SELECT COALESCE(SUM(total_tokens), 0) FROM proxy_usage WHERE trial_id=?",
            (trial_id,)).fetchone()
        return int(row[0] or 0)

    def _bump_budget_locked(self, trial_id, now):
        row = self._execute(
            "SELECT limit_tokens, warned70, warned90, exhausted FROM proxy_budget"
            " WHERE trial_id=?", (trial_id,)).fetchone()
        used = self._trial_used_locked(trial_id)
        if row is None:
            return self._budget_view(None, used, 0, 0, 0), []
        limit, warned70, warned90, exhausted = row
        newly = []
        if limit and limit > 0:
            if used >= limit * _BUDGET_WARN_70 and not warned70:
                warned70 = 1
                newly.append("warn_70")
            if used >= limit * _BUDGET_WARN_90 and not warned90:
                warned90 = 1
                newly.append("warn_90")
            if used >= limit and not exhausted:
                exhausted = 1
                newly.append("exhausted")
        self._execute(
            "UPDATE proxy_budget SET warned70=?, warned90=?, exhausted=?, updated_at=?"
            " WHERE trial_id=?", (warned70, warned90, exhausted, _iso(now),
                                  trial_id))
        return self._budget_view(limit, used, warned70, warned90, exhausted), newly

    @staticmethod
    def _budget_view(limit, used, warned70, warned90, exhausted):
        ratio = (float(used) / float(limit)) if limit else None
        if limit is None:
            warning = "none"
        elif exhausted or used >= limit:
            warning = "exhausted"
        elif ratio >= _BUDGET_WARN_90:
            warning = "warn_90"
        elif ratio >= _BUDGET_WARN_70:
            warning = "warn_70"
        else:
            warning = "none"
        return {"limitTokens": limit, "usedTokens": used, "ratio": ratio,
                "warning": warning, "exhausted": bool(exhausted or
                                                      (limit is not None
                                                       and used >= limit))}

    def aggregate(self, *, trial_id=None, node_id=None, slot_id=None):
        """Read-only metered totals, filtered by any of the logical ids.

        `unknownRows` counts rows with no observed counter — surfaced so a caller can see
        that a total is a lower bound, never silently treating missing usage as zero.
        """
        clauses, params = [], []
        for column, value in (("trial_id", trial_id), ("node_id", node_id),
                              ("slot_id", slot_id)):
            if value is not None:
                clauses.append(column + "=?")
                params.append(value)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        with self._lock:
            row = self._execute(
                "SELECT COUNT(*), COALESCE(SUM(input_tokens),0),"
                " COALESCE(SUM(output_tokens),0), COALESCE(SUM(total_tokens),0),"
                " SUM(CASE WHEN total_tokens IS NULL THEN 1 ELSE 0 END)"
                " FROM proxy_usage" + where, params).fetchone()
        return {"rows": int(row[0] or 0), "inputTokens": int(row[1] or 0),
                "outputTokens": int(row[2] or 0), "totalTokens": int(row[3] or 0),
                "unknownRows": int(row[4] or 0)}

    # -- budget -----------------------------------------------------------------------

    def ensure_budget(self, trial_id, limit_tokens, *, now=None):
        if not _identity_ok(trial_id):
            raise ValueError("budget identity outside logical charset")
        limit = int(limit_tokens)
        if limit < 0:
            raise ValueError("budget limit out of range")
        now = now or _utcnow()
        with self._lock:
            self._execute(
                "INSERT OR IGNORE INTO proxy_budget(trial_id, limit_tokens, warned70,"
                " warned90, exhausted, updated_at) VALUES(?,?,0,0,0,?)",
                (trial_id, limit, _iso(now)))
            self._conn.commit()

    def budget_state(self, trial_id, *, now=None):
        with self._lock:
            row = self._execute(
                "SELECT limit_tokens, warned70, warned90, exhausted FROM proxy_budget"
                " WHERE trial_id=?", (trial_id,)).fetchone()
            used = self._trial_used_locked(trial_id)
        if row is None:
            return self._budget_view(None, used, 0, 0, 0)
        return self._budget_view(row[0], used, row[1], row[2], row[3])

    # -- pooled admission -------------------------------------------------------------

    def admit(self, candidates, *, tokens, now_ms, rpm_window_ms=DEFAULT_RPM_WINDOW_MS,
              tpm_window_ms=DEFAULT_TPM_WINDOW_MS, trial_id=None,
              inflight_ttl_ms=DEFAULT_INFLIGHT_TTL_MS):
        """Atomically choose and reserve an upstream account for one attempt.

        Everything an attempt must agree on happens in one `BEGIN IMMEDIATE`:

        * if `trial_id` names an exhausted budget, the result is
          `{"budgetExhausted": True}` — the trial gate is checked *inside* the same
          transaction that would otherwise reserve capacity, so a replica cannot slip a
          request through after usage crossed 100%;
        * expired inflight probes are purged, and an account at its `maxConcurrent` cap is
          skipped — this bounds concurrent probes so many threads cannot all dial one freshly
          selected account before any 429 cools it;
        * cooling accounts and full RPM/TPM windows are skipped, then the first fit gets a
          sample and an inflight token.

        Returns the chosen candidate extended with `sampleId`/`inflightId`, the budget
        sentinel, or `None`. `tokens` is the request-based TPM reservation, later reconciled
        to actual usage via `reconcile_admission`.
        """
        reserve = int(tokens) if type(tokens) is int and tokens > 0 else 0
        rpm_floor = int(now_ms) - int(rpm_window_ms)
        tpm_floor = int(now_ms) - int(tpm_window_ms)
        ordered = sorted(candidates, key=lambda c: (c.get("tier", 0),
                                                    c.get("accountId", "")))
        with self._lock:
            try:
                self._execute("BEGIN IMMEDIATE")
                if trial_id is not None:
                    budget = self._execute(
                        "SELECT limit_tokens FROM proxy_budget WHERE trial_id=?",
                        (trial_id,)).fetchone()
                    if budget is not None and budget[0]:
                        used = self._trial_used_locked(trial_id)
                        if used >= int(budget[0]):
                            self._conn.commit()
                            return {"budgetExhausted": True}
                self._execute(
                    "DELETE FROM proxy_inflight WHERE expires_ms <= ?", (int(now_ms),))
                for candidate in ordered:
                    account_id = candidate["accountId"]
                    cooling = self._execute(
                        "SELECT until_ms FROM proxy_cooldown WHERE account_id=?",
                        (account_id,)).fetchone()
                    if cooling and int(cooling[0]) > int(now_ms):
                        continue
                    cap = candidate.get("maxConcurrent")
                    if cap is not None:
                        inflight = self._execute(
                            "SELECT COUNT(*) FROM proxy_inflight WHERE account_id=?",
                            (account_id,)).fetchone()[0]
                        if inflight >= int(cap):
                            continue
                    rpm_limit = candidate.get("rpmLimit")
                    if rpm_limit is not None:
                        count = self._execute(
                            "SELECT COUNT(*) FROM proxy_admission WHERE account_id=?"
                            " AND at_ms > ?", (account_id, rpm_floor)).fetchone()[0]
                        if count >= int(rpm_limit):
                            continue
                    tpm_limit = candidate.get("tpmLimit")
                    if tpm_limit is not None:
                        used = self._execute(
                            "SELECT COALESCE(SUM(tokens),0) FROM proxy_admission"
                            " WHERE account_id=? AND at_ms > ?",
                            (account_id, tpm_floor)).fetchone()[0]
                        if int(used) + reserve > int(tpm_limit):
                            continue
                    sample = self._execute(
                        "INSERT INTO proxy_admission(account_id, at_ms, tokens)"
                        " VALUES(?,?,?)", (account_id, int(now_ms), reserve))
                    inflight = self._execute(
                        "INSERT INTO proxy_inflight(account_id, expires_ms)"
                        " VALUES(?,?)", (account_id, int(now_ms) + int(inflight_ttl_ms)))
                    self._conn.commit()
                    chosen = dict(candidate)
                    chosen["sampleId"] = sample.lastrowid
                    chosen["inflightId"] = inflight.lastrowid
                    return chosen
                self._conn.commit()
                return None
            except Exception:
                self._conn.rollback()
                raise

    def release_inflight(self, inflight_id):
        if inflight_id is None:
            return
        with self._lock:
            self._execute("DELETE FROM proxy_inflight WHERE inflight_id=?",
                          (int(inflight_id),))
            self._conn.commit()

    def reconcile_admission(self, sample_id, tokens):
        """Replace a request's reservation with its actual metered tokens (TPM truth)."""
        if sample_id is None or tokens is None:
            return
        with self._lock:
            self._execute("UPDATE proxy_admission SET tokens=? WHERE sample_id=?",
                          (int(tokens), int(sample_id)))
            self._conn.commit()

    def mark_cooldown(self, account_id, until_ms):
        with self._lock:
            self._execute(
                "INSERT OR REPLACE INTO proxy_cooldown(account_id, until_ms)"
                " VALUES(?,?)", (account_id, int(until_ms)))
            self._conn.commit()


def _column_key(column):
    return {
        "input_tokens": "inputTokens", "output_tokens": "outputTokens",
        "cache_read_tokens": "cacheReadTokens",
        "cache_write_tokens": "cacheWriteTokens", "total_tokens": "totalTokens",
    }[column]


def _row_dict(row):
    if len(row) != len(_USAGE_COLUMNS) + 2:
        return None
    mapping = {column: row[index] for index, column in enumerate(_USAGE_COLUMNS)}
    mapping["complete"] = bool(row[len(_USAGE_COLUMNS)])
    mapping["success"] = bool(row[len(_USAGE_COLUMNS) + 1])
    return mapping


def open_sqlite(path):
    """A SQLite-backed shared store at `path` (`:memory:` works for single-instance tests).

    `check_same_thread=False` because the HTTP server serves on worker threads; the store
    lock + `BEGIN IMMEDIATE` serialize writers. Two `open_sqlite(path)` calls to one file are
    two independent connections — the cross-instance tests use exactly that.
    """
    return ProxyStore(lambda: sqlite3.connect(str(path), isolation_level=None,
                                              check_same_thread=False,
                                              timeout=30.0))
