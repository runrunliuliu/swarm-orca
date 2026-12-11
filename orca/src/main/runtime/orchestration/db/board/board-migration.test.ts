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
import { applyBoardTriggers } from '../schema/board-schema'
import { migrate } from '../schema/migrate'
import { createBoardTestRun } from './board-test-fixture'

// The `trg_orchestration_boards_immutable` body as builds before `e14c01d2` created it: the frozen
// half only, no counter/sequence clause. Reproduced verbatim because that is the body an existing
// database carries, and a `CREATE … IF NOT EXISTS` reopen used to leave it in place.
const PRE_FIX_IMMUTABLE_TRIGGER_SQL = `
CREATE TRIGGER trg_orchestration_boards_immutable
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
`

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
      hasColumn: (table: string, column: string) =>
        (raw.pragma(`table_info(${table})`) as { name: string }[]).some(
          (row) => row.name === column
        ),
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

  it('replaces a pre-fix immutable-trigger body when an existing database is opened', () => {
    // Review T11 N1: both open paths exec the DDL, but every statement used to be `CREATE … IF NOT
    // EXISTS`, so a database that already carried this trigger kept the old body and the widened
    // counter clause never applied. A differing body is now replaced on open (and an unchanged one is
    // left untouched, see the next case). A brand-new database cannot see the difference; this file can.
    const { path } = databaseFile()
    const created = new OrchestrationDb(path)
    const runId = createBoardTestRun(created).runId
    created.close()

    const raw = new Database(path)
    raw.exec('DROP TRIGGER IF EXISTS trg_orchestration_boards_immutable')
    raw.exec(PRE_FIX_IMMUTABLE_TRIGGER_SQL)
    // The old body is really installed, and on it a counter reset is allowed (the pre-fix state).
    expect(triggerBodyOf(raw, 'trg_orchestration_boards_immutable')).not.toMatch(/NEW\.post_count/)
    raw.prepare('UPDATE orchestration_boards SET post_count = 1 WHERE run_id = ?').run(runId)
    expect(() =>
      raw.prepare('UPDATE orchestration_boards SET post_count = 0 WHERE run_id = ?').run(runId)
    ).not.toThrow()
    raw.close()

    // One open by the current build is what `db/orchestration-db.ts` and `db/schema/migrate.ts` do.
    const reopened = new OrchestrationDb(path)
    try {
      expect(triggerBodyOf(reopened.db, 'trg_orchestration_boards_immutable')).toMatch(
        /NEW\.post_count < OLD\.post_count/
      )
      reopened.db
        .prepare('UPDATE orchestration_boards SET post_count = 1 WHERE run_id = ?')
        .run(runId)
      expect(() =>
        reopened.db
          .prepare('UPDATE orchestration_boards SET post_count = 0 WHERE run_id = ?')
          .run(runId)
      ).toThrowError(/board_config_immutable/)
    } finally {
      reopened.close()
    }
  })

  it('writes nothing when the stored trigger bodies already match', () => {
    // Review T13 X1: replacing every trigger on every open turned each open into a schema write — it
    // queued behind another connection's BEGIN IMMEDIATE and moved PRAGMA schema_version, which makes
    // an outstanding export snapshot read as board_snapshot_stale. Applying the triggers to a database
    // whose bodies already match must therefore be a read-only no-op. Other startup steps have their
    // own writes (so this asserts the Board triggers' contribution, not the whole open).
    const { path } = databaseFile()
    const db = new OrchestrationDb(path)
    try {
      const versionBefore = db.db.pragma('schema_version', { simple: true }) as number
      const triggersOf = () =>
        db.db
          .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
          .all() as { name: string; sql: string }[]
      const before = triggersOf()

      applyBoardTriggers(db.db)

      expect(db.db.pragma('schema_version', { simple: true })).toBe(versionBefore)
      expect(triggersOf()).toEqual(before)
      expect(before.length).toBeGreaterThanOrEqual(12)
    } finally {
      db.close()
    }
  })

  it('reports a v45 database that lost a Board table as v6, and the replay restores it', () => {
    const { path } = databaseFile()
    new OrchestrationDb(path).close()

    const raw = new Database(path)
    raw.pragma('foreign_keys = OFF')
    raw.exec('DROP TABLE IF EXISTS orchestration_board_member_revocations')
    // The stamp still claims a complete schema: only the probe can tell that the schema is incomplete.
    expect(raw.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION)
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

function triggerBodyOf(db: Database.Database, name: string): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
    .get(name) as { sql: string } | undefined
  return row?.sql ?? ''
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
