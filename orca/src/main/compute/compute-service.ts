import { homedir } from 'node:os'
import {
  discoverComputeProviders,
  type ComputeProviderDiscovery,
  type ComputeProviderEntry,
  type ProviderDiscoveryOptions
} from './provider-registry'
import { createProviderTransport, type ComputeTransport } from './provider-transport'
import {
  ComputeOwnershipStore,
  computeOwnershipPath,
  type ComputeOwnershipRecord,
  type ComputeSessionOwner
} from './compute-ownership'
import {
  checkBudgetGuardrail,
  commitSessionSlot,
  remoteSessionIndex,
  reserveSessionSlot,
  settleFailedUpReservation,
  type RemoteSessionIndex
} from './compute-guardrails'
import { assertUpFrontGuardrails } from './guardrails'
import {
  denormalizeSessionRefs,
  mergeListedSession,
  normalizeUpResponse,
  unifiedSessionId
} from './compute-session-params'
import {
  ComputeServiceError,
  type ComputeAction,
  type ComputeActionParams,
  type ComputeProviderId,
  type ComputeProviderResponse,
  type ComputeQuota,
  type ComputeSession
} from '../../shared/compute-types'

export { ComputeServiceError }

export type ComputeServiceOptions = ProviderDiscoveryOptions & {
  transportFactory?: (entry: ComputeProviderEntry) => ComputeTransport
  now?: () => string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export class ComputeService {
  private discovery: ComputeProviderDiscovery
  private readonly discoveryOptions: ProviderDiscoveryOptions
  private readonly store: ComputeOwnershipStore
  private readonly transports = new Map<string, ComputeTransport>()
  private readonly transportFactory: (entry: ComputeProviderEntry) => ComputeTransport
  private readonly now: () => string
  /** Serializes `up`/`down` so guardrail counts and ownership writes cannot race in-process. */
  private mutationQueue: Promise<unknown> = Promise.resolve()

  constructor(options: ComputeServiceOptions = {}) {
    const homeDir = options.homeDir ?? homedir()
    this.discoveryOptions = {
      homeDir,
      extraDirs: options.extraDirs,
      env: options.env
    }
    this.discovery = discoverComputeProviders(this.discoveryOptions)
    this.store = new ComputeOwnershipStore(computeOwnershipPath(homeDir))
    this.transportFactory = options.transportFactory ?? createProviderTransport
    this.now = options.now ?? (() => new Date().toISOString())
  }

  providers(): ComputeProviderDiscovery {
    // Re-scan so providers installed after startup become visible; transports
    // are cached per manifest command below.
    this.discovery = discoverComputeProviders(this.discoveryOptions)
    return this.discovery
  }

  private entry(provider: ComputeProviderId | undefined): ComputeProviderEntry {
    this.providers()
    const id = provider ?? this.defaultProviderId()
    const found = this.discovery.providers.find((candidate) => candidate.id === id)
    if (!found) {
      throw new ComputeServiceError({
        code: 'PROVIDER_NOT_FOUND',
        message: provider
          ? `compute provider '${provider}' is not installed`
          : 'no compute provider is installed',
        remediation: 'install a provider under ~/.orca/compute/providers/<id>/provider.json'
      })
    }
    return found
  }

  private defaultProviderId(): ComputeProviderId {
    if (this.discovery.providers.length === 1) {
      return this.discovery.providers[0].id
    }
    throw new ComputeServiceError({
      code: 'PROVIDER_NOT_FOUND',
      message: `provider is required (${this.discovery.providers.map((p) => p.id).join(', ') || 'none installed'} available)`
    })
  }

  private transportFor(entry: ComputeProviderEntry): ComputeTransport {
    // The manifest fields that shape the transport are part of the key: a
    // provider.json edited in place (transport/serveCommand/idle window) must
    // not keep serving through a stale worker configuration.
    const { manifest } = entry
    const key = [
      entry.id,
      manifest.transport,
      manifest.command.join(' '),
      manifest.serveCommand?.join(' ') ?? '',
      manifest.idleShutdownSeconds ?? ''
    ].join('')
    let transport = this.transports.get(key)
    if (!transport) {
      transport = this.transportFactory(entry)
      this.transports.set(key, transport)
    }
    return transport
  }

  private async call(
    entry: ComputeProviderEntry,
    action: ComputeAction,
    params: ComputeActionParams = {}
  ): Promise<unknown> {
    const response: ComputeProviderResponse = await this.transportFor(entry).call(
      action,
      denormalizeSessionRefs(entry.id, params)
    )
    if (!response.ok) {
      throw new ComputeServiceError(response.error)
    }
    return response.data
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(fn, fn)
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  /** Forward an action with `provider` consumed by the service layer. */
  private async forward(
    action: ComputeAction,
    params: ComputeActionParams
  ): Promise<{ entry: ComputeProviderEntry; data: unknown }> {
    const entry = this.entry(params.provider as ComputeProviderId | undefined)
    const { provider: _provider, ...rest } = params
    return { entry, data: await this.call(entry, action, rest) }
  }

  async capabilities(params: ComputeActionParams = {}): Promise<unknown> {
    const { entry, data } = await this.forward('capabilities', params)
    if (isRecord(data) && entry.manifest.capabilities) {
      return { ...data, ...entry.manifest.capabilities, id: entry.id, displayName: entry.manifest.displayName }
    }
    return data
  }

  async doctor(params: ComputeActionParams = {}): Promise<unknown> {
    return (await this.forward('doctor', params)).data
  }

  async auth(params: ComputeActionParams = {}): Promise<unknown> {
    return (await this.forward('auth', params)).data
  }

  async quota(params: ComputeActionParams = {}): Promise<ComputeQuota> {
    const { entry, data } = await this.forward('quota', params)
    if (!isRecord(data)) {
      throw new ComputeServiceError({ code: 'INVALID_RESPONSE', message: 'quota response is not an object' })
    }
    return { ...(data as unknown as ComputeQuota), provider: entry.id }
  }

  async up(params: ComputeActionParams = {}): Promise<ComputeSession> {
    const entry = this.entry(params.provider as ComputeProviderId | undefined)
    const owner = isRecord(params.owner) ? (params.owner as ComputeSessionOwner) : undefined
    const { provider: _provider, owner: _owner, ...rest } = params
    return this.serialize(async () => {
      assertUpFrontGuardrails(this.store, params)
      await checkBudgetGuardrail(this.store, entry.id, () => this.quota({ provider: entry.id }))
      const reservationId = reserveSessionSlot(this.store, entry.id, params, owner, this.now())
      const baseline = await this.remoteSessionBaseline(entry)
      let session: ComputeSession
      try {
        const data = await this.call(entry, 'up', rest)
        session = normalizeUpResponse(entry.id, data, this.now)
        session.tier = session.tier || asString(params.tier) || ''
      } catch (error) {
        // Only a proven non-allocation frees the slot; an uncertain outcome
        // keeps it so a retry cannot allocate a second billable session.
        await settleFailedUpReservation({
          error,
          store: this.store,
          reservationId,
          providerId: entry.id,
          baseline,
          listRemote: () => this.call(entry, 'list', {}),
          owner,
          now: this.now
        })
        throw error
      }
      commitSessionSlot(this.store, reservationId, session, owner)
      return session
    })
  }

  /** Remote session index before `up`, or null when the listing itself fails. */
  private async remoteSessionBaseline(
    entry: ComputeProviderEntry
  ): Promise<RemoteSessionIndex | null> {
    try {
      return remoteSessionIndex(await this.call(entry, 'list', {}))
    } catch {
      return null
    }
  }

  async list(params: ComputeActionParams = {}): Promise<ComputeSession[]> {
    const { entry, data } = await this.forward('list', params)
    if (!Array.isArray(data)) {
      throw new ComputeServiceError({ code: 'INVALID_RESPONSE', message: 'list response is not an array' })
    }
    return data.map((item) => {
      if (!isRecord(item)) {
        throw new ComputeServiceError({ code: 'INVALID_RESPONSE', message: 'list item is not an object' })
      }
      const owned = this.store.get(
        unifiedSessionId(entry.id, String(item.providerSessionId ?? item.name ?? item.id ?? ''))
      )
      const session = mergeListedSession(entry.id, item, owned, this.now())
      this.store.markActivity(session.id, {
        state: session.state,
        lastActivityAt: session.lastActivityAt
      })
      return session
    })
  }

  async down(params: ComputeActionParams = {}): Promise<unknown> {
    const entry = this.entry(params.provider as ComputeProviderId | undefined)
    const { provider: _provider, ...rest } = params
    return this.serialize(async () => {
      const data = await this.call(entry, 'down', rest)
      // Only an explicit provider confirmation may release the ownership record;
      // an ambiguous ok response must not silently free a still-billing session.
      if (!isRecord(data) || data.released !== true) {
        const released = isRecord(data) ? data.released : undefined
        throw new ComputeServiceError({
          code: released === false ? 'UPSTREAM_ERROR' : 'INVALID_RESPONSE',
          message:
            released === false
              ? `provider '${entry.id}' reported the session was not released`
              : `down response lacks a released confirmation: ${JSON.stringify(data)}`
        })
      }
      const sessionRef = asString(rest.providerSessionId) ?? asString(rest.sessionId)
      if (sessionRef) {
        const bare = sessionRef.startsWith(`${entry.id}:`)
          ? sessionRef.slice(entry.id.length + 1)
          : sessionRef
        this.store.markReleased(unifiedSessionId(entry.id, bare), this.now())
      }
      return data
    })
  }

  /**
   * Refresh `lastActivityAt` on the ownership record a session-scoped action
   * names, so the idle watchdog does not reap a session that is actively
   * running jobs. Unknown or already-released refs are a no-op.
   */
  private touchSessionActivity(entry: ComputeProviderEntry, params: ComputeActionParams): void {
    const ref = asString(params.providerSessionId) ?? asString(params.sessionId)
    if (!ref) {
      return
    }
    const bare = ref.startsWith(`${entry.id}:`) ? ref.slice(entry.id.length + 1) : ref
    this.store.markActivity(unifiedSessionId(entry.id, bare), {
      lastActivityAt: this.now()
    })
  }

  private async sessionAction(
    action: 'sync' | 'run' | 'job' | 'pull',
    params: ComputeActionParams
  ): Promise<unknown> {
    const { entry, data } = await this.forward(action, params)
    // A `job list` probe (e.g. the idle watchdog) is not user activity; touching
    // here would keep a session whose down() failed busy forever.
    if (!(action === 'job' && params.op === 'list')) {
      this.touchSessionActivity(entry, params)
    }
    return data
  }

  async sync(params: ComputeActionParams = {}): Promise<unknown> {
    return this.sessionAction('sync', params)
  }

  async run(params: ComputeActionParams = {}): Promise<unknown> {
    return this.sessionAction('run', params)
  }

  async job(params: ComputeActionParams = {}): Promise<unknown> {
    return this.sessionAction('job', params)
  }

  async pull(params: ComputeActionParams = {}): Promise<unknown> {
    return this.sessionAction('pull', params)
  }

  ownership(): ComputeOwnershipRecord[] {
    return this.store.list()
  }

  getGuardrails() {
    return this.store.getGuardrails()
  }

  setGuardrails(guardrails: Parameters<ComputeOwnershipStore['setGuardrails']>[0]): void {
    this.store.setGuardrails(guardrails)
  }

  /** Kill persistent provider workers; safe to call more than once. */
  async dispose(): Promise<void> {
    const transports = [...this.transports.values()]
    this.transports.clear()
    await Promise.all(
      transports.map((transport) => transport.dispose?.().catch(() => undefined))
    )
  }
}
