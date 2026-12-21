import type { StateCreator } from 'zustand'
import type {
  ClaudeUsageRange,
  ClaudeUsageScope,
  ClaudeUsageSnapshot
} from '../../../../shared/claude-usage-types'
import type {
  CodexUsageRange,
  CodexUsageScope,
  CodexUsageSnapshot
} from '../../../../shared/codex-usage-types'
import type {
  OpenCodeUsageRange,
  OpenCodeUsageScope,
  OpenCodeUsageSnapshot
} from '../../../../shared/opencode-usage-types'
import type {
  MuseUsageRange,
  MuseUsageScope,
  MuseUsageSnapshot
} from '../../../../shared/muse-usage-types'
import type {
  PiUsageRange,
  PiUsageScope,
  PiUsageSnapshot,
  UsageProviderCatalog
} from '../../../../shared/pi-usage-types'
import type {
  AntigravityUsageRange,
  AntigravityUsageScope,
  AntigravityUsageSnapshot
} from '../../../../shared/antigravity-usage-types'
import type {
  DevinUsageRange,
  DevinUsageScope,
  DevinUsageSnapshot
} from '../../../../shared/devin-usage-types'
import type {
  CodebuddyUsageRange,
  CodebuddyUsageScope,
  CodebuddyUsageSnapshot
} from '../../../../shared/codebuddy-usage-types'
import type {
  TraeUsageRange,
  TraeUsageScope,
  TraeUsageSnapshot
} from '../../../../shared/trae-usage-types'
import type { UsageProviderId } from '../../components/stats/usage-overview-types'
import type { AppState } from '../types'

type UsageSnapshot = {
  scanState: {
    enabled: boolean
    isScanning: boolean
    lastScanCompletedAt: number | null
    lastScanError: string | null
  }
  summary: object
  daily: object[]
  modelBreakdown: object[]
  projectBreakdown: object[]
  recentSessions: object[]
}

type UsageProviderTypes<
  Scope extends string,
  Range extends string,
  Snapshot extends UsageSnapshot
> = {
  scope: Scope
  range: Range
  snapshot: Snapshot
}

type UsageData<T extends UsageProviderTypes<string, string, UsageSnapshot>> = {
  scope: T['scope']
  range: T['range']
  scanState: T['snapshot']['scanState'] | null
  summary: T['snapshot']['summary'] | null
  daily: T['snapshot']['daily']
  modelBreakdown: T['snapshot']['modelBreakdown']
  projectBreakdown: T['snapshot']['projectBreakdown']
  recentSessions: T['snapshot']['recentSessions']
}

type UsageApi<T extends UsageProviderTypes<string, string, UsageSnapshot>> = {
  getScanState: () => Promise<T['snapshot']['scanState']>
  setEnabled: (args: { enabled: boolean }) => Promise<T['snapshot']['scanState']>
  refresh: (args?: { force?: boolean }) => Promise<T['snapshot']['scanState']>
  getSnapshot: (args: {
    scope: T['scope']
    range: T['range']
    limit?: number
  }) => Promise<T['snapshot']>
}

type ProviderUsageSlice<
  Prefix extends string,
  Name extends string,
  T extends UsageProviderTypes<string, string, UsageSnapshot>
> = {
  [K in keyof UsageData<T> as `${Prefix}Usage${Capitalize<K & string>}`]: UsageData<T>[K]
} & Record<`set${Name}UsageEnabled`, (enabled: boolean) => Promise<void>> &
  Record<`set${Name}UsageScope`, (scope: T['scope']) => Promise<void>> &
  Record<`set${Name}UsageRange`, (range: T['range']) => Promise<void>> &
  Record<`fetch${Name}Usage`, (opts?: { forceRefresh?: boolean }) => Promise<void>> &
  Record<`enable${Name}Usage`, () => Promise<void>> &
  Record<`refresh${Name}Usage`, () => Promise<void>>

type UsageProviderConfig<
  Prefix extends string,
  Name extends string,
  T extends UsageProviderTypes<string, string, UsageSnapshot>
> = {
  prefix: Prefix
  name: Name
  initialScope: T['scope']
  initialRange: T['range']
  getApi: () => UsageApi<T>
  hasCachedData: (scanState: T['snapshot']['scanState']) => boolean
}

const usageDataFields = [
  'scope',
  'range',
  'scanState',
  'summary',
  'daily',
  'modelBreakdown',
  'projectBreakdown',
  'recentSessions'
] as const satisfies readonly (keyof UsageData<UsageProviderTypes<string, string, UsageSnapshot>>)[]

function usageDataKey(prefix: string, field: string): string {
  return `${prefix}Usage${field[0].toUpperCase()}${field.slice(1)}`
}

function readUsageData<T extends UsageProviderTypes<string, string, UsageSnapshot>>(
  state: AppState,
  prefix: string
): UsageData<T> {
  const values = state as unknown as Record<string, unknown>
  return Object.fromEntries(
    usageDataFields.map((field) => [field, values[usageDataKey(prefix, field)]])
  ) as UsageData<T>
}

function createUsagePatch<T extends UsageProviderTypes<string, string, UsageSnapshot>>(
  prefix: string,
  patch: Partial<UsageData<T>>
): Partial<AppState> {
  return Object.fromEntries(
    usageDataFields
      .filter((field) => field in patch)
      .map((field) => [usageDataKey(prefix, field), patch[field]])
  ) as Partial<AppState>
}

function createUsageProviderSlice<
  Prefix extends string,
  Name extends string,
  T extends UsageProviderTypes<string, string, UsageSnapshot>
>(
  config: UsageProviderConfig<Prefix, Name, T>
): StateCreator<AppState, [], [], ProviderUsageSlice<Prefix, Name, T>> {
  return (set, get) => {
    const update = (patch: Partial<UsageData<T>>): void =>
      set(createUsagePatch(config.prefix, patch))
    const read = (): UsageData<T> => readUsageData<T>(get(), config.prefix)

    const fetchUsage = async (opts?: { forceRefresh?: boolean }): Promise<void> => {
      try {
        const api = config.getApi()
        const scanState = (await api.getScanState()) as T['snapshot']['scanState'] | undefined
        // Desktop-only usage APIs resolve undefined in paired web clients.
        if (!scanState) {
          return
        }

        const current = read()
        const preserveLoading =
          opts?.forceRefresh === true &&
          current.scanState?.enabled === true &&
          current.summary === null
        update({
          scanState: preserveLoading
            ? {
                ...scanState,
                isScanning: true,
                lastScanCompletedAt: null,
                lastScanError: null
              }
            : scanState
        })
        if (!scanState.enabled) {
          return
        }

        const selection = read()
        const snapshot = await api.getSnapshot({
          scope: selection.scope,
          range: selection.range,
          limit: 10
        })
        if (
          snapshot.scanState.lastScanCompletedAt !== null ||
          config.hasCachedData(snapshot.scanState)
        ) {
          update({
            ...snapshot,
            scanState:
              opts?.forceRefresh === true
                ? { ...snapshot.scanState, isScanning: true }
                : snapshot.scanState
          })
        } else {
          update({ scanState: { ...scanState, isScanning: true, lastScanError: null } })
        }

        await api.refresh({ force: opts?.forceRefresh ?? false })
        const refreshedSelection = read()
        update(
          await api.getSnapshot({
            scope: refreshedSelection.scope,
            range: refreshedSelection.range,
            limit: 10
          })
        )
      } catch (error) {
        console.error(`Failed to fetch ${config.name} usage:`, error)
      }
    }

    const setEnabled = async (enabled: boolean): Promise<void> => {
      try {
        const nextScanState = (await config.getApi().setEnabled({ enabled })) as
          | T['snapshot']['scanState']
          | undefined
        if (!nextScanState) {
          return
        }
        update({
          scanState: enabled
            ? {
                ...nextScanState,
                isScanning: true,
                lastScanCompletedAt: null,
                lastScanError: null
              }
            : nextScanState,
          summary: null,
          daily: [],
          modelBreakdown: [],
          projectBreakdown: [],
          recentSessions: []
        })
        if (enabled) {
          await fetchUsage({ forceRefresh: true })
        }
      } catch (error) {
        console.error(`Failed to update ${config.name} usage setting:`, error)
      }
    }

    const initialData: UsageData<T> = {
      scope: config.initialScope,
      range: config.initialRange,
      scanState: null,
      summary: null,
      daily: [],
      modelBreakdown: [],
      projectBreakdown: [],
      recentSessions: []
    }

    return {
      ...createUsagePatch(config.prefix, initialData),
      [`set${config.name}UsageEnabled`]: setEnabled,
      [`set${config.name}UsageScope`]: async (scope: T['scope']) => {
        update({ scope })
        await fetchUsage()
      },
      [`set${config.name}UsageRange`]: async (range: T['range']) => {
        update({ range })
        await fetchUsage()
      },
      [`fetch${config.name}Usage`]: fetchUsage,
      [`enable${config.name}Usage`]: () => setEnabled(true),
      [`refresh${config.name}Usage`]: () => fetchUsage({ forceRefresh: true })
    } as ProviderUsageSlice<Prefix, Name, T>
  }
}

type ClaudeUsageTypes = UsageProviderTypes<ClaudeUsageScope, ClaudeUsageRange, ClaudeUsageSnapshot>
type CodexUsageTypes = UsageProviderTypes<CodexUsageScope, CodexUsageRange, CodexUsageSnapshot>
type OpenCodeUsageTypes = UsageProviderTypes<
  OpenCodeUsageScope,
  OpenCodeUsageRange,
  OpenCodeUsageSnapshot
>

type MuseUsageTypes = UsageProviderTypes<MuseUsageScope, MuseUsageRange, MuseUsageSnapshot>
type PiUsageTypes = UsageProviderTypes<PiUsageScope, PiUsageRange, PiUsageSnapshot>
type AntigravityUsageTypes = UsageProviderTypes<
  AntigravityUsageScope,
  AntigravityUsageRange,
  AntigravityUsageSnapshot
>
type DevinUsageTypes = UsageProviderTypes<DevinUsageScope, DevinUsageRange, DevinUsageSnapshot>
type CodebuddyUsageTypes = UsageProviderTypes<
  CodebuddyUsageScope,
  CodebuddyUsageRange,
  CodebuddyUsageSnapshot
>
type TraeUsageTypes = UsageProviderTypes<TraeUsageScope, TraeUsageRange, TraeUsageSnapshot>

export type ClaudeUsageSlice = ProviderUsageSlice<'claude', 'Claude', ClaudeUsageTypes>
export type CodexUsageSlice = ProviderUsageSlice<'codex', 'Codex', CodexUsageTypes>
export type OpenCodeUsageSlice = ProviderUsageSlice<'openCode', 'OpenCode', OpenCodeUsageTypes>
export type MuseUsageSlice = ProviderUsageSlice<'muse', 'Muse', MuseUsageTypes>
export type PiUsageSlice = ProviderUsageSlice<'pi', 'Pi', PiUsageTypes>
export type AntigravityUsageSlice = ProviderUsageSlice<
  'antigravity',
  'Antigravity',
  AntigravityUsageTypes
>
export type DevinUsageSlice = ProviderUsageSlice<'devin', 'Devin', DevinUsageTypes>
export type CodebuddyUsageSlice = ProviderUsageSlice<'codebuddy', 'Codebuddy', CodebuddyUsageTypes>
export type TraeUsageSlice = ProviderUsageSlice<'trae', 'Trae', TraeUsageTypes>

/**
 * All eight usage slices hang off one state type so the store composition root (and the test
 * helper that rebuilds it) names the group once instead of listing providers.
 */
export type UsageProviderSlices = ClaudeUsageSlice &
  CodexUsageSlice &
  OpenCodeUsageSlice &
  MuseUsageSlice &
  PiUsageSlice &
  AntigravityUsageSlice &
  DevinUsageSlice &
  CodebuddyUsageSlice &
  TraeUsageSlice &
  UsageProviderCatalogSlice

export const createClaudeUsageSlice = createUsageProviderSlice<
  'claude',
  'Claude',
  ClaudeUsageTypes
>({
  prefix: 'claude',
  name: 'Claude',
  initialScope: 'orca',
  initialRange: '30d',
  getApi: () => window.api.claudeUsage,
  hasCachedData: (state) => state.hasAnyClaudeData
})

export const createCodexUsageSlice = createUsageProviderSlice<'codex', 'Codex', CodexUsageTypes>({
  prefix: 'codex',
  name: 'Codex',
  initialScope: 'orca',
  initialRange: '30d',
  getApi: () => window.api.codexUsage,
  hasCachedData: (state) => state.hasAnyCodexData
})

export const createOpenCodeUsageSlice = createUsageProviderSlice<
  'openCode',
  'OpenCode',
  OpenCodeUsageTypes
>({
  prefix: 'openCode',
  name: 'OpenCode',
  initialScope: 'orca',
  initialRange: '30d',
  getApi: () => window.api.openCodeUsage,
  hasCachedData: (state) => state.hasAnyOpenCodeData
})

export const createMuseUsageSlice = createUsageProviderSlice<'muse', 'Muse', MuseUsageTypes>({
  prefix: 'muse',
  name: 'Muse',
  initialScope: 'orca',
  initialRange: '30d',
  getApi: () => window.api.museUsage,
  hasCachedData: (state) => state.hasAnyMuseData
})

export const createPiUsageSlice = createUsageProviderSlice<'pi', 'Pi', PiUsageTypes>({
  prefix: 'pi',
  name: 'Pi',
  initialScope: 'orca',
  initialRange: '30d',
  getApi: () => window.api.piUsage,
  hasCachedData: (state) => state.hasAnyPiData
})

export const createAntigravityUsageSlice = createUsageProviderSlice<
  'antigravity',
  'Antigravity',
  AntigravityUsageTypes
>({
  prefix: 'antigravity',
  name: 'Antigravity',
  initialScope: 'orca',
  initialRange: '30d',
  getApi: () => window.api.antigravityUsage,
  hasCachedData: (state) => state.hasAnyAntigravityData
})

export const createDevinUsageSlice = createUsageProviderSlice<'devin', 'Devin', DevinUsageTypes>({
  prefix: 'devin',
  name: 'Devin',
  initialScope: 'orca',
  initialRange: '30d',
  getApi: () => window.api.devinUsage,
  hasCachedData: (state) => state.hasAnyDevinData
})

export const createCodebuddyUsageSlice = createUsageProviderSlice<
  'codebuddy',
  'Codebuddy',
  CodebuddyUsageTypes
>({
  prefix: 'codebuddy',
  name: 'Codebuddy',
  initialScope: 'orca',
  initialRange: '30d',
  getApi: () => window.api.codebuddyUsage,
  hasCachedData: (state) => state.hasAnyCodebuddyData
})

export const createTraeUsageSlice = createUsageProviderSlice<'trae', 'Trae', TraeUsageTypes>({
  prefix: 'trae',
  name: 'Trae',
  initialScope: 'orca',
  initialRange: '30d',
  getApi: () => window.api.traeUsage,
  hasCachedData: (state) => state.hasAnyTraeData
})

/**
 * The catalog is the renderer's only provider list (issue #211 P1): the main-process register
 * decides which sources exist and in what order, so the tabs, the overview rows and the picker
 * all derive from this one read. A failed read stays `null` with a reason instead of becoming
 * an empty list — "the list did not load" is not "there are no sources".
 */
export type UsageProviderCatalogSlice = {
  usageProviderCatalog: UsageProviderCatalog | null
  usageProviderCatalogError: string | null
  fetchUsageProviderCatalog: () => Promise<void>
  /** Enables one source through its own slice, so callers never name a provider. */
  enableUsageProvider: (id: UsageProviderId) => Promise<void>
}

export const createUsageProviderCatalogSlice: StateCreator<
  AppState,
  [],
  [],
  UsageProviderCatalogSlice
> = (set, get) => ({
  usageProviderCatalog: null,
  usageProviderCatalogError: null,
  fetchUsageProviderCatalog: async () => {
    try {
      const catalog = await window.api.usageProviderCatalog.get()
      set({ usageProviderCatalog: catalog ?? null, usageProviderCatalogError: null })
    } catch (error) {
      set({ usageProviderCatalog: null, usageProviderCatalogError: String(error) })
    }
  },
  enableUsageProvider: async (id) => {
    switch (id) {
      case 'claude':
        return get().enableClaudeUsage()
      case 'codex':
        return get().enableCodexUsage()
      case 'opencode':
        return get().enableOpenCodeUsage()
      case 'muse':
        return get().enableMuseUsage()
      case 'pi':
        return get().enablePiUsage()
      case 'antigravity':
        return get().enableAntigravityUsage()
      case 'devin':
        return get().enableDevinUsage()
      case 'codebuddy':
        return get().enableCodebuddyUsage()
      case 'trae':
        return get().enableTraeUsage()
    }
  }
})

/** The one composition point: the store root and its test helper spread this. */
export function createUsageProviderSlices(
  ...args: Parameters<StateCreator<AppState, [], [], UsageProviderSlices>>
): UsageProviderSlices {
  return {
    ...createClaudeUsageSlice(...args),
    ...createCodexUsageSlice(...args),
    ...createOpenCodeUsageSlice(...args),
    ...createMuseUsageSlice(...args),
    ...createPiUsageSlice(...args),
    ...createAntigravityUsageSlice(...args),
    ...createDevinUsageSlice(...args),
    ...createCodebuddyUsageSlice(...args),
    ...createTraeUsageSlice(...args),
    ...createUsageProviderCatalogSlice(...args)
  }
}

type OverviewQuery = { scope: ClaudeUsageScope; range: ClaudeUsageRange }

async function readOverviewProvider<S extends UsageSnapshot>(
  api: {
    getScanState(): Promise<S['scanState']>
    getSnapshot(query: OverviewQuery): Promise<S>
    refresh(options: { force: boolean }): Promise<S['scanState']>
  },
  query: OverviewQuery,
  refresh?: 'stale' | 'force'
) {
  let scanState: S['scanState'] | null = null
  try {
    scanState = (await api.getScanState()) ?? null
    if (scanState?.enabled) {
      if (refresh === 'force' || (refresh === 'stale' && !scanState.lastScanError)) {
        await api.refresh({ force: refresh === 'force' })
      }
      return await api.getSnapshot(query)
    }
  } catch (error) {
    return { scanState, summary: null, daily: [], readError: String(error) }
  }
  return { scanState, summary: null, daily: [] }
}

/**
 * One read for every source in the renderer's catalog-independent set of panes, all with the
 * same `{scope,range}`. Kept as six explicit calls (not a loop) so each snapshot keeps its own
 * type: `src/shared` gives every provider a different summary shape on purpose.
 */
export async function readUsageOverview(
  query: OverviewQuery,
  refresh?: 'stale' | 'force' | UsageProviderId
) {
  const mode = (id: UsageProviderId) =>
    refresh === id ? 'force' : refresh === 'stale' || refresh === 'force' ? refresh : undefined
  const [claude, codex, opencode, muse, pi, antigravity, devin, codebuddy, trae] =
    await Promise.all([
      readOverviewProvider<ClaudeUsageSnapshot>(window.api.claudeUsage, query, mode('claude')),
      readOverviewProvider<CodexUsageSnapshot>(window.api.codexUsage, query, mode('codex')),
      readOverviewProvider<OpenCodeUsageSnapshot>(
        window.api.openCodeUsage,
        query,
        mode('opencode')
      ),
      readOverviewProvider<MuseUsageSnapshot>(window.api.museUsage, query, mode('muse')),
      readOverviewProvider<PiUsageSnapshot>(window.api.piUsage, query, mode('pi')),
      readOverviewProvider<AntigravityUsageSnapshot>(
        window.api.antigravityUsage,
        query,
        mode('antigravity')
      ),
      readOverviewProvider<DevinUsageSnapshot>(window.api.devinUsage, query, mode('devin')),
      readOverviewProvider<CodebuddyUsageSnapshot>(
        window.api.codebuddyUsage,
        query,
        mode('codebuddy')
      ),
      readOverviewProvider<TraeUsageSnapshot>(window.api.traeUsage, query, mode('trae'))
    ])
  return { claude, codex, opencode, muse, pi, antigravity, devin, codebuddy, trae }
}
