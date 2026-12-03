import type Database from '../../../../sqlite/sync-database'

// Run-scoped Native Board storage (issue #137 / alias D2).
//
// The logical schema is frozen by the M0 decision record (peer-swarm-m0-decisions.md §3.2, §4.1,
// §5): additive tables in the existing orchestration database, counters and inserts in one
// transaction, immutable posts/accesses/revocations, and one immutable Board configuration per Run.
//
// Why a separate configuration table instead of columns on `runs`: the configuration is a
// many-field, frozen-at-creation record that must be validated as a whole and must never gain a
// default through SQLite's own ALTER defaults. Keeping it in its own 1:1 row means "no row" and
// "Board-off ordinary Run" stay distinguishable, and historical grants never become unreadable.
//
// Foreign keys ARE enforced here: `node:sqlite`'s `DatabaseSync` defaults `foreign_keys` to on and the bun
// driver sets the pragma explicitly (`sqlite/bun-sqlite-database.ts`), which `db/schema/start-grant-schema.test.ts`
// pins. The Board tables therefore keep their `REFERENCES` clauses. The *dispatch* columns carry no
// `REFERENCES` on purpose and are validated in code instead (`db/board/board-admission.ts`): SQLite cannot
// add a foreign key to an existing table without rebuilding it, and the rule this surface needs is
// stronger than a reference — "and this Dispatch belongs to *this* Run".
//
// v45 damage is DETECTED, not repaired. Every table and index below is `CREATE … IF NOT EXISTS`, so
// the version-skew predicate (`orchestration-schema-version-skew.ts`, one probe column per table) can
// force the v45 tail to replay after whole tables are dropped, but a *column*-level gap survives the
// replay: `IF NOT EXISTS` is a no-op on a table that already exists. A crash cannot produce that
// state (the tail runs in one transaction); a build/DDL mismatch can, exactly as the v34 case the
// probe list exists for. Recovery is a re-snapshot, not an in-place repair.
//
// The triggers are the exception to `IF NOT EXISTS`, and they are applied by `applyBoardTriggers` below
// rather than by this SQL string: `CREATE TRIGGER IF NOT EXISTS` leaves an *existing* database carrying
// the body it already had (review T11 N1 — the counter clause added in `e14c01d2` was absent on a
// database that predated it), so a body change has to replace the trigger. It is replaced only when the
// stored body differs apart from whitespace (review T13 X1): dropping and recreating every trigger on
// every open turns each open into a schema write, which blocks behind another connection's
// `BEGIN IMMEDIATE` and moves `PRAGMA schema_version` on every reopen — and a moved generation makes
// every outstanding export snapshot read as `board_snapshot_stale`. With the gate, a database whose
// bodies already match is opened with no trigger write at all.
export const BOARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS orchestration_board_configs (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  config_hash TEXT NOT NULL,
  receipt TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- The configuration row is as immutable as the counter row next to it: UPDATE and DELETE were already
-- refused, but without this guard one INSERT OR REPLACE could replace the receipt and flip a Board-off
-- Run to ENABLED (or an enabled one to disabled) through assertBoardEnabled (review T11 N2).

CREATE TABLE IF NOT EXISTS orchestration_boards (
  run_id TEXT PRIMARY KEY REFERENCES orchestration_board_configs(run_id),
  created_at TEXT NOT NULL,
  closed_at TEXT,
  revision INTEGER NOT NULL,
  next_post_seq INTEGER NOT NULL,
  next_access_seq INTEGER NOT NULL,
  post_count INTEGER NOT NULL,
  body_bytes_total INTEGER NOT NULL,
  access_count INTEGER NOT NULL,
  access_bytes_total INTEGER NOT NULL,
  title_max_bytes INTEGER NOT NULL,
  body_max_bytes INTEGER NOT NULL,
  max_tags INTEGER NOT NULL,
  tag_max_bytes INTEGER NOT NULL,
  max_posts INTEGER NOT NULL,
  max_body_bytes_total INTEGER NOT NULL,
  max_access_rows INTEGER NOT NULL,
  max_access_bytes INTEGER NOT NULL,
  max_access_row_bytes INTEGER NOT NULL,
  max_posts_per_worker_per_window INTEGER NOT NULL,
  max_accesses_per_worker_per_window INTEGER NOT NULL,
  rate_window_seconds INTEGER NOT NULL,
  list_default_limit INTEGER NOT NULL,
  list_max_limit INTEGER NOT NULL
);
-- Why three guards on one row rather than a single UPDATE trigger (review B1): the frozen half is only
-- one of the ways this row is damaged. INSERT OR REPLACE is a delete-then-insert that a BEFORE UPDATE
-- trigger cannot see, a BEFORE DELETE trigger does not intercept while recursive_triggers is off
-- (default), and one statement that preserves the fourteen quotas and clears closed_at reopens a closed
-- Board with nothing for the read-back to compare against. So:
--   * INSERT once per Run - a second row for a run_id that already has one aborts, which is what makes
--     INSERT OR REPLACE fail instead of silently rewriting closed_at and the counters;
--   * DELETE never - the record is one row per configured Run, and re-inserting a deleted row is refused
--     by the guard above (a missing row alone already reads as a damaged record, never as Board-off);
--   * UPDATE frozen half - run_id, created_at, the fourteen quota columns and an already-set closed_at,
--     i.e. "close is one-way" (3.1/3.2) and "the approved quotas cannot move in place";
--   * UPDATE counters/sequences - allowed, because every append moves them, but only NON-DECREASING:
--     a decrease (zeroing included) is a refusal, so the "used" side of every quota cannot be reset.
-- Scope, stated honestly: this is defence against accident and against a wrong writer inside one UID, not
-- against an adversary. Any process that can open this database can drop a trigger, and the same-UID
-- caveat of the record's 5.4 applies to the whole Board surface.

CREATE TABLE IF NOT EXISTS orchestration_board_posts (
  post_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_boards(run_id),
  seq INTEGER NOT NULL,
  author_dispatch_id TEXT NOT NULL,
  author_terminal_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  body_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, seq),
  UNIQUE (run_id, post_id)
);
CREATE INDEX IF NOT EXISTS idx_board_posts_run_seq ON orchestration_board_posts(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_board_posts_author ON orchestration_board_posts(run_id, author_dispatch_id);

CREATE TABLE IF NOT EXISTS orchestration_board_accesses (
  access_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_boards(run_id),
  seq INTEGER NOT NULL,
  reader_dispatch_id TEXT NOT NULL,
  reader_terminal_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  query_json TEXT NOT NULL,
  returned_ids_json TEXT NOT NULL,
  response_descriptor_json TEXT NOT NULL,
  response_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, seq),
  UNIQUE (run_id, access_id)
);
CREATE INDEX IF NOT EXISTS idx_board_accesses_run_seq ON orchestration_board_accesses(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_board_accesses_reader ON orchestration_board_accesses(run_id, reader_dispatch_id);

CREATE TABLE IF NOT EXISTS orchestration_board_member_revocations (
  run_id TEXT NOT NULL REFERENCES orchestration_boards(run_id),
  dispatch_id TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  authority_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (run_id, dispatch_id)
);
`

const BOARD_TRIGGERS = [
  {
    name: 'trg_orchestration_board_config_update',
    sql: `CREATE TRIGGER trg_orchestration_board_config_update
BEFORE UPDATE ON orchestration_board_configs
BEGIN SELECT RAISE(ABORT, 'board_config_immutable'); END;`
  },
  {
    name: 'trg_orchestration_board_config_delete',
    sql: `CREATE TRIGGER trg_orchestration_board_config_delete
BEFORE DELETE ON orchestration_board_configs
BEGIN SELECT RAISE(ABORT, 'board_config_immutable'); END;`
  },
  {
    name: 'trg_orchestration_board_config_insert_once',
    sql: `CREATE TRIGGER trg_orchestration_board_config_insert_once
BEFORE INSERT ON orchestration_board_configs
WHEN EXISTS (SELECT 1 FROM orchestration_board_configs WHERE run_id = NEW.run_id)
BEGIN SELECT RAISE(ABORT, 'board_config_immutable'); END;`
  },
  {
    name: 'trg_orchestration_boards_insert_once',
    sql: `CREATE TRIGGER trg_orchestration_boards_insert_once
BEFORE INSERT ON orchestration_boards
WHEN EXISTS (SELECT 1 FROM orchestration_boards WHERE run_id = NEW.run_id)
BEGIN SELECT RAISE(ABORT, 'board_config_immutable'); END;`
  },
  {
    name: 'trg_orchestration_boards_delete',
    sql: `CREATE TRIGGER trg_orchestration_boards_delete
BEFORE DELETE ON orchestration_boards
BEGIN SELECT RAISE(ABORT, 'board_config_immutable'); END;`
  },
  {
    name: 'trg_orchestration_boards_immutable',
    sql: `CREATE TRIGGER trg_orchestration_boards_immutable
BEFORE UPDATE ON orchestration_boards
WHEN OLD.run_id <> NEW.run_id
  OR OLD.created_at <> NEW.created_at
  OR OLD.title_max_bytes <> NEW.title_max_bytes
  OR OLD.body_max_bytes <> NEW.body_max_bytes
  OR OLD.max_tags <> NEW.max_tags
  OR OLD.tag_max_bytes <> NEW.tag_max_bytes
  OR OLD.max_posts <> NEW.max_posts
  OR OLD.max_body_bytes_total <> NEW.max_body_bytes_total
  OR OLD.max_access_rows <> NEW.max_access_rows
  OR OLD.max_access_bytes <> NEW.max_access_bytes
  OR OLD.max_access_row_bytes <> NEW.max_access_row_bytes
  OR OLD.max_posts_per_worker_per_window <> NEW.max_posts_per_worker_per_window
  OR OLD.max_accesses_per_worker_per_window <> NEW.max_accesses_per_worker_per_window
  OR OLD.rate_window_seconds <> NEW.rate_window_seconds
  OR OLD.list_default_limit <> NEW.list_default_limit
  OR OLD.list_max_limit <> NEW.list_max_limit
  OR (OLD.closed_at IS NOT NULL AND NEW.closed_at IS NOT OLD.closed_at)
  OR NEW.revision < OLD.revision
  OR NEW.next_post_seq < OLD.next_post_seq
  OR NEW.next_access_seq < OLD.next_access_seq
  OR NEW.post_count < OLD.post_count
  OR NEW.body_bytes_total < OLD.body_bytes_total
  OR NEW.access_count < OLD.access_count
  OR NEW.access_bytes_total < OLD.access_bytes_total
BEGIN SELECT RAISE(ABORT, 'board_config_immutable'); END;`
  },
  {
    name: 'trg_orchestration_board_post_update',
    sql: `CREATE TRIGGER trg_orchestration_board_post_update
BEFORE UPDATE ON orchestration_board_posts
BEGIN SELECT RAISE(ABORT, 'board_post_immutable'); END;`
  },
  {
    name: 'trg_orchestration_board_post_delete',
    sql: `CREATE TRIGGER trg_orchestration_board_post_delete
BEFORE DELETE ON orchestration_board_posts
BEGIN SELECT RAISE(ABORT, 'board_post_immutable'); END;`
  },
  {
    name: 'trg_orchestration_board_access_update',
    sql: `CREATE TRIGGER trg_orchestration_board_access_update
BEFORE UPDATE ON orchestration_board_accesses
BEGIN SELECT RAISE(ABORT, 'board_access_immutable'); END;`
  },
  {
    name: 'trg_orchestration_board_access_delete',
    sql: `CREATE TRIGGER trg_orchestration_board_access_delete
BEFORE DELETE ON orchestration_board_accesses
BEGIN SELECT RAISE(ABORT, 'board_access_immutable'); END;`
  },
  {
    name: 'trg_orchestration_board_revocation_update',
    sql: `CREATE TRIGGER trg_orchestration_board_revocation_update
BEFORE UPDATE ON orchestration_board_member_revocations
BEGIN SELECT RAISE(ABORT, 'board_revocation_immutable'); END;`
  },
  {
    name: 'trg_orchestration_board_revocation_delete',
    sql: `CREATE TRIGGER trg_orchestration_board_revocation_delete
BEFORE DELETE ON orchestration_board_member_revocations
BEGIN SELECT RAISE(ABORT, 'board_revocation_immutable'); END;`
  }
] as const

/**
 * Whitespace- and terminator-insensitive comparison.
 *
 * SQLite stores the statement text as it was written except for the terminating semicolon, which it
 * drops (`sqlite_master.sql` ends at `END`). Comparing without it is what lets an unchanged body be
 * recognised as unchanged.
 */
function normalizeTriggerSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().replace(/;$/, '').trim()
}

/**
 * Applies the Board triggers, replacing a stored body only when it differs.
 *
 * Both open paths call this after `BOARD_SCHEMA_SQL` (a new database in `db/orchestration-db.ts`, an
 * existing one in `db/schema/migrate.ts`), so a build that changes a guard reaches every database while
 * an unchanged one costs a read and no write.
 */
export function applyBoardTriggers(db: Database.Database): void {
  for (const trigger of BOARD_TRIGGERS) {
    const row = db
      .prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?')
      .get('trigger', trigger.name) as { sql: string | null } | undefined
    if (row?.sql && normalizeTriggerSql(row.sql) === normalizeTriggerSql(trigger.sql)) {
      continue
    }
    db.exec(`DROP TRIGGER IF EXISTS ${trigger.name};`)
    db.exec(trigger.sql)
  }
}
