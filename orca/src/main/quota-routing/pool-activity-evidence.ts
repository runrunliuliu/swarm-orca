import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import type { AgentHookPaneLivenessProbe } from '../../shared/agent-hook-pane-identity'
import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import type { PoolActivityObservation } from './pool-admission'
import {
  resolvePoolIdForTerminal,
  type ActiveAgentTerminal,
  type PoolModelResolver
} from './pool-terminal-attribution'

// Auto-evolve AE-05 activity evidence: joins hook-status rows to quota pools
// and reports, per pool, whether a non-auto-evolve agent is active and when a
// person last drove one of its terminals.

export type PoolActivityEvidenceDeps = {
  /** Raw hook-status rows (all states — idle terminals still take manual input). */
  getStatusRows: () => readonly AgentStatusIpcPayload[]
  getCandidates: () => readonly AgentCandidateConfig[]
  modelResolver?: PoolModelResolver
  /** True when the row's terminal was launched through the auto-evolve gate.
   *  Its agent run is not "manual", but a person can still type into it — so
   *  auto rows keep contributing input evidence while never counting as a
   *  non-auto agent. */
  isAutoEvolveRow?: (row: AgentStatusIpcPayload) => boolean
  /** Latest `driving`-kind input for the row's terminal: a timestamp, null
   *  when observable-and-quiet, or undefined when THIS row's input cannot be
   *  observed (missing handle, remote PTY, no local facts). */
  getLastDrivingInputAt?: (row: AgentStatusIpcPayload) => number | null | undefined
  /** Pane liveness by paneKey (the same probe the hook ingest uses). Only
   *  `presence: 'absent'` proves a pane cannot take manual input; every other
   *  answer — and a missing probe — stays on the conservative input check. */
  getPaneLiveness?: AgentHookPaneLivenessProbe
  /** A handle can outlive PTY teardown, or still name a terminal under a different pane key. */
  hasTerminalHandleBinding?: (handle: string) => boolean | undefined
}

function toTerminal(row: AgentStatusIpcPayload): ActiveAgentTerminal {
  return {
    agent: row.agentType ?? '',
    profile: row.model ?? null,
    providerSessionId: row.providerSession?.id ?? null,
    connectionId: row.connectionId ?? null,
    paneKey: row.paneKey ?? null,
    terminalHandle: row.terminalHandle ?? null,
    ...(row.restoredUnconfirmed === true ? { restoredUnconfirmed: true } : {})
  }
}

const ACTIVE_STATES = new Set(['working', 'blocked'])

export type PoolActivityEvidence = {
  /** Per-pool observations; a pool absent here had no attributed agent
   *  terminal and is quiet by observation, not by missing evidence. */
  byPool: ReadonlyMap<string, PoolActivityObservation>
  /** Pools an unattributed agent row could plausibly touch: every pool some
   *  candidate of the same agent routes to. Only those pools lose evidence —
   *  an unattributed `codex` row says nothing about a `devin` pool. */
  poolsWithUnattributedRows: ReadonlySet<string>
}

/** Per-pool manual-activity observations keyed by poolId. A pool only gets an
 *  entry when at least one status row attributes to it; pools with no
 *  attributed terminal report `evidenceAvailable: true` with quiet facts —
 *  no agent terminal means no observable agent input on that pool. A pool
 *  whose attributed rows cannot all be input-observed, or that an
 *  unattributed row of the same agent could touch, reports
 *  `evidenceAvailable: false` — auto admission treats that as closed. */
export function collectPoolActivityEvidence(deps: PoolActivityEvidenceDeps): PoolActivityEvidence {
  const candidates = deps.getCandidates()
  const poolsByAgent = new Map<string, Set<string>>()
  for (const candidate of candidates) {
    let pools = poolsByAgent.get(candidate.agent)
    if (!pools) {
      pools = new Set()
      poolsByAgent.set(candidate.agent, pools)
    }
    pools.add(candidate.poolId)
  }

  const evidence = new Map<
    string,
    { nonAutoAgentActive: boolean; lastManualInputAt: number | null; allObservable: boolean }
  >()
  const unattributedAgents = new Set<string>()
  for (const row of deps.getStatusRows()) {
    if (!row.agentType) {
      continue
    }
    const terminal = toTerminal(row)
    const ambiguous = !terminal.profile && (poolsByAgent.get(row.agentType)?.size ?? 0) > 1
    const poolId =
      ambiguous || row.restoredUnconfirmed
        ? null
        : resolvePoolIdForTerminal(terminal, candidates, deps.modelResolver)
    if (!poolId) {
      unattributedAgents.add(row.agentType)
      continue
    }
    const auto = deps.isAutoEvolveRow?.(row) === true
    let entry = evidence.get(poolId)
    if (!entry) {
      entry = { nonAutoAgentActive: false, lastManualInputAt: null, allObservable: true }
      evidence.set(poolId, entry)
    }
    if (!auto && ACTIVE_STATES.has(row.state)) {
      entry.nonAutoAgentActive = true
    }
    // A missing input record alone never proves teardown.
    if (
      row.state === 'done' &&
      row.connectionId === null &&
      !row.structuredHost &&
      deps.getPaneLiveness?.(row.paneKey).presence === 'absent' &&
      (!row.terminalHandle || deps.hasTerminalHandleBinding?.(row.terminalHandle) === false)
    ) {
      continue
    }
    const lastInput = deps.getLastDrivingInputAt?.(row)
    if (lastInput === undefined) {
      entry.allObservable = false
    } else if (lastInput !== null) {
      entry.lastManualInputAt = Math.max(entry.lastManualInputAt ?? 0, lastInput)
    }
  }

  const poolsWithUnattributedRows = new Set<string>()
  for (const agent of unattributedAgents) {
    for (const poolId of poolsByAgent.get(agent) ?? []) {
      poolsWithUnattributedRows.add(poolId)
    }
  }

  const byPool = new Map<string, PoolActivityObservation>()
  const poolIds = new Set([...evidence.keys(), ...poolsWithUnattributedRows])
  for (const poolId of poolIds) {
    const entry = evidence.get(poolId)
    byPool.set(poolId, {
      evidenceAvailable: (entry?.allObservable ?? true) && !poolsWithUnattributedRows.has(poolId),
      nonAutoAgentActive: entry?.nonAutoAgentActive ?? false,
      lastManualInputAt: entry?.lastManualInputAt ?? null
    })
  }
  return { byPool, poolsWithUnattributedRows }
}
