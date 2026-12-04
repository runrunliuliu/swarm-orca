/**
 * Host-side persistence for `orchestration.peer-compose.v1` (issue #168).
 *
 * Four insert-or-revision tables, because these are four different facts with four different
 * lifetimes:
 *
 * - `peer_task_drafts` is one task's editable intent. A row is *updated*, so it carries a revision
 *   and every write names the revision it read (compare-and-swap) — two windows may not overwrite
 *   each other silently, and a restart reads the same draft back.
 * - `peer_launch_snapshots` is the frozen resolution of a confirmed draft. Append-only with
 *   triggers, exactly like a start grant: "what was approved" must not be rewriteable by the party
 *   that asked for it.
 * - `peer_compose_operations` is the idempotency record. It is written *before* any directory,
 *   terminal or Run exists, and the unique `(draft_id, revision)` index is what makes a double
 *   click, a second window, or a different `operationId` for the same revision resolve to one
 *   launch instead of two populations.
 * - `peer_review_tokens` is a short-lived binding between a reviewed resolution and a confirm. A
 *   token is not an authorization: confirm re-resolves everything and refuses when it moved.
 *
 * Why these live in the orchestration database and not in the renderer's settings: a draft is
 * host state. The desktop that edits it may be paired to that host over the network, and the paths,
 * grants and archive root inside the resolution only make sense on the execution host.
 */
export const PEER_COMPOSE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS peer_task_drafts (
  draft_id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  body_json TEXT NOT NULL,
  task_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_task_drafts_updated
  ON peer_task_drafts(updated_at);

CREATE TABLE IF NOT EXISTS peer_launch_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  snapshot_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_launch_snapshots_draft
  ON peer_launch_snapshots(draft_id, revision);
-- Why unique: a retried confirmation may rationally reach the same resolution, and then the same
-- snapshot is one fact, not two. A duplicate audit row would look like a second approval.
CREATE UNIQUE INDEX IF NOT EXISTS idx_peer_launch_snapshots_identity
  ON peer_launch_snapshots(draft_id, revision, snapshot_sha256);
CREATE TRIGGER IF NOT EXISTS trg_peer_launch_snapshot_update
BEFORE UPDATE ON peer_launch_snapshots
BEGIN SELECT RAISE(ABORT, 'peer_launch_snapshot_immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_peer_launch_snapshot_delete
BEFORE DELETE ON peer_launch_snapshots
BEGIN SELECT RAISE(ABORT, 'peer_launch_snapshot_immutable'); END;

CREATE TABLE IF NOT EXISTS peer_compose_operations (
  operation_id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  payload_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'failed')),
  launch_id TEXT,
  plan_sha256 TEXT,
  trial_dir TEXT,
  archive_root TEXT,
  snapshot_sha256 TEXT,
  result_json TEXT,
  failure_reason TEXT,
  gaps_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Why not UNIQUE(draft_id, revision): a confirmation that failed *before* any effect may be
-- retried after a new review, so one revision can legitimately have several attempt rows. What
-- must stay single is a revision's launch, and that is decided inside the claim transaction:
-- transaction (one completed row, or one in-flight row, per revision).
DROP INDEX IF EXISTS idx_peer_compose_operations_revision;
CREATE INDEX IF NOT EXISTS idx_peer_compose_operations_revision
  ON peer_compose_operations(draft_id, revision);

CREATE TABLE IF NOT EXISTS peer_review_tokens (
  token TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  snapshot_sha256 TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_review_tokens_draft
  ON peer_review_tokens(draft_id, revision);
`
