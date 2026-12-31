import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import { piSessionForRow } from './pi-session-model'
import {
  MANUAL_IDLE_COOLDOWN_MS,
  MANUAL_INPUT_PENDING_MS,
  MANUAL_OUTPUT_QUIET_MS,
  type PoolActivityObservation,
  type PtyActivityTimestamps
} from './pool-admission'
import {
  resolvePoolIdForTerminal,
  type ActiveAgentTerminal,
  type PoolModelResolver
} from './pool-terminal-attribution'

// Auto-evolve AE-05 activity evidence: joins hook-status rows to quota pools
// and reports non-auto-evolve agent activity and paired timestamps per live PTY.

export type PoolActivityEvidenceDeps = {
  /** Raw hook-status rows (all states — idle terminals still take manual input). */
  getStatusRows: () => readonly AgentStatusIpcPayload[]
  getCandidates: () => readonly AgentCandidateConfig[]
  modelResolver?: PoolModelResolver
  /** True when the row's terminal was launched through the auto-evolve gate.
   *  Its agent run is not "manual", but a person can still type into it — so
   *  auto rows keep contributing PTY evidence while never counting as a
   *  non-auto agent. */
  isAutoEvolveRow?: (row: AgentStatusIpcPayload) => boolean
  /** The connected PTY holding the row's pane, or null when the runtime
   *  positively knows none does, or undefined when it cannot answer yet.
   *  paneKey — not the volatile terminalHandle, which persistence strips and
   *  daemon takeover re-mints — is the cross-restart anchor. */
  getLivePtyIdForPaneKey?: (paneKey: string) => string | null | undefined
  /** Resolves a live local pane's terminalHandle when an HTTP-hook status row
   *  omits it. Only consulted for confirmed local pane rows with a live PTY. */
  getTerminalHandleForPaneKey?: (paneKey: string) => string | null | undefined
  /** Latest `driving`-kind input for a live PTY: a timestamp, null when
   *  observable-and-quiet, or undefined when THIS pty's input cannot be
   *  observed (no local facts, remote PTY). */
  getLastDrivingInputAt?: (ptyId: string) => number | null | undefined
  /** Latest live output, null before any output, or undefined if unobservable. */
  getLastOutputAt?: (ptyId: string) => number | null | undefined
  /** Reference timestamp for manual-activity quiet windows (defaults to Date.now()). */
  now?: number
}

function toTerminal(row: AgentStatusIpcPayload): ActiveAgentTerminal {
  return {
    ...piSessionForRow(row),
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

function isUnattributedRowQuiet(
  row: Pick<AgentStatusIpcPayload, 'receivedAt' | 'stateStartedAt'>,
  inputAt: number | null,
  outputAt: number | null,
  now: number
): boolean {
  const rowTimestamp = Math.max(row.stateStartedAt, row.receivedAt)
  if (!Number.isFinite(rowTimestamp) || now < rowTimestamp + MANUAL_IDLE_COOLDOWN_MS) {
    return false
  }
  if (
    inputAt !== null &&
    (!Number.isFinite(inputAt) || now < inputAt + MANUAL_INPUT_PENDING_MS + MANUAL_IDLE_COOLDOWN_MS)
  ) {
    return false
  }
  if (
    outputAt !== null &&
    (!Number.isFinite(outputAt) ||
      now < outputAt + MANUAL_OUTPUT_QUIET_MS + MANUAL_IDLE_COOLDOWN_MS)
  ) {
    return false
  }
  return true
}

export type PoolActivityEvidence = {
  /** Per-pool observations; a pool absent here had no attributed agent
   *  terminal and is quiet by observation, not by missing evidence. */
  byPool: ReadonlyMap<string, PoolActivityObservation>
  livePtysByTerminalByPool?: ReadonlyMap<string, ReadonlyMap<string, string | null>>
  /** Pools an unattributed agent row could plausibly touch: every pool some
   *  candidate of the same agent routes to. Only those pools lose evidence —
   *  an unattributed `codex` row says nothing about a `devin` pool. */
  poolsWithUnattributedRows: ReadonlySet<string>
}

/** Per-pool manual-activity observations keyed by poolId. A pool only gets an
 *  entry when at least one status row attributes to it; pools with no
 *  attributed terminal report `evidenceAvailable: true` with quiet facts —
 *  no agent terminal means no observable agent input on that pool. A pool
 *  whose attributed rows cannot all be observed, or that an
 *  unattributed row of the same agent could touch, reports
 *  `evidenceAvailable: false` — auto admission treats that as closed. */
export function collectPoolActivityEvidence(deps: PoolActivityEvidenceDeps): PoolActivityEvidence {
  const now = deps.now ?? Date.now()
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
    { nonAutoAgentActive: boolean; ptyActivity: PtyActivityTimestamps[]; allObservable: boolean }
  >()
  const unattributedAgents = new Set<string>()
  const livePtysByTerminalByPool = new Map<string, Map<string, string | null>>()
  for (const row of deps.getStatusRows()) {
    if (!row.agentType) {
      continue
    }
    // Local pane rows answer liveness before attribution: a pane with no
    // connected PTY is history — dead pane, archived worktree, closed record —
    // so it must neither mark its agent's pools unattributed nor create an
    // empty evidence entry. Remote (SSH) and structured-session rows have no
    // local pane PTY to anchor and stay on the conservative path below.
    const localPaneRow = row.connectionId === null && row.structuredHost === undefined
    let livePtyId: string | null | undefined
    if (localPaneRow) {
      livePtyId = deps.getLivePtyIdForPaneKey?.(row.paneKey)
      if (livePtyId === null) {
        continue
      }
    }
    const resolvedHandle =
      row.terminalHandle ||
      (localPaneRow && !row.restoredUnconfirmed && typeof livePtyId === 'string' && row.paneKey
        ? deps.getTerminalHandleForPaneKey?.(row.paneKey) || undefined
        : undefined)
    const resolvedRow =
      resolvedHandle && resolvedHandle !== row.terminalHandle
        ? { ...row, terminalHandle: resolvedHandle }
        : row
    const terminal = toTerminal(resolvedRow)
    // Hooks that never carry a model (Devin) can still resolve one through the
    // session-index resolver; only then is a multi-pool agent's row ambiguous.
    // Backfilling profile here also keeps resolvePoolIdForTerminal from
    // resolving the same terminal twice.
    if (!terminal.profile) {
      terminal.profile = deps.modelResolver?.resolveTerminalModel(terminal) ?? null
    }
    const ambiguous = !terminal.profile && (poolsByAgent.get(row.agentType)?.size ?? 0) > 1
    const poolId =
      ambiguous || row.restoredUnconfirmed
        ? null
        : resolvePoolIdForTerminal(terminal, candidates, deps.modelResolver)
    const auto = deps.isAutoEvolveRow?.(resolvedRow) === true
    if (!poolId) {
      if (auto || ACTIVE_STATES.has(row.state) || !localPaneRow || typeof livePtyId !== 'string') {
        unattributedAgents.add(row.agentType)
        continue
      }
      const inputAt = deps.getLastDrivingInputAt?.(livePtyId)
      const outputAt = deps.getLastOutputAt?.(livePtyId)
      if (
        inputAt === undefined ||
        outputAt === undefined ||
        !isUnattributedRowQuiet(row, inputAt, outputAt, now)
      ) {
        unattributedAgents.add(row.agentType)
      }
      continue
    }
    let entry = evidence.get(poolId)
    if (!entry) {
      entry = { nonAutoAgentActive: false, ptyActivity: [], allObservable: true }
      evidence.set(poolId, entry)
    }
    if (!auto && ACTIVE_STATES.has(row.state)) {
      entry.nonAutoAgentActive = true
    }
    if (typeof livePtyId !== 'string') {
      entry.allObservable = false
      continue
    }
    if (resolvedRow.terminalHandle && localPaneRow) {
      const terminals = livePtysByTerminalByPool.get(poolId) ?? new Map<string, string | null>()
      const existing = terminals.get(resolvedRow.terminalHandle)
      terminals.set(
        resolvedRow.terminalHandle,
        existing === undefined || existing === livePtyId ? livePtyId : null
      )
      livePtysByTerminalByPool.set(poolId, terminals)
    }
    const inputAt = deps.getLastDrivingInputAt?.(livePtyId)
    const outputAt = deps.getLastOutputAt?.(livePtyId)
    if (inputAt === undefined || outputAt === undefined) {
      entry.allObservable = false
    } else {
      entry.ptyActivity.push({ inputAt, outputAt })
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
      ptyActivity: entry?.ptyActivity ?? []
    })
  }
  return { byPool, poolsWithUnattributedRows, livePtysByTerminalByPool }
}
