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
// v45 damage is DETECTED, not repaired. Every statement below is `CREATE … IF NOT EXISTS`, so the
// version-skew predicate (`orchestration-schema-version-skew.ts`, one probe column per table) can
// force the v45 tail to replay after whole tables are dropped, but a *column*-level gap survives the
// replay: `IF NOT EXISTS` is a no-op on a table that already exists. A crash cannot produce that
// state (the tail runs in one transaction); a build/DDL mismatch can, exactly as the v34 case the
// probe list exists for. Recovery is a re-snapshot, not an in-place repair.
export const BOARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS orchestration_board_configs (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  config_hash TEXT NOT NULL,
  receipt TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_orchestration_board_config_update
BEFORE UPDATE ON orchestration_board_configs
BEGIN SELECT RAISE(ABORT, 'board_config_immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_orchestration_board_config_delete
BEFORE DELETE ON orchestration_board_configs
BEGIN SELECT RAISE(ABORT, 'board_config_immutable'); END;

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
-- Why: the fourteen quota columns and created_at are the record the Board enforces, and closed_at
-- is one-way (§3.1/§3.2 "immutable quotas", "close is one-way"). The counters, revision and the two
-- sequence columns must stay writable — every append moves them — so the trigger names only the
-- frozen half. Deleting the row is still not blocked; a missing Board row reads as a damaged record
-- (readRunBoardConfig), so admission refuses instead of downgrading to Board-off.
CREATE TRIGGER IF NOT EXISTS trg_orchestration_boards_immutable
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
BEGIN SELECT RAISE(ABORT, 'board_config_immutable'); END;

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
CREATE TRIGGER IF NOT EXISTS trg_orchestration_board_post_update
BEFORE UPDATE ON orchestration_board_posts
BEGIN SELECT RAISE(ABORT, 'board_post_immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_orchestration_board_post_delete
BEFORE DELETE ON orchestration_board_posts
BEGIN SELECT RAISE(ABORT, 'board_post_immutable'); END;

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
CREATE TRIGGER IF NOT EXISTS trg_orchestration_board_access_update
BEFORE UPDATE ON orchestration_board_accesses
BEGIN SELECT RAISE(ABORT, 'board_access_immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_orchestration_board_access_delete
BEFORE DELETE ON orchestration_board_accesses
BEGIN SELECT RAISE(ABORT, 'board_access_immutable'); END;

CREATE TABLE IF NOT EXISTS orchestration_board_member_revocations (
  run_id TEXT NOT NULL REFERENCES orchestration_boards(run_id),
  dispatch_id TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  authority_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (run_id, dispatch_id)
);
CREATE TRIGGER IF NOT EXISTS trg_orchestration_board_revocation_update
BEFORE UPDATE ON orchestration_board_member_revocations
BEGIN SELECT RAISE(ABORT, 'board_revocation_immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_orchestration_board_revocation_delete
BEFORE DELETE ON orchestration_board_member_revocations
BEGIN SELECT RAISE(ABORT, 'board_revocation_immutable'); END;
`
