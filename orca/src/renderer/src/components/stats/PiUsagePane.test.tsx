// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import type {
  PiUsageBreakdownRow,
  PiUsageDailyPoint,
  PiUsageScanState,
  PiUsageScope,
  PiUsageSessionRow,
  PiUsageSummary
} from '../../../../shared/pi-usage-types'
import { PiUsagePane } from './PiUsagePane'

/** Exactly the slice fields the pane reads, so the mock cannot drift from the real state. */
type PaneState = {
  piUsageScanState: PiUsageScanState | null
  piUsageSummary: PiUsageSummary | null
  piUsageDaily: PiUsageDailyPoint[]
  piUsageModelBreakdown: PiUsageBreakdownRow[]
  piUsageProjectBreakdown: PiUsageBreakdownRow[]
  piUsageRecentSessions: PiUsageSessionRow[]
  piUsageScope: PiUsageScope
  piUsageRange: '7d' | '30d' | '90d' | 'all'
  fetchPiUsage: ReturnType<typeof vi.fn>
  setPiUsageEnabled: ReturnType<typeof vi.fn>
  refreshPiUsage: ReturnType<typeof vi.fn>
  setPiUsageScope: ReturnType<typeof vi.fn>
  setPiUsageRange: ReturnType<typeof vi.fn>
  recordFeatureInteraction: ReturnType<typeof vi.fn>
}

const state = vi.hoisted(
  (): PaneState => ({
    piUsageScanState: null,
    piUsageSummary: null,
    piUsageDaily: [],
    piUsageModelBreakdown: [],
    piUsageProjectBreakdown: [],
    piUsageRecentSessions: [],
    piUsageScope: 'orca',
    piUsageRange: '30d',
    fetchPiUsage: vi.fn(),
    setPiUsageEnabled: vi.fn(),
    refreshPiUsage: vi.fn(),
    setPiUsageScope: vi.fn(),
    setPiUsageRange: vi.fn(),
    recordFeatureInteraction: vi.fn()
  })
)

vi.mock('../../store', () => ({
  useAppStore: (select: (s: typeof state) => unknown) => select(state)
}))

function scanState(overrides: Partial<PiUsageScanState> = {}): PiUsageScanState {
  return {
    enabled: true,
    isScanning: false,
    lastScanStartedAt: 1,
    lastScanCompletedAt: 2,
    lastScanError: null,
    hasAnyPiData: true,
    ...overrides
  }
}

function summary(overrides: Partial<PiUsageSummary> = {}): PiUsageSummary {
  return {
    scope: 'orca',
    range: '30d',
    sessions: 2,
    turns: 5,
    inputTokens: 1_000,
    cacheReadTokens: 2_000,
    cacheWriteTokens: 500,
    outputTokens: 300,
    reasoningOutputTokens: 100,
    totalTokens: 3_800,
    estimatedCostUsd: 0.42,
    costSource: 'estimated',
    hasUnpricedModels: false,
    topModel: 'pi-max',
    topProject: 'orca-pi',
    hasAnyPiData: true,
    ...overrides
  }
}

function seed(overrides: { scanState?: PiUsageScanState; summary?: PiUsageSummary | null }) {
  const next = overrides.scanState ?? scanState()
  state.piUsageScanState = next
  state.piUsageSummary = overrides.summary ?? null
  state.piUsageDaily =
    overrides.summary === null
      ? []
      : [
          {
            day: '2026-06-01',
            inputTokens: 1_000,
            cacheReadTokens: 2_000,
            cacheWriteTokens: 500,
            outputTokens: 300,
            reasoningOutputTokens: 100,
            totalTokens: 3_800
          }
        ]
  state.piUsageModelBreakdown =
    overrides.summary === null
      ? []
      : [
          {
            key: 'pi-max',
            label: 'pi-max',
            sessions: 2,
            turns: 5,
            inputTokens: 1_000,
            cacheReadTokens: 2_000,
            cacheWriteTokens: 500,
            outputTokens: 300,
            reasoningOutputTokens: 100,
            totalTokens: 3_800,
            estimatedCostUsd: 0.42,
            costSource: 'estimated'
          }
        ]
  state.piUsageProjectBreakdown = []
  state.piUsageRecentSessions =
    overrides.summary === null
      ? []
      : [
          {
            sessionId: 's-1',
            lastActiveAt: '2026-06-01T10:00:00.000Z',
            durationMinutes: 12,
            projectLabel: 'orca-pi',
            model: 'pi-max',
            turns: 5,
            inputTokens: 1_000,
            cacheReadTokens: 2_000,
            cacheWriteTokens: 500,
            outputTokens: 300,
            reasoningOutputTokens: 100,
            totalTokens: 3_800,
            estimatedCostUsd: 0.42
          }
        ]
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it('shows the enable switch when pi scanning is off', () => {
  seed({ scanState: scanState({ enabled: false, hasAnyPiData: false }) })
  render(<PiUsagePane />)
  expect(screen.getByText('pi Usage Tracking')).toBeInTheDocument()
  expect(screen.getByText(/Reads local pi session logs/i)).toBeInTheDocument()
  expect(screen.getByLabelText('Enable pi usage analytics')).toBeInTheDocument()
})

it('renders pi totals, the estimated price provenance, and recent turns', () => {
  seed({ summary: summary() })
  render(<PiUsagePane />)

  expect(screen.getByText('Input tokens').previousElementSibling).toHaveTextContent('1.0k')
  // "Cache read"/"Cache write" also appear in the daily chart legend, so the first match is
  // the stat card label.
  expect(screen.getAllByText('Cache read')[0].previousElementSibling).toHaveTextContent('2.0k')
  expect(screen.getAllByText('Cache write')[0].previousElementSibling).toHaveTextContent('500')
  // `estimated` is a complete total (every turn priced by pi itself), so no "excludes" note.
  expect(screen.getByText('$0.42')).toBeInTheDocument()
  expect(screen.queryByText(/excludes unpriced turns/)).toBeNull()
  expect(
    screen.getByText('Cost source: prices estimated from pi model list')
  ).toBeInTheDocument()
  expect(screen.getByText('By model')).toBeInTheDocument()
  expect(screen.getByText('orca-pi')).toBeInTheDocument()
})

it('states a scan failure instead of an empty page', () => {
  seed({ scanState: scanState({ lastScanError: 'permission denied' }), summary: summary() })
  render(<PiUsagePane />)
  expect(screen.getByText(/Last scan error: permission denied/)).toBeInTheDocument()
})

it('keeps tokens and withholds the amount when nothing was priced', () => {
  seed({
    summary: summary({
      estimatedCostUsd: null,
      costSource: 'unknown',
      hasUnpricedModels: true
    })
  })
  render(<PiUsagePane />)

  expect(screen.getByText('Input tokens').previousElementSibling).toHaveTextContent('1.0k')
  // An unrecorded amount is a dash, not the shared formatter's English `n/a`.
  expect(screen.getByText('—')).toBeInTheDocument()
  expect(screen.queryByText('n/a')).toBeNull()
  expect(screen.getByText('Cost source: no price recorded')).toBeInTheDocument()
})

it('localizes the updated line, the amount and the cost note in Chinese', async () => {
  seed({ summary: summary({ estimatedCostUsd: null, costSource: 'unknown', hasUnpricedModels: true }) })
  await setRendererUiLanguage('zh')
  try {
    render(<PiUsagePane />)
    expect(screen.getByText(/^更新于/)).toBeInTheDocument()
    expect(screen.getByText('金额来源：未记录金额')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
    // None of the shared formatter's hardcoded English may leak into a zh UI.
    expect(screen.queryByText(/^Updated /)).toBeNull()
    expect(screen.queryByText('n/a')).toBeNull()
    expect(screen.queryByText('Cost source:')).toBeNull()
  } finally {
    await setRendererUiLanguage('en')
  }
})
