import { defineMethod } from '../../../core'
import { BoardExportParams } from '../../../../../../shared/rpc-contract/orchestration-board-params'
import { boardExportPage } from '../../../../orchestration/db/board/board-store'
import { optionalBoardCallerProof, requireBoardObserver } from './board-authorization'

/**
 * `orchestration.boardExport` — snapshot-bound archive pages, owner/observer only (§5.5).
 *
 * Read-only by contract: no access row and no durable receipt, exactly like `boardInspect`. The first
 * page mints the snapshot reference and returns it; every later page must present it, and a reference
 * from another Run, another database generation or another filter set is `board_snapshot_stale` — never a
 * silently different page. Concurrent appends cannot leak into a traversal that already started.
 *
 * A live export is `interim` by nature: only a cutoff plus quiescence makes an export final (§5.5). That
 * label belongs to the caller; this method reports the snapshot it actually read (`closedAt` included).
 */
export const BOARD_EXPORT_METHOD = defineMethod({
  name: 'orchestration.boardExport',
  params: BoardExportParams,
  handler: (params, ctx) => {
    const proof = optionalBoardCallerProof(ctx, params.from)
    requireBoardObserver(ctx, proof, params.run)
    return boardExportPage(ctx.runtime.getOrchestrationDb(), {
      runId: params.run,
      kind: params.kind,
      ...(params.snapshot === undefined ? {} : { snapshotRef: params.snapshot }),
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
      ...(params.limit === undefined ? {} : { limit: params.limit }),
      filters: {
        ...(params.tag === undefined ? {} : { tag: params.tag }),
        ...(params.author === undefined ? {} : { author: params.author })
      }
    })
  }
})
