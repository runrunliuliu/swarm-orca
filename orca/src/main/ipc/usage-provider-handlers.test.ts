import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  handle,
  getInstalledPiUsageStore,
  getInstalledAntigravityUsageStore,
  getInstalledDevinUsageStore,
  getInstalledCodebuddyUsageStore
} = vi.hoisted(() => ({
  handle: vi.fn(),
  getInstalledPiUsageStore: vi.fn(),
  getInstalledAntigravityUsageStore: vi.fn(),
  getInstalledDevinUsageStore: vi.fn(),
  getInstalledCodebuddyUsageStore: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: { handle },
  ipcRenderer: {
    invoke: async (channel: string, args?: unknown): Promise<unknown> => {
      const handler = handlerFor(channel)
      if (!handler) {
        throw new Error(`No handler registered for ${channel}`)
      }
      return handler({}, args)
    }
  }
}))
vi.mock('../pi-usage/store', () => ({ getInstalledPiUsageStore }))
vi.mock('../antigravity-usage/store', () => ({ getInstalledAntigravityUsageStore }))
vi.mock('../devin-usage/store', () => ({ getInstalledDevinUsageStore }))
vi.mock('../codebuddy-usage/store', () => ({ getInstalledCodebuddyUsageStore }))

import { registerUsageProviderHandlers } from './usage-provider-handlers'
import { USAGE_PROVIDER_REGISTRY } from '../usage/usage-provider-registry'
import { antigravityUsageApi } from '../../preload/api/antigravity-usage-bridge'
import { codebuddyUsageApi } from '../../preload/api/codebuddy-usage-bridge'
import { devinUsageApi } from '../../preload/api/devin-usage-bridge'
import { piUsageApi, usageProviderCatalogApi } from '../../preload/api/pi-usage-bridge'

function createUsage() {
  return {
    getScanState: vi.fn((): Record<string, unknown> => ({
      enabled: false,
      isScanning: false,
      hasAnyMuseData: false
    })),
    setEnabled: vi.fn(),
    refresh: vi.fn(),
    getSnapshot: vi.fn(() => ({ modelBreakdown: [] })),
    getSummary: vi.fn(),
    getDaily: vi.fn(),
    getBreakdown: vi.fn(),
    getRecentSessions: vi.fn()
  }
}

function registrarStores(
  piUsage?: ReturnType<typeof createUsage>,
  antigravityUsage?: ReturnType<typeof createUsage>,
  devinUsage?: ReturnType<typeof createUsage>,
  codebuddyUsage?: ReturnType<typeof createUsage>
) {
  const claudeUsage = createUsage()
  const codexUsage = createUsage()
  const openCodeUsage = createUsage()
  const museUsage = createUsage()
  getInstalledPiUsageStore.mockReturnValue(piUsage ?? null)
  getInstalledAntigravityUsageStore.mockReturnValue(antigravityUsage ?? null)
  getInstalledDevinUsageStore.mockReturnValue(devinUsage ?? null)
  getInstalledCodebuddyUsageStore.mockReturnValue(codebuddyUsage ?? null)
  registerUsageProviderHandlers({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the mock implements every method the registrar calls on a usage store.
    claudeUsage: claudeUsage as never,
    codexUsage: codexUsage as never,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: same as above.
    museUsage: museUsage as never,
    openCodeUsage: openCodeUsage as never
  })
  return { claudeUsage, codexUsage, openCodeUsage, museUsage }
}

function handlerFor(channel: string): ((event: unknown, args?: unknown) => unknown) | undefined {
  const call = handle.mock.calls.find(([registered]) => registered === channel)
  return call?.[1]
}

beforeEach(() => {
  handle.mockClear()
})

describe('usage provider IPC handlers', () => {
  it('registers every provider route and forwards query arguments', () => {
    const { claudeUsage, codexUsage, openCodeUsage, museUsage } = registrarStores()

    const prefixes = ['claudeUsage', 'codexUsage', 'openCodeUsage', 'museUsage']
    const suffixes = Object.keys(claudeUsage)
    expect(handle.mock.calls.map(([channel]) => channel)).toEqual([
      ...prefixes.flatMap((prefix) => suffixes.map((suffix) => `${prefix}:${suffix}`)),
      'usageProviderCatalog:get'
    ])

    const call = (prefix: string, suffix: string, args?: unknown): unknown =>
      handlerFor(`${prefix}:${suffix}`)?.({}, args)
    call('claudeUsage', 'getScanState')
    call('codexUsage', 'getScanState')
    call('openCodeUsage', 'getScanState')
    call('museUsage', 'getScanState')
    call('claudeUsage', 'setEnabled', { enabled: true })
    call('claudeUsage', 'refresh')
    call('claudeUsage', 'refresh', { force: true })
    call('claudeUsage', 'getSnapshot', { scope: 'orca', range: '30d', limit: 7 })
    call('claudeUsage', 'getSummary', { scope: 'all', range: '7d' })
    call('claudeUsage', 'getDaily', { scope: 'orca', range: '90d' })
    call('claudeUsage', 'getBreakdown', { scope: 'all', range: 'all', kind: 'model' })
    call('claudeUsage', 'getRecentSessions', { scope: 'orca', range: '30d', limit: 4 })

    expect(claudeUsage.getScanState).toHaveBeenCalledWith()
    expect(codexUsage.getScanState).toHaveBeenCalledWith()
    expect(openCodeUsage.getScanState).toHaveBeenCalledWith()
    expect(museUsage.getScanState).toHaveBeenCalledWith()
    expect(claudeUsage.setEnabled).toHaveBeenCalledWith(true)
    expect(claudeUsage.refresh.mock.calls).toEqual([[false], [true]])
    expect(claudeUsage.getSnapshot).toHaveBeenCalledWith('orca', '30d', 7)
    expect(claudeUsage.getSummary).toHaveBeenCalledWith('all', '7d')
    expect(claudeUsage.getDaily).toHaveBeenCalledWith('orca', '90d')
    expect(claudeUsage.getBreakdown).toHaveBeenCalledWith('all', 'all', 'model')
    expect(claudeUsage.getRecentSessions).toHaveBeenCalledWith('orca', '30d', 4)
  })

  it.each([
    {
      name: 'pi',
      api: piUsageApi,
      install: (store: ReturnType<typeof createUsage>) => registrarStores(store)
    },
    {
      name: 'Antigravity',
      api: antigravityUsageApi,
      install: (store: ReturnType<typeof createUsage>) => registrarStores(undefined, store)
    },
    {
      name: 'Devin',
      api: devinUsageApi,
      install: (store: ReturnType<typeof createUsage>) =>
        registrarStores(undefined, undefined, store)
    },
    {
      name: 'CodeBuddy',
      api: codebuddyUsageApi,
      install: (store: ReturnType<typeof createUsage>) =>
        registrarStores(undefined, undefined, undefined, store)
    }
  ])('routes the $name preload API only when its store is installed', async ({ api, install }) => {
    registrarStores()
    await expect(api.getScanState()).rejects.toThrow('No handler registered')

    handle.mockClear()
    const store = createUsage()
    install(store)

    await api.getSnapshot({ scope: 'all', range: '30d', limit: 7 })
    expect(store.getSnapshot).toHaveBeenCalledWith('all', '30d', 7)
  })

  it('builds the catalog from the one provider register', async () => {
    const piUsage = createUsage()
    piUsage.getScanState = vi.fn(() => ({
      enabled: true,
      isScanning: false,
      hasAnyPiData: true
    }))
    registrarStores(piUsage)

    const { providers: entries } = await usageProviderCatalogApi.get()
    expect(new Set(entries.map(({ id }) => id))).toEqual(
      new Set(USAGE_PROVIDER_REGISTRY.map(({ id }) => id))
    )
    expect(entries.find((entry) => entry.id === 'pi')).toMatchObject({
      enabled: true,
      isScanning: false,
      hasData: true
    })

    // pi's presence in the catalog follows the registry entry even when its store is absent.
    handle.mockClear()
    registrarStores()
    const { providers: withoutPi } = await usageProviderCatalogApi.get()
    expect(withoutPi.find((entry) => entry.id === 'pi')).toMatchObject({
      enabled: false,
      hasData: false
    })
  })

  it('reads each provider scan state through its own registered channel', async () => {
    const piUsage = createUsage()
    const antigravityUsage = createUsage()
    const stores = registrarStores(piUsage, antigravityUsage)
    // Exactly one store reports enabled+data: a channel prefix wired to the wrong store (or a
    // dropped provider) would light up a different id, which the assertions below catch.
    stores.codexUsage.getScanState = vi.fn(() => ({
      enabled: true,
      isScanning: false,
      hasAnyCodexData: true
    }))

    const { providers: entries } = await usageProviderCatalogApi.get()

    expect(entries.filter((entry) => entry.enabled).map((entry) => entry.id)).toEqual(['codex'])
    expect(entries.filter((entry) => entry.hasData).map((entry) => entry.id)).toEqual(['codex'])
  })
})
