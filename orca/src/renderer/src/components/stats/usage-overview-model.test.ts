import { describe, expect, it } from 'vitest'
import type {
  ClaudeUsageDailyPoint,
  ClaudeUsageScanState,
  ClaudeUsageSummary
} from '../../../../shared/claude-usage-types'
import type {
  CodexUsageDailyPoint,
  CodexUsageScanState,
  CodexUsageSummary
} from '../../../../shared/codex-usage-types'
import type {
  OpenCodeUsageDailyPoint,
  OpenCodeUsageScanState,
  OpenCodeUsageSummary
} from '../../../../shared/opencode-usage-types'
import type {
  PiUsageDailyPoint,
  PiUsageScanState,
  PiUsageSummary
} from '../../../../shared/pi-usage-types'
import type {
  AntigravityUsageDailyPoint,
  AntigravityUsageScanState,
  AntigravityUsageSummary
} from '../../../../shared/antigravity-usage-types'
import type { TraeUsageScanState, TraeUsageSummary } from '../../../../shared/trae-usage-types'
import { bestDayOf, getRecentUsageDays, withWindowIntensity } from './usage-overview-daily-series'
import {
  buildUsageOverview,
  formatOverviewCost,
  formatUsageCost,
  formatUsageTokens
} from './usage-overview-model'
import {
  emptyTokensByProvider,
  type UsageOverviewInput,
  type UsageProviderId
} from './usage-overview-types'

function dayTokens(overrides: Partial<Record<UsageProviderId, number>> = {}) {
  return { ...emptyTokensByProvider(), ...overrides }
}

function enabledClaudeScanState(): ClaudeUsageScanState {
  return {
    enabled: true,
    isScanning: false,
    lastScanStartedAt: 100,
    lastScanCompletedAt: 200,
    lastScanError: null,
    hasAnyClaudeData: true
  }
}

function enabledCodexScanState(): CodexUsageScanState {
  return {
    enabled: true,
    isScanning: false,
    lastScanStartedAt: 300,
    lastScanCompletedAt: 400,
    lastScanError: null,
    hasAnyCodexData: true
  }
}

function enabledOpenCodeScanState(): OpenCodeUsageScanState {
  return {
    enabled: true,
    isScanning: false,
    lastScanStartedAt: 500,
    lastScanCompletedAt: 600,
    lastScanError: null,
    hasAnyOpenCodeData: true
  }
}

function enabledPiScanState(overrides: Partial<PiUsageScanState> = {}): PiUsageScanState {
  return {
    enabled: true,
    isScanning: false,
    lastScanStartedAt: 700,
    lastScanCompletedAt: 800,
    lastScanError: null,
    hasAnyPiData: true,
    ...overrides
  }
}

/** A priced Codex snapshot with no unpriced models, for the completeness cases below. */
function codexSnapshotSummary(): CodexUsageSummary {
  return {
    scope: 'orca',
    range: '30d',
    sessions: 1,
    events: 3,
    inputTokens: 2_000,
    cachedInputTokens: 800,
    outputTokens: 1_200,
    reasoningOutputTokens: 300,
    totalTokens: 3_200,
    estimatedCostUsd: 0.02,
    hasUnpricedModels: false,
    topModel: 'gpt-6-astra',
    topProject: 'orca-secondary',
    hasAnyCodexData: true
  }
}

function enabledAntigravityScanState(): AntigravityUsageScanState {
  return {
    enabled: true,
    isScanning: false,
    lastScanStartedAt: 900,
    lastScanCompletedAt: 1_000,
    lastScanError: null,
    hasAnyAntigravityData: true
  }
}

/**
 * Every source off. Each case below spreads this and names only the sources it exercises, so
 * adding a source to the union never rewrites twenty existing object literals.
 */
function emptyOverviewInput(): UsageOverviewInput {
  const off = { scanState: null, summary: null, daily: [] }
  return {
    claude: off,
    codex: off,
    opencode: off,
    muse: off,
    pi: off,
    antigravity: off,
    devin: off,
    codebuddy: off,
    trae: off
  }
}

function piSummary(overrides: Partial<PiUsageSummary> = {}): PiUsageSummary {
  return {
    scope: 'orca',
    range: '30d',
    sessions: 1,
    turns: 3,
    inputTokens: 1_000,
    cacheReadTokens: 2_000,
    cacheWriteTokens: 500,
    outputTokens: 300,
    reasoningOutputTokens: 100,
    totalTokens: 3_800,
    estimatedCostUsd: 0.05,
    costSource: 'estimated',
    hasUnpricedModels: false,
    topModel: 'pi-max',
    topProject: 'orca-pi',
    hasAnyPiData: true,
    ...overrides
  }
}

function antigravitySummary(
  overrides: Partial<AntigravityUsageSummary> = {}
): AntigravityUsageSummary {
  return {
    scope: 'orca',
    range: '30d',
    sessions: 1,
    generations: 2,
    inputTokens: 500,
    cacheReadTokens: 1_500,
    cacheWriteTokens: 0,
    outputTokens: 200,
    thinkingOutputTokens: 50,
    totalTokens: 2_200,
    estimatedCostUsd: null,
    costSource: 'unknown',
    hasUnpricedModels: true,
    topModel: 'gemini-3-pro',
    topProject: 'orca-agy',
    hasAnyAntigravityData: true,
    ...overrides
  }
}

describe('usage overview model', () => {
  it('combines provider totals without double-counting cached input', () => {
    const claudeSummary: ClaudeUsageSummary = {
      scope: 'orca',
      range: '30d',
      sessions: 2,
      turns: 4,
      zeroCacheReadTurns: 1,
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 500,
      cacheReuseRate: 0.8,
      estimatedCostUsd: 0.04,
      hasUnpricedModels: false,
      topModel: 'claude-sonnet-4-5',
      topProject: 'orca-main',
      hasAnyClaudeData: true
    }
    const codexSummary: CodexUsageSummary = {
      scope: 'orca',
      range: '30d',
      sessions: 1,
      events: 3,
      inputTokens: 2_000,
      cachedInputTokens: 800,
      outputTokens: 1_200,
      reasoningOutputTokens: 300,
      totalTokens: 3_200,
      estimatedCostUsd: 0.02,
      hasUnpricedModels: false,
      topModel: 'gpt-5.4',
      topProject: 'orca-secondary',
      hasAnyCodexData: true
    }
    const openCodeSummary: OpenCodeUsageSummary = {
      scope: 'orca',
      range: '30d',
      sessions: 1,
      events: 2,
      inputTokens: 1_000,
      cachedInputTokens: 250,
      outputTokens: 500,
      reasoningOutputTokens: 100,
      totalTokens: 1_600,
      estimatedCostUsd: 0.03,
      hasUnpricedModels: false,
      topModel: 'anthropic/claude-sonnet-4-5',
      topProject: 'orca-third',
      hasAnyOpenCodeData: true
    }
    const claudeDaily: ClaudeUsageDailyPoint[] = [
      {
        day: '2026-05-13',
        inputTokens: 500,
        outputTokens: 500,
        cacheReadTokens: 2_500,
        cacheWriteTokens: 0
      },
      {
        day: '2026-05-14',
        inputTokens: 500,
        outputTokens: 0,
        cacheReadTokens: 1_500,
        cacheWriteTokens: 500
      }
    ]
    const codexDaily: CodexUsageDailyPoint[] = [
      {
        day: '2026-05-14',
        inputTokens: 1_200,
        cachedInputTokens: 400,
        outputTokens: 800,
        reasoningOutputTokens: 100,
        totalTokens: 2_000
      },
      {
        day: '2026-05-15',
        inputTokens: 800,
        cachedInputTokens: 400,
        outputTokens: 400,
        reasoningOutputTokens: 200,
        totalTokens: 1_200
      }
    ]
    const openCodeDaily: OpenCodeUsageDailyPoint[] = [
      {
        day: '2026-05-15',
        inputTokens: 1_000,
        cachedInputTokens: 250,
        outputTokens: 500,
        reasoningOutputTokens: 100,
        totalTokens: 1_600
      }
    ]

    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      claude: {
        scanState: enabledClaudeScanState(),
        summary: claudeSummary,
        daily: claudeDaily
      },
      codex: {
        scanState: enabledCodexScanState(),
        summary: codexSummary,
        daily: codexDaily
      },
      opencode: {
        scanState: enabledOpenCodeScanState(),
        summary: openCodeSummary,
        daily: openCodeDaily
      },
      muse: { scanState: null, summary: null, daily: [] }
    })

    expect(overview.totalTokens).toBe(10_800)
    expect(overview.newInputTokens).toBe(2_950)
    expect(overview.cacheTokens).toBe(5_550)
    expect(overview.outputTokens).toBe(2_200)
    expect(overview.reasoningTokens).toBe(400)
    expect(overview.sessions).toBe(4)
    expect(overview.activityCount).toBe(9)
    expect(overview.activeDays).toBe(3)
    expect(overview.estimatedCostUsd).toBeCloseTo(0.09)
    expect(overview.cacheShare).toBeCloseTo(5_550 / 8_500)
    expect(overview.bestDay).toMatchObject({
      day: '2026-05-14',
      totalTokens: 4_500,
      tokensByProvider: dayTokens({ claude: 2_500, codex: 2_000 }),
      intensity: 4
    })
    expect(overview.providers.find((provider) => provider.id === 'codex')).toMatchObject({
      newInputTokens: 1_200,
      cacheTokens: 800,
      totalTokens: 3_200
    })
    expect(overview.providers.find((provider) => provider.id === 'opencode')).toMatchObject({
      newInputTokens: 750,
      cacheTokens: 250,
      totalTokens: 1_600
    })
  })

  it('marks the overview cost partial when Codex priced some models but not all', () => {
    function overviewWithUnpricedCodex(hasUnpricedModels: boolean) {
      const codexSummary: CodexUsageSummary = {
        scope: 'orca',
        range: '30d',
        sessions: 1,
        events: 3,
        inputTokens: 2_000,
        cachedInputTokens: 800,
        outputTokens: 1_200,
        reasoningOutputTokens: 300,
        totalTokens: 3_200,
        estimatedCostUsd: 0.02,
        hasUnpricedModels,
        topModel: 'gpt-6-astra',
        topProject: 'orca-secondary',
        hasAnyCodexData: true
      }
      return buildUsageOverview({
        ...emptyOverviewInput(),
        claude: { scanState: null, summary: null, daily: [] },
        codex: { scanState: enabledCodexScanState(), summary: codexSummary, daily: [] },
        opencode: { scanState: null, summary: null, daily: [] },
        muse: { scanState: null, summary: null, daily: [] }
      })
    }

    // The provider's own total is a real number, so the null-cost path never fires for it.
    expect(overviewWithUnpricedCodex(true).estimatedCostUsd).toBeCloseTo(0.02)
    expect(overviewWithUnpricedCodex(true).hasPartialCost).toBe(true)
    expect(overviewWithUnpricedCodex(false).hasPartialCost).toBe(false)
  })

  it('folds Muse tokens into the overview without a partial-cost warning when nothing is priced', () => {
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      claude: { scanState: null, summary: null, daily: [] },
      codex: { scanState: null, summary: null, daily: [] },
      opencode: { scanState: null, summary: null, daily: [] },
      muse: {
        scanState: {
          enabled: true,
          isScanning: false,
          lastScanStartedAt: 1,
          lastScanCompletedAt: 2,
          lastScanError: null,
          hasAnyMuseData: true
        },
        summary: {
          scope: 'orca',
          range: '30d',
          sessions: 2,
          events: 5,
          inputTokens: 28_000,
          cachedInputTokens: 27_000,
          outputTokens: 300,
          reasoningOutputTokens: 160,
          totalTokens: 28_300,
          topModel: 'muse-spark-1.3',
          topProject: 'orca',
          hasAnyMuseData: true
        },
        daily: [
          {
            day: '2026-09-22',
            inputTokens: 28_000,
            cachedInputTokens: 27_000,
            outputTokens: 300,
            reasoningOutputTokens: 160,
            totalTokens: 28_300
          }
        ]
      }
    })

    expect(overview.providers.find((provider) => provider.id === 'muse')).toMatchObject({
      newInputTokens: 1_000,
      cacheTokens: 27_000,
      totalTokens: 28_300,
      estimatedCostUsd: null
    })
    expect(overview.bestDay?.tokensByProvider.muse).toBe(28_300)
    expect(overview.estimatedCostUsd).toBeNull()
    expect(overview.hasPartialCost).toBe(false)
  })

  it('pads recent usage days with zero-token cells', () => {
    const recent = getRecentUsageDays(
      [
        {
          day: '2026-05-14',
          totalTokens: 4_500,
          tokensByProvider: dayTokens({ claude: 2_500, codex: 2_000 }),
          intensity: 4
        }
      ],
      3,
      new Date('2026-05-15T12:00:00')
    )

    expect(recent).toEqual([
      {
        day: '2026-05-13',
        totalTokens: 0,
        tokensByProvider: dayTokens(),
        intensity: 0
      },
      {
        day: '2026-05-14',
        totalTokens: 4_500,
        tokensByProvider: dayTokens({ claude: 2_500, codex: 2_000 }),
        intensity: 4
      },
      {
        day: '2026-05-15',
        totalTokens: 0,
        tokensByProvider: dayTokens(),
        intensity: 0
      }
    ])
  })

  it('reports disabled providers as an empty overview', () => {
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      claude: { scanState: null, summary: null, daily: [] },
      codex: { scanState: null, summary: null, daily: [] },
      opencode: { scanState: null, summary: null, daily: [] },
      muse: { scanState: null, summary: null, daily: [] }
    })

    expect(overview.hasAnyEnabledProvider).toBe(false)
    expect(overview.hasAnyData).toBe(false)
    expect(overview.totalTokens).toBeNull()
    expect(overview.estimatedCostUsd).toBeNull()
    expect(overview.cacheShare).toBeNull()
  })

  it('aggregates very large daily histories without spreading every day into Math.max', () => {
    const codexDaily: CodexUsageDailyPoint[] = Array.from({ length: 130_000 }, (_, index) => {
      const date = new Date(Date.UTC(2026, 0, 1 + index))
      return {
        day: date.toISOString().slice(0, 10),
        inputTokens: index + 1,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: index + 1
      }
    })

    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      claude: { scanState: null, summary: null, daily: [] },
      codex: {
        scanState: enabledCodexScanState(),
        summary: {
          scope: 'orca',
          range: '30d',
          sessions: 1,
          events: codexDaily.length,
          inputTokens: 1,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 1,
          estimatedCostUsd: null,
          hasUnpricedModels: true,
          topModel: null,
          topProject: null,
          hasAnyCodexData: true
        },
        daily: codexDaily
      },
      opencode: { scanState: null, summary: null, daily: [] },
      muse: { scanState: null, summary: null, daily: [] }
    })

    expect(overview.daily).toHaveLength(130_000)
    expect(overview.bestDay?.totalTokens).toBe(130_000)
    expect(overview.daily.at(-1)?.intensity).toBe(4)
  })

  it('counts pi and Antigravity with the same rules as the four older sources', () => {
    const piDaily: PiUsageDailyPoint[] = [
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
    const antigravityDaily: AntigravityUsageDailyPoint[] = [
      {
        day: '2026-06-01',
        inputTokens: 500,
        cacheReadTokens: 1_500,
        cacheWriteTokens: 0,
        outputTokens: 200,
        thinkingOutputTokens: 50,
        totalTokens: 2_200
      }
    ]
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      pi: { scanState: enabledPiScanState(), summary: piSummary(), daily: piDaily },
      antigravity: {
        scanState: enabledAntigravityScanState(),
        summary: antigravitySummary(),
        daily: antigravityDaily
      }
    })

    expect(overview.totalTokens).toBe(6_000)
    // Unmeasured sources stay `null` in the per-source record instead of becoming 0.
    expect(overview.tokensByProvider).toEqual({
      claude: null,
      codex: null,
      opencode: null,
      muse: null,
      pi: 3_800,
      antigravity: 2_200,
      devin: null,
      codebuddy: null,
      trae: null
    })
    expect(overview.newInputTokens).toBe(1_500)
    expect(overview.cacheTokens).toBe(4_000)
    expect(overview.outputTokens).toBe(500)
    expect(overview.reasoningTokens).toBe(150)
    expect(overview.sessions).toBe(2)
    expect(overview.activityCount).toBe(5)
    // pi priced every turn, Antigravity priced none: the total is a priced portion.
    expect(overview.estimatedCostUsd).toBeCloseTo(0.05)
    expect(overview.hasPartialCost).toBe(true)
    expect(overview.bestDay?.tokensByProvider).toMatchObject({ pi: 3_800, antigravity: 2_200 })
  })

  it('keeps an estimated pi price as a complete amount, not a partial total', () => {
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      pi: { scanState: enabledPiScanState(), summary: piSummary(), daily: [] }
    })

    const pi = overview.providers.find((provider) => provider.id === 'pi')
    // pi's usual state: every counted turn priced, just from pi's own model store.
    expect(pi?.costSource).toBe('estimated')
    expect(pi?.hasPartialCost).toBe(false)
    expect(overview.hasPartialCost).toBe(false)
    expect(formatOverviewCost(overview)).toBe('$0.05')
  })

  it('withholds an Antigravity amount it never recorded instead of printing 0', () => {
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      antigravity: {
        scanState: enabledAntigravityScanState(),
        summary: antigravitySummary(),
        daily: []
      }
    })

    const antigravity = overview.providers.find((provider) => provider.id === 'antigravity')
    expect(antigravity?.totalTokens).toBe(2_200)
    expect(antigravity?.estimatedCostUsd).toBeNull()
    expect(antigravity?.costSource).toBe('unknown')
    expect(antigravity?.hasPartialCost).toBe(true)
    expect(overview.estimatedCostUsd).toBeNull()
    expect(formatOverviewCost(overview)).toBe('— · Unpriced')
  })

  it('counts only days that recorded tokens as active, per source and overall', () => {
    const claudeDaily: ClaudeUsageDailyPoint[] = [
      {
        day: '2026-07-01',
        inputTokens: 400,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      },
      // An all-zero day: the source was scanned that day but recorded nothing.
      {
        day: '2026-07-02',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      }
    ]
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      claude: {
        scanState: enabledClaudeScanState(),
        summary: {
          scope: 'orca',
          range: '30d',
          sessions: 1,
          turns: 1,
          zeroCacheReadTurns: 0,
          inputTokens: 400,
          outputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheReuseRate: 0,
          estimatedCostUsd: 0.01,
          hasUnpricedModels: false,
          topModel: 'claude-sonnet-4-5',
          topProject: 'orca-main',
          hasAnyClaudeData: true
        },
        daily: claudeDaily
      }
    })

    // The zero day is in the series (it is a real day of the window) but not in the count,
    // and the row agrees with the aggregate instead of counting two days.
    expect(overview.daily).toHaveLength(2)
    expect(overview.providers.find((provider) => provider.id === 'claude')?.activeDays).toBe(1)
    expect(overview.activeDays).toBe(1)
  })

  it('keeps an unmeasured source at null activeDays rather than 0', () => {
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      codex: { scanState: enabledCodexScanState(), summary: null, daily: [] }
    })

    const codex = overview.providers.find((provider) => provider.id === 'codex')
    expect(codex?.activeDays).toBeNull()
  })

  it('formats token and cost values for compact UI labels', () => {
    expect(formatUsageTokens(999)).toBe('999')
    expect(formatUsageTokens(1_200)).toBe('1.2k')
    expect(formatUsageTokens(2_500_000)).toBe('2.5M')
    expect(formatUsageCost(null)).toBe('—')
    expect(formatUsageCost(0.0042)).toBe('$0.0042')
    expect(formatUsageCost(1.234)).toBe('$1.23')
  })
})

it('separates absent scope records, unknown measurements, and measured zero', () => {
  const off = { scanState: null, summary: null, daily: [] }
  const state = enabledCodexScanState()
  const summary: CodexUsageSummary = {
    scope: 'orca',
    range: '30d',
    sessions: 1,
    events: 1,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    hasUnpricedModels: false,
    topModel: null,
    topProject: null,
    hasAnyCodexData: true
  }
  const build = (scanState: CodexUsageScanState | null, sessions = 1) =>
    buildUsageOverview({
      ...emptyOverviewInput(),
      codex: {
        scanState,
        summary: { ...summary, sessions, hasAnyCodexData: sessions > 0 },
        daily: []
      },
      opencode: off,
      muse: off
    })
  for (const [scanState, expected] of [
    [null, 'loading'],
    [{ ...state, enabled: false }, 'disabled'],
    [{ ...state, lastScanCompletedAt: null }, 'waiting'],
    [{ ...state, isScanning: true }, 'scanning'],
    [{ ...state, lastScanError: 'unreadable' }, 'failed']
  ] as const) {
    const overview = build(scanState)
    expect(overview.providers[1].status).toBe(expected)
    expect(overview.totalTokens).toBeNull()
  }
  expect(build(state, 0).providers[1]).toMatchObject({
    status: 'empty',
    totalTokens: null,
    hasData: true
  })
  expect(build(state).providers[1]).toMatchObject({
    status: 'available',
    totalTokens: 0,
    estimatedCostUsd: 0
  })
})

describe('usage overview completeness', () => {
  it('names an enabled source that measured nothing yet, and ignores an unlisted one', () => {
    const input: UsageOverviewInput = {
      ...emptyOverviewInput(),
      pi: { scanState: enabledPiScanState({ isScanning: true }), summary: null, daily: [] },
      codex: { scanState: enabledCodexScanState(), summary: codexSnapshotSummary(), daily: [] }
    }
    const overview = buildUsageOverview(input)

    // The scanning source has no measurement this pass, so it cannot be added to the total...
    expect(overview.totalTokens).toBe(3_200)
    // ...which the pane therefore has to be able to label as partial.
    expect(overview.incompleteProviderIds).toContain('pi')
    expect(overview.incompleteProviderIds).not.toContain('codex')
    // A source the catalog does not list has no row to explain its tokens: no row, no contribution.
    expect(buildUsageOverview(input, ['codex']).totalTokens).toBe(3_200)
    expect(buildUsageOverview(input, ['pi']).totalTokens).toBeNull()
  })

  it('counts a failed read as incomplete even though it carries no scan state', () => {
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      muse: { readError: 'read failure', scanState: null, summary: null, daily: [] }
    })
    expect(overview.incompleteProviderIds).toContain('muse')
  })

  it('takes the displayed window, not all history, as the heatmap peak', () => {
    const day = (name: string, totalTokens: number) => ({
      day: name,
      totalTokens,
      tokensByProvider: emptyTokensByProvider(),
      intensity: 0 as const
    })
    const window = withWindowIntensity([day('2026-01-01', 100), day('2026-01-02', 10)])

    // The small day is a quarter of the visible peak, so the grid keeps its contrast.
    expect(window.map((entry) => entry.intensity)).toEqual([4, 1])
    expect(bestDayOf(window)?.day).toBe('2026-01-01')
    expect(bestDayOf([])).toBeNull()
  })
})

describe('trae cache telemetry in the overview', () => {
  function enabledTraeScanState(): TraeUsageScanState {
    return {
      enabled: true,
      isScanning: false,
      lastScanStartedAt: 1,
      lastScanCompletedAt: 2,
      lastScanError: null,
      hasAnyTraeData: true
    }
  }

  function traeSummary(overrides: Partial<TraeUsageSummary> = {}): TraeUsageSummary {
    return {
      scope: 'orca',
      range: '30d',
      sessions: 1,
      events: 2,
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 1_000,
      reasoningOutputTokens: 0,
      totalTokens: 101_000,
      unmeasuredInputTokens: 100_000,
      hasReportedCache: false,
      topModel: 'DeepSeek-V4.1-Flash',
      topProject: 'orca',
      hasAnyTraeData: true,
      ...overrides
    }
  }

  it('keeps cache-unreported Trae input out of the cache-share denominator', () => {
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      codex: { scanState: enabledCodexScanState(), summary: codexSnapshotSummary(), daily: [] },
      trae: {
        scanState: enabledTraeScanState(),
        summary: traeSummary(),
        daily: []
      }
    })

    const trae = overview.providers.find((provider) => provider.id === 'trae')
    expect(trae).toMatchObject({
      totalTokens: 101_000,
      newInputTokens: 100_000,
      cacheTokens: 0,
      cacheUnmeasuredInputTokens: 100_000
    })
    // Codex alone is 800 / (1_200 + 800); Trae's unmeasured input dilutes nothing.
    expect(overview.cacheShare).toBeCloseTo(800 / 2_000)
    expect(overview.hasPartialCache).toBe(true)
    // The display totals still carry the full input scale.
    expect(overview.newInputTokens).toBe(101_200)
    expect(overview.totalTokens).toBe(104_200)
  })

  it('reports a null cache share when every measured source lacks cache telemetry', () => {
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      trae: {
        scanState: enabledTraeScanState(),
        summary: traeSummary(),
        daily: []
      }
    })

    expect(overview.cacheShare).toBeNull()
    expect(overview.hasPartialCache).toBe(false)
    expect(overview.totalTokens).toBe(101_000)
  })

  it('counts Trae input normally once the gateway reports cache fields', () => {
    const overview = buildUsageOverview({
      ...emptyOverviewInput(),
      trae: {
        scanState: enabledTraeScanState(),
        summary: traeSummary({
          inputTokens: 1_000,
          cachedInputTokens: 400,
          outputTokens: 100,
          totalTokens: 1_100,
          unmeasuredInputTokens: 0,
          hasReportedCache: true
        }),
        daily: []
      }
    })

    const trae = overview.providers.find((provider) => provider.id === 'trae')
    expect(trae).toMatchObject({ newInputTokens: 600, cacheTokens: 400 })
    expect(overview.cacheShare).toBeCloseTo(400 / 1_000)
    expect(overview.hasPartialCache).toBe(false)
  })
})
