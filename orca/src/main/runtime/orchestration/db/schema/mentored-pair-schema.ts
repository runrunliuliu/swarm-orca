/**
 * Durable record of a mentored pair (issue #599).
 *
 * The row is the runtime's single source of truth for "this worktree has a Worker+Mentor
 * pair": the renderer bar, the delivery gate and `auto-evolve` all read the same rows instead
 * of each keeping a private copy (the renderer's old `localStorage` ledger and the tick's own
 * receipt). `worktree_id` is the primary key because a worktree hosts at most one pair.
 *
 * `status` only carries the durable states — `launching`/`mentor-failed`/`degraded` are
 * renderer-transient and never reach this table. `source` records which side wrote the row so
 * recovery and audit can tell a UI launch from an `auto-evolve` one.
 *
 * Why not a schema-version bump: CREATE TABLE IF NOT EXISTS is idempotent, and this adds a new
 * table rather than altering an existing row shape (same reasoning as peer_trial_launches).
 */
export const MENTORED_PAIR_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mentored_pairs (
  worktree_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  worker_handle TEXT NOT NULL,
  worker_pty_id TEXT NOT NULL,
  worker_incarnation_id TEXT,
  worker_execution_host_id TEXT,
  mentor_handle TEXT NOT NULL,
  mentor_pty_id TEXT NOT NULL,
  mentor_incarnation_id TEXT,
  mentor_execution_host_id TEXT,
  worker_agent TEXT NOT NULL,
  mentor_agent TEXT NOT NULL,
  mentor_model TEXT,
  layout TEXT NOT NULL CHECK (layout IN ('split', 'tabs')),
  status TEXT NOT NULL CHECK (status IN ('active', 'released')),
  source TEXT NOT NULL CHECK (source IN ('ui', 'auto_evolve')),
  released_at INTEGER,
  last_turn_count INTEGER,
  bar_dismissed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mentored_pairs_status
  ON mentored_pairs(status, updated_at);
`
