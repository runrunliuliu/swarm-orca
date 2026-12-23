import { ipcMain } from 'electron'
import type {
  PiUsageBreakdownKind,
  PiUsageBreakdownRow,
  PiUsageRange,
  PiUsageScope,
  UsageProviderCatalog,
  UsageProviderCatalogEntry
} from '../../shared/pi-usage-types'
import { attributeUsageModel } from '../usage/usage-model-attribution'
import { getInstalledAgentQuotaRoutingService } from '../quota-routing/service'
import type { ClaudeUsageStore } from '../claude-usage/store'
import type { CodexUsageStore } from '../codex-usage/store'
import type { OpenCodeUsageStore } from '../opencode-usage/store'
import type { MuseUsageStore } from '../muse-usage/store'
import { getInstalledPiUsageStore } from '../pi-usage/store'
import { getInstalledAntigravityUsageStore } from '../antigravity-usage/store'
import { getInstalledDevinUsageStore } from '../devin-usage/store'
import { getInstalledCodebuddyUsageStore } from '../codebuddy-usage/store'
import { getInstalledTraeUsageStore } from '../trae-usage/store'
import {
  USAGE_PROVIDER_REGISTRY,
  detectUsageProviders,
  type UsageProviderChannelPrefix,
  type UsageProviderDescriptor
} from '../usage/usage-provider-registry'
import type { UsageProviderId } from '../usage/usage-provider-contract'

type UsageProviderStores = {
  claudeUsage: ClaudeUsageStore
  codexUsage: CodexUsageStore
  openCodeUsage: OpenCodeUsageStore
  museUsage: MuseUsageStore
}

type UsageProviderHandlerStore<Scope, Range, BreakdownKind> = {
  getScanState: () => unknown
  setEnabled: (enabled: boolean) => unknown
  refresh: (force?: boolean) => unknown
  getSnapshot: (scope: Scope, range: Range, limit?: number) => unknown
  getSummary: (scope: Scope, range: Range) => unknown
  getDaily: (scope: Scope, range: Range) => unknown
  getBreakdown: (scope: Scope, range: Range, kind: BreakdownKind) => unknown
  getRecentSessions: (scope: Scope, range: Range, limit?: number) => unknown
}

type UsageRangeArgs<Scope, Range> = {
  scope: Scope
  range: Range
}

function registerProviderHandlers<Scope, Range, BreakdownKind>(
  prefix: UsageProviderChannelPrefix,
  usage: UsageProviderHandlerStore<Scope, Range, BreakdownKind>
): void {
  ipcMain.handle(`${prefix}:getScanState`, () => usage.getScanState())
  ipcMain.handle(`${prefix}:setEnabled`, (_event, args: { enabled: boolean }) =>
    usage.setEnabled(args.enabled)
  )
  ipcMain.handle(`${prefix}:refresh`, (_event, args?: { force?: boolean }) =>
    usage.refresh(args?.force ?? false)
  )
  ipcMain.handle(
    `${prefix}:getSnapshot`,
    (_event, args: UsageRangeArgs<Scope, Range> & { limit?: number }) =>
      usage.getSnapshot(args.scope, args.range, args.limit)
  )
  ipcMain.handle(`${prefix}:getSummary`, (_event, args: UsageRangeArgs<Scope, Range>) =>
    usage.getSummary(args.scope, args.range)
  )
  ipcMain.handle(`${prefix}:getDaily`, (_event, args: UsageRangeArgs<Scope, Range>) =>
    usage.getDaily(args.scope, args.range)
  )
  ipcMain.handle(
    `${prefix}:getBreakdown`,
    (_event, args: UsageRangeArgs<Scope, Range> & { kind: BreakdownKind }) =>
      usage.getBreakdown(args.scope, args.range, args.kind)
  )
  ipcMain.handle(
    `${prefix}:getRecentSessions`,
    (_event, args: UsageRangeArgs<Scope, Range> & { limit?: number }) =>
      usage.getRecentSessions(args.scope, args.range, args.limit)
  )
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * A store's scan state carries its data-presence flag under a provider-specific key
 * (`hasAnyPiData`, `hasAnyCodexData`, …), so the catalog reads it by prefix instead of
 * keeping a per-provider table here.
 */
function readDataPresence(scanState: unknown): boolean {
  if (!isJsonRecord(scanState)) {
    return false
  }
  return Object.entries(scanState).some(
    ([key, value]) => key.startsWith('hasAny') && value === true
  )
}

/** Everything the catalog needs from a store: its scan state. Any usage store satisfies it. */
type UsageProviderScanStateSource = { getScanState: () => unknown }

/** The stores this process actually has, and nothing else. */
type UsageProviderScanStateInventory = Partial<
  Record<UsageProviderChannelPrefix, UsageProviderScanStateSource>
>

/**
 * Provider id → scan-state reader, derived from the register's own `channelPrefix`. A new
 * register entry therefore appears in the catalog (and reads its scan state) without a second
 * list here; only the composition root has to hand over that provider's store.
 */
function scanStateSources(
  inventory: UsageProviderScanStateInventory
): Partial<Record<UsageProviderId, () => unknown>> {
  const sources: Partial<Record<UsageProviderId, () => unknown>> = {}
  for (const provider of USAGE_PROVIDER_REGISTRY) {
    const source = inventory[provider.channelPrefix]
    if (source) {
      sources[provider.id] = () => source.getScanState()
    }
  }
  return sources
}

function buildCatalogEntry(
  provider: UsageProviderDescriptor,
  detail: { detection: UsageProviderCatalogEntry['detection']; scanState: unknown }
): UsageProviderCatalogEntry {
  const scanState = isJsonRecord(detail.scanState) ? detail.scanState : {}
  return {
    id: provider.id,
    label: provider.label,
    supportsScan: provider.supportsScan,
    detection: detail.detection,
    enabled: scanState.enabled === true,
    isScanning: scanState.isScanning === true,
    hasData: readDataPresence(scanState)
  }
}

/**
 * `usageProviderCatalog:get` — the one source list the overview and picker read. Order is
 * the register's display order; detection never reorders it (it only recommends).
 */
function registerUsageProviderCatalogHandler(
  scanStateFor: Partial<Record<UsageProviderId, () => unknown>>
): void {
  ipcMain.handle('usageProviderCatalog:get', async (): Promise<UsageProviderCatalog> => {
    const detectionById = new Map(
      (await detectUsageProviders()).map((entry) => [entry.id, entry.detection])
    )
    return {
      providers: USAGE_PROVIDER_REGISTRY.map((provider) =>
        buildCatalogEntry(provider, {
          detection: detectionById.get(provider.id) ?? 'unknown',
          scanState: scanStateFor[provider.id]?.()
        })
      )
    }
  })
}

/**
 * Issue #290: annotate model rows with the *current* routing config's
 * candidate/pool attribution. This is explicitly an inference from today's
 * config — the persisted usage rows keep only what the logs recorded, and a
 * config change never rewrites history. Rows the resolver cannot place keep
 * `identityMatch` ('none'/'ambiguous') instead of a guessed pool.
 */
type RoutingAttributedRow = {
  key: string
  candidateId?: string | null
  poolId?: string | null
  identityMatch?: string | null
}

/** The sentinel every provider's model breakdown uses for "no model recorded". */
const UNRECORDED_MODEL_KEY = 'unknown'

type ModelRowDimensions<Row> = {
  rawModel?: (row: Row) => string | null
  provider?: (row: Row) => string | null
  reasoningEffort?: (row: Row) => string | null
}

function annotateModelRows<Row extends RoutingAttributedRow>(
  agent: string,
  rows: readonly Row[],
  dimensions?: ModelRowDimensions<Row>
): Row[] {
  const service = getInstalledAgentQuotaRoutingService()
  const candidates = service?.getCandidates() ?? []
  if (!service || candidates.length === 0) {
    return [...rows]
  }
  return rows.map((row) => {
    const rawModel = dimensions?.rawModel
      ? dimensions.rawModel(row)
      : row.key === UNRECORDED_MODEL_KEY
        ? null
        : row.key
    if (rawModel === null) {
      return row
    }
    const attribution = attributeUsageModel({
      agent,
      rawModel,
      provider: dimensions?.provider?.(row) ?? null,
      reasoningEffort: dimensions?.reasoningEffort?.(row) ?? null,
      candidates,
      resolveFamily: (model) => service.resolveUsageModelFamily(agent, model)
    })
    return { ...row, ...attribution }
  })
}

type AttributableUsageStore<Scope, Range, Kind, Row extends RoutingAttributedRow> = Omit<
  UsageProviderHandlerStore<Scope, Range, Kind>,
  'getSnapshot' | 'getBreakdown'
> & {
  getSnapshot: (
    scope: Scope,
    range: Range,
    limit?: number
  ) => { modelBreakdown: Row[] }
  getBreakdown: (
    scope: Scope,
    range: Range,
    kind: Kind
  ) => Promise<Row[]> | Row[]
}

/**
 * Wraps a usage store so `getSnapshot().modelBreakdown` and
 * `getBreakdown(_, _, 'model')` carry routing attribution. Explicit method
 * delegation keeps `this` bound — spreading a class instance would drop the
 * prototype methods.
 */
function attributeStoreModelRows<
  Scope,
  Range,
  Kind,
  Row extends RoutingAttributedRow
>(
  agent: string,
  store: AttributableUsageStore<Scope, Range, Kind, Row>,
  dimensions?: ModelRowDimensions<Row>
): UsageProviderHandlerStore<Scope, Range, Kind> {
  return {
    getScanState: () => store.getScanState(),
    setEnabled: (enabled: boolean) => store.setEnabled(enabled),
    refresh: (force?: boolean) => store.refresh(force),
    getSnapshot: (scope, range, limit) => {
      const snapshot = store.getSnapshot(scope, range, limit)
      return {
        ...snapshot,
        modelBreakdown: annotateModelRows(agent, snapshot.modelBreakdown, dimensions)
      }
    },
    getSummary: (scope, range) => store.getSummary(scope, range),
    getDaily: (scope, range) => store.getDaily(scope, range),
    getBreakdown: async (scope, range, kind) => {
      const rows = await store.getBreakdown(scope, range, kind)
      return String(kind) === 'model' ? annotateModelRows(agent, rows, dimensions) : rows
    },
    getRecentSessions: (scope, range, limit) => store.getRecentSessions(scope, range, limit)
  }
}

export function registerUsageProviderHandlers(stores: UsageProviderStores): void {
  // Registration stays one call per store: each store's snapshot methods are typed to its own
  // scope/range pair, so a loop over the register could not call them without widening casts.
  // What the register does decide is the catalog: which providers exist, their order, and which
  // channel carries each one's scan state (see `scanStateSources`).
  registerProviderHandlers('claudeUsage', stores.claudeUsage)
  registerProviderHandlers(
    'codexUsage',
    attributeStoreModelRows('codex', stores.codexUsage)
  )
  registerProviderHandlers('openCodeUsage', stores.openCodeUsage)
  registerProviderHandlers('museUsage', stores.museUsage)
  // Why the installed instances instead of more `state.*Usage` arguments: the desktop's window
  // composition root forwards the stores it owns, and it is outside this slice's writable set,
  // so the pi and antigravity stores are installed by `main-process-observers` and read back
  // here. That runs before these handlers in a real process; a test or a build without those
  // stores simply omits their channels, and the catalog reports them as not enabled.
  const piUsage = getInstalledPiUsageStore()
  if (piUsage) {
    registerProviderHandlers<PiUsageScope, PiUsageRange, PiUsageBreakdownKind>(
      'piUsage',
      attributeStoreModelRows<PiUsageScope, PiUsageRange, PiUsageBreakdownKind, PiUsageBreakdownRow>(
        'pi',
        piUsage,
        {
          rawModel: (row) => row.model ?? null,
          provider: (row) => row.provider ?? null,
          reasoningEffort: (row) => row.reasoningEffort ?? null
        }
      )
    )
  }
  const antigravityUsage = getInstalledAntigravityUsageStore()
  if (antigravityUsage) {
    registerProviderHandlers(
      'antigravityUsage',
      attributeStoreModelRows('antigravity', antigravityUsage)
    )
  }
  const devinUsage = getInstalledDevinUsageStore()
  if (devinUsage) {
    registerProviderHandlers('devinUsage', attributeStoreModelRows('devin', devinUsage))
  }
  const codebuddyUsage = getInstalledCodebuddyUsageStore()
  if (codebuddyUsage) {
    registerProviderHandlers(
      'codebuddyUsage',
      attributeStoreModelRows('codebuddy', codebuddyUsage)
    )
  }
  const traeUsage = getInstalledTraeUsageStore()
  if (traeUsage) {
    registerProviderHandlers('traeUsage', attributeStoreModelRows('trae', traeUsage))
  }
  // One inventory, keyed the way the register names its channels; the catalog reads scan state
  // through it, so this is the only place that has to know which stores exist.
  const inventory: UsageProviderScanStateInventory = {
    claudeUsage: stores.claudeUsage,
    codexUsage: stores.codexUsage,
    openCodeUsage: stores.openCodeUsage,
    museUsage: stores.museUsage,
    ...(piUsage ? { piUsage } : {}),
    ...(antigravityUsage ? { antigravityUsage } : {}),
    ...(devinUsage ? { devinUsage } : {}),
    ...(codebuddyUsage ? { codebuddyUsage } : {}),
    ...(traeUsage ? { traeUsage } : {})
  }
  registerUsageProviderCatalogHandler(scanStateSources(inventory))
}
