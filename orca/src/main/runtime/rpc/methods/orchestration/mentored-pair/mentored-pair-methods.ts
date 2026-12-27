import { defineMethod } from '../../../core'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import type { MentoredPairRecord } from '../../../../orchestration/db/mentored-pair-store'
import {
  MentoredPairDeleteParams,
  MentoredPairListParams,
  MentoredPairPatchParams,
  MentoredPairUpsertParams
} from '../../../../../../shared/rpc-contract/orchestration-mentored-pair-params'

/**
 * The four `orchestration.mentoredPair*` verbs (issue #599).
 *
 * Narrow on purpose: they move mentored-pair metadata only. Terminal lifecycle, Run binding and
 * mailbox delivery stay with their own methods — a pair row is a pointer to those facts, never a
 * second copy of them.
 */

function toView(record: MentoredPairRecord) {
  return { ...record }
}

export const ORCHESTRATION_MENTORED_PAIR_METHODS = [
  defineMethod({
    name: 'orchestration.mentoredPairUpsert',
    params: MentoredPairUpsertParams,
    handler: (params, ctx) => {
      const pair = ctx.runtime
        .getOrchestrationDb()
        .upsertMentoredPair(params.pair, { onlyIfAbsent: params.onlyIfAbsent === true })
      return { pair: toView(pair) }
    }
  }),
  defineMethod({
    name: 'orchestration.mentoredPairPatch',
    params: MentoredPairPatchParams,
    handler: (params, ctx) => {
      const db = ctx.runtime.getOrchestrationDb()
      const current = db.readMentoredPair(params.worktreeId)
      if (!current) {
        throw new OrchestrationError(
          'mentored_pair_not_found',
          `No mentored pair recorded for worktree ${params.worktreeId}`
        )
      }
      if (current.runId !== params.runId) {
        throw new OrchestrationError(
          'mentored_pair_run_mismatch',
          `Mentored pair for worktree ${params.worktreeId} belongs to Run ${current.runId}, not ${params.runId}`
        )
      }
      const pair = db.patchMentoredPair(params.worktreeId, params.patch)
      return { pair: toView(pair) }
    }
  }),
  defineMethod({
    name: 'orchestration.mentoredPairList',
    params: MentoredPairListParams,
    handler: (params, ctx) => ({
      pairs: ctx.runtime.getOrchestrationDb().listMentoredPairs(params.worktreeId).map(toView)
    })
  }),
  defineMethod({
    name: 'orchestration.mentoredPairDelete',
    params: MentoredPairDeleteParams,
    handler: (params, ctx) => ({
      deleted: ctx.runtime.getOrchestrationDb().deleteMentoredPair(params.worktreeId)
    })
  })
]
