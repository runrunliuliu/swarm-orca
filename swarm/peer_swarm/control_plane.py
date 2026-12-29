"""Thin Global Control Plane for multi-host Peer Swarm trials (issue #666 / C3).

This is deliberately *not* a scheduler and not a Board: it owns only the cluster
bookkeeping the node agents cannot own locally — trial manifests, node leases,
slot assignment, stop broadcast and the §4.2-clean cluster summary. Every wire
payload and every persisted row passes `center_contract.assert_center_contract`
before it is stored or returned, so executor-private handles and host paths have
no spelling here.

Storage is stdlib SQLite (`open_sqlite`); artifact bytes live under
`archive_dir/<trialId>/<nodeId>/<name>` with the same sha256 read-back rule the
rest of the evidence chain uses. Time is epoch seconds inside the store and ISO
strings on the wire.
"""

import hashlib
import json
import re
import secrets
import sqlite3
import threading
import urllib.parse
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from coordinator_io import canonical, digest, write_new

from .center_contract import assert_center_contract
from .errors import Refusal, refuse

SCHEMA_VERSION = 1
API_PREFIX = "/v1/trials/"
HEALTHZ_PATHS = ("/healthz", "/v1/healthz")
DEFAULT_LEASE_TIMEOUT_MS = 90_000
DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000
DEFAULT_TOKEN_TTL_SECONDS = 24 * 3600
MAX_REQUEST_BYTES = 16 << 20
MAX_MANIFEST_SLOTS = 64
MAX_CAPACITY_SLOTS = 64
MAX_ARTIFACT_BYTES = 8 << 20

_TRIAL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_NODE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_ARTIFACT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_SCOPES = ("node", "operator", "service")

_MANIFEST_FIELDS = ("slots", "leaseTimeoutMs", "heartbeatIntervalMs", "budget")
_SLOT_FIELDS = ("slotId", "memberIndexes")
_BUDGET_FIELDS = ("maxTokens", "usedTokens", "coverage")


class ControlPlaneStore:
    """SQLite bookkeeping for one control-plane database."""

    def __init__(self, connection):
        self._conn = connection
        self._conn.row_factory = sqlite3.Row
        self.lock = threading.RLock()
        self._conn.execute("PRAGMA foreign_keys=ON")
        self._migrate()

    @classmethod
    def open_sqlite(cls, path):
        connection = sqlite3.connect(str(path), check_same_thread=False)
        return cls(connection)

    @classmethod
    def open_memory(cls):
        return cls(sqlite3.connect(":memory:", check_same_thread=False))

    def close(self):
        self._conn.close()

    def ping(self):
        return self._conn.execute("SELECT 1").fetchone()[0] == 1

    def _migrate(self):
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS cp_trials(
                trial_id TEXT PRIMARY KEY,
                manifest TEXT NOT NULL,
                stop TEXT,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cp_nodes(
                trial_id TEXT NOT NULL,
                node_id TEXT NOT NULL,
                capacity_slots INTEGER NOT NULL,
                state TEXT NOT NULL,
                overview TEXT,
                registered_at REAL NOT NULL,
                last_heartbeat_at REAL,
                PRIMARY KEY(trial_id, node_id)
            );
            CREATE TABLE IF NOT EXISTS cp_assignments(
                trial_id TEXT NOT NULL,
                slot_id TEXT NOT NULL,
                node_id TEXT NOT NULL,
                member_indexes TEXT NOT NULL,
                state TEXT NOT NULL,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL,
                PRIMARY KEY(trial_id, slot_id)
            );
            CREATE TABLE IF NOT EXISTS cp_tokens(
                token_sha256 TEXT PRIMARY KEY,
                trial_id TEXT NOT NULL,
                node_id TEXT NOT NULL,
                scopes TEXT NOT NULL,
                expires_at REAL NOT NULL,
                revoked INTEGER NOT NULL DEFAULT 0,
                created_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cp_budget(
                trial_id TEXT PRIMARY KEY,
                used_tokens REAL,
                max_tokens REAL,
                coverage TEXT,
                updated_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cp_artifacts(
                trial_id TEXT NOT NULL,
                node_id TEXT NOT NULL,
                name TEXT NOT NULL,
                sha256 TEXT NOT NULL,
                size INTEGER NOT NULL,
                uploaded_at REAL NOT NULL,
                PRIMARY KEY(trial_id, node_id, name)
            );
            CREATE TABLE IF NOT EXISTS cp_events(
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                trial_id TEXT NOT NULL,
                node_id TEXT,
                code TEXT NOT NULL,
                slot_id TEXT,
                generation INTEGER,
                details TEXT NOT NULL,
                created_at REAL NOT NULL
            );
            CREATE INDEX IF NOT EXISTS cp_events_trial ON cp_events(trial_id, seq);
            """
        )
        self._conn.commit()

    # -- trials -----------------------------------------------------------------

    def register_trial(self, trial_id, manifest, *, now):
        encoded = canonical(manifest).decode("utf-8")
        row = self._conn.execute(
            "SELECT manifest FROM cp_trials WHERE trial_id=?", (trial_id,)).fetchone()
        if row is not None:
            if row["manifest"] != encoded:
                raise ValueError("trial manifest conflict")
            return {"trialId": trial_id, "replayed": True}
        self._conn.execute(
            "INSERT INTO cp_trials(trial_id, manifest, stop, created_at, updated_at)"
            " VALUES(?,?,?,?,?)", (trial_id, encoded, None, now, now))
        self._conn.commit()
        return {"trialId": trial_id, "replayed": False}

    def get_trial(self, trial_id):
        row = self._conn.execute(
            "SELECT * FROM cp_trials WHERE trial_id=?", (trial_id,)).fetchone()
        if row is None:
            return None
        return {"trialId": row["trial_id"], "manifest": json.loads(row["manifest"]),
                "stop": json.loads(row["stop"]) if row["stop"] else None,
                "createdAt": row["created_at"], "updatedAt": row["updated_at"]}

    def request_stop(self, trial_id, *, reason, source, now):
        stop = {"reason": reason, "source": source,
                "at": _iso(now)}
        self._conn.execute(
            "UPDATE cp_trials SET stop=?, updated_at=? WHERE trial_id=?",
            (canonical(stop).decode("utf-8"), now, trial_id))
        self._event(trial_id, code="stop_requested", details={"reason": reason,
                                                            "source": source}, now=now)
        self._conn.commit()
        return stop

    # -- tokens -----------------------------------------------------------------

    def mint_token(self, *, trial_id, node_id="*", scopes, ttl_seconds,
                   now):
        wildcard = trial_id == "*" and node_id == "*"
        if not wildcard and not _TRIAL_RE.match(trial_id or ""):
            raise ValueError("trial id invalid")
        if node_id == "*" and trial_id != "*":
            raise ValueError("wildcard node requires wildcard trial")
        if node_id != "*" and not _NODE_RE.match(node_id or ""):
            raise ValueError("node id invalid")
        clean = []
        for scope in scopes or []:
            if scope not in _SCOPES:
                raise ValueError("scope unsupported: %s" % scope)
            if scope not in clean:
                clean.append(scope)
        if not clean:
            raise ValueError("at least one scope required")
        if "node" in clean and (trial_id == "*" or node_id == "*"):
            raise ValueError("node scope requires a bound trial and node")
        raw = secrets.token_urlsafe(32)
        self._conn.execute(
            "INSERT INTO cp_tokens(token_sha256, trial_id, node_id, scopes,"
            " expires_at, revoked, created_at) VALUES(?,?,?,?,?,0,?)",
            (hashlib.sha256(raw.encode("utf-8")).hexdigest(), trial_id,
             node_id, ",".join(clean), now + float(ttl_seconds), now))
        self._conn.commit()
        return raw

    def resolve_token(self, token, *, now):
        if not isinstance(token, str) or not token:
            return None
        row = self._conn.execute(
            "SELECT * FROM cp_tokens WHERE token_sha256=?",
            (hashlib.sha256(token.encode("utf-8")).hexdigest(),)).fetchone()
        if row is None or row["revoked"] or row["expires_at"] <= now:
            return None
        return {"trialId": row["trial_id"], "nodeId": row["node_id"],
                "scopes": row["scopes"].split(","), "expiresAt": row["expires_at"]}

    # -- nodes and slots ---------------------------------------------------------

    def register_node(self, trial_id, node_id, capacity_slots, *, now):
        self._conn.execute(
            "INSERT INTO cp_nodes(trial_id,node_id,capacity_slots,state,overview,"
            " registered_at,last_heartbeat_at) VALUES(?,?,?,?,NULL,?,NULL)"
            " ON CONFLICT(trial_id,node_id) DO UPDATE SET"
            " capacity_slots=excluded.capacity_slots, state='online',"
            " registered_at=excluded.registered_at",
            (trial_id, node_id, int(capacity_slots), "online", now))
        self._conn.commit()
        return self.get_node(trial_id, node_id)

    def get_node(self, trial_id, node_id):
        row = self._conn.execute(
            "SELECT * FROM cp_nodes WHERE trial_id=? AND node_id=?",
            (trial_id, node_id)).fetchone()
        if row is None:
            return None
        return _node_row(row)

    def heartbeat(self, trial_id, node_id, overview, *, now):
        encoded = canonical(overview).decode("utf-8")
        self._conn.execute(
            "UPDATE cp_nodes SET state='online', overview=?, last_heartbeat_at=?"
            " WHERE trial_id=? AND node_id=?",
            (encoded, now, trial_id, node_id))
        self._conn.commit()

    def list_nodes(self, trial_id):
        rows = self._conn.execute(
            "SELECT * FROM cp_nodes WHERE trial_id=? ORDER BY node_id",
            (trial_id,)).fetchall()
        return [_node_row(row) for row in rows]

    def assign_slots(self, trial_id, node_id, capacity_slots, *, now,
                     lease_timeout_ms=DEFAULT_LEASE_TIMEOUT_MS):
        """Assign still-unclaimed manifest slots to `node_id`, up to capacity.

        A slot row is written once and never moves: a `lost` assignment stays lost
        so a node that comes back cannot silently take over work another node may
        still be doing. Re-registration therefore only tops up free slots.
        """
        trial = self.get_trial(trial_id)
        if trial is None:
            raise KeyError(trial_id)
        slots = (trial["manifest"].get("slots") or [])
        existing = self._conn.execute(
            "SELECT slot_id FROM cp_assignments WHERE trial_id=? AND node_id=?"
            " AND state='assigned'", (trial_id, node_id)).fetchall()
        taken = {row["slot_id"] for row in self._conn.execute(
            "SELECT slot_id FROM cp_assignments WHERE trial_id=?",
            (trial_id,)).fetchall()}
        mine = {row["slot_id"] for row in existing}
        free = capacity_slots - len(mine)
        if free > 0:
            for slot in slots:
                slot_id = slot.get("slotId")
                if free <= 0:
                    break
                if not isinstance(slot_id, str) or slot_id in taken:
                    continue
                indexes = [int(item) for item in slot.get("memberIndexes") or []]
                self._conn.execute(
                    "INSERT INTO cp_assignments(trial_id,slot_id,node_id,"
                    " member_indexes,state,created_at,updated_at)"
                    " VALUES(?,?,?,?, 'assigned', ?, ?)",
                    (trial_id, slot_id, node_id, canonical(indexes).decode("utf-8"),
                     now, now))
                taken.add(slot_id)
                mine.add(slot_id)
                free -= 1
        self._conn.commit()
        return self.node_slots(trial_id, node_id)

    def node_slots(self, trial_id, node_id, *, states=("assigned",)):
        rows = self._conn.execute(
            "SELECT * FROM cp_assignments WHERE trial_id=? AND node_id=?"
            " AND state IN (%s) ORDER BY slot_id"
            % ",".join("?" for _ in states),
            (trial_id, node_id, *states)).fetchall()
        return [{"slotId": row["slot_id"],
                 "memberIndexes": json.loads(row["member_indexes"]),
                 "state": row["state"]} for row in rows]

    def list_assignments(self, trial_id):
        rows = self._conn.execute(
            "SELECT * FROM cp_assignments WHERE trial_id=? ORDER BY slot_id",
            (trial_id,)).fetchall()
        return [{"slotId": row["slot_id"], "nodeId": row["node_id"],
                 "memberIndexes": json.loads(row["member_indexes"]),
                 "state": row["state"]} for row in rows]

    def sweep_lost(self, *, now, lease_timeout_ms=DEFAULT_LEASE_TIMEOUT_MS,
                   trial_id=None):
        """Mark nodes silent past the lease `lost`; release their booked slots as gaps."""
        cutoff = now - (float(lease_timeout_ms) / 1000.0)
        sql = ("SELECT * FROM cp_nodes WHERE state='online'"
               " AND COALESCE(last_heartbeat_at, registered_at) < ?")
        params = [cutoff]
        if trial_id is not None:
            sql += " AND trial_id=?"
            params.append(trial_id)
        rows = self._conn.execute(sql, params).fetchall()
        lost = []
        for row in rows:
            trial_id, node_id = row["trial_id"], row["node_id"]
            self._conn.execute(
                "UPDATE cp_nodes SET state='lost' WHERE trial_id=? AND node_id=?",
                (trial_id, node_id))
            slots = self._conn.execute(
                "SELECT slot_id FROM cp_assignments WHERE trial_id=? AND node_id=?"
                " AND state='assigned'", (trial_id, node_id)).fetchall()
            for slot in slots:
                self._conn.execute(
                    "UPDATE cp_assignments SET state='lost', updated_at=?"
                    " WHERE trial_id=? AND slot_id=?",
                    (now, trial_id, slot["slot_id"]))
                self._event(trial_id, node_id=node_id, code="node_lost",
                            slot_id=slot["slot_id"], now=now)
            self._event(trial_id, node_id=node_id, code="node_marked_lost",
                        details={"releasedSlots": len(slots)}, now=now)
            lost.append({"trialId": trial_id, "nodeId": node_id,
                         "releasedSlots": len(slots)})
        self._conn.commit()
        return lost

    # -- budget / artifacts / events ----------------------------------------------

    def record_budget(self, trial_id, *, used_tokens, max_tokens, coverage, now):
        self._conn.execute(
            "INSERT INTO cp_budget(trial_id,used_tokens,max_tokens,coverage,updated_at)"
            " VALUES(?,?,?,?,?) ON CONFLICT(trial_id) DO UPDATE SET"
            " used_tokens=excluded.used_tokens, max_tokens=excluded.max_tokens,"
            " coverage=excluded.coverage, updated_at=excluded.updated_at",
            (trial_id, used_tokens, max_tokens, coverage, now))
        self._conn.commit()

    def get_budget(self, trial_id):
        row = self._conn.execute(
            "SELECT * FROM cp_budget WHERE trial_id=?", (trial_id,)).fetchone()
        if row is None:
            return None
        return {"usedTokens": row["used_tokens"], "maxTokens": row["max_tokens"],
                "coverage": row["coverage"], "updatedAt": row["updated_at"]}

    def put_artifact(self, trial_id, node_id, name, sha256, size, *, now):
        self._conn.execute(
            "INSERT INTO cp_artifacts(trial_id,node_id,name,sha256,size,uploaded_at)"
            " VALUES(?,?,?,?,?,?) ON CONFLICT(trial_id,node_id,name) DO UPDATE SET"
            " sha256=excluded.sha256, size=excluded.size, uploaded_at=excluded.uploaded_at",
            (trial_id, node_id, name, sha256, int(size), now))
        self._conn.commit()

    def list_artifacts(self, trial_id):
        rows = self._conn.execute(
            "SELECT * FROM cp_artifacts WHERE trial_id=? ORDER BY node_id, name",
            (trial_id,)).fetchall()
        return [{"nodeId": row["node_id"], "path": row["name"],
                 "sha256": row["sha256"], "bytes": row["size"],
                 "uploadedAt": row["uploaded_at"]} for row in rows]

    def _event(self, trial_id, *, code, node_id=None, slot_id=None,
               generation=None, details=None, now):
        self._conn.execute(
            "INSERT INTO cp_events(trial_id,node_id,code,slot_id,generation,details,"
            " created_at) VALUES(?,?,?,?,?,?,?)",
            (trial_id, node_id, code, slot_id, generation,
             canonical(details or {}).decode("utf-8"), now))

    def events(self, trial_id):
        rows = self._conn.execute(
            "SELECT * FROM cp_events WHERE trial_id=? ORDER BY seq", (trial_id,)).fetchall()
        return [{"nodeId": row["node_id"], "code": row["code"],
                 "slotId": row["slot_id"], "generation": row["generation"],
                 "details": json.loads(row["details"]),
                 "createdAt": row["created_at"]} for row in rows]


def _iso(epoch):
    return datetime.fromtimestamp(float(epoch), timezone.utc).isoformat()


def _node_row(row):
    return {"trialId": row["trial_id"], "nodeId": row["node_id"],
            "capacitySlots": row["capacity_slots"], "state": row["state"],
            "overview": json.loads(row["overview"]) if row["overview"] else None,
            "registeredAt": row["registered_at"],
            "lastHeartbeatAt": row["last_heartbeat_at"]}


def _error(status, code, **details):
    return status, {"ok": False, "error": code, "details": details}


def _ok(payload, status=200):
    merged = {"ok": True}
    merged.update(payload)
    return status, merged


class ControlPlaneService:
    """Request handling for the node-agent control plane; transport-free for tests."""

    def __init__(self, store, *, archive_dir, clock=None,
                 default_lease_timeout_ms=DEFAULT_LEASE_TIMEOUT_MS,
                 default_heartbeat_interval_ms=DEFAULT_HEARTBEAT_INTERVAL_MS):
        self.store = store
        self.archive_dir = Path(archive_dir)
        self._clock = clock or (lambda: __import__("time").time())
        self.default_lease_timeout_ms = int(default_lease_timeout_ms)
        self.default_heartbeat_interval_ms = int(default_heartbeat_interval_ms)

    # -- dispatch ---------------------------------------------------------------

    def handle(self, method, path, query, headers, body):
        # ThreadingHTTPServer serves each request on its own thread; the store's
        # single sqlite connection is serialized here so store calls cannot interleave.
        with self.store.lock:
            return self._handle(method, path, query, headers, body)

    def _handle(self, method, path, query, headers, body):
        parsed = urllib.parse.urlsplit(path)
        route = parsed.path
        if isinstance(query, dict):
            query = urllib.parse.urlencode(query)
        params = urllib.parse.parse_qs(parsed.query or query or "",
                                       keep_blank_values=True)
        if route in HEALTHZ_PATHS and method == "GET":
            try:
                ready = bool(self.store.ping())
            except Exception:  # noqa: BLE001
                ready = False
            if ready:
                return _ok({"service": "swarm-control-plane",
                            "schemaVersion": SCHEMA_VERSION})
            return 503, {"ok": False, "error": "peer_cp_store_unavailable",
                         "details": {}}
        match = re.match(r"^/v1/trials/([^/]+)(/.*)?$", route)
        if not match:
            return _error(404, "peer_cp_route_unknown")
        trial_id = urllib.parse.unquote(match.group(1))
        rest = match.group(2) or ""
        if not _TRIAL_RE.match(trial_id):
            return _error(400, "peer_cp_param_invalid", field="trialId")

        identity, auth_status = self._authenticate(headers)
        if auth_status is not None:
            return auth_status
        try:
            return self._route(method, trial_id, rest, params, headers, body,
                               identity)
        except Refusal as refusal:
            return _error(400, refusal.code, **refusal.details)
        except (KeyError, ValueError) as error:
            return _error(409, "peer_cp_conflict", reason=str(error)[:200])
        except OSError as error:
            return _error(500, "peer_cp_io_error", reason=str(error)[:200])

    def _authenticate(self, headers):
        header = ""
        if isinstance(headers, dict):
            header = headers.get("Authorization") or headers.get("authorization") or ""
        elif headers is not None:
            getter = getattr(headers, "get", None)
            if getter:
                header = getter("Authorization") or getter("authorization") or ""
        token = header[7:].strip() if header.startswith("Bearer ") else ""
        identity = self.store.resolve_token(token, now=self._clock())
        if identity is None:
            return None, _error(401, "peer_cp_unauthorized")
        return identity, None

    @staticmethod
    def _has_scope(identity, *needed):
        scopes = set(identity.get("scopes") or [])
        return any(scope in scopes for scope in needed)

    @staticmethod
    def _trial_ok(identity, trial_id):
        return identity.get("trialId") in ("*", trial_id)

    def _route(self, method, trial_id, rest, params, headers, body, identity):
        if not self._trial_ok(identity, trial_id):
            return _error(403, "peer_cp_trial_mismatch")
        if method == "PUT" and rest == "":
            return self._register_trial(trial_id, body, identity)
        node_match = re.match(r"^/nodes/([^/]+)(/register|/heartbeat|/plan|/archive)?$",
                              rest)
        if node_match:
            node_id = urllib.parse.unquote(node_match.group(1))
            action = node_match.group(2) or ""
            if not _NODE_RE.match(node_id):
                return _error(400, "peer_cp_param_invalid", field="nodeId")
            if identity.get("nodeId") not in ("*", node_id):
                return _error(403, "peer_cp_node_mismatch")
            if method == "POST" and action == "/register":
                return self._register_node(trial_id, node_id, body, identity)
            if method == "GET" and action == "/plan":
                return self._node_plan(trial_id, node_id, identity)
            if method == "POST" and action == "/heartbeat":
                return self._heartbeat(trial_id, node_id, body, identity)
            if method == "PUT" and action == "/archive":
                return self._upload_archive(trial_id, node_id, params, body,
                                            identity)
        if method == "POST" and rest == "/stop":
            return self._stop(trial_id, body, identity)
        if method == "POST" and rest == "/budget":
            return self._budget(trial_id, body, identity)
        if method == "GET" and rest == "/summary":
            return self._summary(trial_id, identity)
        if method == "GET" and rest == "/nodes":
            return self._nodes(trial_id, identity)
        return _error(404, "peer_cp_route_unknown")

    # -- endpoints ---------------------------------------------------------------

    def _json_body(self, body, *, fields=None):
        if not isinstance(body, (bytes, bytearray)):
            return None, _error(400, "peer_cp_body_required")
        if len(body) > MAX_REQUEST_BYTES:
            return None, _error(413, "peer_cp_request_too_large",
                                limit=MAX_REQUEST_BYTES)
        try:
            document = json.loads(bytes(body).decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None, _error(400, "peer_cp_body_invalid_json")
        if not isinstance(document, dict):
            return None, _error(400, "peer_cp_body_invalid_json")
        if fields is not None:
            unknown = sorted(set(document) - set(fields))
            if unknown:
                return None, _error(400, "peer_cp_body_unknown_field",
                                    fieldCount=len(unknown))
        return document, None

    def _register_trial(self, trial_id, body, identity):
        if not self._has_scope(identity, "operator"):
            return _error(403, "peer_cp_scope_required", needed="operator")
        document, error = self._json_body(body, fields=_MANIFEST_FIELDS)
        if error:
            return error
        manifest = self._validate_manifest(document, trial_id)
        result = self.store.register_trial(trial_id, manifest, now=self._clock())
        return _ok(result, status=200 if result["replayed"] else 201)

    def _validate_manifest(self, document, trial_id):
        slots = document.get("slots")
        if not isinstance(slots, list) or not 1 <= len(slots) <= MAX_MANIFEST_SLOTS:
            refuse("peer_cp_manifest_invalid", field="slots",
                   reason="count_out_of_range")
        seen, indexes_seen = set(), set()
        clean_slots = []
        for index, raw in enumerate(slots):
            if not isinstance(raw, dict) or set(raw) - set(_SLOT_FIELDS):
                refuse("peer_cp_manifest_invalid", field="slots[%d]" % index,
                       reason="object_required")
            slot_id = raw.get("slotId")
            if not isinstance(slot_id, str) or not _NODE_RE.match(slot_id) \
                    or slot_id in seen:
                refuse("peer_cp_manifest_invalid", field="slots[%d].slotId" % index,
                       reason="slot_id_invalid")
            seen.add(slot_id)
            indexes = raw.get("memberIndexes")
            if not isinstance(indexes, list) or not indexes \
                    or len(indexes) > 64:
                refuse("peer_cp_manifest_invalid",
                       field="slots[%d].memberIndexes" % index,
                       reason="member_indexes_required")
            clean = []
            for item in indexes:
                if isinstance(item, bool) or not isinstance(item, int) \
                        or not 0 <= item <= 63 or item in indexes_seen:
                    refuse("peer_cp_manifest_invalid",
                           field="slots[%d].memberIndexes" % index,
                           reason="member_index_invalid")
                indexes_seen.add(item)
                clean.append(item)
            clean_slots.append({"slotId": slot_id, "memberIndexes": clean})
        manifest = {"schemaVersion": SCHEMA_VERSION, "trialId": trial_id,
                    "slots": clean_slots}
        lease = document.get("leaseTimeoutMs", self.default_lease_timeout_ms)
        heartbeat = document.get("heartbeatIntervalMs",
                                 self.default_heartbeat_interval_ms)
        for field, value, low, high in (
                ("leaseTimeoutMs", lease, 1_000, 3_600_000),
                ("heartbeatIntervalMs", heartbeat, 1_000, 300_000)):
            if isinstance(value, bool) or not isinstance(value, int) \
                    or not low <= value <= high:
                refuse("peer_cp_manifest_invalid", field=field,
                       reason="integer_out_of_range")
        manifest["leaseTimeoutMs"] = int(lease)
        manifest["heartbeatIntervalMs"] = int(heartbeat)
        budget = document.get("budget")
        if budget is not None:
            if not isinstance(budget, dict) or set(budget) - set(_BUDGET_FIELDS):
                refuse("peer_cp_manifest_invalid", field="budget",
                       reason="object_required")
            clean_budget = {}
            for field in ("maxTokens", "usedTokens"):
                if field not in budget:
                    continue
                value = budget[field]
                if value is None:
                    clean_budget[field] = None
                elif isinstance(value, bool) or not isinstance(value, (int, float)) \
                        or value < 0:
                    refuse("peer_cp_manifest_invalid", field="budget." + field,
                           reason="number_required")
                else:
                    clean_budget[field] = value
            coverage = budget.get("coverage")
            if coverage is not None and not isinstance(coverage, str):
                refuse("peer_cp_manifest_invalid", field="budget.coverage",
                       reason="string_required")
            if coverage is not None:
                clean_budget["coverage"] = coverage[:64]
            manifest["budget"] = clean_budget
        assert_center_contract(manifest, field="manifest")
        return manifest

    def _require_node_scope(self, identity):
        return self._has_scope(identity, "node")

    def _register_node(self, trial_id, node_id, body, identity):
        if not self._require_node_scope(identity):
            return _error(403, "peer_cp_scope_required", needed="node")
        if self.store.get_trial(trial_id) is None:
            return _error(404, "peer_cp_trial_unknown")
        document, error = self._json_body(body, fields=("capacitySlots", "planSha256"))
        if error:
            return error
        capacity = document.get("capacitySlots")
        if isinstance(capacity, bool) or not isinstance(capacity, int) \
                or not 1 <= capacity <= MAX_CAPACITY_SLOTS:
            return _error(400, "peer_cp_param_invalid", field="capacitySlots")
        plan_sha = document.get("planSha256")
        if plan_sha is not None and (not isinstance(plan_sha, str)
                                     or not _SHA256_RE.match(plan_sha)):
            return _error(400, "peer_cp_param_invalid", field="planSha256")
        now = self._clock()
        self.store.register_node(trial_id, node_id, capacity, now=now)
        manifest = self.store.get_trial(trial_id)["manifest"]
        slots = self.store.assign_slots(
            trial_id, node_id, capacity, now=now,
            lease_timeout_ms=manifest.get("leaseTimeoutMs",
                                          self.default_lease_timeout_ms))
        trial = self.store.get_trial(trial_id)
        return _ok({"nodeId": node_id, "capacitySlots": capacity,
                    "assignment": {"slots": slots},
                    "heartbeatIntervalMs": manifest.get(
                        "heartbeatIntervalMs", self.default_heartbeat_interval_ms),
                    "leaseTimeoutMs": manifest.get(
                        "leaseTimeoutMs", self.default_lease_timeout_ms),
                    "stop": trial["stop"]})

    def _node_plan(self, trial_id, node_id, identity):
        if not self._require_node_scope(identity):
            return _error(403, "peer_cp_scope_required", needed="node")
        slots = self.store.node_slots(trial_id, node_id)
        manifest = (self.store.get_trial(trial_id) or {}).get("manifest") or {}
        return _ok({"nodeId": node_id, "assignment": {"slots": slots},
                    "heartbeatIntervalMs": manifest.get(
                        "heartbeatIntervalMs", self.default_heartbeat_interval_ms),
                    "leaseTimeoutMs": manifest.get(
                        "leaseTimeoutMs", self.default_lease_timeout_ms)})

    def _overview(self, body):
        document, error = self._json_body(body)
        if error:
            return None, error
        try:
            # Gate the raw payload, not the projected subset: an executor-private
            # field or host path must refuse, never be silently dropped.
            assert_center_contract(document, field="overview")
        except Refusal as refusal:
            return None, _error(400, refusal.code, **refusal.details)
        overview = {"nodeId": document.get("nodeId"),
                    "state": document.get("state"),
                    "activeSlots": document.get("activeSlots"),
                    "totalGenerations": document.get("totalGenerations"),
                    "frozenSlots": document.get("frozenSlots"),
                    "slotIds": document.get("slotIds") or [],
                    "memBytes": document.get("memBytes"),
                    "diskFreeBytes": document.get("diskFreeBytes"),
                    "gaps": document.get("gaps") or []}
        try:
            assert_center_contract(overview, field="overview")
        except Refusal as refusal:
            return None, _error(400, refusal.code, **refusal.details)
        return overview, None

    def _heartbeat(self, trial_id, node_id, body, identity):
        if not self._require_node_scope(identity):
            return _error(403, "peer_cp_scope_required", needed="node")
        overview, error = self._overview(body)
        if error:
            return error
        if overview.get("nodeId") not in (None, node_id):
            return _error(400, "peer_cp_param_invalid", field="nodeId")
        now = self._clock()
        manifest = (self.store.get_trial(trial_id) or {}).get("manifest") or {}
        # The caller's own heartbeat is fresh evidence: record it before the lease
        # sweep so an active node is never marked lost by its own request.
        self.store.heartbeat(trial_id, node_id, overview, now=now)
        self.store.sweep_lost(
            now=now, trial_id=trial_id,
            lease_timeout_ms=manifest.get("leaseTimeoutMs",
                                          self.default_lease_timeout_ms))
        trial = self.store.get_trial(trial_id)
        return _ok({"nodeId": node_id, "stop": (trial or {}).get("stop")})

    def _upload_archive(self, trial_id, node_id, params, body, identity):
        if not self._require_node_scope(identity):
            return _error(403, "peer_cp_scope_required", needed="node")
        name = self._param(params, "path") or ""
        sha = self._param(params, "sha256") or ""
        if not _ARTIFACT_RE.match(name) or name in (".", ".."):
            return _error(400, "peer_cp_param_invalid", field="path")
        if not _SHA256_RE.match(sha):
            return _error(400, "peer_cp_param_invalid", field="sha256")
        if not isinstance(body, (bytes, bytearray)) or not body \
                or len(body) > MAX_ARTIFACT_BYTES:
            return _error(413, "peer_cp_artifact_too_large",
                          limit=MAX_ARTIFACT_BYTES)
        actual = hashlib.sha256(bytes(body)).hexdigest()
        if actual != sha:
            return _error(400, "peer_cp_artifact_hash_mismatch")
        target_dir = self.archive_dir / trial_id / node_id
        target = target_dir / name
        replayed = False
        try:
            target_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            if target.exists():
                if target.is_symlink() or not target.is_file() \
                        or hashlib.sha256(target.read_bytes()).hexdigest() != sha:
                    return _error(409, "peer_cp_artifact_conflict", path=name)
                replayed = True
            else:
                write_new(target, bytes(body))
                read_back = hashlib.sha256(target.read_bytes()).hexdigest()
                if read_back != sha:
                    return _error(500, "peer_cp_artifact_readback_mismatch",
                                  path=name)
        except OSError as error:
            return _error(500, "peer_cp_io_error", reason=str(error)[:200])
        self.store.put_artifact(trial_id, node_id, name, sha, len(body),
                                now=self._clock())
        return _ok({"nodeId": node_id, "path": name, "sha256": sha,
                    "bytes": len(body), "replayed": replayed},
                   status=200 if replayed else 201)

    def _stop(self, trial_id, body, identity):
        if not self._has_scope(identity, "operator", "service"):
            return _error(403, "peer_cp_scope_required", needed="operator")
        trial = self.store.get_trial(trial_id)
        if trial is None:
            return _error(404, "peer_cp_trial_unknown")
        if trial.get("stop") is not None:
            return _ok({"stop": trial["stop"], "replayed": True})
        document, error = self._json_body(body, fields=("reason", "source"))
        if error:
            return error
        reason = document.get("reason") or "manual_stop"
        source = document.get("source") or "operator"
        if not isinstance(reason, str) or not isinstance(source, str) \
                or len(reason) > 200 or len(source) > 64:
            return _error(400, "peer_cp_param_invalid", field="reason")
        stop = self.store.request_stop(trial_id, reason=reason, source=source,
                                       now=self._clock())
        return _ok({"stop": stop})

    def _budget(self, trial_id, body, identity):
        if not self._has_scope(identity, "operator", "service"):
            return _error(403, "peer_cp_scope_required", needed="service")
        trial = self.store.get_trial(trial_id)
        if trial is None:
            return _error(404, "peer_cp_trial_unknown")
        document, error = self._json_body(
            body, fields=("usedTokens", "maxTokens", "coverage"))
        if error:
            return error
        used = document.get("usedTokens")
        maximum = document.get("maxTokens")
        coverage = document.get("coverage")
        for field, value in (("usedTokens", used), ("maxTokens", maximum)):
            if value is not None and (isinstance(value, bool)
                                      or not isinstance(value, (int, float))
                                      or value < 0):
                return _error(400, "peer_cp_param_invalid", field=field)
        if coverage is not None and not isinstance(coverage, str):
            return _error(400, "peer_cp_param_invalid", field="coverage")
        now = self._clock()
        self.store.record_budget(trial_id, used_tokens=used,
                                 max_tokens=maximum,
                                 coverage=(coverage or "")[:64] or None, now=now)
        stop = trial.get("stop")
        if stop is None and isinstance(used, (int, float)) \
                and isinstance(maximum, (int, float)) \
                and maximum > 0 and used >= maximum:
            stop = self.store.request_stop(trial_id, reason="budget_exhausted",
                                           source="model_proxy", now=now)
        return _ok({"budget": self.store.get_budget(trial_id), "stop": stop})

    def _nodes(self, trial_id, identity):
        if not self._has_scope(identity, "operator", "service"):
            return _error(403, "peer_cp_scope_required", needed="operator")
        return _ok({"nodes": self.store.list_nodes(trial_id)})

    def _summary(self, trial_id, identity):
        if not self._has_scope(identity, "operator", "service"):
            return _error(403, "peer_cp_scope_required", needed="operator")
        trial = self.store.get_trial(trial_id)
        if trial is None:
            return _error(404, "peer_cp_trial_unknown")
        nodes = self.store.list_nodes(trial_id)
        assignments = self.store.list_assignments(trial_id)
        artifacts = self.store.list_artifacts(trial_id)
        events = self.store.events(trial_id)
        budget = self.store.get_budget(trial_id)
        node_rows = []
        for node in nodes:
            overview = node.get("overview") or {}
            node_slots = [row for row in assignments
                          if row["nodeId"] == node["nodeId"]]
            node_rows.append({
                "nodeId": node["nodeId"], "state": node["state"],
                "capacitySlots": node["capacitySlots"],
                "activeSlots": sum(1 for row in node_slots
                                   if row["state"] == "assigned"),
                "totalGenerations": overview.get("totalGenerations"),
                "frozenSlots": overview.get("frozenSlots"),
                "lastHeartbeatAt": (_iso(node["lastHeartbeatAt"])
                                    if node.get("lastHeartbeatAt") else None),
                "gaps": [{"code": event["code"], "slotId": event["slotId"],
                          "generation": event["generation"]}
                         for event in events if event["nodeId"] == node["nodeId"]]})
        slot_rows = [{"slotId": row["slotId"], "nodeId": row["nodeId"],
                      "state": row["state"]} for row in assignments]
        usage = self._cluster_usage(trial_id, artifacts, nodes)
        gaps = [{"code": event["code"], "nodeId": event["nodeId"],
                 "slotId": event["slotId"], "generation": event["generation"]}
                for event in events]
        document = {
            "schemaVersion": SCHEMA_VERSION,
            "kind": "peer_cluster_trial_summary",
            "trialId": trial_id,
            "state": ("stopped" if trial.get("stop") else
                      "running" if any(node["state"] == "online" for node in nodes)
                      else "idle"),
            "nodes": node_rows,
            "slots": slot_rows,
            "usage": usage,
            "budget": ({"usedTokens": budget.get("usedTokens"),
                        "maxTokens": budget.get("maxTokens"),
                        "coverage": budget.get("coverage")}
                       if budget else None),
            "stop": trial.get("stop"),
            "gaps": gaps,
            "archive": [{"nodeId": row["nodeId"], "path": row["path"],
                         "sha256": row["sha256"], "bytes": row["bytes"]}
                        for row in artifacts],
        }
        assert_center_contract(document, field="clusterSummary")
        return _ok({"summary": document})

    def _cluster_usage(self, trial_id, artifacts, nodes):
        tokens = 0
        known = 0
        rows = 0
        unknown = 0
        unreadable = 0
        covered = set()
        for artifact in artifacts:
            if artifact["path"] != "generations.v1.json":
                continue
            covered.add(artifact["nodeId"])
            target = self.archive_dir / trial_id / artifact["nodeId"] \
                / artifact["path"]
            try:
                document = json.loads(target.read_bytes().decode("utf-8"))
            except (OSError, UnicodeDecodeError, ValueError):
                unreadable += 1
                continue
            for row in document.get("generations") or []:
                rows += 1
                usage = row.get("usage") or {}
                value = usage.get("tokens")
                if isinstance(value, int) and not isinstance(value, bool):
                    known += 1
                    tokens += value
                else:
                    unknown += 1
        missing = [node["nodeId"] for node in nodes
                   if node["nodeId"] not in covered]
        lost = any(node["state"] == "lost" for node in nodes)
        degraded = bool(missing) or lost or unreadable > 0 or unknown > 0
        if rows == 0 or known == 0:
            return {"coverage": "unknown", "tokens": None, "generations": rows}
        return {"coverage": "partial" if degraded else "complete",
                "tokens": tokens, "generations": rows}

    @staticmethod
    def _param(params, name, default=None):
        values = params.get(name)
        if not values:
            return default
        return values[0]


class _Handler(BaseHTTPRequestHandler):
    server_version = "SwarmControlPlane/1"
    protocol_version = "HTTP/1.1"

    @property
    def _service(self):
        return self.server.service  # type: ignore[attr-defined]

    def _dispatch(self, method):
        raw_length = self.headers.get("Content-Length")
        length = 0
        framing_error = None
        if raw_length is None:
            length = 0
        else:
            try:
                length = int(raw_length)
            except (TypeError, ValueError):
                framing_error = _error(400, "peer_cp_request_invalid",
                                       reason="bad_content_length")
            else:
                if length < 0:
                    framing_error = _error(400, "peer_cp_request_invalid",
                                           reason="bad_content_length")
                elif length > MAX_REQUEST_BYTES:
                    framing_error = _error(413, "peer_cp_request_too_large",
                                           limit=MAX_REQUEST_BYTES)
        if framing_error is not None:
            self.close_connection = True
            status, payload = framing_error
        else:
            body = self.rfile.read(length) if length else b""
            try:
                status, payload = self._service.handle(
                    method, self.path, "", self.headers, body)
            except Exception:  # noqa: BLE001
                status, payload = _error(500, "peer_cp_internal_error")
        encoded = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        if method != "HEAD":
            self.wfile.write(encoded)

    def do_GET(self):  # noqa: N802
        self._dispatch("GET")

    def do_POST(self):  # noqa: N802
        self._dispatch("POST")

    def do_PUT(self):  # noqa: N802
        self._dispatch("PUT")

    def log_message(self, *args):  # noqa: D102
        pass


def make_server(service, host="127.0.0.1", port=0):
    server = ThreadingHTTPServer((host, port), _Handler)
    server.service = service  # type: ignore[attr-defined]
    return server
