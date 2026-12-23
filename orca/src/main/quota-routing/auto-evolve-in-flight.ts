import type {
  AgentCandidateConfig,
  AutoEvolveLaunchBinding,
  AutoEvolvePoolConstraint
} from '../../shared/agent-quota-routing-types'
import type { PoolActivityEvidence } from './pool-activity-evidence'
import {
  resolvePoolIdForTerminal,
  type ActiveAgentTerminal,
  type PoolModelResolver
} from './pool-terminal-attribution'

export type VerifyAutoEvolveLaunch = (poolId: string, binding: AutoEvolveLaunchBinding) => boolean

export function verifyAutoEvolveInFlight(
  constraint: AutoEvolvePoolConstraint,
  activity: PoolActivityEvidence | undefined,
  terminals: readonly ActiveAgentTerminal[],
  reservations: readonly (string | undefined)[],
  candidates: readonly AgentCandidateConfig[],
  verifyLaunch: VerifyAutoEvolveLaunch | undefined,
  resolver?: PoolModelResolver
): AutoEvolveLaunchBinding[] | undefined {
  const { poolId, launches } = constraint
  const live = activity?.livePtysByTerminalByPool?.get(poolId)
  const observation = activity?.byPool.get(poolId)
  if (!live || !observation?.evidenceAvailable || activity?.poolsWithUnattributedRows.has(poolId)) {
    return undefined
  }
  const byHandle = new Set(launches.map((launch) => launch.terminalHandle))
  const byMutation = new Set(launches.map((launch) => launch.clientMutationId))
  const livePtys = new Set(launches.map((launch) => live.get(launch.terminalHandle)))
  if (
    launches.length === 0 ||
    byHandle.size !== launches.length ||
    byMutation.size !== launches.length ||
    livePtys.size !== launches.length ||
    livePtys.has(undefined) ||
    livePtys.has(null) ||
    new Set(reservations).size !== reservations.length ||
    !launches.every((launch) => verifyLaunch?.(poolId, launch)) ||
    reservations.some((id) => id === undefined || !byMutation.has(id))
  ) {
    return undefined
  }
  const agents = new Set(
    candidates
      .filter((candidate) => candidate.poolId === poolId)
      .map((candidate) => candidate.agent)
  )
  for (const terminal of terminals) {
    const attributed = resolvePoolIdForTerminal(terminal, candidates, resolver)
    if (attributed === poolId || (!attributed && agents.has(terminal.agent))) {
      if (
        terminal.connectionId ||
        terminal.restoredUnconfirmed ||
        !terminal.terminalHandle ||
        !byHandle.has(terminal.terminalHandle) ||
        attributed !== poolId
      ) {
        return undefined
      }
    }
  }
  // Every observation now joins an original launch, including idle live PTYs.
  return launches.map((launch) => ({ ...launch }))
}
