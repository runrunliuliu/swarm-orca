import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import { resolve } from 'node:path'
import { runProcess } from '../../shared/child-process/run-process'
import {
  DEVIN_MODEL_LIST_ARGS,
  parseDevinModelVariantIndex
} from '../../shared/devin-model-list-probe'
import {
  readDevinSessionIndex,
  type DevinSessionIndex,
  type DevinSessionIndexRow
} from '../devin-usage/devin-session-index'
import { resolveDevinUsageRoots } from '../devin-usage/devin-usage-paths'
import { piSessionForRow, PiSessionModels } from './pi-session-model'
import type { ActiveAgentTerminal, PoolModelResolver } from './pool-terminal-attribution'

// Why: Devin lifecycle hooks carry no `model` field, so quota-routing
// attribution joins the hook row's `providerSession.id` against the local
// Devin `sessions.db` for the variant model uid, then maps that uid to its
// family slug through `devin models list --format json` (issue #257). Both
// reads are cached and refreshed lazily — only while live, confirmed-local
// Devin rows actually need a model — and every refresh is merged and bounded
// so a status read never queues a second probe or waits past prepareTimeoutMs.

const DEFAULT_SESSION_INDEX_TTL_MS = 60_000
const DEFAULT_SESSION_MISS_REFRESH_INTERVAL_MS = 15_000
const DEFAULT_CATALOG_TTL_MS = 10 * 60_000
const DEFAULT_FAILURE_BACKOFF_MS = 30_000
const DEFAULT_PREPARE_TIMEOUT_MS = 5_000
const DEVIN_CATALOG_PROBE_TIMEOUT_MS = 10_000
const DEVIN_CATALOG_MAX_OUTPUT_BYTES = 1024 * 1024

export type AgentModelResolver = PoolModelResolver & {
  /** Await at most one bounded, merged refresh of the caches `terminals`
   *  need, then return. Never rejects; a failed refresh leaves the previous
   *  cache in place and backs off before the next attempt. */
  prepare(
    terminals: readonly ActiveAgentTerminal[],
    candidates: readonly AgentCandidateConfig[]
  ): Promise<void>
  /** Warm the same caches for a launch that reported no hook row at all, so
   *  its local session evidence is ready before the synchronous outcome read
   *  (issue #857). Absent or unavailable means the launch stays pending. */
  prepareLaunchWindow?(window: LaunchWindow): Promise<void>
  /** The model of the ONE local session a launch's workspace + start time
   *  identify; 0 or 2+ candidate sessions resolve to null, never a guess. */
  resolveLaunchSessionModel?(window: LaunchWindow): string | null
}

/** The evidence a hook-less launch leaves behind: the workspace it was
 *  created in and the instant its launch was recorded. */
export type LaunchWindow = {
  workingDirectory: string
  /** Launch-bind time; sessions created in the same second already count. */
  notBeforeMs: number
  nowMs: number
}

/** Devin records the cwd it was launched in, so both sides only need the
 *  same path spelling; a case-insensitive filesystem also needs case folding. */
function normalizeWorkspacePath(value: string): string {
  const normalized = resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export type AgentModelResolverDeps = {
  /** Devin CLI data root; defaults to `resolveDevinCliRoot()` (DEVIN_HOME-aware). */
  cliRoot?: string
  readSessionIndex?: (dbPath: string) => DevinSessionIndex
  probeModelCatalog?: () => Promise<ReadonlyMap<string, string> | null>
  now?: () => number
  sessionIndexTtlMs?: number
  sessionMissRefreshIntervalMs?: number
  catalogTtlMs?: number
  failureBackoffMs?: number
  prepareTimeoutMs?: number
}

async function probeDevinVariantCatalog(): Promise<ReadonlyMap<string, string> | null> {
  const result = await runProcess({
    program: 'devin',
    args: [...DEVIN_MODEL_LIST_ARGS],
    timeoutMs: DEVIN_CATALOG_PROBE_TIMEOUT_MS,
    maxOutputBytes: DEVIN_CATALOG_MAX_OUTPUT_BYTES
  })
  if (result.code !== 0) {
    return null
  }
  const index = parseDevinModelVariantIndex(result.stdout)
  return index.size > 0 ? index : null
}

/** The hook-server rows that can still contribute in-flight counts, carrying
 *  the provider session id and transport authority the Devin join needs.
 *  `restoredUnconfirmed` rows pass through flagged: the aggregator drops them
 *  so a restart never counts stale hydrated `working` states. */
export function collectActiveAgentTerminals(
  rows: readonly AgentStatusIpcPayload[],
  getTerminalHandleForPaneKey?: (paneKey: string) => string | null | undefined
): ActiveAgentTerminal[] {
  const active: ActiveAgentTerminal[] = []
  for (const row of rows) {
    if (!row.agentType || (row.state !== 'working' && row.state !== 'blocked')) {
      continue
    }
    const terminalHandle =
      row.terminalHandle ||
      (row.connectionId === null &&
      row.structuredHost === undefined &&
      row.restoredUnconfirmed !== true &&
      row.paneKey
        ? getTerminalHandleForPaneKey?.(row.paneKey) || null
        : null)
    active.push({
      ...piSessionForRow(row),
      agent: row.agentType,
      profile: row.model ?? null,
      providerSessionId: row.providerSession?.id ?? null,
      connectionId: row.connectionId ?? null,
      paneKey: row.paneKey ?? null,
      terminalHandle,
      ...(row.restoredUnconfirmed === true ? { restoredUnconfirmed: true } : {})
    })
  }
  return active
}

/** Every online status row pool-activity evidence could attribute — all
 *  states, including `done` idle terminals, because evidence reads the full
 *  snapshot while in-flight counting only sees working/blocked. Local pane
 *  rows whose PTY is positively dead (`=== null`) are history and skipped,
 *  mirroring collectPoolActivityEvidence; `undefined` (cannot answer) and
 *  remote/structured rows stay so a cold cache still warms for them. */
export function collectModelResolverTerminals(
  rows: readonly AgentStatusIpcPayload[],
  getLivePtyIdForPaneKey?: (paneKey: string) => string | null | undefined
): ActiveAgentTerminal[] {
  const terminals: ActiveAgentTerminal[] = []
  for (const row of rows) {
    if (!row.agentType) {
      continue
    }
    if (
      row.connectionId === null &&
      row.structuredHost === undefined &&
      getLivePtyIdForPaneKey?.(row.paneKey) === null
    ) {
      continue
    }
    terminals.push({
      ...piSessionForRow(row),
      agent: row.agentType,
      profile: row.model ?? null,
      providerSessionId: row.providerSession?.id ?? null,
      connectionId: row.connectionId ?? null,
      paneKey: row.paneKey ?? null,
      terminalHandle: row.terminalHandle ?? null,
      ...(row.restoredUnconfirmed === true ? { restoredUnconfirmed: true } : {})
    })
  }
  return terminals
}

function isDevinBackfillCandidate(terminal: ActiveAgentTerminal): boolean {
  return (
    terminal.agent === 'devin' &&
    !terminal.profile &&
    terminal.restoredUnconfirmed !== true &&
    // `connectionId === null` only proves the hook did not travel over an SSH
    // relay; the sessions.db join below is what confirms the session lives in
    // THIS host's Devin data dir (a WSL/remote slug simply is not in the index).
    (terminal.connectionId === null || terminal.connectionId === undefined) &&
    typeof terminal.providerSessionId === 'string' &&
    terminal.providerSessionId !== ''
  )
}

export class DevinAgentModelResolver implements AgentModelResolver {
  private readonly cliRoot: string | undefined
  private readonly readSessionIndex: (dbPath: string) => DevinSessionIndex
  private readonly probeModelCatalog: () => Promise<ReadonlyMap<string, string> | null>
  private readonly now: () => number
  private readonly sessionIndexTtlMs: number
  private readonly sessionMissRefreshIntervalMs: number
  private readonly catalogTtlMs: number
  private readonly failureBackoffMs: number
  private readonly prepareTimeoutMs: number

  private sessionIndex: DevinSessionIndex | null = null
  private sessionIndexLoadedAt = 0
  private sessionIndexAttemptAt = 0
  private sessionIndexBackoffUntil = 0
  private sessionIndexInFlight: Promise<void> | null = null

  private variantFamilies: ReadonlyMap<string, string> | null = null
  private catalogLoadedAt = 0
  private catalogBackoffUntil = 0
  private catalogInFlight: Promise<void> | null = null

  constructor(deps: AgentModelResolverDeps = {}) {
    this.cliRoot = deps.cliRoot
    this.readSessionIndex = deps.readSessionIndex ?? readDevinSessionIndex
    this.probeModelCatalog = deps.probeModelCatalog ?? probeDevinVariantCatalog
    this.now = deps.now ?? Date.now
    this.sessionIndexTtlMs = deps.sessionIndexTtlMs ?? DEFAULT_SESSION_INDEX_TTL_MS
    this.sessionMissRefreshIntervalMs =
      deps.sessionMissRefreshIntervalMs ?? DEFAULT_SESSION_MISS_REFRESH_INTERVAL_MS
    this.catalogTtlMs = deps.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS
    this.failureBackoffMs = deps.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS
    this.prepareTimeoutMs = deps.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS
  }

  async prepare(
    terminals: readonly ActiveAgentTerminal[],
    candidates: readonly AgentCandidateConfig[]
  ): Promise<void> {
    const needy = terminals.filter(isDevinBackfillCandidate)
    if (needy.length === 0) {
      return
    }
    await this.awaitBounded(this.ensureSessionIndexRefresh(needy))
    const unresolved = new Set<string>()
    for (const terminal of needy) {
      const model = this.lookupSessionModel(terminal.providerSessionId ?? '')
      if (model !== null && !this.hasExactCandidate(model, candidates)) {
        unresolved.add(model)
      }
    }
    if (unresolved.size > 0) {
      await this.awaitBounded(this.ensureCatalogRefresh())
    }
  }

  async prepareLaunchWindow(): Promise<void> {
    await this.awaitBounded(this.ensureSessionIndexFresh(false))
  }

  resolveLaunchSessionModel(window: LaunchWindow): string | null {
    const index = this.sessionIndex
    if (index === null) {
      return null
    }
    const target = normalizeWorkspacePath(window.workingDirectory)
    // Second granularity is all sessions.db records, so the bounds are
    // truncated to match instead of excluding a session created in the same
    // second as the launch.
    const notBefore = Math.floor(window.notBeforeMs / 1000)
    const notAfter = Math.floor(window.nowMs / 1000)
    let found: DevinSessionIndexRow | null = null
    for (const row of index.values()) {
      if (row.workingDirectory === null || row.createdAtSeconds === null) {
        continue
      }
      if (row.createdAtSeconds < notBefore || row.createdAtSeconds > notAfter) {
        continue
      }
      if (normalizeWorkspacePath(row.workingDirectory) !== target) {
        continue
      }
      if (found !== null) {
        return null
      }
      found = row
    }
    return found?.model ?? null
  }

  resolveTerminalModel(terminal: ActiveAgentTerminal): string | null {
    if (!isDevinBackfillCandidate(terminal)) {
      return null
    }
    return this.lookupSessionModel(terminal.providerSessionId ?? '')
  }

  resolveModelFamily(model: string): string | null {
    return this.variantFamilies?.get(model) ?? null
  }

  private lookupSessionModel(sessionId: string): string | null {
    if (sessionId === '') {
      return null
    }
    return this.sessionIndex?.get(sessionId)?.model ?? null
  }

  private hasExactCandidate(model: string, candidates: readonly AgentCandidateConfig[]): boolean {
    return candidates.some(
      (candidate) =>
        candidate.agent === 'devin' && (candidate.profile === model || candidate.modelId === model)
    )
  }

  private ensureSessionIndexRefresh(needy: readonly ActiveAgentTerminal[]): Promise<void> | null {
    const index = this.sessionIndex
    const missed = needy.some((terminal) => !index?.has(terminal.providerSessionId ?? ''))
    return this.ensureSessionIndexFresh(
      missed &&
        index !== null &&
        this.now() - this.sessionIndexAttemptAt > this.sessionMissRefreshIntervalMs
    )
  }

  private ensureSessionIndexFresh(forceRefresh: boolean): Promise<void> | null {
    const now = this.now()
    const index = this.sessionIndex
    const needsRefresh =
      index === null || now - this.sessionIndexLoadedAt > this.sessionIndexTtlMs || forceRefresh
    if (!needsRefresh) {
      return this.sessionIndexInFlight
    }
    if (this.sessionIndexInFlight !== null || now < this.sessionIndexBackoffUntil) {
      return this.sessionIndexInFlight
    }
    this.sessionIndexAttemptAt = now
    this.sessionIndexInFlight = this.loadSessionIndex()
    return this.sessionIndexInFlight
  }

  private ensureCatalogRefresh(): Promise<void> | null {
    const now = this.now()
    const needsRefresh =
      this.variantFamilies === null || now - this.catalogLoadedAt > this.catalogTtlMs
    if (!needsRefresh) {
      return this.catalogInFlight
    }
    if (this.catalogInFlight !== null || now < this.catalogBackoffUntil) {
      return this.catalogInFlight
    }
    this.catalogInFlight = this.loadCatalog()
    return this.catalogInFlight
  }

  private async loadSessionIndex(): Promise<void> {
    try {
      const dbPath = resolveDevinUsageRoots(this.cliRoot).sessionsDbPath
      const index = await Promise.resolve().then(() => this.readSessionIndex(dbPath))
      this.sessionIndex = index
      this.sessionIndexLoadedAt = this.now()
      this.sessionIndexBackoffUntil = 0
    } catch {
      this.sessionIndexBackoffUntil = this.now() + this.failureBackoffMs
    } finally {
      this.sessionIndexInFlight = null
    }
  }

  private async loadCatalog(): Promise<void> {
    try {
      const index = await this.probeModelCatalog()
      if (index === null || index.size === 0) {
        throw new Error('devin model catalog probe returned no variants')
      }
      this.variantFamilies = index
      this.catalogLoadedAt = this.now()
      this.catalogBackoffUntil = 0
    } catch {
      this.catalogBackoffUntil = this.now() + this.failureBackoffMs
    } finally {
      this.catalogInFlight = null
    }
  }

  protected async awaitBounded(refresh: Promise<void> | null): Promise<void> {
    if (refresh === null) {
      return
    }
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        refresh,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.prepareTimeoutMs)
          timer.unref?.()
        })
      ])
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }
}

export class HostAgentModelResolver extends DevinAgentModelResolver {
  private readonly piModels = new PiSessionModels()

  override async prepare(
    terminals: readonly ActiveAgentTerminal[],
    candidates: readonly AgentCandidateConfig[]
  ): Promise<void> {
    await Promise.all([
      super.prepare(terminals, candidates),
      this.awaitBounded(this.piModels.prepare(terminals))
    ])
  }

  override resolveTerminalModel(terminal: ActiveAgentTerminal): string | null {
    return terminal.agent === 'pi' && terminal.piSession
      ? this.piModels.resolve(terminal.piSession)
      : super.resolveTerminalModel(terminal)
  }
}
