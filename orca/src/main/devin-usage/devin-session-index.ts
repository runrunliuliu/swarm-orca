import { readOpenCodeDatabase } from '../ai-vault/session-scanner-opencode-sqlite-open'
import { columnExists, tableExists } from '../opencode-usage/schema-helpers'
import { asRecord } from '../ai-vault/session-scanner-record-value'
import { numberValue } from '../ai-vault/session-scanner-token-values'
import { extractString } from '../ai-vault/session-scanner-values'

/**
 * The slice of Devin's `sessions.db` the usage scan needs: the transcript's
 * own `working_directory` field is absent on some installs, so the db is the
 * fallback for workspace attribution and the session's configured model.
 * `createdAtSeconds` is what lets a launch that reported no hook event at all
 * be recognized by its own workspace + start time (issue #857). Timestamps are
 * unix SECONDS; only `id` is required by the schema.
 */
export type DevinSessionIndexRow = {
  workingDirectory: string | null
  model: string | null
  createdAtSeconds: number | null
}

export type DevinSessionIndex = Map<string, DevinSessionIndexRow>

const SESSION_TABLE = 'sessions'
const OPTIONAL_COLUMNS = ['working_directory', 'model', 'created_at'] as const

/**
 * Read every session row from a Devin sessions.db. Returns an empty index when
 * the file is absent or lacks the table; read failures propagate so the scan
 * can report them instead of silently dropping attribution.
 */
export function readDevinSessionIndex(dbPath: string): DevinSessionIndex {
  const index: DevinSessionIndex = new Map()
  return readOpenCodeDatabase({
    dbPath,
    read: (db) => {
      if (!tableExists(db, SESSION_TABLE) || !columnExists(db, SESSION_TABLE, 'id')) {
        return index
      }
      const columns = OPTIONAL_COLUMNS.filter((column) => columnExists(db, SESSION_TABLE, column))
      const statement = db.prepare(
        `SELECT id${columns.map((column) => `, ${column}`).join('')} FROM ${SESSION_TABLE}`
      )
      for (const row of statement.all()) {
        const record = asRecord(row)
        const id = record ? extractString(record.id) : null
        if (!record || !id) {
          continue
        }
        index.set(id, {
          workingDirectory: extractString(record.working_directory),
          model: extractString(record.model),
          createdAtSeconds: positiveSeconds(record.created_at)
        })
      }
      return index
    }
  })
}

/** Absent or non-positive `created_at` stays unknown, never epoch zero. */
function positiveSeconds(value: unknown): number | null {
  const seconds = numberValue(value)
  return seconds > 0 ? seconds : null
}
