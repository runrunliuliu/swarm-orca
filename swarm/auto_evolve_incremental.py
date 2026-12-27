"""Incremental discovery index for the auto-evolve live runner (issue #583, M2).

Daily-discovery §3: reuse decisions move *before* session parsing. This module
keeps a rebuildable SQLite index in the project-private state directory
(``<state-dir>/live/incremental/index.sqlite``) with four content-addressed
layers — source, parse (session rows / explicit files / ledger collects),
trajectory (normalized trace documents), detection (per detector id+version+
policy) and reproduction (baseline git verdicts). Every artifact key carries
the parser/detector/policy versions that produced it, so a single detector
upgrade recomputes only that detector and a parser upgrade only the affected
parses; branch advances re-evaluate only the affected baseline pairs.

Consistency contract:

* Single writer: one ``BEGIN IMMEDIATE`` transaction per execute run covers
  source-registry replacement, artifact inserts and the scan cursor. A crash
  rolls everything back; the next run redoes the batch — artifacts are
  content-addressed so nothing is counted twice.
* Dry-run opens the database ``mode=ro`` (or a null index when absent): zero
  writes, no schema creation, no cursor update. ``--full-scan`` bypasses the
  index and the legacy row cache entirely.
* Observation-only sessions never persist payloads at any layer: session-row,
  trace-doc and detection artifacts are written only for sources whose
  ``persist`` flag is set, and the skip reason is recorded in stats.
* Backfill is budgeted (``sources.backfillBudget``): sources needing fresh
  parse/collect work beyond the budget are reported ``pending`` with coverage
  numbers; the caller suppresses new publication while pending remains.
"""

import functools
import json
import os
import sqlite3
import stat
import time
from contextlib import contextmanager
from pathlib import Path

import auto_evolve_lifecycle as lifecycle

INDEX_SCHEMA_VERSION = 1
INDEX_DIR = ('live', 'incremental')
INDEX_NAME = 'index.sqlite'
DEFAULT_BACKFILL_BUDGET = 500
MAX_BACKFILL_BUDGET = 100000

#: Source statuses reported per run (daily-discovery §5 categories).
STATUS_ADDED = 'added'
STATUS_REUSED = 'reused'
STATUS_RECOMPUTED = 'recomputed'
STATUS_FALLBACK = 'fallback'
STATUS_UNREADABLE = 'unreadable'
STATUS_REMOVED = 'removed'
STATUS_PENDING = 'pending'
STATUS_UNSTABLE = 'unstable'

_MISSING = object()


class IncrementalError(ValueError):
    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise IncrementalError(code, detail)


def _digest(value):
    return lifecycle.digest(lifecycle.canonical(value))


@functools.lru_cache(maxsize=None)
def _module_source_digest(name):
    """Content digest of a swarm module's source file (parser/code version)."""
    try:
        module = __import__(name)
        path = getattr(module, '__file__', None)
        if isinstance(path, str) and path.endswith('.py'):
            return lifecycle.digest(Path(path).read_bytes())
    except (ImportError, OSError, AttributeError):
        pass
    return _digest(['module-unreadable', name])


@functools.lru_cache(maxsize=None)
def code_fingerprint(*module_names):
    """Version token covering the code that produces an artifact layer."""
    return _digest([_module_source_digest(name) for name in module_names])


@functools.lru_cache(maxsize=None)
def parser_fingerprint():
    """Parse+normalize layer version: session adapters, collectors, trace.

    Detection modules are deliberately absent from every code fingerprint:
    ``auto_evolve_detector`` and ``auto_evolve_efficiency_detect`` version
    themselves through ``detector_versions()``, their artifacts key on those
    versions, and neither feeds ``efficiency.analyze`` — a detector edit must
    not invalidate upstream layers.
    """
    return code_fingerprint(
        'session_adapters', 'session_retrospective',
        'auto_evolve_efficiency_collect',
        'auto_evolve_trace', 'auto_evolve_trace_collect')


@functools.lru_cache(maxsize=None)
def collector_fingerprint():
    """Trajectory layer version (collect_sessions / collect_task / loaders)."""
    return code_fingerprint(
        'auto_evolve_efficiency_collect',
        'auto_evolve_trace', 'auto_evolve_trace_collect')


@functools.lru_cache(maxsize=None)
def efficiency_fingerprint():
    """Analysis layer version.

    ``auto_evolve_efficiency_detect`` imports this module, never the reverse,
    and ``efficiency.analyze`` consumes only the trace document — detection
    output is not an analysis input. Detector behavior is versioned through
    ``eff_detect.detector_versions()`` instead, so a detect-only edit must not
    invalidate cached analyses.
    """
    return code_fingerprint('auto_evolve_efficiency')


@functools.lru_cache(maxsize=None)
def live_pipeline_fingerprint():
    """Ledger scan/collect and explicit-file loader version.

    Covers ``auto_evolve_live`` itself (binding scan, loaders, meta) plus the
    collect/trace modules its outputs depend on, so a change anywhere in that
    chain invalidates ledger records and explicit-file artifacts while leaving
    session parse and trajectory layers on their own fingerprints.
    """
    return code_fingerprint(
        'auto_evolve_live', 'auto_evolve_efficiency_collect',
        'auto_evolve_trace', 'auto_evolve_trace_collect')


# ---------------------------------------------------------------------------
# Revision markers: trusted cheap proofs that a source's bytes are unchanged.
# ---------------------------------------------------------------------------

def file_marker(path):
    """Stat-based revision marker for one regular file, or None.

    (dev, ino, size, mtime_ns, ctime_ns) cannot be restored after a content
    or metadata change — ctime is stamped by the kernel and unsettable — so a
    match proves the file is byte-identical without reading it.
    """
    try:
        info = os.stat(path)
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return None
    return {'kind': 'stat',
            'revision': _digest(['file', info.st_dev, info.st_ino,
                                 info.st_size, info.st_mtime_ns,
                                 info.st_ctime_ns]),
            'size': info.st_size}


def dir_marker(root):
    """Recursive stat marker covering every member file under ``root``.

    Ledger task directories are written only through immutable ``_write_new``
    files, so the sorted (path, type, size, mtime_ns, ctime_ns, ino) tuple set
    is a trusted revision: appends add members, rewrites change ctime/ino,
    deletions shrink the set, and same-size rewrites still move ctime.
    """
    root = Path(root)
    rows = []
    total = 0
    try:
        walker = os.walk(root, followlinks=False)
        for dirpath, dirnames, filenames in walker:
            dirnames.sort()
            for name in sorted(filenames):
                path = Path(dirpath) / name
                rel = str(path.relative_to(root))
                if rel == '.lock':
                    continue
                try:
                    info = os.lstat(path)
                except OSError:
                    return None
                rows.append([rel, stat.S_IFMT(info.st_mode), info.st_size,
                             info.st_mtime_ns, info.st_ctime_ns, info.st_ino])
                if stat.S_ISREG(info.st_mode):
                    total += info.st_size
    except OSError:
        return None
    if not rows:
        return None
    return {'kind': 'dir-stat',
            'revision': _digest(['dir'] + rows),
            'files': len(rows), 'bytes': total}


def ledger_readable(task_dir):
    """Cheap readability re-check required even on a marker hit."""
    task_dir = Path(task_dir)
    try:
        if not task_dir.is_dir():
            return False
        task_json = task_dir / 'task.json'
        if not task_json.is_file() or not os.access(task_json, os.R_OK):
            return False
        events = task_dir / 'events'
        return events.is_dir() and os.access(events, os.R_OK) \
            and os.listdir(events) is not None
    except OSError:
        return False


# ---------------------------------------------------------------------------
# Stats: per-run counters reported under report['incremental'].
# ---------------------------------------------------------------------------

class Stats:
    def __init__(self, budget=None):
        self.budget = budget
        self.remaining = budget
        self.status = {}
        self.reasons = {}
        self.calls = {}
        self.bytes_read = 0
        self.bytes_parsed = 0
        self.ms = {}
        self.pending = []

    def _bump(self, table, key, amount=1):
        table[key] = table.get(key, 0) + amount

    def note(self, status, amount=1):
        self._bump(self.status, status, amount)

    def reason(self, name, amount=1):
        self._bump(self.reasons, name, amount)

    def call(self, name, amount=1):
        self._bump(self.calls, name, amount)

    def spend(self, kind, key):
        """Consume one unit of backfill budget; False -> report pending."""
        if self.remaining is None:
            return True
        if self.remaining <= 0:
            self.pending.append(key)
            return False
        self.remaining -= 1
        return True

    def refund(self):
        """Return a spent unit when the work proved un-persistable."""
        if self.remaining is not None and self.budget is not None:
            self.remaining = min(self.budget, self.remaining + 1)

    @property
    def pending_count(self):
        return len(self.pending)

    @contextmanager
    def timed(self, name):
        start = time.monotonic()
        try:
            yield
        finally:
            self.ms[name] = self.ms.get(name, 0.0) + (
                time.monotonic() - start) * 1000.0

    def snapshot(self, *, index_kind='none', writable=False):
        return {
            'schemaVersion': INDEX_SCHEMA_VERSION,
            'index': index_kind,
            'writable': writable,
            'budget': self.budget,
            'budgetRemaining': self.remaining,
            'sources': dict(sorted(self.status.items())),
            'reasons': dict(sorted(self.reasons.items())),
            'calls': dict(sorted(self.calls.items())),
            'bytes': {'read': self.bytes_read, 'parsed': self.bytes_parsed},
            'ms': {key: round(value, 3)
                   for key, value in sorted(self.ms.items())},
            'pending': self.pending_count,
            'pendingKeys': sorted(self.pending)[:50],
        }


# ---------------------------------------------------------------------------
# Index: artifacts + per-run source registry + cursor, one transaction.
# ---------------------------------------------------------------------------

_SCHEMA = """
CREATE TABLE IF NOT EXISTS artifacts(
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(kind, key));
CREATE TABLE IF NOT EXISTS sources(
    scope TEXT NOT NULL,
    adapter TEXT NOT NULL,
    source_key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(scope, adapter, source_key));
CREATE TABLE IF NOT EXISTS meta(
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY(scope, key));
"""


def index_path(state_dir):
    path = Path(state_dir)
    for part in INDEX_DIR:
        path = path / part
    return path / INDEX_NAME


class Index:
    """Content-addressed artifact cache + rebuildable source registry."""

    def __init__(self, conn, *, writable, scope, budget, path=None):
        self.conn = conn
        self.writable = writable
        self.scope = scope
        self.path = path
        self.stats = Stats(budget)
        self._mem = {}
        self._committed = not writable
        self._empty = conn is None
        self._prior = None
        self._seen = set()
        # Next-generation source registry, staged in memory and swapped in
        # wholesale by commit(). source_get keeps reading the committed rows
        # until then, so a budget-limited run never loses sight of sources it
        # has not re-registered yet.
        self._staged_sources = {}

    # -- artifacts ---------------------------------------------------------

    def artifact_get(self, kind, key):
        cached = self._mem.get((kind, key), _MISSING)
        if cached is not _MISSING:
            return cached
        if self._empty:
            return None
        try:
            row = self.conn.execute(
                'SELECT value FROM artifacts WHERE kind = ? AND key = ?',
                (kind, key)).fetchone()
        except sqlite3.Error:
            return None
        if row is None:
            return None
        try:
            return json.loads(row[0])
        except ValueError:
            return None

    def artifact_put(self, kind, key, value):
        """Stage an artifact; only a writable index persists it."""
        self._mem[(kind, key)] = value
        if self.writable and self.conn is not None:
            self.conn.execute(
                'INSERT OR REPLACE INTO artifacts(kind, key, value) '
                'VALUES (?, ?, ?)',
                (kind, key,
                 lifecycle.canonical(value).decode('utf-8')))

    # -- source registry (replaced atomically each committed run) ----------

    def source_get(self, adapter, source_key):
        staged = self._staged_sources.get((adapter, source_key), _MISSING)
        if staged is not _MISSING:
            return staged
        if self._empty:
            return None
        try:
            row = self.conn.execute(
                'SELECT value FROM sources WHERE scope = ? AND adapter = ? '
                'AND source_key = ?',
                (self.scope, adapter, source_key)).fetchone()
        except sqlite3.Error:
            return None
        if row is None:
            return None
        try:
            return json.loads(row[0])
        except ValueError:
            return None

    def source_put(self, adapter, source_key, record):
        """Stage a next-generation registry row; flushed by commit().

        Staging (not immediate DELETE+INSERT) is what lets a run keep reading
        the committed registry for sources it has not reached yet — with a
        tight backfill budget the first put must not blind every later get.
        """
        require(self.writable, 'index_read_only', adapter)
        self._staged_sources[(adapter, source_key)] = record

    def note_seen(self, adapter, source_key):
        """Record that this run enumerated the source (removed detection)."""
        self._seen.add((adapter, source_key))

    def removed_sources(self):
        """Committed sources this run did not enumerate."""
        return sorted(self.prior_sources() - self._seen)

    def prior_sources(self):
        """(adapter, source_key) pairs committed by the previous run."""
        if self._prior is not None:
            return self._prior
        prior = set()
        if not self._empty:
            try:
                rows = self.conn.execute(
                    'SELECT adapter, source_key FROM sources WHERE scope = ?',
                    (self.scope,)).fetchall()
                prior = {(row[0], row[1]) for row in rows}
            except sqlite3.Error:
                prior = set()
        self._prior = prior
        return prior

    # -- meta / cursor ------------------------------------------------------

    def meta_get(self, key):
        if self._empty:
            return None
        try:
            row = self.conn.execute(
                'SELECT value FROM meta WHERE scope = ? AND key = ?',
                (self.scope, key)).fetchone()
        except sqlite3.Error:
            return None
        if row is None:
            return None
        try:
            return json.loads(row[0])
        except ValueError:
            return None

    def meta_put(self, key, value):
        require(self.writable, 'index_read_only', 'meta')
        self.conn.execute(
            'INSERT OR REPLACE INTO meta(scope, key, value) VALUES (?, ?, ?)',
            (self.scope, key, lifecycle.canonical(value).decode('utf-8')))

    # -- transaction ---------------------------------------------------------

    def _flush_sources(self):
        """Swap the staged registry in atomically — even when it is empty.

        An execute run that enumerates zero sources must still clear the
        previous generation, or removed sources would be resurrected forever.
        """
        self.conn.execute('DELETE FROM sources WHERE scope = ?',
                          (self.scope,))
        for (adapter, source_key), record in self._staged_sources.items():
            self.conn.execute(
                'INSERT INTO sources(scope, adapter, source_key, value)'
                ' VALUES (?, ?, ?, ?)',
                (self.scope, adapter, source_key,
                 lifecycle.canonical(record).decode('utf-8')))
        self._staged_sources = {}

    def commit(self):
        if self.writable and self.conn is not None and not self._committed:
            self._flush_sources()
            self.conn.commit()
            self._committed = True

    def close(self):
        try:
            if self.conn is not None and not self._committed:
                self.conn.rollback()
        except sqlite3.Error:
            pass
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


def open_index(state_dir, *, writable, scope='default', budget=None):
    """Open the project index; never creates files for a read-only caller."""
    path = index_path(state_dir)
    if writable:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        conn = sqlite3.connect(str(path))
        # executescript() implicitly commits any open transaction, so the
        # schema must land first; BEGIN IMMEDIATE then covers every registry
        # swap, artifact insert and cursor write as one atomic generation.
        conn.executescript(_SCHEMA)
        conn.execute('BEGIN IMMEDIATE')
        index = Index(conn, writable=True, scope=scope, budget=budget,
                      path=path)
        # Snapshot the previous registry before this txn replaces it, so
        # removed-source detection still sees the committed baseline.
        index.prior_sources()
        return index
    if path.is_file():
        try:
            conn = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
            conn.execute('PRAGMA query_only = ON')
            has = conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' "
                "AND name = 'artifacts'").fetchone()
            index = Index(conn if has else None, writable=False,
                          scope=scope, budget=budget, path=path)
            index._empty = not has
            return index
        except sqlite3.Error:
            pass
    return Index(None, writable=False, scope=scope, budget=budget, path=path)
