import type { RunRow } from '../../types'
import type { OrchestrationDb } from '../orchestration-db'
import {
  isEquivalentPaneKey,
  paneKeyMatchSuffix,
  RUN_PANE_KEY_MATCH_SUFFIX_SQL
} from '../pane-key-match'
import { RUN_COLUMN_LIST } from '../row-column-lists'

// Why: a live terminal's `tabId:leafId` can be re-minted (renderer materialization, break-out)
// after its Run was created. The binding then keeps the old key, and `check` — which resolves
// through the live pane key — reads an empty direct mailbox forever while `send` still reaches the
// durable Run through handle ownership (#585). Following the live key keeps the two halves symmetric.
const RUNS_BOUND_TO_HANDLE_SQL = `SELECT ${RUN_COLUMN_LIST} FROM runs
         WHERE coordinator_handle = ? AND coordinator_pane_key IS NOT NULL
           AND retired_at IS NULL AND legacy = 0
         ORDER BY rowid`
// Why: a renderer-spawned pane has no `term_` handle (ensurePaneOrchestrationRun), so its only
// link back to the Run is the pane key it was created with.
const RUNS_BOUND_TO_HANDLELESS_PANE_SQL = `SELECT ${RUN_COLUMN_LIST} FROM runs
         WHERE coordinator_handle IS NULL AND coordinator_pane_key IS NOT NULL
           AND retired_at IS NULL AND legacy = 0
           AND ${RUN_PANE_KEY_MATCH_SUFFIX_SQL} = ?
         ORDER BY rowid`

function runsBoundToPaneKeyByHandle(db: OrchestrationDb['db'], handle: string): RunRow[] {
  return db.prepare(RUNS_BOUND_TO_HANDLE_SQL).all(handle) as RunRow[]
}

function runsBoundToHandlelessPane(
  db: OrchestrationDb['db'],
  previousPaneKey: string
): RunRow[] {
  return (
    db
      .prepare(RUNS_BOUND_TO_HANDLELESS_PANE_SQL)
      .all(paneKeyMatchSuffix(previousPaneKey)) as RunRow[]
  ).filter(
    (run) =>
      run.coordinator_pane_key !== null &&
      isEquivalentPaneKey(run.coordinator_pane_key, previousPaneKey)
  )
}

/**
 * Move the Run a live terminal coordinates onto its current pane key, when that is unambiguous.
 *
 * The caller supplies the handle (and, for the graph-sync path, the key the PTY held before the
 * statement so a handle-less renderer Run can still be found). At most one drifted live Run is
 * migrated: zero means nothing to do, more than one means the handle no longer names a single
 * binding and guessing would reassign someone else's mailbox. A Run already bound to the new pane
 * is a conflict, not a duplicate. `consumer_generation` is deliberately untouched — the process and
 * its delivery consumer are the same, this is the same pane under a new name.
 */
export function rekeyRunCoordinatorPaneKey(
  this: OrchestrationDb,
  params: {
    handle: string | null
    /** The key the PTY held before this graph statement; only used when the handle names none. */
    previousPaneKey?: string | null
    nextPaneKey: string
  }
): RunRow | undefined {
  const nextPaneKey = params.nextPaneKey
  if (!nextPaneKey) {
    return undefined
  }
  let candidates = params.handle ? runsBoundToPaneKeyByHandle(this.db, params.handle) : []
  if (candidates.length === 0 && params.previousPaneKey) {
    candidates = runsBoundToHandlelessPane(this.db, params.previousPaneKey)
  }
  const drifted = candidates.filter((run) => run.coordinator_pane_key !== nextPaneKey)
  if (drifted.length !== 1) {
    return undefined
  }
  const target = drifted[0]!
  if (this.runsBoundToPane(nextPaneKey).some((run) => run.id !== target.id)) {
    return undefined
  }
  this.db
    .prepare(
      `UPDATE runs SET coordinator_pane_key = ?, updated_at = datetime('now')
       WHERE id = ? AND coordinator_pane_key = ?`
    )
    .run(nextPaneKey, target.id, target.coordinator_pane_key)
  return this.getRun(target.id)
}

export type RunPaneKeyDriftMethods = {
  rekeyRunCoordinatorPaneKey: typeof rekeyRunCoordinatorPaneKey
}

export function attachRunPaneKeyDrift(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    rekeyRunCoordinatorPaneKey
  })
}
