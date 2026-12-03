// A controller terminal has no agent hook to attest its own launch, so its caller proof has to
// survive a runtime restart on the same PTY from durable state. Only the token HASH is stored: the
// secret itself stays in the controller's environment.
export const CONTROLLER_LAUNCH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS controller_terminal_authorizations (
  pane_key TEXT PRIMARY KEY,
  worktree_id TEXT NOT NULL,
  incarnation_id TEXT NOT NULL,
  launch_token_hash TEXT NOT NULL,
  host_scope TEXT NOT NULL,
  registered_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_controller_terminal_authorizations_worktree
  ON controller_terminal_authorizations(worktree_id);
`
