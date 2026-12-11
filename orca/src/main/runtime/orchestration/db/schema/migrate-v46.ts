import type { OrchestrationDb } from '../orchestration-db'

/**
 * `runs.kind` distinguishes a Run a caller asked for (`manual`, the default) from the self-Run an
 * agent pane gets when created with `--orchestrate` (#237 direction D). `auto_pane` Runs exist to give
 * that pane a durable mailbox address; Phase 2 owns hiding them from run-list and retiring them with
 * the pane. Existing rows are all `manual` by the column default — no backfill needed.
 */
export function migrateV46(this: OrchestrationDb, current: number): void {
  if (current >= 46) {
    return
  }
  // Guarded because createTables runs first on every open and already gives a fresh database this.
  if (!this.hasColumn('runs', 'kind')) {
    this.db.exec(`ALTER TABLE runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual'
      CHECK(kind IN ('manual', 'auto_pane'))`)
  }
}
