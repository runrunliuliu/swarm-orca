"""Remote Board persistence: one DB-API store, SQLite reference, Postgres dialect.

The service is storage-agnostic below this module: `BoardStore` issues plain DB-API calls and
the dialect decides placeholders (`?` vs `%s`), DDL and the two statements whose spelling
differs (insert-ignore, the search operator). SQLite is the tested reference — every offline
test runs it. `PostgresStore` carries the production dialect: `%s` placeholders, `ILIKE` +
`pg_trgm` indexing for substring search per §3.1.2, `ON CONFLICT` idempotency, and the same
atomic per-trial sequence (`UPDATE board_trials SET next_seq = next_seq + 1 ... RETURNING`,
which row-locks the trial row on both engines — `BEGIN IMMEDIATE` is SQLite-only and is not
used). Live Postgres is unverified at this layer: no driver ships in this stdlib-only
repository, so a deployment injects its own `connect` factory (e.g. psycopg in autocommit
mode) and the D-level contract tests pin the SQLite path.

Wire/storage identity rule (§4.2 + mentor r1): posts carry a trial-local `ref` resource key
(`post_NNNNNN`), never `postId`/`runId`/`dispatchId`-shaped names; the client maps `ref` to
`postId` at the BoardClient boundary. `author` is the logical `nodeId/slotId` pair.
"""

import json
import re
import secrets
import sqlite3
import threading
from datetime import datetime, timedelta, timezone

TOKEN_SCOPES = ("worker", "observer", "service")
DEFAULT_TOKEN_TTL_SECONDS = 900
MAX_TOKEN_TTL_SECONDS = 86_400

# Logical-identity charset for provisioned tokens (mentor narrow cycle): trial /
# node / slot ids are embedded into `author` ("node/slot#generation") and audit
# rows, so `/`, whitespace, control characters and path shapes must be impossible
# by charset — two different (node, slot) pairs can then never render the same
# principal, and no host path can ride in on a provisioned identity.
_IDENTITY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$")


def _identity_ok(*values):
    return all(isinstance(value, str) and _IDENTITY_RE.match(value)
               for value in values)

# Bound on the full-board scans the lifecycle computations need (snapshot compile, claim
# expiry, `active_only` filtering). A trial beyond this is a deployment problem, not a
# silent truncation: the scan is deterministic and the bound is documented, not hidden.
SCAN_LIMIT = 50_000
DEFAULT_LIST_LIMIT = 50
MAX_LIST_LIMIT = 200
SEARCH_LIMIT = 50
MAX_SEARCH_LIMIT = 200


def _utcnow():
    return datetime.now(timezone.utc)


def _iso(value):
    return value.isoformat()


def _like_escape(text):
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


_SCHEMA_SQLITE = (
    """CREATE TABLE IF NOT EXISTS board_trials(
         trial_id TEXT PRIMARY KEY,
         next_seq INTEGER NOT NULL DEFAULT 0,
         next_verdict_seq INTEGER NOT NULL DEFAULT 0)""",
    """CREATE TABLE IF NOT EXISTS board_posts(
         trial_id TEXT NOT NULL,
         seq INTEGER NOT NULL,
         ref TEXT NOT NULL,
         author TEXT NOT NULL,
         title TEXT NOT NULL,
         tags TEXT NOT NULL,
         body TEXT NOT NULL,
         body_bytes INTEGER NOT NULL,
         scope_key TEXT NOT NULL DEFAULT '',
         created_at TEXT NOT NULL,
         idem_key TEXT,
         UNIQUE(trial_id, seq),
         UNIQUE(trial_id, ref))""",
    # Idempotency is scoped to the authenticated principal (mentor r2): two workers may
    # legitimately reuse the same key string without colliding. NULL idem_keys never
    # conflict in either engine.
    """CREATE UNIQUE INDEX IF NOT EXISTS board_posts_idem
         ON board_posts(trial_id, author, idem_key)""",
    """CREATE INDEX IF NOT EXISTS board_posts_scope
         ON board_posts(trial_id, scope_key, seq)""",
    """CREATE TABLE IF NOT EXISTS board_tokens(
         token_hash TEXT PRIMARY KEY,
         trial_id TEXT NOT NULL,
         node_id TEXT NOT NULL,
         slot_id TEXT NOT NULL,
         generation INTEGER NOT NULL,
         scopes TEXT NOT NULL,
         expires_at TEXT NOT NULL,
         revoked INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS board_audit(
         audit_seq INTEGER PRIMARY KEY AUTOINCREMENT,
         at TEXT NOT NULL,
         trial_id TEXT,
         node_id TEXT,
         slot_id TEXT,
         generation INTEGER,
         method TEXT NOT NULL,
         path TEXT NOT NULL,
         status INTEGER NOT NULL,
         post_ref TEXT)""",
    """CREATE TABLE IF NOT EXISTS board_verdicts(
         trial_id TEXT NOT NULL,
         verdict_seq INTEGER NOT NULL,
         branch TEXT NOT NULL,
         head_sha TEXT NOT NULL,
         result TEXT NOT NULL,
         at TEXT NOT NULL,
         UNIQUE(trial_id, verdict_seq))""",
    """CREATE TABLE IF NOT EXISTS board_claim_expirations(
         trial_id TEXT NOT NULL,
         ref TEXT NOT NULL,
         reason TEXT NOT NULL,
         expired_at TEXT NOT NULL,
         PRIMARY KEY(trial_id, ref))""",
)

_SCHEMA_POSTGRES = (
    """CREATE TABLE IF NOT EXISTS board_trials(
         trial_id TEXT PRIMARY KEY,
         next_seq BIGINT NOT NULL DEFAULT 0,
         next_verdict_seq BIGINT NOT NULL DEFAULT 0)""",
    """CREATE TABLE IF NOT EXISTS board_posts(
         trial_id TEXT NOT NULL,
         seq BIGINT NOT NULL,
         ref TEXT NOT NULL,
         author TEXT NOT NULL,
         title TEXT NOT NULL,
         tags TEXT NOT NULL,
         body TEXT NOT NULL,
         body_bytes INTEGER NOT NULL,
         scope_key TEXT NOT NULL DEFAULT '',
         created_at TEXT NOT NULL,
         idem_key TEXT,
         UNIQUE(trial_id, seq),
         UNIQUE(trial_id, ref))""",
    """CREATE UNIQUE INDEX IF NOT EXISTS board_posts_idem
         ON board_posts(trial_id, author, idem_key)""",
    """CREATE INDEX IF NOT EXISTS board_posts_scope
         ON board_posts(trial_id, scope_key, seq)""",
    # §3.1.2: production search is substring-capable over title OR body OR tags, so the
    # trigram GIN index covers exactly the concatenation those OR predicates scan —
    # `tags` is stored as a JSON array literal, whose quoted members still trigram-match.
    "CREATE EXTENSION IF NOT EXISTS pg_trgm",
    """CREATE INDEX IF NOT EXISTS board_posts_trgm
         ON board_posts USING gin ((title || ' ' || body || ' ' || tags) gin_trgm_ops)""",
    """CREATE TABLE IF NOT EXISTS board_tokens(
         token_hash TEXT PRIMARY KEY,
         trial_id TEXT NOT NULL,
         node_id TEXT NOT NULL,
         slot_id TEXT NOT NULL,
         generation INTEGER NOT NULL,
         scopes TEXT NOT NULL,
         expires_at TEXT NOT NULL,
         revoked INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS board_audit(
         audit_seq BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
         at TEXT NOT NULL,
         trial_id TEXT,
         node_id TEXT,
         slot_id TEXT,
         generation INTEGER,
         method TEXT NOT NULL,
         path TEXT NOT NULL,
         status INTEGER NOT NULL,
         post_ref TEXT)""",
    """CREATE TABLE IF NOT EXISTS board_verdicts(
         trial_id TEXT NOT NULL,
         verdict_seq BIGINT NOT NULL,
         branch TEXT NOT NULL,
         head_sha TEXT NOT NULL,
         result TEXT NOT NULL,
         at TEXT NOT NULL,
         UNIQUE(trial_id, verdict_seq))""",
    """CREATE TABLE IF NOT EXISTS board_claim_expirations(
         trial_id TEXT NOT NULL,
         ref TEXT NOT NULL,
         reason TEXT NOT NULL,
         expired_at TEXT NOT NULL,
         PRIMARY KEY(trial_id, ref))""",
)

class BoardStore:
    """Serialized DB-API access; one connection guarded by a lock (D-level scale)."""

    dialect = "sqlite"
    _schema = _SCHEMA_SQLITE

    def __init__(self, connect):
        """`connect` is a zero-arg callable returning a DB-API connection.

        The connection must be in autocommit mode: sqlite via
        `sqlite3.connect(path, isolation_level=None)`, psycopg via
        `psycopg.connect(dsn, autocommit=True)`. Transactions are explicit SQL
        (`BEGIN IMMEDIATE` on SQLite, plain `BEGIN` on Postgres where the
        `UPDATE ... RETURNING` row lock does the serialization).
        """
        self._connect = connect
        self._lock = threading.RLock()
        self._conn = connect()
        try:
            self._conn.isolation_level = None
        except (AttributeError, TypeError):
            pass
        self._migrate()

    # -- plumbing ---------------------------------------------------------------------

    def _sql(self, statement):
        if self.dialect == "sqlite":
            return statement
        return statement.replace("?", "%s")

    def _execute(self, statement, params=()):
        return self._conn.execute(self._sql(statement), tuple(params))

    def _begin(self):
        self._execute("BEGIN IMMEDIATE" if self.dialect == "sqlite" else "BEGIN")

    def _commit(self):
        self._conn.commit()

    def _rollback(self):
        self._conn.rollback()

    def _migrate(self):
        with self._lock:
            for statement in self._schema:
                self._conn.execute(statement)
            self._conn.commit()

    def close(self):
        with self._lock:
            self._conn.close()

    def ping(self):
        with self._lock:
            self._execute("SELECT 1").fetchone()
        return True

    # -- posts ------------------------------------------------------------------------

    def _post_from_row(self, row, with_body):
        # Row order follows _POST_SELECT/_META_SELECT: trial_id, seq, ref, author,
        # title, tags, then body, body_bytes, created_at (full) or body_bytes,
        # created_at (metadata).
        tags = []
        try:
            tags = json.loads(row[5])
        except (TypeError, ValueError):
            tags = []
        post = {
            "trialId": row[0],
            "seq": row[1],
            "ref": row[2],
            "author": row[3],
            "title": row[4],
            "tags": tags if isinstance(tags, list) else [],
            "createdAt": row[8] if with_body else row[7],
        }
        if with_body:
            post["body"] = row[6]
            post["bodyBytes"] = row[7]
        else:
            post["bodyBytes"] = row[6]
        return post

    _POST_SELECT = ("trial_id, seq, ref, author, title, tags, body, body_bytes,"
                    " created_at")
    _META_SELECT = ("trial_id, seq, ref, author, title, tags, body_bytes,"
                    " created_at")

    def create_post(self, trial_id, *, author, title, tags, body, idem_key,
                    scope_key, now=None):
        """Insert one post, or replay the existing one for (trial, author, idem_key).

        Returns (post_dict_with_body, replayed: bool). Sequence allocation and the
        insert share one transaction; the unique indexes make a concurrent replay
        safe — the loser re-reads the winner's row instead of double-posting.
        """
        now = now or _utcnow()
        created_at = _iso(now)
        body_bytes = len(body.encode("utf-8"))
        tags_json = json.dumps(list(tags), separators=(",", ":"))
        with self._lock:
            if idem_key:
                row = self._execute(
                    "SELECT %s FROM board_posts WHERE trial_id=? AND author=?"
                    " AND idem_key=?" % self._POST_SELECT,
                    (trial_id, author, idem_key)).fetchone()
                if row:
                    return self._post_from_row(row, True), True
            try:
                self._begin()
                self._execute(
                    "INSERT INTO board_trials(trial_id) VALUES(?)"
                    " ON CONFLICT(trial_id) DO NOTHING",
                    (trial_id,))
                seq_row = self._execute(
                    "UPDATE board_trials SET next_seq = next_seq + 1"
                    " WHERE trial_id=? RETURNING next_seq", (trial_id,)).fetchone()
                seq = int(seq_row[0])
                ref = "post_%06d" % seq
                self._execute(
                    "INSERT INTO board_posts(trial_id, seq, ref, author, title,"
                    " tags, body, body_bytes, scope_key, created_at, idem_key)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (trial_id, seq, ref, author, title, tags_json, body,
                     body_bytes, scope_key, created_at, idem_key))
                self._commit()
            except Exception:
                self._rollback()
                if idem_key:
                    row = self._execute(
                        "SELECT %s FROM board_posts WHERE trial_id=? AND author=?"
                        " AND idem_key=?" % self._POST_SELECT,
                        (trial_id, author, idem_key)).fetchone()
                    if row:
                        return self._post_from_row(row, True), True
                raise
            row = self._execute(
                "SELECT %s FROM board_posts WHERE trial_id=? AND ref=?"
                % self._POST_SELECT, (trial_id, ref)).fetchone()
            return self._post_from_row(row, True), False

    def get_post(self, trial_id, ref):
        with self._lock:
            row = self._execute(
                "SELECT %s FROM board_posts WHERE trial_id=? AND ref=?"
                % self._POST_SELECT, (trial_id, ref)).fetchone()
        return self._post_from_row(row, True) if row else None

    def list_posts(self, trial_id, *, tag=None, scope_prefix=None, since_seq=0,
                   limit=DEFAULT_LIST_LIMIT):
        """One metadata page: {posts, nextSince, hasMore, highWater}.

        `nextSince` is the highest seq *examined*, so a caller that filters further
        client-side can never wedge the cursor. `hasMore` is computed from a
        limit+1 probe row, never from a guess.
        """
        limit = max(1, min(int(limit), MAX_LIST_LIMIT))
        clauses = ["trial_id=?", "seq>?"]
        params = [trial_id, int(since_seq)]
        if tag:
            clauses.append("tags LIKE ? ESCAPE '\\'")
            params.append('%"' + _like_escape(tag) + '"%')
        if scope_prefix:
            clauses.append("scope_key LIKE ? ESCAPE '\\'")
            params.append(_like_escape(scope_prefix.lower()) + "%")
        sql = ("SELECT %s FROM board_posts WHERE %s ORDER BY seq LIMIT ?"
               % (self._META_SELECT, " AND ".join(clauses)))
        with self._lock:
            rows = self._execute(sql, params + [limit + 1]).fetchall()
            high = self._execute(
                "SELECT COALESCE(MAX(seq),0) FROM board_posts WHERE trial_id=?",
                (trial_id,)).fetchone()[0]
        has_more = len(rows) > limit
        rows = rows[:limit]
        posts = [self._post_from_row(row, False) for row in rows]
        next_since = rows[-1][1] if rows else int(since_seq)
        if has_more and not rows:
            next_since = int(since_seq)
        return {"posts": posts, "nextSince": next_since, "hasMore": has_more,
                "highWater": int(high)}

    def search_posts(self, trial_id, query, *, scope_prefix=None,
                     limit=SEARCH_LIMIT):
        """Keyword search over title/body/tags; most recent matches first."""
        limit = max(1, min(int(limit), MAX_SEARCH_LIMIT))
        clauses = ["trial_id=?", "(title LIKE ? ESCAPE '\\'"
                   " OR body LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')"]
        params = [trial_id] + ["%" + _like_escape(query) + "%"] * 3
        if scope_prefix:
            clauses.append("scope_key LIKE ? ESCAPE '\\'")
            params.append(_like_escape(scope_prefix.lower()) + "%")
        like = "ILIKE" if self.dialect != "sqlite" else "LIKE"
        sql = ("SELECT %s FROM board_posts WHERE %s"
               " ORDER BY seq DESC LIMIT ?" % (self._META_SELECT,
                                              " AND ".join(clauses)))
        sql = sql.replace(" LIKE ? ESCAPE", " " + like + " ? ESCAPE")
        with self._lock:
            rows = self._execute(sql, params + [limit]).fetchall()
        return [self._post_from_row(row, False) for row in rows]

    def iter_posts(self, trial_id, *, limit=SCAN_LIMIT):
        """Every stored post as a full wire dict, seq-ascending, capped at `limit`."""
        with self._lock:
            rows = self._execute(
                "SELECT %s FROM board_posts WHERE trial_id=? ORDER BY seq LIMIT ?"
                % self._POST_SELECT, (trial_id, limit)).fetchall()
        return [self._post_from_row(row, True) for row in rows]

    def counts(self, trial_id):
        """{"posts": n, "verdicts": n} — lets callers detect a scan-limit overflow
        instead of silently computing lifecycle state over a truncated prefix."""
        with self._lock:
            posts = self._execute(
                "SELECT COUNT(*) FROM board_posts WHERE trial_id=?",
                (trial_id,)).fetchone()[0]
            verdicts = self._execute(
                "SELECT COUNT(*) FROM board_verdicts WHERE trial_id=?",
                (trial_id,)).fetchone()[0]
        return {"posts": int(posts), "verdicts": int(verdicts)}

    # -- verdicts (internal store input; the Merge Train is a C2 producer) --------------

    def record_verdict(self, trial_id, *, branch, head_sha, result, at,
                       now=None):
        """Record one merge verdict row; idempotent on (trial, verdict_seq).

        `verdict_seq` comes from the same atomic per-trial counter pattern as posts, on
        its own column so verdict intake never consumes post sequence numbers.
        """
        now = now or _utcnow()
        with self._lock:
            try:
                self._begin()
                self._execute(
                    "INSERT INTO board_trials(trial_id) VALUES(?)"
                    " ON CONFLICT(trial_id) DO NOTHING", (trial_id,))

                seq_row = self._execute(
                    "UPDATE board_trials SET next_verdict_seq = next_verdict_seq + 1"
                    " WHERE trial_id=? RETURNING next_verdict_seq",
                    (trial_id,)).fetchone()
                vseq = int(seq_row[0])
                self._execute(
                    "INSERT INTO board_verdicts(trial_id, verdict_seq, branch,"
                    " head_sha, result, at) VALUES(?,?,?,?,?,?)",
                    (trial_id, vseq, branch, head_sha, result, at))
                self._commit()
            except Exception:
                self._rollback()
                raise
        return {"trialId": trial_id, "verdictSeq": vseq, "branch": branch,
                "headSha": head_sha, "result": result, "at": at}

    def verdicts(self, trial_id, *, limit=SCAN_LIMIT):
        with self._lock:
            rows = self._execute(
                "SELECT branch, head_sha, result, at FROM board_verdicts"
                " WHERE trial_id=? ORDER BY verdict_seq LIMIT ?",
                (trial_id, limit)).fetchall()
        return [{"branch": r[0], "headSha": r[1], "result": r[2], "at": r[3]}
                for r in rows]

    # -- claim expiry markers ---------------------------------------------------------

    def record_expirations(self, trial_id, expirations, *, now=None):
        """INSERT OR IGNORE-style upsert of {ref: reason} markers; returns new count."""
        now = now or _utcnow()
        expired_at = _iso(now)
        added = 0
        with self._lock:
            for ref, reason in expirations.items():
                if self.dialect == "sqlite":
                    cur = self._execute(
                        "INSERT OR IGNORE INTO board_claim_expirations"
                        "(trial_id, ref, reason, expired_at) VALUES(?,?,?,?)",
                        (trial_id, ref, reason, expired_at))
                else:
                    cur = self._execute(
                        "INSERT INTO board_claim_expirations"
                        "(trial_id, ref, reason, expired_at) VALUES(?,?,?,?)"
                        " ON CONFLICT (trial_id, ref) DO NOTHING",
                        (trial_id, ref, reason, expired_at))
                added += cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0
            self._conn.commit()
        return added

    # -- tokens ------------------------------------------------------------------------

    @staticmethod
    def _token_hash(raw):
        import hashlib
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def mint_token(self, trial_id, *, node_id, slot_id, generation, scopes,
                   ttl_seconds=DEFAULT_TOKEN_TTL_SECONDS, now=None):
        """Create a short-lived bearer token; returns the raw secret exactly once.

        Only the sha256 is stored. `scopes` is a subset of TOKEN_SCOPES; the raw
        token is returned to the caller (provisioning writes it to a 0600 file) and
        is never logged or persisted.
        """
        now = now or _utcnow()
        if not _identity_ok(trial_id, node_id, slot_id):
            raise ValueError("token identity outside logical charset")
        generation = int(generation)
        if generation < 0:
            raise ValueError("token generation out of range")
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
                "INSERT INTO board_tokens(token_hash, trial_id, node_id, slot_id,"
                " generation, scopes, expires_at, revoked, created_at)"
                " VALUES(?,?,?,?,?,?,?,0,?)",
                (self._token_hash(raw), trial_id, node_id, slot_id, generation,
                 json.dumps(sorted(set(scopes))), _iso(expires), _iso(now)))
            self._conn.commit()
        return raw

    def resolve_token(self, raw, *, now=None):
        """The token's logical identity, or None when unknown/expired/revoked."""
        if not isinstance(raw, str) or not raw.strip():
            return None
        now = now or _utcnow()
        with self._lock:
            row = self._execute(
                "SELECT trial_id, node_id, slot_id, generation, scopes,"
                " expires_at, revoked FROM board_tokens WHERE token_hash=?",
                (self._token_hash(raw.strip()),)).fetchone()
        if not row or row[6]:
            return None
        try:
            expires = datetime.fromisoformat(row[5])
        except ValueError:
            return None
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        if now >= expires:
            return None
        try:
            scopes = json.loads(row[4])
        except ValueError:
            return None
        # Defensive re-validation: a row that bypassed mint_token (direct SQL,
        # an older build) must never yield an identity that could smuggle a
        # path or an ambiguous principal into author/audit (mentor narrow cycle).
        try:
            generation = int(row[3])
        except (TypeError, ValueError):
            return None
        if not _identity_ok(row[0], row[1], row[2]) or generation < 0:
            return None
        return {"trialId": row[0], "nodeId": row[1], "slotId": row[2],
                "generation": generation, "scopes": scopes if isinstance(scopes, list)
                else []}

    def revoke_token(self, raw):
        with self._lock:
            cur = self._execute(
                "UPDATE board_tokens SET revoked=1 WHERE token_hash=?",
                (self._token_hash(raw.strip()),))
            self._conn.commit()
        return bool(cur.rowcount)

    # -- audit -------------------------------------------------------------------------

    def audit(self, *, at, trial_id, identity, method, path, status, post_ref=None):
        with self._lock:
            self._execute(
                "INSERT INTO board_audit(at, trial_id, node_id, slot_id,"
                " generation, method, path, status, post_ref)"
                " VALUES(?,?,?,?,?,?,?,?,?)",
                (_iso(at), trial_id,
                 identity.get("nodeId") if identity else None,
                 identity.get("slotId") if identity else None,
                 identity.get("generation") if identity else None,
                 method, path, int(status), post_ref))
            self._conn.commit()

    def audit_rows(self, trial_id=None, *, limit=1000):
        clauses, params = [], []
        if trial_id:
            clauses.append("trial_id=?")
            params.append(trial_id)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        with self._lock:
            rows = self._execute(
                "SELECT at, trial_id, node_id, slot_id, generation, method, path,"
                " status, post_ref FROM board_audit%s ORDER BY audit_seq DESC LIMIT ?"
                % where, params + [int(limit)]).fetchall()
        return [{"at": r[0], "trialId": r[1], "nodeId": r[2], "slotId": r[3],
                 "generation": r[4], "method": r[5], "path": r[6], "status": r[7],
                 "postRef": r[8]} for r in rows]


class PostgresStore(BoardStore):
    """Production dialect: psycopg-style `%s` placeholders, ILIKE + pg_trgm, BIGINT ids.

    Untested against a live server in this repository (stdlib-only, no driver); the
    dialect surface is pinned by `test_peer_remote_board` string-level checks and the
    SQLite path carries the behavioural contract.
    """

    dialect = "postgres"
    _schema = _SCHEMA_POSTGRES


def open_sqlite(path):
    """A SQLite-backed store at `path` (`:memory:` works for tests).

    `check_same_thread=False` because the HTTP server hands requests to worker
    threads; the store's own lock is the serialization, and SQLite serializes
    writers internally anyway.
    """
    return BoardStore(lambda: sqlite3.connect(str(path), isolation_level=None,
                                              check_same_thread=False))


def open_postgres(connect, dsn):
    """A Postgres-backed store over a caller-supplied DB-API connect factory.

    `connect` must return a connection in autocommit mode (e.g.
    `lambda: psycopg.connect(dsn, autocommit=True)`); the store issues explicit
    BEGIN/COMMIT around multi-statement writes.
    """
    return PostgresStore(lambda: connect(dsn))
