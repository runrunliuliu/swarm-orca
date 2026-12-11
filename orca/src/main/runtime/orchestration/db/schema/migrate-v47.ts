import type { OrchestrationDb } from '../orchestration-db'

/**
 * `runs.retired_at` marks an `auto_pane` Run whose pane was explicitly destroyed before the Run
 * earned real work, or that a later binding superseded (#237 Phase 2). Retirement unbinds the
 * coordinator, fences deliveries and refuses new sends; the row stays for audit but leaves
 * run-list and the historical recipient fallback. `NULL` on every other row — no backfill.
 */
export function migrateV47(this: OrchestrationDb, current: number): void {
  if (current >= 47) {
    return
  }
  // Guarded because createTables runs first on every open and already gives a fresh database this.
  if (!this.hasColumn('runs', 'retired_at')) {
    this.db.exec('ALTER TABLE runs ADD COLUMN retired_at TEXT')
  }
}
