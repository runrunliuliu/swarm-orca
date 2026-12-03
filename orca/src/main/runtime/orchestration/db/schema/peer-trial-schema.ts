/**
 * Durable record of a Peer trial launch (`orchestration.peer.v1`, issue #147).
 *
 * The row is written before the scheduler is started, so a crash between "the caller was told yes"
 * and "the process never came up" leaves an inspectable record instead of an invisible effect. The
 * `idempotency_key` uniqueness is what makes a replay return the same launch instead of a second
 * one, and `plan_sha256` is what makes the same key with another plan a refusal rather than a
 * silent second trial.
 *
 * Stop requests are append-only: they are the record of who asked a trial to stop and why, and a
 * request that was accepted must not be rewritten into "never asked".
 */
export const PEER_TRIAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS peer_trial_launches (
  launch_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  plan_sha256 TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  working_dir TEXT NOT NULL,
  archive_dir TEXT NOT NULL,
  authorization_refs TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('launching', 'accepted', 'launch_failed')),
  failure_reason TEXT,
  state_dir TEXT,
  scheduler_argv TEXT,
  supervision_json TEXT,
  scheduler_started_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_trial_launches_plan
  ON peer_trial_launches(plan_sha256, working_dir);
CREATE INDEX IF NOT EXISTS idx_peer_trial_launches_created
  ON peer_trial_launches(created_at);

CREATE TABLE IF NOT EXISTS peer_trial_stop_requests (
  launch_id TEXT NOT NULL REFERENCES peer_trial_launches(launch_id),
  idempotency_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  delivery TEXT NOT NULL CHECK (delivery IN ('sent')),
  PRIMARY KEY (launch_id, idempotency_key)
);
CREATE TRIGGER IF NOT EXISTS trg_peer_trial_stop_request_update
BEFORE UPDATE ON peer_trial_stop_requests
BEGIN SELECT RAISE(ABORT, 'peer_stop_requests_immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_peer_trial_stop_request_delete
BEFORE DELETE ON peer_trial_stop_requests
BEGIN SELECT RAISE(ABORT, 'peer_stop_requests_immutable'); END;
`
