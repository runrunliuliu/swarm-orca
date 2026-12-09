// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AntigravityUsageSummary } from '../../../../shared/antigravity-usage-types'
import type { PiUsageSummary } from '../../../../shared/pi-usage-types'
import type { AntigravityUsageSlice, PiUsageSlice } from '../../store/slices/usage-provider-slices'
import { AntigravityUsagePane } from './AntigravityUsagePane'
import { PiUsagePane } from './PiUsagePane'

vi.mock('../../store', () => ({
  useAppStore: (select: (state: ReturnType<typeof paneState>) => unknown) => select(state)
}))

const scanState: Pick<
  NonNullable<PiUsageSlice['piUsageScanState']>,
  'enabled' | 'isScanning' | 'lastScanStartedAt' | 'lastScanCompletedAt' | 'lastScanError'
> = {
  enabled: true,
  isScanning: false,
  lastScanStartedAt: 1,
  lastScanCompletedAt: 2,
  lastScanError: null
}

const unpricedSummary = {
  scope: 'orca',
  range: '30d',
  sessions: 1,
  inputTokens: 600,
  cacheReadTokens: 400,
  cacheWriteTokens: 0,
  outputTokens: 200,
  totalTokens: 1_200,
  estimatedCostUsd: null,
  costSource: 'unknown',
  hasUnpricedModels: true,
  topModel: null,
  topProject: null
} as const

const piSummary: PiUsageSummary = {
  ...unpricedSummary,
  turns: 5,
  reasoningOutputTokens: 40,
  hasAnyPiData: true
}

const antigravitySummary: AntigravityUsageSummary = {
  ...unpricedSummary,
  generations: 4,
  thinkingOutputTokens: 40,
  hasAnyAntigravityData: true
}

function paneState(overrides: Partial<PiUsageSlice & AntigravityUsageSlice> = {}) {
  return {
    piUsageScanState: { ...scanState, hasAnyPiData: true },
    piUsageSummary: piSummary,
    piUsageDaily: [],
    piUsageModelBreakdown: [],
    piUsageProjectBreakdown: [],
    piUsageRecentSessions: [],
    piUsageScope: 'orca',
    piUsageRange: '30d',
    fetchPiUsage: vi.fn(),
    setPiUsageEnabled: vi.fn(),
    enablePiUsage: vi.fn(),
    refreshPiUsage: vi.fn(),
    setPiUsageScope: vi.fn(),
    setPiUsageRange: vi.fn(),
    antigravityUsageScanState: { ...scanState, hasAnyAntigravityData: true },
    antigravityUsageSummary: antigravitySummary,
    antigravityUsageDaily: [],
    antigravityUsageModelBreakdown: [],
    antigravityUsageProjectBreakdown: [],
    antigravityUsageRecentSessions: [],
    antigravityUsageScope: 'orca',
    antigravityUsageRange: '30d',
    fetchAntigravityUsage: vi.fn(),
    setAntigravityUsageEnabled: vi.fn(),
    enableAntigravityUsage: vi.fn(),
    refreshAntigravityUsage: vi.fn(),
    setAntigravityUsageScope: vi.fn(),
    setAntigravityUsageRange: vi.fn(),
    recordFeatureInteraction: vi.fn(),
    ...overrides
  } satisfies PiUsageSlice & AntigravityUsageSlice & { recordFeatureInteraction: () => void }
}

let state: ReturnType<typeof paneState>

afterEach(cleanup)

describe.each([
  {
    name: 'pi',
    Pane: PiUsagePane,
    scan: (overrides: Partial<typeof scanState>) => ({
      piUsageScanState: { ...scanState, hasAnyPiData: true, ...overrides }
    }),
    enabledAction: () => state.setPiUsageEnabled
  },
  {
    name: 'Antigravity',
    Pane: AntigravityUsagePane,
    scan: (overrides: Partial<typeof scanState>) => ({
      antigravityUsageScanState: { ...scanState, hasAnyAntigravityData: true, ...overrides }
    }),
    enabledAction: () => state.setAntigravityUsageEnabled
  }
])('$name usage pane', ({ name, Pane, scan, enabledAction }) => {
  it('enables its own scanner from the opt-in switch', () => {
    state = paneState(scan({ enabled: false }))
    render(<Pane />)

    fireEvent.click(screen.getByRole('switch', { name: new RegExp(name, 'i') }))
    expect(enabledAction()).toHaveBeenCalledWith(true)
  })

  it('shows the scan error alongside the last tokens and an unknown amount', () => {
    state = paneState(scan({ lastScanError: 'permission denied' }))
    render(<Pane />)

    expect(screen.getByText(/permission denied/)).toBeInTheDocument()
    expect(screen.getByText('Input tokens').previousElementSibling).toHaveTextContent('600')
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument()
  })
})

it('shows the estimated pi amount as a complete price', () => {
  state = paneState({
    piUsageSummary: {
      ...piSummary,
      estimatedCostUsd: 0.42,
      costSource: 'estimated',
      hasUnpricedModels: false
    }
  })
  render(<PiUsagePane />)

  expect(screen.getByText('$0.42')).toBeInTheDocument()
  expect(screen.queryByText(/excludes unpriced turns/)).not.toBeInTheDocument()
})

it('shows Antigravity generations separately from sessions', () => {
  state = paneState()
  render(<AntigravityUsagePane />)

  expect(screen.getByText('Sessions / Generations').previousElementSibling).toHaveTextContent(
    '1 / 4'
  )
})
