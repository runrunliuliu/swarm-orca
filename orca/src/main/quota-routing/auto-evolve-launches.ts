import type {
  AgentCandidateConfig,
  AutoEvolveCandidate,
  AgentQuotaRoutingConfig,
  CandidateSkipReason,
  RoutingDecisionSnapshot,
  QuotaRoutingRecommendOptions
} from '../../shared/agent-quota-routing-types'
import {
  evaluateLaunchIdentity,
  evaluateLaunchPathGate,
  type DefaultLaunchIdentity
} from './default-launch-path'
import { resolvePoolIdForTerminal } from './pool-terminal-attribution'

/** The quadruple `recommend(mode:'auto')` bound to a clientMutationId; the
 *  matching `worktree.create` must realize THIS selection, not re-rank. */
export type AutoEvolveRecommendation = {
  explicit?: AutoEvolveCandidate
  clientMutationId: string
  agent: string
  profile: string
  modelId: string | null
  candidateId: string
  poolId: string
  at: number
}

export type AutoEvolveLaunchOutcome =
  | ({ status: 'verified' } & AutoEvolveCandidate)
  | { status: 'verified'; poolId: string }
  | { status: 'mismatch'; expectedPoolId: string; observedPoolId: string | null }
  | { status: 'pending' | 'unverified' }
  | { status: 'unknown_launch' }

export type AgentStatusRowLike = {
  terminalHandle?: string | null
  paneKey?: string | null
  restoredUnconfirmed?: boolean
  connectionId?: string | null
  agentType?: string | null
  model?: string | null
}

/** Matches a hook status row to a launched terminal handle, falling back to the
 *  handle's live paneKey when the hook row omits terminalHandle. Refuses rows
 *  bound to a different handle, remote rows, restored-unconfirmed rows, and
 *  ambiguous multi-row matches. */
export function findAgentStatusRowForHandle(
  snapshot: readonly AgentStatusRowLike[],
  terminalHandle: string,
  paneKey: string | null
): { agent: string | null; model: string | null } | null {
  const rows = snapshot.filter((entry) => {
    if (entry.terminalHandle) {
      return entry.terminalHandle === terminalHandle
    }
    return paneKey !== null && entry.paneKey === paneKey
  })
  const row =
    rows.length === 1 && !rows[0].restoredUnconfirmed && !rows[0].connectionId ? rows[0] : null
  return row ? { agent: row.agentType ?? null, model: row.model ?? null } : null
}

const AUTO_LAUNCH_HANDLE_LIMIT = 512
const AUTO_RECOMMENDATION_TTL_MS = 5 * 60_000
const AUTO_RECOMMENDATION_LIMIT = 256

type PendingAutoLaunch = {
  explicit?: AutoEvolveCandidate
  agent: string
  profile: string
  modelId: string | null
  candidateId: string
  poolId: string
  at: number
}

export function matchesSelection(
  candidate: AgentCandidateConfig | AutoEvolveCandidate,
  selection: AutoEvolveCandidate
) {
  return (
    candidate.candidateId === selection.candidateId &&
    candidate.agent === selection.agent &&
    candidate.profile === selection.profile &&
    candidate.modelId === selection.modelId &&
    candidate.poolId === selection.poolId
  )
}

export class AutoEvolveLaunches {
  /** Launch candidates whose receipt or post-launch identity failed verification;
   *  every later auto request filters them before ranking. In-memory for P0 —
   *  a restart re-verifies from scratch rather than trusting stale bans. */
  private readonly disabledLaunchCandidateIds = new Set<string>()
  private readonly pendingAutoLaunches = new Map<string, PendingAutoLaunch>()
  private readonly autoRecommendations = new Map<string, AutoEvolveRecommendation>()
  private readonly readDefaultLaunchIdentity:
    | ((agent: string, profile?: string) => DefaultLaunchIdentity | null)
    | undefined
  private readonly findAgentStatusRow:
    | ((terminalHandle: string) => { agent: string | null; model: string | null } | null)
    | undefined
  /** Exempt the run from manual activity, never exempt its interactive input. */
  private readonly autoEvolveTerminalHandles = new Map<string, number>()

  constructor(
    private readonly getConfig: () => AgentQuotaRoutingConfig | null,
    private readonly recordError: (id: string) => void,
    readDefault: AutoEvolveLaunches['readDefaultLaunchIdentity'],
    findRow: AutoEvolveLaunches['findAgentStatusRow']
  ) {
    this.readDefaultLaunchIdentity = readDefault
    this.findAgentStatusRow = findRow
  }

  bind(options: QuotaRoutingRecommendOptions, decision: RoutingDecisionSnapshot, now: number) {
    const config = this.getConfig()
    if (!config) {
      return
    }
    // AE-02: an auto recommendation carrying a clientMutationId binds the
    // selected quadruple; the matching worktree.create reuses it verbatim.
    if (options.mode === 'auto') {
      if (options.clientMutationId) {
        this.autoRecommendations.delete(options.clientMutationId)
      }
      const explicit = options.autoEvolveCandidate
      const candidate = config.candidates.find(
        (entry) => entry.candidateId === decision.selectedCandidateId
      )
      // AE-15: echo even when admission holds the selection (issue #302).
      if (explicit) {
        decision.autoEvolveCandidate = { ...explicit }
      }
      const bindable = candidate && (!explicit || matchesSelection(candidate, explicit))
      if (!bindable || !options.clientMutationId) {
        return
      }
      this.autoRecommendations.set(options.clientMutationId, {
        ...(explicit ? { explicit: { ...explicit } } : {}),
        clientMutationId: options.clientMutationId,
        agent: candidate.agent,
        profile: candidate.profile,
        modelId: candidate.modelId ?? null,
        candidateId: candidate.candidateId,
        poolId: candidate.poolId,
        at: now
      })
      while (this.autoRecommendations.size > AUTO_RECOMMENDATION_LIMIT) {
        const oldest = this.autoRecommendations.keys().next().value
        if (oldest === undefined) {
          break
        }
        this.autoRecommendations.delete(oldest)
      }
    }
  }
  take(clientMutationId: string | undefined, now: number) {
    if (!clientMutationId) {
      return null
    }
    const entry = this.autoRecommendations.get(clientMutationId)
    if (!entry) {
      return null
    }
    this.autoRecommendations.delete(clientMutationId)
    if (now < entry.at || now - entry.at > AUTO_RECOMMENDATION_TTL_MS) {
      return null
    }
    return entry
  }
  /** AE-02 gate results for every configured candidate; only consumed by
   *  `mode: 'auto'` ranking. The default identity is re-read from the agent's
   *  own configuration on every call — drift between recommend and create is
   *  caught by the quadruple binding, not by re-ranking. */
  launchGateSkipReasons(explicit?: AutoEvolveCandidate): ReadonlyMap<string, CandidateSkipReason> {
    const gates = new Map<string, CandidateSkipReason>()
    const identities = new Map<string, DefaultLaunchIdentity | null>()
    const awaitingProof = new Set(
      [...this.pendingAutoLaunches.values()].filter((p) => p.explicit).map((p) => p.candidateId)
    )
    const candidates = this.getConfig()?.candidates ?? []
    for (const candidate of candidates) {
      if (awaitingProof.has(candidate.candidateId)) {
        gates.set(candidate.candidateId, 'launch_path_unverified')
        continue
      }
      if (explicit && (candidate.agent !== 'codex' || !matchesSelection(candidate, explicit))) {
        gates.set(candidate.candidateId, 'launch_path_unverified')
        continue
      }
      if (!identities.has(candidate.agent)) {
        identities.set(
          candidate.agent,
          this.readDefaultLaunchIdentity?.(candidate.agent, explicit?.profile) ?? null
        )
      }
      const reason = evaluateLaunchPathGate({
        candidate,
        identity: identities.get(candidate.agent) ?? null,
        disabledCandidateIds: this.disabledLaunchCandidateIds
      })
      if (reason) {
        gates.set(candidate.candidateId, reason)
      } else if (
        !this.hasUniqueSource(candidate) ||
        this.uniquePath(candidate.agent, candidate.modelId) !== candidate ||
        (explicit &&
          resolvePoolIdForTerminal(
            { agent: candidate.agent, profile: candidate.modelId },
            candidates
          ) !== candidate.poolId)
      ) {
        gates.set(candidate.candidateId, 'launch_pool_ambiguous')
      }
    }
    return gates
  }

  private hasUniqueSource(candidate: AgentCandidateConfig): boolean {
    const pools = this.getConfig()?.pools ?? []
    const source = pools.find((pool) => pool.poolId === candidate.poolId)?.rateLimitSource
    return (
      !!source &&
      source.provider === candidate.agent &&
      source.runtime !== 'wsl' &&
      pools.filter(
        (pool) =>
          pool.rateLimitSource?.provider === source.provider &&
          pool.rateLimitSource.bucket === source.bucket
      ).length === 1
    )
  }

  // Hooks report model, not profile. Only an unambiguous inverse mapping is evidence.
  private uniquePath(agent: string, model: string | undefined) {
    const matches = (this.getConfig()?.candidates ?? []).filter(
      (candidate) => candidate.agent === agent && candidate.modelId === model
    )
    return matches.length === 1 ? matches[0] : undefined
  }

  disableAutoEvolvePath(candidateId: string, poolId: string): void {
    this.disabledLaunchCandidateIds.add(candidateId)
    this.recordError(poolId)
  }

  /** Registers an approved auto-evolve launch so the post-launch identity
   *  check and the AE-05 activity feed can recognize its terminal. Called by
   *  the worktree.create handler after a successful create. */
  noteAutoEvolveLaunch(record: {
    explicit?: AutoEvolveCandidate
    agent: string
    terminalHandle: string
    candidateId: string
    poolId: string
    profile: string
    modelId: string | null
    now?: number
  }): void {
    const now = record.now ?? Date.now()
    this.pendingAutoLaunches.set(record.terminalHandle, {
      explicit: record.explicit,
      agent: record.agent,
      profile: record.profile,
      modelId: record.modelId,
      candidateId: record.candidateId,
      poolId: record.poolId,
      at: now
    })
    this.autoEvolveTerminalHandles.set(record.terminalHandle, now)
    while (this.autoEvolveTerminalHandles.size > AUTO_LAUNCH_HANDLE_LIMIT) {
      const oldest = this.autoEvolveTerminalHandles.keys().next().value
      if (oldest === undefined) {
        break
      }
      this.autoEvolveTerminalHandles.delete(oldest)
      this.pendingAutoLaunches.delete(oldest)
    }
  }

  isAutoEvolveLaunchHandle(terminalHandle: string | null | undefined): boolean {
    return typeof terminalHandle === 'string' && this.autoEvolveTerminalHandles.has(terminalHandle)
  }

  /** Post-launch verification (AE-02): the host reads the agent status row
   *  for the terminal itself — the caller only names the handle. The observed
   *  agent/model must attribute back to the admitted pool AND match the
   *  model the verified quadruple pinned; either mismatch disables that
   *  candidate's path for every later auto request. */
  recordLaunchOutcome(params: { terminalHandle: string; now?: number }): AutoEvolveLaunchOutcome {
    const pending = this.pendingAutoLaunches.get(params.terminalHandle)
    if (!pending) {
      return { status: 'unknown_launch' }
    }
    const config = this.getConfig()
    const row = this.findAgentStatusRow?.(params.terminalHandle) ?? null
    const unverified = () => {
      if (pending.explicit) {
        this.disableAutoEvolvePath(pending.candidateId, pending.poolId)
        this.pendingAutoLaunches.delete(params.terminalHandle)
      }
      return { status: 'unverified' } as const
    }
    // No config or pinned model can never verify; a missing status row is
    // pending evidence, not a failed launch — keep the record for a later
    // poll (issue #317).
    if (!config || !pending.modelId) {
      return unverified()
    }
    const verdict = evaluateLaunchIdentity({
      observedAgent: row?.agent ?? null,
      observedModel: row?.model ?? null,
      expected: {
        agent: pending.agent,
        poolId: pending.poolId,
        modelId: pending.modelId
      },
      resolvePoolId: (agent, model) => {
        if (pending.explicit) {
          return resolvePoolIdForTerminal({ agent, profile: model }, config.candidates)
        }
        const path = this.uniquePath(agent, model)
        return path?.profile === pending.profile ? path.poolId : null
      }
    })
    if (verdict.status === 'verified') {
      const observedModel = row?.model ?? null
      if (pending.explicit) {
        const path = this.uniquePath(pending.agent, pending.explicit.modelId)
        const identity = this.readDefaultLaunchIdentity?.(pending.agent, pending.profile)
        if (
          !path ||
          !matchesSelection(path, pending.explicit) ||
          !this.hasUniqueSource(path) ||
          identity?.profile !== path.profile ||
          !observedModel ||
          identity.modelId !== observedModel
        ) {
          return unverified()
        }
        this.pendingAutoLaunches.delete(params.terminalHandle)
        return {
          status: 'verified',
          agent: path.agent,
          profile: identity.profile,
          modelId: observedModel,
          candidateId: path.candidateId,
          poolId: verdict.poolId
        }
      }
      this.pendingAutoLaunches.delete(params.terminalHandle)
      return { status: 'verified', poolId: verdict.poolId }
    }
    if (verdict.status === 'unverified') {
      // Observed fields missing or pool attribution unresolved: evidence is
      // still landing, not contradicted — retryable, record kept.
      return { status: 'pending' }
    }
    this.disableAutoEvolvePath(pending.candidateId, pending.poolId)
    this.pendingAutoLaunches.delete(params.terminalHandle)
    return {
      status: 'mismatch',
      expectedPoolId: verdict.expectedPoolId,
      observedPoolId: verdict.observedPoolId
    }
  }
}
