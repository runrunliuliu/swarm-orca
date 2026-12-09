// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import type {
  AntigravityUsageBreakdownRow,
  AntigravityUsageDailyPoint,
  AntigravityUsageRange,
  AntigravityUsageScanState,
  AntigravityUsageScope,
  AntigravityUsageSessionRow,
  AntigravityUsageSummary
} from '../../../../shared/antigravity-usage-types'
import { AntigravityUsagePane } from './AntigravityUsagePane'

/** Exactly the slice fields the pane reads, so the mock cannot drift from the real state. */
type PaneState = {
  antigravityUsageScanState: AntigravityUsageScanState | null
  antigravityUsageSummary: AntigravityUsageSummary | null
  antigravityUsageDaily: AntigravityUsageDailyPoint[]
  antigravityUsageModelBreakdown: AntigravityUsageBreakdownRow[]
  antigravityUsageProjectBreakdown: AntigravityUsageBreakdownRow[]
  antigravityUsageRecentSessions: AntigravityUsageSessionRow[]
  antigravityUsageScope: AntigravityUsageScope
  antigravityUsageRange: AntigravityUsageRange
  fetchAntigravityUsage: ReturnType<typeof vi.fn>
  setAntigravityUsageEnabled: ReturnType<typeof vi.fn>
  refreshAntigravityUsage: ReturnType<typeof vi.fn>
  setAntigravityUsageScope: ReturnType<typeof vi.fn>
  setAntigravityUsageRange: ReturnType<typeof vi.fn>
  recordFeatureInteraction: ReturnType<typeof vi.fn>
}

const state = vi.hoisted(
  (): PaneState => ({
    antigravityUsageScanState: null,
    antigravityUsageSummary: null,
    antigravityUsageDaily: [],
    antigravityUsageModelBreakdown: [],
    antigravityUsageProjectBreakdown: [],
    antigravityUsageRecentSessions: [],
    antigravityUsageScope: 'orca',
    antigravityUsageRange: '30d',
    fetchAntigravityUsage: vi.fn(),
    setAntigravityUsageEnabled: vi.fn(),
    refreshAntigravityUsage: vi.fn(),
    setAntigravityUsageScope: vi.fn(),
    setAntigravityUsageRange: vi.fn(),
    recordFeatureInteraction: vi.fn()
  })
)

vi.mock('../../store', () => ({
  useAppStore: (select: (s: typeof state) => unknown) => select(state)
}))

function scanState(overrides: Partial<AntigravityUsageScanState> = {}): AntigravityUsageScanState {
  return {
    enabled: true,
    isScanning: false,
    lastScanStartedAt: 1,
    lastScanCompletedAt: 2,
    lastScanError: null,
    hasAnyAntigravityData: true,
    ...overrides
  }
}

function summary(overrides: Partial<AntigravityUsageSummary> = {}): AntigravityUsageSummary {
  return {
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
    topProject: 'orca-agy',
    hasAnyAntigravityData: true,
    ...overrides
  }
}

function seed(overrides: {
  scanState?: AntigravityUsageScanState
  summary?: AntigravityUsageSummary | null
}) {
  state.antigravityUsageScanState = overrides.scanState ?? scanState()
  state.antigravityUsageSummary = overrides.summary ?? null
  state.antigravityUsageDaily =
    overrides.summary === null
      ? []
      : [
          {
            day: '2026-06-01',
            inputTokens: 600,
            cacheReadTokens: 400,
            cacheWriteTokens: 0,
            outputTokens: 200,
            thinkingOutputTokens: 40,
            totalTokens: 1_200
          }
        ]
  state.antigravityUsageModelBreakdown =
    overrides.summary === null
      ? []
      : [
          {
            key: 'gemini-3-pro',
            label: 'gemini-3-pro',
            sessions: 1,
            generations: 4,
            inputTokens: 600,
            cacheReadTokens: 400,
            cacheWriteTokens: 0,
            outputTokens: 200,
            thinkingOutputTokens: 40,
            totalTokens: 1_200,
            estimatedCostUsd: null,
            costSource: 'unknown'
          }
        ]
  state.antigravityUsageProjectBreakdown = []
  state.antigravityUsageRecentSessions =
    overrides.summary === null
      ? []
      : [
          {
            sessionId: 'c-1',
            lastActiveAt: '2026-06-01T10:00:00.000Z',
            durationMinutes: 30,
            projectLabel: 'orca-agy',
            model: 'gemini-3-pro',
            generations: 4,
            inputTokens: 600,
            cacheReadTokens: 400,
            cacheWriteTokens: 0,
            outputTokens: 200,
            thinkingOutputTokens: 40,
            totalTokens: 1_200,
            estimatedCostUsd: null
          }
        ]
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it('shows the enable switch when Antigravity scanning is off', () => {
  seed({ scanState: scanState({ enabled: false, hasAnyAntigravityData: false }) })
  render(<AntigravityUsagePane />)
  expect(screen.getByText('Antigravity Usage Tracking')).toBeInTheDocument()
  expect(screen.getByText(/Reads the Antigravity CLI conversation databases/i)).toBeInTheDocument()
  expect(screen.getByLabelText('Enable Antigravity usage analytics')).toBeInTheDocument()
})

it('renders Antigravity totals and generations for a snapshot', () => {
  seed({ summary: summary() })
  render(<AntigravityUsagePane />)

  expect(screen.getByText('Input tokens').previousElementSibling).toHaveTextContent('600')
  expect(screen.getByText('Thinking output').previousElementSibling).toHaveTextContent('40')
  expect(screen.getByText('Sessions / Generations').previousElementSibling).toHaveTextContent(
    '1 / 4'
  )
  expect(screen.getByText('By model')).toBeInTheDocument()
  expect(screen.getByText('orca-agy')).toBeInTheDocument()
})

it('states a scan failure instead of an empty page', () => {
  seed({ scanState: scanState({ lastScanError: 'database locked' }), summary: summary() })
  render(<AntigravityUsagePane />)
  expect(screen.getByText(/Last scan error: database locked/)).toBeInTheDocument()
})

it('keeps tokens and says the amount is unpriced, never 0', () => {
  seed({ summary: summary() })
  render(<AntigravityUsagePane />)

  expect(screen.getByText('Input tokens').previousElementSibling).toHaveTextContent('600')
  // No recorded money: a dash (not `$0.00`, and not the shared formatter's English `n/a`).
  expect(screen.getByText('—')).toBeInTheDocument()
  expect(screen.queryByText('n/a')).toBeNull()
  expect(screen.queryByText('$0.00')).toBeNull()
  expect(screen.getByText('Cost source: no price recorded')).toBeInTheDocument()
})

it('localizes the updated line, the amount and the cost note in Chinese', async () => {
  seed({ summary: summary() })
  await setRendererUiLanguage('zh')
  try {
    render(<AntigravityUsagePane />)
    expect(screen.getByText(/^更新于/)).toBeInTheDocument()
    expect(screen.getByText('金额来源：未记录金额')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.queryByText(/^Updated /)).toBeNull()
    expect(screen.queryByText('n/a')).toBeNull()
    expect(screen.queryByText('Cost source:')).toBeNull()
  } finally {
    await setRendererUiLanguage('en')
  }
})
