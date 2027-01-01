import type {
  AgentCandidateConfig,
  AutoEvolveCandidate,
  AutoEvolveLaunchBinding,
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
import { piSessionForRow, type PiSession, type QuotaStatusRow } from './pi-session-model'
import { resolvePoolIdForTerminal } from './pool-terminal-attribution'
import type { AntigravityModelCatalog } from './antigravity-model-catalog'
import type { LaunchWindow } from './agent-model-resolver'

/** The quadruple `recommend(mode:'auto')` bound to a clientMutationId; the
 *  matching `worktree.create` must realize THIS selection, not re-rank. */
export type AutoEvolveRecommendation = {
  explicit?: AutoEvolveCandidate
  clientMutationId: string
  poolConstraint?: QuotaRoutingRecommendOptions['autoEvolvePoolConstraint']
  taskTier?: QuotaRoutingRecommendOptions['taskTier']
  requiredCapabilities?: QuotaRoutingRecommendOptions['requiredCapabilities']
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

export type AgentStatusRowLike = QuotaStatusRow & {
  terminalHandle?: string | null
  paneKey?: string | null
  /** Provider-owned session id for post-launch model joins (e.g. Devin's
   *  sessions.db, CodeBuddy's session JSONL). Hook rows carry it as
   *  `providerSession.id`; `providerSessionId` is the flattened test seam. */
  providerSessionId?: string | null
}

/** Matches a hook status row to a launched terminal handle, falling back to the
 *  handle's live paneKey when the hook row omits terminalHandle. Refuses rows
 *  bound to a different handle, remote rows, restored-unconfirmed rows, and
 *  ambiguous multi-row matches. */
export type AgentStatusRowMatch = {
  piSession?: PiSession
  agent?: string | null
  model?: string | null
  providerSessionId?: string | null
  connectionId?: string | null
  paneKey?: string | null
  terminalHandle?: string | null
}

/** Resolves the model a launched agent actually runs when the hook status row
 *  does not carry one (Devin via sessions.db, CodeBuddy via session JSONL).
 *  Wired by the host; absent means those agents stay `pending`/`unverified`. */
export type LaunchedModelResolver = (agent: string, row: AgentStatusRowMatch) => string | null

/** Resolves a launch that reported no hook status row at all by its bound
 *  workspace and start time (issue #857). Must be unique-or-null: an
 *  ambiguous or absent match is missing evidence, never a guess. */
export type LaunchedSessionResolver = (agent: string, window: LaunchWindow) => string | null

export function findAgentStatusRowForHandle(
  snapshot: readonly AgentStatusRowLike[],
  terminalHandle: string,
  paneKey: string | null
): AgentStatusRowMatch | null {
  const rows = snapshot.filter((entry) => {
    if (entry.terminalHandle) {
      return entry.terminalHandle === terminalHandle
    }
    return paneKey !== null && entry.paneKey === paneKey
  })
  const row =
    rows.length === 1 && !rows[0].restoredUnconfirmed && !rows[0].connectionId ? rows[0] : null
  return row
    ? {
        ...piSessionForRow(row),
        agent: row.agentType ?? null,
        model: row.model ?? null,
        providerSessionId: row.providerSession?.id ?? row.providerSessionId ?? null,
        connectionId: row.connectionId ?? null,
        paneKey: row.paneKey ?? null,
        terminalHandle: row.terminalHandle ?? null
      }
    : null
}

const AUTO_LAUNCH_HANDLE_LIMIT = 512
const AUTO_RECOMMENDATION_TTL_MS = 5 * 60_000
const AUTO_RECOMMENDATION_LIMIT = 256

type PendingAutoLaunch = {
  clientMutationId?: string
  explicit?: AutoEvolveCandidate
  agent: string
  profile: string
  modelId: string | null
  candidateId: string
  poolId: string
  at: number
  /** Workspace this launch was created in; the only identity a hook row would
   *  otherwise have supplied. */
  workingDirectory?: string
}

type VerifiedAutoLaunch = PendingAutoLaunch & {
  providerSessionId?: string | null
  paneKey?: string | null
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
  private readonly verifiedAutoLaunches = new Map<string, VerifiedAutoLaunch>()
  private readonly autoRecommendations = new Map<string, AutoEvolveRecommendation>()
  private readonly readDefaultLaunchIdentity:
    | ((
        agent: string,
        profile?: string,
        antigravityCatalog?: AntigravityModelCatalog | null
      ) => DefaultLaunchIdentity | null)
    | undefined
  private readonly getAntigravityCatalog: (() => AntigravityModelCatalog | null) | undefined
  private readonly findAgentStatusRow:
    | ((terminalHandle: string) => AgentStatusRowMatch | null)
    | undefined
  private readonly resolveLaunchedModel: LaunchedModelResolver | undefined
  private readonly resolveLaunchedSession: LaunchedSessionResolver | undefined
  /** Exempt the run from manual activity, never exempt its interactive input. */
  private readonly autoEvolveTerminalHandles = new Map<string, number>()

  constructor(
    private readonly getConfig: () => AgentQuotaRoutingConfig | null,
    private readonly recordError: (id: string) => void,
    readDefault: AutoEvolveLaunches['readDefaultLaunchIdentity'],
    findRow: AutoEvolveLaunches['findAgentStatusRow'],
    resolveModel?: LaunchedModelResolver,
    getAntigravityCatalog?: AutoEvolveLaunches['getAntigravityCatalog'],
    resolveSession?: LaunchedSessionResolver
  ) {
    this.readDefaultLaunchIdentity = readDefault
    this.findAgentStatusRow = findRow
    this.resolveLaunchedModel = resolveModel
    this.getAntigravityCatalog = getAntigravityCatalog
    this.resolveLaunchedSession = resolveSession
  }

  /** The warmed `agy models` catalog snapshot; null until the host's bounded
   *  probe lands, which keeps every antigravity identity read fail-closed. */
  private antigravityCatalog(): AntigravityModelCatalog | null {
    return this.getAntigravityCatalog?.() ?? null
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
        poolConstraint: options.autoEvolvePoolConstraint,
        taskTier: options.taskTier,
        requiredCapabilities: options.requiredCapabilities,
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
      // An explicit selection is honored for any agent the launch-spec
      // registry can verify; unmatched quadruples and agents without
      // independent identity evidence stay `launch_path_unverified`.
      if (explicit && !matchesSelection(candidate, explicit)) {
        gates.set(candidate.candidateId, 'launch_path_unverified')
        continue
      }
      const reason = evaluateLaunchPathGate({
        candidate,
        identity: this.launchIdentity(candidate, identities),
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

  /** Asks the host what a bare (no-override) launch runs — the same evidence
   *  a default launch needs. */
  private bareLaunchIdentity(agent: string): DefaultLaunchIdentity | null {
    return this.readDefaultLaunchIdentity?.(agent, undefined, this.antigravityCatalog()) ?? null
  }

  /** The candidate's own launch selector resolves to its verified identity.
   *  A Codex row that names its default model but is NOT a named profile (the
   *  generator's no-override row) is realized by the bare launch, so the bare
   *  identity verifies it — and only a bare identity whose profile IS the
   *  candidate's profile. Named profiles are read directly by the host
   *  identity reader, which never substitutes a same-named model. */
  private launchIdentity(
    candidate: AgentCandidateConfig,
    identities: Map<string, DefaultLaunchIdentity | null>
  ): DefaultLaunchIdentity | null {
    const profile = candidate.profile === 'default' ? undefined : candidate.profile
    const key = `${candidate.agent} ${profile ?? ''}`
    if (!identities.has(key)) {
      let identity =
        this.readDefaultLaunchIdentity?.(candidate.agent, profile, this.antigravityCatalog()) ??
        null
      if (!identity && profile !== undefined) {
        const bare = this.bareLaunchIdentity(candidate.agent)
        identity = bare?.profile === profile ? bare : null
      }
      identities.set(key, identity)
    }
    return identities.get(key) ?? null
  }

  /** The candidate's pool must be the ONLY pool whose quota evidence can
   *  attribute to it — otherwise the observed windows/budget could belong to
   *  a sibling pool and the launch would spend the wrong account. Pools with
   *  a `rateLimitSource` are unique per (provider, runtime, bucket); pools
   *  without one fall back to a unique `softBudget` scope. Anything else —
   *  including multiple same-scope pools — stays ambiguous and fail-closed. */
  private hasUniqueSource(candidate: AgentCandidateConfig): boolean {
    const pools = this.getConfig()?.pools ?? []
    const pool = pools.find((entry) => entry.poolId === candidate.poolId)
    const source = pool?.rateLimitSource
    if (source) {
      return (
        source.provider === candidate.agent &&
        source.runtime !== 'wsl' &&
        pools.filter(
          (entry) =>
            entry.rateLimitSource?.provider === source.provider &&
            entry.rateLimitSource.bucket === source.bucket
        ).length === 1
      )
    }
    // Devin window pools are fed by the active `/usage` PTY probe, which the
    // service only attributes when exactly one Devin window pool exists —
    // mirror that here so devin_code_plan is not held as ambiguous.
    if (candidate.agent === 'devin' && pool?.kind === 'window' && !pool.rateLimitSource) {
      const devinWindowPools = pools.filter(
        (entry) =>
          entry.kind === 'window' &&
          (this.getConfig()?.candidates ?? []).some(
            (c) => c.enabled && c.agent === 'devin' && c.poolId === entry.poolId
          )
      )
      return devinWindowPools.length === 1 && devinWindowPools[0].poolId === candidate.poolId
    }
    const soft = pool?.softBudget
    if (!soft || soft.usageProvider !== candidate.agent) {
      return false
    }
    // The measured budget must cover THIS candidate's model, otherwise the
    // observed usage belongs to a sibling model and the launch would spend an
    // unobserved budget. Match with the usage reader's own semantics (pi
    // matches an exact provider and exact model; token readers match a model
    // substring), evaluated against the candidate's launch selector.
    const selector = candidate.profile === 'default' ? (candidate.modelId ?? '') : candidate.profile
    const providerFilter = soft.providerFilter?.trim().toLowerCase() ?? null
    const modelFilter = soft.modelFilter?.trim().toLowerCase() ?? null
    if (soft.usageProvider === 'pi') {
      const slash = selector.indexOf('/')
      const provider = slash > 0 ? selector.slice(0, slash).toLowerCase() : null
      const model = slash > 0 ? selector.slice(slash + 1).toLowerCase() : selector.toLowerCase()
      if (providerFilter !== null) {
        if (provider !== providerFilter) {
          return false
        }
        if (modelFilter !== null && model !== modelFilter) {
          return false
        }
      } else if (modelFilter !== null && !model.includes(modelFilter)) {
        return false
      }
    } else if (modelFilter !== null && !selector.toLowerCase().includes(modelFilter)) {
      return false
    }
    return (
      pools.filter(
        (entry) =>
          entry.softBudget !== undefined &&
          entry.softBudget.usageProvider === soft.usageProvider &&
          (entry.softBudget.providerFilter ?? '') === (soft.providerFilter ?? '') &&
          (entry.softBudget.modelFilter ?? '') === (soft.modelFilter ?? '')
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
    clientMutationId?: string
    agent: string
    terminalHandle: string
    candidateId: string
    poolId: string
    profile: string
    modelId: string | null
    workingDirectory?: string
    now?: number
  }): void {
    const now = record.now ?? Date.now()
    this.verifiedAutoLaunches.delete(record.terminalHandle)
    this.pendingAutoLaunches.set(record.terminalHandle, {
      clientMutationId: record.clientMutationId,
      explicit: record.explicit,
      agent: record.agent,
      profile: record.profile,
      modelId: record.modelId,
      candidateId: record.candidateId,
      poolId: record.poolId,
      at: now,
      ...(record.workingDirectory ? { workingDirectory: record.workingDirectory } : {})
    })
    this.autoEvolveTerminalHandles.set(record.terminalHandle, now)
    while (this.autoEvolveTerminalHandles.size > AUTO_LAUNCH_HANDLE_LIMIT) {
      const oldest = this.autoEvolveTerminalHandles.keys().next().value
      if (oldest === undefined) {
        break
      }
      this.autoEvolveTerminalHandles.delete(oldest)
      this.pendingAutoLaunches.delete(oldest)
      this.verifiedAutoLaunches.delete(oldest)
    }
  }

  isAutoEvolveLaunchHandle(terminalHandle: string | null | undefined): boolean {
    return typeof terminalHandle === 'string' && this.autoEvolveTerminalHandles.has(terminalHandle)
  }

  matchesVerifiedLaunch(poolId: string, binding: AutoEvolveLaunchBinding): boolean {
    const launch = this.verifiedAutoLaunches.get(binding.terminalHandle)
    if (
      !launch ||
      launch.poolId !== poolId ||
      launch.clientMutationId !== binding.clientMutationId
    ) {
      return false
    }
    const row = this.findAgentStatusRow?.(binding.terminalHandle)
    const current = this.uniquePath(launch.agent, launch.modelId ?? undefined)
    return (
      row?.agent === launch.agent &&
      (!launch.paneKey || row.paneKey === launch.paneKey) &&
      (!launch.providerSessionId || row.providerSessionId === launch.providerSessionId) &&
      (row.model ?? this.resolveLaunchedModel?.(launch.agent, row)) === launch.modelId &&
      current?.candidateId === launch.candidateId &&
      current.poolId === poolId &&
      current.profile === launch.profile &&
      !this.disabledLaunchCandidateIds.has(launch.candidateId)
    )
  }

  /** Read-only peek at a pending launch for bounded async preparation
   *  (e.g. warming the Devin sessions.db resolver before the synchronous
   *  outcome check). */
  peekPendingLaunch(terminalHandle: string): PendingAutoLaunch | null {
    return this.pendingAutoLaunches.get(terminalHandle) ?? null
  }

  /** Post-launch verification (AE-02): the host reads the agent status row
   *  for the terminal itself — the caller only names the handle. The observed
   *  agent/model must attribute back to the admitted pool AND match the
   *  model the verified quadruple pinned; either mismatch disables that
   *  candidate's path for every later auto request. */
  /** The model a hook-less launch's own workspace evidence names, or null when
   *  that evidence is absent, ambiguous or outside the launch's start window. */
  private launchWindowModel(pending: PendingAutoLaunch, now: number): string | null {
    if (pending.agent !== 'devin' || !pending.workingDirectory) {
      return null
    }
    return (
      this.resolveLaunchedSession?.(pending.agent, {
        workingDirectory: pending.workingDirectory,
        notBeforeMs: pending.at,
        nowMs: now
      }) ?? null
    )
  }

  recordLaunchOutcome(params: { terminalHandle: string; now?: number }): AutoEvolveLaunchOutcome {
    const pending = this.pendingAutoLaunches.get(params.terminalHandle)
    if (!pending) {
      return { status: 'unknown_launch' }
    }
    const config = this.getConfig()
    const now = params.now ?? Date.now()
    const row = this.findAgentStatusRow?.(params.terminalHandle) ?? null
    // Hooks may omit the model (Devin, CodeBuddy): fall back to the host's
    // provider-session evidence join. A devin terminal that never reported a
    // hook row at all is identified by its own workspace + start time instead
    // (issue #857) — same join, on evidence the hook never had to carry.
    // Still null means evidence has not landed — pending, not failed.
    const observedModel =
      row?.model ??
      (row
        ? (this.resolveLaunchedModel?.(pending.agent, row) ?? null)
        : this.launchWindowModel(pending, now))
    // Without a hook row the agent is only known because that fallback named
    // this launch's session; guessing it would defeat evaluateLaunchIdentity.
    const observedAgent = row ? (row.agent ?? null) : observedModel ? pending.agent : null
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
      observedAgent,
      observedModel,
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
      if (pending.agent === 'trae' && !row?.providerSessionId) {
        return { status: 'pending' } as const
      }
      const remember = () => {
        this.pendingAutoLaunches.delete(params.terminalHandle)
        this.verifiedAutoLaunches.set(params.terminalHandle, {
          ...pending,
          paneKey: row?.paneKey,
          providerSessionId: row?.providerSessionId
        })
      }
      if (pending.explicit) {
        const path = this.uniquePath(pending.agent, pending.explicit.modelId)
        if (!path) {
          return unverified()
        }
        // Same identity resolution as admission: the generated Codex
        // no-override row is realized by the bare launch identity.
        const profile = pending.profile === 'default' ? undefined : pending.profile
        const direct =
          this.readDefaultLaunchIdentity?.(pending.agent, profile, this.antigravityCatalog()) ??
          null
        const identity =
          direct ??
          (profile !== undefined
            ? (() => {
                const bare = this.bareLaunchIdentity(pending.agent)
                return bare?.profile === profile ? bare : null
              })()
            : null)
        if (
          !matchesSelection(path, pending.explicit) ||
          !this.hasUniqueSource(path) ||
          identity?.profile !== path.profile ||
          !observedModel ||
          identity.modelId !== observedModel
        ) {
          return unverified()
        }
        remember()
        return {
          status: 'verified',
          agent: path.agent,
          profile: identity.profile,
          modelId: observedModel,
          candidateId: path.candidateId,
          poolId: verdict.poolId
        }
      }
      remember()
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
