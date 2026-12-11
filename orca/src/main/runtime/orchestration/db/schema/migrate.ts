import { resolveOrchestrationMigrationStartVersion } from '../../orchestration-schema-version-skew'
import { SCHEMA_VERSION } from '../contract-constants'
import type { OrchestrationDb } from '../orchestration-db'
import { applySchemaMigrationsV13ToV30 } from './migrate-v13-v30'
import { applySchemaMigrationsV2ToV12 } from './migrate-v2-v12'
import { migrateMailboxPointerEnterV33 } from './migrate-mailbox-pointer-enter-v33'
import { migrateRoleMailboxDeliveryV34 } from './migrate-role-mailbox-delivery-v34'
import { migrateV35 } from './migrate-v35'
import { migrateV36 } from './migrate-v36'
import { migrateV37 } from './migrate-v37'
import { migrateV38 } from './migrate-v38'
import { migrateV39 } from './migrate-v39'
import { migrateV40 } from './migrate-v40'
import { DERIVED_DELIVERY_SCHEMA_SQL, migrateV41 } from './migrate-v41'
import { migrateV42 } from './migrate-v42'
import { migrateV46 } from './migrate-v46'
import { migrateV47 } from './migrate-v47'
import { BOARD_SCHEMA_SQL, applyBoardTriggers } from './board-schema'
import { STRICT_COORDINATOR_SCHEMA_SQL } from './strict-coordinator-schema'
import { STRICT_RETIREMENT_SCHEMA_SQL } from './strict-retirement-schema'

// Why: CREATE TABLE IF NOT EXISTS won't alter existing DBs; migrate in a txn that bumps user_version only on success (atomic all-or-nothing).
//
// Known gap, not repaired here (review P3-10): the resume path in `orchestration-db.ts` returns before
// this function and before the `BOARD_SCHEMA_SQL` exec, so a database restored at v44 by a v45 runtime
// would answer a Board query with SQLite's raw `no such table` instead of a structured refusal. It is
// reachable only through a same-version planned restart, and the fix belongs to the resume contract
// (read `user_version` there), not to this tail.
export function migrate(this: OrchestrationDb): void {
  const storedVersion = this.db.pragma('user_version', { simple: true }) as number
  const current = resolveOrchestrationMigrationStartVersion(this.db, storedVersion, SCHEMA_VERSION)
  if (current >= SCHEMA_VERSION) {
    return
  }

  this.db.exec('BEGIN IMMEDIATE')
  try {
    this.db.exec(
      'DROP TRIGGER IF EXISTS trg_deliveries_one_outstanding; DROP VIEW IF EXISTS outstanding_deliveries;'
    )
    applySchemaMigrationsV2ToV12.call(this, current)
    applySchemaMigrationsV13ToV30.call(this, current)
    migrateMailboxPointerEnterV33.call(this, current)
    migrateRoleMailboxDeliveryV34.call(this, current)
    migrateV35.call(this, current)
    migrateV36.call(this, current)
    migrateV37.call(this, current)
    migrateV38.call(this, current)
    migrateV39.call(this, current)
    migrateV40.call(this, current)
    // Why: older steps recreate the unique index; v41 must run after them.
    migrateV41.call(this, current)
    migrateV42.call(this, current)
    migrateV46.call(this, current)
    migrateV47.call(this, current)
    this.db.exec(STRICT_COORDINATOR_SCHEMA_SQL)
    this.db.exec(STRICT_RETIREMENT_SCHEMA_SQL)
    // Why BOTH here and in `orchestration-db.ts`: the two entry points cover different databases. This
    // tail is the migration path — it runs only when the stored `user_version` is below
    // `SCHEMA_VERSION` (or when the version-skew probe saw an incomplete post-v6 schema), inside the
    // single migration transaction that writes the stamp last. `orchestration-db.ts` execs the same
    // script on every non-resume open, which is the create path for a fresh database and the repair path
    // for a stamp that already says 45. Both are idempotent (`CREATE … IF NOT EXISTS`), so running the
    // script twice is a no-op; deleting either line leaves the other path able to open a database that is
    // missing the tables (breaking the resume path, which returns before both and must not need them).
    this.db.exec(BOARD_SCHEMA_SQL)
    applyBoardTriggers(this.db)
    this.createMailboxDeliveryIndexesIfPossible()
    // Why: rebuild steps above RENAME the table, which SQLite refuses while a view names it.
    this.db.exec(DERIVED_DELIVERY_SCHEMA_SQL)
    this.db.pragma(`user_version = ${SCHEMA_VERSION}`)
    this.db.exec('COMMIT')
  } catch (err) {
    this.db.exec('ROLLBACK')
    throw err
  }
}

export type SchemaMigrateMethods = {
  migrate: typeof migrate
}

export function attachSchemaMigrate(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    migrate
  })
}
