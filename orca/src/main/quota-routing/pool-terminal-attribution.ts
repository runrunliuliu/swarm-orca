import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import type { PiSession } from './pi-session-model'

export type ActiveAgentTerminal = {
  piSession?: PiSession
  agent: string
  profile?: string | null
  /** Provider-owned session id (e.g. Devin's hook `session_id`) used to join
   *  a model the hook payload itself never carried. */
  providerSessionId?: string | null
  /** SSH connection the status arrived on; null means local transport. */
  connectionId?: string | null
  /** Pane/terminal identity carried for activity-evidence joins (AE-05); not
   *  used for pool attribution. */
  paneKey?: string | null
  terminalHandle?: string | null
  /** Hydrated nonterminal state not yet confirmed by a live hook; never counts
   *  as in-flight. */
  restoredUnconfirmed?: boolean
}

/** Synchronous, cache-backed model lookups for terminals whose hook payload
 *  carries no model (Devin). Implemented by `agent-model-resolver.ts`. */
export type PoolModelResolver = {
  resolveTerminalModel(terminal: ActiveAgentTerminal): string | null
  resolveModelFamily(model: string): string | null
}

/** Distinct poolIds a reported model hits exactly, via `profile` or `modelId`.
 *  Size > 1 is ambiguous and must stay unattributed — never resolved by config
 *  order. */
function exactPoolIdsForModel(
  model: string,
  matchingAgent: readonly AgentCandidateConfig[]
): ReadonlySet<string> {
  const poolIds = new Set<string>()
  for (const candidate of matchingAgent) {
    if (candidate.profile === model || candidate.modelId === model) {
      poolIds.add(candidate.poolId)
    }
  }
  return poolIds
}

function singlePoolId(poolIds: ReadonlySet<string>): string | null {
  return poolIds.size === 1 ? [...poolIds][0] : null
}

export function resolvePoolIdForTerminal(
  terminal: ActiveAgentTerminal,
  candidates: readonly AgentCandidateConfig[],
  modelResolver?: PoolModelResolver
): string | null {
  const matchingAgent = candidates.filter((candidate) => candidate.agent === terminal.agent)
  if (matchingAgent.length === 0) {
    return null
  }
  const reportedModel = terminal.profile ?? modelResolver?.resolveTerminalModel(terminal) ?? null
  if (reportedModel) {
    const direct = exactPoolIdsForModel(reportedModel, matchingAgent)
    if (direct.size > 0) {
      // Exact hits win over family resolution; multiple pools stay unattributed.
      return singlePoolId(direct)
    }
    // Devin sessions.db reports variant uids (`swe-2-flash-medium`) while
    // config profiles are family ids (`swe-2-flash`): on an exact miss, retry
    // once through the catalog's variant→family map. A catalog miss or a
    // conflicting mapping resolves to null and stays unattributed.
    const family = modelResolver?.resolveModelFamily(reportedModel) ?? null
    if (family !== null && family !== reportedModel) {
      return singlePoolId(exactPoolIdsForModel(family, matchingAgent))
    }
    return null
  }
  const distinctPools = new Set(matchingAgent.map((candidate) => candidate.poolId))
  if (distinctPools.size === 1) {
    return matchingAgent[0].poolId
  }
  // When multiple distinct pools share one agent and the terminal carries no profile,
  // only attribute to an explicit "default" profile; never guess by config array order.
  const defaultMatches = matchingAgent.filter((candidate) => candidate.profile === 'default')
  if (defaultMatches.length === 1) {
    return defaultMatches[0].poolId
  }
  return null
}

export function countPoolTerminals(
  activeTerminals: readonly ActiveAgentTerminal[],
  candidates: readonly AgentCandidateConfig[],
  resolver?: PoolModelResolver
) {
  const terminalCountsByPool = new Map<string, number>()
  const seen = new Set<string>()
  for (const terminal of activeTerminals) {
    if (terminal.restoredUnconfirmed === true) {
      continue
    }
    const poolId = resolvePoolIdForTerminal(terminal, candidates, resolver)
    if (!poolId) {
      continue
    }
    const handle = terminal.terminalHandle ?? terminal.paneKey
    if (handle) {
      const key = JSON.stringify([poolId, terminal.connectionId, handle])
      if (seen.has(key)) {
        continue
      }
      seen.add(key)
    }
    terminalCountsByPool.set(poolId, (terminalCountsByPool.get(poolId) ?? 0) + 1)
  }

  return terminalCountsByPool
}
