import { describe, expect, it, vi } from 'vitest'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn().mockResolvedValue(undefined) }))

vi.mock('electron', () => ({ ipcRenderer: { invoke } }))

import { createUsageProviderApi } from './usage-provider-api'
import { piUsageApi, usageProviderCatalogApi } from './api/pi-usage-bridge'

describe('usage provider preload API', () => {
  it('keeps every provider on its existing IPC channels', async () => {
    const query = { scope: 'orca' as const, range: '30d' as const }

    for (const prefix of ['claudeUsage', 'codexUsage', 'openCodeUsage', 'museUsage'] as const) {
      const api = createUsageProviderApi({ invoke } as never, prefix)
      await api.getScanState()
      await api.setEnabled({ enabled: true })
      await api.refresh()
      await api.getSnapshot({ ...query, limit: 7 })
      await api.getSummary(query)
      await api.getDaily(query)
      await api.getBreakdown({ ...query, kind: 'project' })
      await api.getRecentSessions({ ...query, limit: 4 })

      expect(invoke.mock.calls).toEqual([
        [`${prefix}:getScanState`],
        [`${prefix}:setEnabled`, { enabled: true }],
        [`${prefix}:refresh`, undefined],
        [`${prefix}:getSnapshot`, { ...query, limit: 7 }],
        [`${prefix}:getSummary`, query],
        [`${prefix}:getDaily`, query],
        [`${prefix}:getBreakdown`, { ...query, kind: 'project' }],
        [`${prefix}:getRecentSessions`, { ...query, limit: 4 }]
      ])
      invoke.mockClear()
    }
  })

  it('adds pi on its own prefix without moving the existing four', async () => {
    const query = { scope: 'all' as const, range: '7d' as const }
    await piUsageApi.getScanState()
    await piUsageApi.setEnabled({ enabled: true })
    await piUsageApi.refresh({ force: true })
    await piUsageApi.getSnapshot({ ...query, limit: 3 })
    await piUsageApi.getSummary(query)
    await piUsageApi.getDaily(query)
    await piUsageApi.getBreakdown({ ...query, kind: 'model' })
    await piUsageApi.getRecentSessions({ ...query, limit: 2 })

    expect(invoke.mock.calls).toEqual([
      ['piUsage:getScanState'],
      ['piUsage:setEnabled', { enabled: true }],
      ['piUsage:refresh', { force: true }],
      ['piUsage:getSnapshot', { ...query, limit: 3 }],
      ['piUsage:getSummary', query],
      ['piUsage:getDaily', query],
      ['piUsage:getBreakdown', { ...query, kind: 'model' }],
      ['piUsage:getRecentSessions', { ...query, limit: 2 }]
    ])
    invoke.mockClear()
  })

  it('exposes the scanner catalog on one channel', async () => {
    await usageProviderCatalogApi.get()
    expect(invoke.mock.calls).toEqual([['usageProviderCatalog:get']])
    invoke.mockClear()
  })
})
