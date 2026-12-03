/**
 * Append-only audit for the operator deadline fallback (issue #148).
 *
 * Two rows describe one action: `intent` is written before any process or release effect, and
 * `outcome` after it. A surviving intent with no outcome is the honest record of an effect the
 * process never got to report — never silently dropped, and never rewritten into an outcome.
 */
export const STRICT_OPERATOR_RECOVERY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS strict_run_operator_actions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  action_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('intent', 'outcome')),
  run_id TEXT NOT NULL REFERENCES strict_run_coordinators(run_id),
  dispatch_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('stop', 'release')),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  caller_class TEXT NOT NULL,
  coordinator_authority TEXT NOT NULL,
  mutation_request_id TEXT,
  receipt TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE(action_id, phase)
);
CREATE INDEX IF NOT EXISTS idx_strict_operator_actions_run
  ON strict_run_operator_actions(run_id, seq);
CREATE TRIGGER IF NOT EXISTS trg_strict_operator_action_update
BEFORE UPDATE ON strict_run_operator_actions
BEGIN SELECT RAISE(ABORT, 'strict_coordinator_required: operator audit is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_strict_operator_action_delete
BEFORE DELETE ON strict_run_operator_actions
BEGIN SELECT RAISE(ABORT, 'strict_coordinator_required: operator audit is immutable'); END;
`
