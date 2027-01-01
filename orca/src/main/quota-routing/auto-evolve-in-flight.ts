import type {
  AgentCandidateConfig,
  AutoEvolveInFlightFailure,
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

export type AutoEvolveInFlightVerification =
  | { status: 'verified'; launches: AutoEvolveLaunchBinding[] }
  | ({ status: 'failed' } & AutoEvolveInFlightFailure)

function fail(
  reason: AutoEvolveInFlightFailure['reason'],
  detail?: string
): AutoEvolveInFlightVerification {
  return { status: 'failed', reason, ...(detail !== undefined ? { detail } : {}) }
}

export function verifyAutoEvolveInFlight(
  constraint: AutoEvolvePoolConstraint,
  activity: PoolActivityEvidence | undefined,
  terminals: readonly ActiveAgentTerminal[],
  reservations: readonly (string | undefined)[],
  candidates: readonly AgentCandidateConfig[],
  verifyLaunch: VerifyAutoEvolveLaunch | undefined,
  resolver?: PoolModelResolver
): AutoEvolveInFlightVerification {
  const { poolId, launches } = constraint
  const live = activity?.livePtysByTerminalByPool?.get(poolId)
  const observation = activity?.byPool.get(poolId)
  // Unattributed rows are checked first: they also force evidenceAvailable
  // false, so the evidence check would shadow this reason (issue #820).
  if (activity?.poolsWithUnattributedRows.has(poolId)) {
    return fail('pool_unattributed_rows')
  }
  if (!live || !observation?.evidenceAvailable) {
    return fail('evidence_unavailable')
  }
  const byHandle = new Set(launches.map((launch) => launch.terminalHandle))
  const byMutation = new Set(launches.map((launch) => launch.clientMutationId))
  const livePtys = new Set(launches.map((launch) => live.get(launch.terminalHandle)))
  if (launches.length === 0 || byHandle.size !== launches.length || byMutation.size !== launches.length) {
    return fail('launch_binding_invalid')
  }
  if (livePtys.size !== launches.length || livePtys.has(undefined) || livePtys.has(null)) {
    const missing = launches.find((launch) => {
      const pty = live.get(launch.terminalHandle)
      return pty === undefined || pty === null
    })
    return fail('launch_pty_missing', missing?.terminalHandle)
  }
  if (new Set(reservations).size !== reservations.length) {
    return fail('reservation_mismatch')
  }
  const unverified = launches.find((launch) => !verifyLaunch?.(poolId, launch))
  if (unverified) {
    return fail('launch_not_verified', unverified.terminalHandle)
  }
  if (reservations.some((id) => id === undefined || !byMutation.has(id))) {
    return fail('reservation_mismatch')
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
        return fail('untracked_active_terminal', terminal.terminalHandle ?? terminal.agent)
      }
    }
  }
  // Every observation now joins an original launch, including idle live PTYs.
  return { status: 'verified', launches: launches.map((launch) => ({ ...launch })) }
}
