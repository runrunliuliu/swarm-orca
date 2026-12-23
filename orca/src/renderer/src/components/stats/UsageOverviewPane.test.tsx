// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { UsageProviderCatalog } from '../../../../shared/pi-usage-types'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { StatsPane } from './StatsPane'
import { UsageOverviewPane } from './UsageOverviewPane'
import type { OverviewSelection } from './usage-overview-types'

const CATALOG: UsageProviderCatalog = {
  providers: [
    {
      id: 'claude',
      label: 'Claude Code',
      supportsScan: true,
      detection: 'unknown',
      enabled: false,
      isScanning: false,
      hasData: false
    },
    {
      id: 'codex',
      label: 'Codex',
      supportsScan: true,
      detection: 'detected',
      enabled: false,
      isScanning: false,
      hasData: false
    },
    {
      id: 'opencode',
      label: 'OpenCode',
      supportsScan: true,
      detection: 'unknown',
      enabled: false,
      isScanning: false,
      hasData: false
    },
    {
      id: 'muse',
      label: 'Muse',
      supportsScan: true,
      detection: 'not_detected',
      enabled: false,
      isScanning: false,
      hasData: false
    },
    {
      id: 'pi',
      label: 'pi',
      supportsScan: true,
      detection: 'detected',
      enabled: false,
      isScanning: false,
      hasData: false
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      supportsScan: true,
      detection: 'unknown',
      enabled: false,
      isScanning: false,
      hasData: false
    }
  ]
}

/** The store surface these cases read, so the mock cannot drift from the real state shape. */
type MockStoreState = {
  recordFeatureInteraction: ReturnType<typeof vi.fn>
  fetchStatsSummary: ReturnType<typeof vi.fn>
  statsSummary: null
  fetchUsageProviderCatalog: ReturnType<typeof vi.fn>
  usageProviderCatalog: UsageProviderCatalog | null
  usageProviderCatalogError: string | null
  enableUsageProvider: (id: string) => Promise<void>
  fetchCodexUsage: ReturnType<typeof vi.fn>
  codexUsageScanState: {
    enabled: boolean
    isScanning: boolean
    lastScanCompletedAt: number | null
    hasAnyCodexData: boolean
  }
  codexUsageScope: 'orca' | 'all'
  codexUsageRange: '7d' | '30d' | '90d' | 'all'
  setCodexUsageRange: ReturnType<typeof vi.fn>
  setCodexUsageScope: ReturnType<typeof vi.fn>
}

const store = vi.hoisted((): { state: MockStoreState } => ({
  state: {
    recordFeatureInteraction: vi.fn(),
    fetchStatsSummary: vi.fn(),
    statsSummary: null,
    fetchUsageProviderCatalog: vi.fn(),
    usageProviderCatalog: null,
    usageProviderCatalogError: null,
    enableUsageProvider: vi.fn(async (_id: string) => undefined),
    fetchCodexUsage: vi.fn(),
    codexUsageScanState: {
      enabled: true,
      isScanning: false,
      lastScanCompletedAt: 1,
      hasAnyCodexData: false
    },
    codexUsageScope: 'orca',
    codexUsageRange: '30d',
    setCodexUsageRange: vi.fn((value: MockStoreState['codexUsageRange']) => {
      store.state.codexUsageRange = value
    }),
    setCodexUsageScope: vi.fn((value: MockStoreState['codexUsageScope']) => {
      store.state.codexUsageScope = value
    })
  }
}))
const details = store.state

vi.mock('../../store', () => ({
  useAppStore: Object.assign(
    (select: (s: typeof store.state) => unknown) => select(store.state),
    { getState: () => store.state }
  )
}))
vi.mock('./ClaudeUsagePane', () => ({ ClaudeUsagePane: () => null }))
vi.mock('./GrokUsagePane', () => ({ GrokUsagePane: () => null }))
vi.mock('./MuseUsagePane', () => ({ MuseUsagePane: () => null }))
vi.mock('./OpenCodeUsagePane', () => ({ OpenCodeUsagePane: () => null }))
vi.mock('./PiUsagePane', () => ({ PiUsagePane: () => <div>pi pane</div> }))
vi.mock('./AntigravityUsagePane', () => ({
  AntigravityUsagePane: () => <div>antigravity pane</div>
}))
vi.mock('./ShareUsageButton', () => ({ ShareUsageButton: () => null }))
vi.mock('./CodexUsageDetails', () => ({ CodexUsageDetails: () => null }))
vi.mock('@/lib/agent-catalog', () => ({ AgentIcon: () => null }))

function provider(
  enabled: boolean,
  tokens = 0,
  daily: { day: string; totalTokens: number }[] = []
) {
  const scanState = { enabled, isScanning: false, lastScanError: null, lastScanCompletedAt: 10 }
  return {
    getScanState: vi.fn(async () => scanState),
    refresh: vi.fn(async () => scanState),
    getSnapshot: vi.fn(async (query: OverviewSelection) => ({
      scanState,
      daily,
      summary: {
        ...query,
        sessions: 1,
        events: 1,
        turns: 1,
        totalTokens: tokens,
        inputTokens: tokens,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        estimatedCostUsd: 0.5,
        hasUnpricedModels: true,
        hasAnyCodexData: true
      }
    }))
  }
}

/**
 * A source whose snapshot this file re-shapes per case. Loosely typed on purpose: pi and
 * Antigravity have their own summary vocabularies, and the pane reads them structurally.
 */
function wideProvider() {
  return {
    getScanState: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
    refresh: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
    getSnapshot: vi.fn(
      async (_query: OverviewSelection): Promise<Record<string, unknown>> => ({})
    )
  }
}

function installApis(
  enabled = false,
  tokens = 0,
  codexDaily: { day: string; totalTokens: number }[] = []
) {
  const api = {
    claudeUsage: provider(false),
    codexUsage: provider(enabled, tokens, codexDaily),
    openCodeUsage: provider(false),
    museUsage: provider(false),
    piUsage: wideProvider(),
    antigravityUsage: wideProvider(),
    usageProviderCatalog: {
      get: vi.fn(async () => CATALOG)
    }
  }
  vi.stubGlobal('api', api)
  return api
}

function useCatalog(catalog: UsageProviderCatalog | null, error: string | null = null): void {
  store.state.usageProviderCatalog = catalog
  store.state.usageProviderCatalogError = error
}

function Harness(): React.JSX.Element {
  const [selection, setSelection] = useState<OverviewSelection>({ scope: 'orca', range: '30d' })
  return <UsageOverviewPane selection={selection} onSelectionChange={setSelection} />
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  store.state.usageProviderCatalog = null
  store.state.usageProviderCatalogError = null
  store.state.codexUsageRange = '30d'
  store.state.codexUsageScope = 'orca'
})

it('explains both sources and enables only the provider explicitly selected and confirmed', async () => {
  installApis()
  useCatalog(CATALOG)
  render(<Harness />)
  expect(screen.getByText(/event ledger.*local logs/i)).toBeInTheDocument()
  // First run: the design's dashed card, with the one enable entry inside it.
  expect(await screen.findByText('Usage scanning is off')).toBeInTheDocument()
  expect(screen.getByText(/Choose a provider and Orca will scan/i)).toBeInTheDocument()
  expect(screen.getByText('Detected on this machine: Codex, Pi')).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: 'Choose provider' })).toHaveLength(1)
  expect(screen.queryByText('Total tokens')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Choose provider' }))
  const options = screen.getAllByRole('button', {
    name: /Detected locally|Not detected locally|Detection unknown/
  })
  expect(options.map((b) => b.textContent?.split(' · ')[0])).toEqual([
    'Claude',
    'Codex',
    'OpenCode',
    'Muse',
    'Pi',
    'Antigravity'
  ])
  // Why: detection only annotates. Order is the catalog's, and `unknown` may not read as
  // "not installed".
  expect(options[0]).toHaveTextContent('Detection unknown')
  expect(options[1]).toHaveTextContent('Detected locally')
  expect(options[3]).toHaveTextContent('Not detected locally')
  fireEvent.click(options[1])
  expect(store.state.enableUsageProvider).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Enable selected provider' }))
  await waitFor(() => expect(store.state.enableUsageProvider).toHaveBeenCalledWith('codex'))
  expect(store.state.enableUsageProvider).toHaveBeenCalledTimes(1)
})

it('keeps measured zero and priced totals when another provider fails, and retries that provider', async () => {
  const api = installApis(true)
  useCatalog(CATALOG)
  api.museUsage.getScanState.mockRejectedValue(new Error('read failure'))
  render(<Harness />)
  // Why: the source explanation must stay readable once scanning is enabled too.
  expect(screen.getByText(/event ledger.*local logs/i)).toBeInTheDocument()
  expect(await screen.findByText(/Partial total.*Muse/)).toBeInTheDocument()
  expect(screen.getByText('Total tokens').previousElementSibling).toHaveTextContent(/^0$/)
  expect(screen.getAllByText(/Priced portion.*0.50.*unpriced/)).toHaveLength(2)
  expect(screen.getByText('Scan failed')).toBeInTheDocument()
  expect(screen.queryByLabelText('Combined token mix')).toBeNull()
  // No first-run card once a source is enabled.
  expect(screen.queryByText('Usage scanning is off')).toBeNull()
  const attempts = api.museUsage.getScanState.mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() =>
    expect(api.museUsage.getScanState.mock.calls.length).toBeGreaterThan(attempts)
  )
  expect(api.codexUsage.refresh).not.toHaveBeenCalledWith({ force: true })
})

it('retains overview filters across detail changes and ignores a late snapshot from an earlier visit', async () => {
  const api = installApis(true, 42)
  useCatalog(CATALOG)
  const pending = Promise.withResolvers<void>()
  const read = api.codexUsage.getSnapshot.getMockImplementation()!
  api.codexUsage.getSnapshot.mockImplementation(async (query) => {
    const snapshot = await read(query)
    if (query.range === '7d') {
      await pending.promise
      snapshot.summary.totalTokens = 77
    }
    return snapshot
  })
  render(<StatsPane />)
  // The default range is 7d, which this mock holds open; 30d resolves so the
  // overview can render before the pending-snapshot assertions below.
  fireEvent.click(screen.getByRole('button', { name: 'Last 30 days' }))
  await screen.findByText('Total tokens')
  fireEvent.click(screen.getByRole('button', { name: 'All local sessions' }))
  await screen.findByText('Total tokens')
  fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }))
  expect(screen.queryByText('Total tokens')).toBeNull()
  await waitFor(() =>
    expect(api.codexUsage.getSnapshot).toHaveBeenCalledWith({ scope: 'all', range: '7d' })
  )
  fireEvent.keyDown(screen.getByTestId('usage-provider-select'), { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Codex' }))
  fireEvent.keyDown(screen.getByRole('button', { name: 'Codex usage options' }), {
    key: 'ArrowDown'
  })
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Last 90 days' }))
  expect(details.setCodexUsageRange).toHaveBeenCalledWith('90d')
  fireEvent.keyDown(screen.getByTestId('usage-provider-select'), { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Overview' }))
  expect(screen.getByRole('button', { name: 'Last 7 days' })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  expect(screen.getByRole('button', { name: 'All local sessions' })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  fireEvent.click(screen.getByRole('button', { name: 'Last 90 days' }))
  await screen.findByText('Total tokens')
  await act(async () => pending.resolve())
  expect(screen.getByText('Total tokens').previousElementSibling).toHaveTextContent(/^42$/)
  expect(api.codexUsage.getSnapshot).toHaveBeenCalledWith({ scope: 'all', range: '90d' })
  // Why: the overview owns {scope,range} in page state. Reselecting a range here must not
  // write the detail page's store fields (it stays on the 90d the detail page chose).
  expect(details.setCodexUsageRange).toHaveBeenCalledTimes(1)
  expect(details.setCodexUsageRange).toHaveBeenLastCalledWith('90d')
  expect(details.setCodexUsageScope).not.toHaveBeenCalled()
})

it('renders Chinese date, range and price coverage using the active catalog', async () => {
  installApis(true, 120)
  useCatalog(CATALOG)
  await setRendererUiLanguage('zh')
  try {
    render(<Harness />)
    expect(await screen.findByText(/^更新于/)).toHaveTextContent(new Date(10).toLocaleString('zh'))
    expect(screen.getByRole('button', { name: '近 30 天' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByText(/已定价部分.*未定价/)).toHaveLength(2)
    expect(screen.queryByText(/n\/a/)).toBeNull()
  } finally {
    await setRendererUiLanguage('en')
  }
})

it('only offers provider panes present in the catalog', async () => {
  installApis(true, 10)
  useCatalog({ providers: CATALOG.providers.filter(({ id }) => id === 'pi') })
  render(<StatsPane />)
  fireEvent.keyDown(screen.getByTestId('usage-provider-select'), { key: 'ArrowDown' })
  expect(await screen.findByRole('menuitem', { name: 'Pi' })).toBeInTheDocument()
  expect(screen.queryByRole('menuitem', { name: 'Antigravity' })).not.toBeInTheDocument()
})

it('says the provider list is unknown instead of showing an empty list', async () => {
  const api = installApis(true, 10)
  useCatalog(null, 'catalog read failed')
  api.usageProviderCatalog.get.mockRejectedValue(new Error('catalog read failed'))
  render(<StatsPane />)
  expect(
    await screen.findByText(/Provider list unavailable — usage sources are unknown/i)
  ).toBeInTheDocument()
  // Only the non-source tabs survive an unreadable list.
  fireEvent.keyDown(screen.getByTestId('usage-provider-select'), { key: 'ArrowDown' })
  const items = await screen.findAllByRole('menuitem')
  expect(items.map((item) => item.textContent)).toEqual(['Overview', 'Grok'])
})

it('lists pi and Antigravity rows from the catalog with their own cost provenance', async () => {
  const api = installApis(true, 0)
  useCatalog(CATALOG)
  api.piUsage.getScanState.mockResolvedValue({
    enabled: true,
    isScanning: false,
    lastScanStartedAt: 1,
    lastScanCompletedAt: 2,
    lastScanError: null,
    hasAnyPiData: true
  })
  api.antigravityUsage.getScanState.mockResolvedValue({
    enabled: true,
    isScanning: false,
    lastScanStartedAt: 1,
    lastScanCompletedAt: 2,
    lastScanError: null,
    hasAnyAntigravityData: true
  })
  api.piUsage.getSnapshot.mockResolvedValue({
    scanState: {
      enabled: true,
      isScanning: false,
      lastScanStartedAt: 1,
      lastScanCompletedAt: 2,
      lastScanError: null,
      hasAnyPiData: true
    },
    summary: {
      scope: 'orca',
      range: '30d',
      sessions: 1,
      turns: 2,
      inputTokens: 1_000,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 0,
      outputTokens: 500,
      reasoningOutputTokens: 100,
      totalTokens: 3_500,
      estimatedCostUsd: 0.25,
      costSource: 'estimated',
      hasUnpricedModels: false,
      topModel: 'pi-max',
      topProject: 'orca',
      hasAnyPiData: true
    },
    daily: []
  })
  api.antigravityUsage.getSnapshot.mockResolvedValue({
    scanState: {
      enabled: true,
      isScanning: false,
      lastScanStartedAt: 1,
      lastScanCompletedAt: 2,
      lastScanError: null,
      hasAnyAntigravityData: true
    },
    summary: {
      scope: 'orca',
      range: '30d',
      sessions: 1,
      generations: 4,
      inputTokens: 600,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      outputTokens: 200,
      thinkingOutputTokens: 40,
      totalTokens: 1_200,
      estimatedCostUsd: null,
      costSource: 'unknown',
      hasUnpricedModels: true,
      topModel: 'gemini-3-pro',
      topProject: 'orca',
      hasAnyAntigravityData: true
    },
    daily: []
  })
  render(<Harness />)

  expect(await screen.findByText('Pi')).toBeInTheDocument()
  expect(screen.getByText('Antigravity')).toBeInTheDocument()
  // pi priced every turn from its own model list: a complete amount, not a "priced portion".
  expect(screen.getByText('$0.25')).toBeInTheDocument()
  // Antigravity recorded no money: the row keeps its tokens and withholds the amount.
  expect(screen.getAllByText(/— · Unpriced/).length).toBeGreaterThan(0)
  // Codex (priced) plus pi (priced) are the measured-and-priced sources here; Antigravity has
  // data and no price, so the overview's amount is a priced portion, not a total.
  expect(screen.getByText('Priced portion: $0.75 · other usage unpriced')).toBeInTheDocument()
})

it('charts the daily token trend with one color per provider across the overview', async () => {
  const localDay = (offset: number): string => {
    const date = new Date()
    date.setDate(date.getDate() - offset)
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${date.getFullYear()}-${month}-${day}`
  }
  installApis(true, 42, [
    { day: localDay(1), totalTokens: 30 },
    { day: localDay(0), totalTokens: 12 }
  ])
  useCatalog(CATALOG)
  render(<Harness />)

  expect(await screen.findByText('Daily token trend')).toBeInTheDocument()
  // The section reads the window's codex day into its summary label. Stacking,
  // ticks and the color map are covered in UsageDailyTrendChart.test.tsx.
  expect(screen.getByRole('group', { name: /tokens$/ })).toBeInTheDocument()
})
