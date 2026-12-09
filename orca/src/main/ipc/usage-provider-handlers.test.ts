import { describe, expect, it, vi } from 'vitest'

const { handle, getInstalledPiUsageStore, getInstalledAntigravityUsageStore } = vi.hoisted(() => ({
  handle: vi.fn(),
  getInstalledPiUsageStore: vi.fn(),
  getInstalledAntigravityUsageStore: vi.fn()
}))

vi.mock('electron', () => ({ ipcMain: { handle } }))
vi.mock('../pi-usage/store', () => ({ getInstalledPiUsageStore }))
vi.mock('../antigravity-usage/store', () => ({ getInstalledAntigravityUsageStore }))

import { registerUsageProviderHandlers } from './usage-provider-handlers'
import { USAGE_PROVIDER_REGISTRY } from '../usage/usage-provider-registry'
import type { UsageProviderCatalog } from '../../shared/pi-usage-types'

function createUsage() {
  return {
    getScanState: vi.fn(
      (): Record<string, unknown> => ({ enabled: false, isScanning: false, hasAnyMuseData: false })
    ),
    setEnabled: vi.fn(),
    refresh: vi.fn(),
    getSnapshot: vi.fn(),
    getSummary: vi.fn(),
    getDaily: vi.fn(),
    getBreakdown: vi.fn(),
    getRecentSessions: vi.fn()
  }
}

function registrarStores(
  piUsage?: ReturnType<typeof createUsage>,
  antigravityUsage?: ReturnType<typeof createUsage>
) {
  const claudeUsage = createUsage()
  const codexUsage = createUsage()
  const openCodeUsage = createUsage()
  const museUsage = createUsage()
  getInstalledPiUsageStore.mockReturnValue(piUsage ?? null)
  getInstalledAntigravityUsageStore.mockReturnValue(antigravityUsage ?? null)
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

function handlerFor<Result = unknown>(
  channel: string
): ((event: unknown, args?: unknown) => Result) | undefined {
  const call = handle.mock.calls.find(([registered]) => registered === channel)
  return call?.[1]
}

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

  it('serves the pi and antigravity channels only when their stores are installed', () => {
    registrarStores()
    expect(
      handle.mock.calls.some(([channel]) => String(channel).startsWith('piUsage:'))
    ).toBe(false)
    expect(
      handle.mock.calls.some(([channel]) => String(channel).startsWith('antigravityUsage:'))
    ).toBe(false)

    handle.mockClear()
    const antigravityUsage = createUsage()
    const piAndAntigravity = createUsage()
    registrarStores(piAndAntigravity, antigravityUsage)
    expect(handle.mock.calls.map(([channel]) => channel)).toContain('antigravityUsage:getSnapshot')
    handlerFor('antigravityUsage:getBreakdown')?.({}, { scope: 'all', range: 'all', kind: 'project' })
    expect(antigravityUsage.getBreakdown).toHaveBeenCalledWith('all', 'all', 'project')

    handle.mockClear()
    const piUsage = createUsage()
    registrarStores(piUsage)
    expect(handle.mock.calls.map(([channel]) => channel)).toContain('piUsage:getScanState')
    expect(handle.mock.calls.map(([channel]) => channel)).toContain('piUsage:getSnapshot')

    handlerFor('piUsage:getSummary')?.({}, { scope: 'orca', range: '30d' })
    handlerFor('piUsage:setEnabled')?.({}, { enabled: true })
    expect(piUsage.getSummary).toHaveBeenCalledWith('orca', '30d')
    expect(piUsage.setEnabled).toHaveBeenCalledWith(true)
  })

  it('builds the catalog from the one provider register', async () => {
    handle.mockClear()
    const piUsage = createUsage()
    piUsage.getScanState = vi.fn(() => ({
      enabled: true,
      isScanning: false,
      hasAnyPiData: true
    }))
    registrarStores(piUsage)

    const catalogHandler = handlerFor<Promise<UsageProviderCatalog>>('usageProviderCatalog:get')
    const catalog = catalogHandler ? await catalogHandler({}) : undefined
    const entries = catalog?.providers ?? []

    // The register is the only list: the catalog's ids and order come straight from it.
    expect(entries.map((entry) => entry.id)).toEqual(
      USAGE_PROVIDER_REGISTRY.map((provider) => provider.id)
    )
    for (const entry of entries) {
      expect(['detected', 'not_detected', 'unknown']).toContain(entry.detection)
      expect(entry.supportsScan).toBe(true)
      expect(typeof entry.label).toBe('string')
    }
    expect(entries.find((entry) => entry.id === 'pi')).toMatchObject({
      enabled: true,
      isScanning: false,
      hasData: true
    })

    // pi's presence in the catalog follows the registry entry even when its store is absent.
    getInstalledPiUsageStore.mockReturnValue(null)
    handle.mockClear()
    registrarStores()
    const withoutPiHandler = handlerFor<Promise<UsageProviderCatalog>>('usageProviderCatalog:get')
    const withoutPi = (withoutPiHandler ? await withoutPiHandler({}) : undefined)?.providers ?? []
    expect(withoutPi.map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id))
    expect(withoutPi.find((entry) => entry.id === 'pi')).toMatchObject({
      enabled: false,
      hasData: false
    })
  })

  it('reads each provider scan state through its own registered channel', async () => {
    handle.mockClear()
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

    const catalogHandler = handlerFor<Promise<UsageProviderCatalog>>('usageProviderCatalog:get')
    const entries = (catalogHandler ? await catalogHandler({}) : undefined)?.providers ?? []

    expect(entries.filter((entry) => entry.enabled).map((entry) => entry.id)).toEqual(['codex'])
    expect(entries.filter((entry) => entry.hasData).map((entry) => entry.id)).toEqual(['codex'])
  })
})
