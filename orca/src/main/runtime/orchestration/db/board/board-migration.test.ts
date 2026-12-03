// The v44 → v45 Board migration, pinned by a test instead of an ad-hoc probe (review P2-5).
//
// Two properties the review measured by hand and nothing asserted: a database whose five Board tables
// were dropped and whose stamp was rolled back to 44 comes back as 45 with all five tables and its
// earlier Run readable, and a v45 stamp that lost one Board table is caught by the version-skew probe
// (which then replays the migration chain from v6).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Database from '../../../../sqlite/sync-database'
import { resolveOrchestrationMigrationStartVersion } from '../../orchestration-schema-version-skew'
import { SCHEMA_VERSION } from '../contract-constants'
import { OrchestrationDb } from '../orchestration-db'
import { migrate } from '../schema/migrate'

const BOARD_TABLES = [
  'orchestration_board_configs',
  'orchestration_boards',
  'orchestration_board_posts',
  'orchestration_board_accesses',
  'orchestration_board_member_revocations'
] as const

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Board schema migration (v44 → v45)', () => {
  it('recreates the five Board tables for a database rolled back to v44 and keeps its Run readable', () => {
    const { path } = databaseFile()
    const seed = new OrchestrationDb(path)
    const run = seed.createRun({
      objective: 'created before the rollback',
      coordinatorHandle: 'term_keep',
      coordinatorPaneKey: 'tab_keep:leaf_keep'
    })
    seed.close()

    // Simulate the pre-v45 state: the tables never existed, the stamp says 44.
    const raw = new Database(path)
    raw.pragma('foreign_keys = OFF')
    for (const table of BOARD_TABLES) {
      raw.exec(`DROP TABLE IF EXISTS ${table}`)
    }
    raw.pragma('user_version = 44')
    raw.close()

    const reopened = new OrchestrationDb(path)
    try {
      expect(reopened.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION)
      expect(existingTables(reopened)).toEqual([...BOARD_TABLES].sort())
      // The Run written before the rollback survived the migration and stays readable.
      expect(reopened.getRun(run.id)).toMatchObject({ id: run.id, objective: run.objective })
      // And the replayed DDL is the full shape, not a stub: the quota columns came back with it.
      expect(
        (reopened.db.pragma('table_info(orchestration_boards)') as { name: string }[]).map(
          (column) => column.name
        )
      ).toEqual(
        expect.arrayContaining(['body_max_bytes', 'max_access_row_bytes', 'list_max_limit'])
      )
    } finally {
      reopened.close()
    }
  })

  it('applies the v45 tail when migrate() runs on its own, without the create-tables path', () => {
    // Review P2-5: the first case above would still pass with `migrate.ts`'s BOARD_SCHEMA_SQL line
    // deleted, because `orchestration-db.ts` execs the same DDL on every non-resume open. This case calls
    // `migrate()` directly on the v44 file, with a stub `this` (the only method it reaches for), so the
    // migration wiring itself is what must create the tables.
    const { path } = databaseFile()
    new OrchestrationDb(path).close()
    const raw = new Database(path)
    raw.pragma('foreign_keys = OFF')
    for (const table of BOARD_TABLES) {
      raw.exec(`DROP TABLE IF EXISTS ${table}`)
    }
    // Only the Board tables are missing, so the version-skew probe classifies the file as v44 and just
    // the v45 tail has to run (`resolveOrchestrationMigrationStartVersion` is the previous case's subject).
    raw.pragma('user_version = 44')

    const stub = {
      db: raw,
      createMailboxDeliveryIndexesIfPossible: () => {}
    } as unknown as OrchestrationDb
    migrate.call(stub)

    expect(raw.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION)
    for (const table of BOARD_TABLES) {
      expect(
        raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
      ).toBeDefined()
    }
    raw.close()
  })

  it('reports a v45 database that lost a Board table as v6, and the replay restores it', () => {
    const { path } = databaseFile()
    new OrchestrationDb(path).close()

    const raw = new Database(path)
    raw.pragma('foreign_keys = OFF')
    raw.exec('DROP TABLE IF EXISTS orchestration_board_member_revocations')
    // The stamp still claims v45: only the probe can tell that the schema is incomplete.
    expect(raw.pragma('user_version', { simple: true })).toBe(45)
    expect(resolveOrchestrationMigrationStartVersion(raw, 45, 45)).toBe(6)
    raw.close()

    const reopened = new OrchestrationDb(path)
    try {
      expect(reopened.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION)
      expect(existingTables(reopened)).toContain('orchestration_board_member_revocations')
    } finally {
      reopened.close()
    }
  })
})

function databaseFile(): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'orca-board-migration-'))
  dirs.push(dir)
  return { path: join(dir, 'orchestration.db'), dir }
}

function existingTables(db: OrchestrationDb): string[] {
  const rows = db.db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN (${BOARD_TABLES.map(() => '?').join(', ')})
       ORDER BY name`
    )
    .all(...BOARD_TABLES) as { name: string }[]
  return rows.map((row) => row.name).sort()
}
