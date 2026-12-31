// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentCandidateConfig,
  PoolRuntimeSnapshot,
  QuotaPoolConfig,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot
} from '../../../../shared/agent-quota-routing-types'

const mocks = vi.hoisted(() => ({
  closePage: vi.fn(),
  getStatus: vi.fn(),
  reloadConfig: vi.fn(),
  setPoolCooldown: vi.fn(),
  clearPoolCooldown: vi.fn(),
  setPoolManualActivityPolicy: vi.fn(),
  setPoolOffPeakOnly: vi.fn(),
  recommend: vi.fn(),
  overlayVisible: false
}))

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ closeQuotaRoutingPage: mocks.closePage })
}))

vi.mock('@/lib/visible-overlay', () => ({
  hasVisibleOverlay: () => mocks.overlayVisible
}))

vi.mock('../ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <div>{children}</div>
}))

import QuotaRoutingPage from './QuotaRoutingPage'

function makePool(overrides: {
  poolId: string
  label: string
  config?: Partial<QuotaPoolConfig>
  snapshot?: Partial<PoolRuntimeSnapshot>
}): QuotaRoutingStatus['pools'][number] {
  const config: QuotaPoolConfig = {
    poolId: overrides.poolId,
    label: overrides.label,
    kind: 'window',
    costTier: 'subscription',
    maxConcurrency: 5,
    defaultCooldownSec: 600,
    ...overrides.config
  }
  return {
    config,
    snapshot: {
      poolId: overrides.poolId,
      observedAt: Date.now(),
      source: 'live_quota',
      isStale: false,
      primaryWindow: null,
      secondaryWindow: null,
      localBudgetUsedPercent: null,
      activeInFlight: 2,
      cooldownUntil: null,
      cooldownReason: null,
      recentErrorCount: 0,
      ...overrides.snapshot
    }
  }
}

function makeCandidate(overrides: Partial<AgentCandidateConfig>): AgentCandidateConfig {
  return {
    candidateId: 'codex:default',
    agent: 'codex',
    profile: 'default',
    poolId: 'codex_primary',
    enabled: true,
    allowedTaskTiers: ['light', 'standard', 'heavy'],
    taskAffinity: {},
    ...overrides
  }
}

function makeDecision(overrides: Partial<RoutingDecisionSnapshot> = {}): RoutingDecisionSnapshot {
  return {
    schemaVersion: 1,
    decisionId: 'dec_1',
    decidedAt: Date.now(),
    mode: 'advisory',
    taskTier: 'standard',
    requiredCapabilities: [],
    selectedCandidateId: 'codex:default',
    rankedCandidates: [
      {
        candidateId: 'codex:default',
        agent: 'codex',
        profile: 'default',
        poolId: 'codex_primary',
        eligible: true,
        skipReasons: [],
        breakdown: {
          costTierScore: 20,
          headroomScore: 28.4,
          resetUrgencyBonus: 1.1,
          resetFitBonus: 0,
          taskAffinityScore: 25,
          inFlightPenalty: 0,
          softBudgetOverrunPenalty: 0,
          healthPenalty: 0,
          uncertaintyPenalty: 0,
          totalScore: 74.5,
          quantizedScore: 75
        },
        summary: 'subscription · 62% left · 2/5 active'
      },
      {
        candidateId: 'devin:heavy',
        agent: 'devin',
        profile: 'heavy',
        poolId: 'devin_backup',
        eligible: false,
        skipReasons: ['pool_cooldown'],
        breakdown: null,
        summary: 'cooldown 9m'
      }
    ],
    poolSnapshots: {},
    ...overrides
  }
}

function makeStatus(overrides: Partial<QuotaRoutingStatus> = {}): QuotaRoutingStatus {
  return {
    configPath: '/tmp/orca-user-data/agent-quota-routing.json',
    configLoaded: true,
    configError: null,
    poolCount: 1,
    candidateCount: 2,
    pools: [makePool({ poolId: 'codex_primary', label: 'Codex Primary' })],
    candidates: [makeCandidate({})],
    ...overrides
  }
}

function stubQuotaRoutingApi(status: QuotaRoutingStatus, decision = makeDecision()): void {
  mocks.getStatus.mockResolvedValue(status)
  mocks.reloadConfig.mockResolvedValue(status)
  mocks.setPoolCooldown.mockResolvedValue(undefined)
  mocks.clearPoolCooldown.mockResolvedValue(true)
  mocks.setPoolManualActivityPolicy.mockResolvedValue(true)
  mocks.setPoolOffPeakOnly.mockResolvedValue(true)
  mocks.recommend.mockResolvedValue(decision)
  Object.assign(window, {
    api: {
      quotaRouting: {
        getStatus: mocks.getStatus,
        reloadConfig: mocks.reloadConfig,
        setPoolCooldown: mocks.setPoolCooldown,
        clearPoolCooldown: mocks.clearPoolCooldown,
        setPoolManualActivityPolicy: mocks.setPoolManualActivityPolicy,
        setPoolOffPeakOnly: mocks.setPoolOffPeakOnly,
        recommend: mocks.recommend
      }
    }
  })
}

function poolCard(poolId: string): HTMLElement {
  const card = document.querySelector<HTMLElement>(
    `[data-testid="pool-card"][data-pool-id="${poolId}"]`
  )
  if (!card) {
    throw new Error(`pool card ${poolId} not rendered`)
  }
  return card
}

describe('QuotaRoutingPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.overlayVisible = false
  })

  afterEach(() => {
    cleanup()
    Reflect.deleteProperty(window, 'api')
    Reflect.deleteProperty(globalThis, '__ORCA_WEB_CLIENT__')
  })

  it('renders pool status and sends cooldown actions to the routing API', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({ poolId: 'codex_primary', label: 'Codex Primary' }),
          makePool({
            poolId: 'devin_backup',
            label: 'Devin Backup',
            snapshot: { cooldownUntil: Date.now() + 600_000, cooldownReason: 'rate_limit' }
          })
        ],
        poolCount: 2
      })
    )
    render(<QuotaRoutingPage />)

    expect(await screen.findByText('Codex Primary')).toBeInTheDocument()
    expect(screen.getByText('Devin Backup')).toBeInTheDocument()
    expect(
      within(poolCard('devin_backup')).getByText(/Cooling down · 10m left \(rate_limit\)/)
    ).toBeInTheDocument()

    await waitFor(() => expect(mocks.recommend).toHaveBeenCalledTimes(1))

    await userEvent.click(
      within(poolCard('codex_primary')).getByRole('button', { name: 'Cool down' })
    )
    expect(mocks.setPoolCooldown).toHaveBeenCalledWith('codex_primary', undefined, 'manual')
    await waitFor(() => expect(mocks.recommend).toHaveBeenCalledTimes(2))

    await userEvent.click(
      within(poolCard('devin_backup')).getByRole('button', { name: 'Clear cooldown' })
    )
    expect(mocks.clearPoolCooldown).toHaveBeenCalledWith('devin_backup')
    await waitFor(() => expect(mocks.recommend).toHaveBeenCalledTimes(3))
  })

  it('shows the manual-activity policy toggle only on admission pools and persists the choice', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'codex_primary',
            label: 'Codex Primary',
            config: {
              admission: {
                windows: [{ windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 }]
              }
            }
          }),
          makePool({ poolId: 'devin_backup', label: 'Devin Backup' })
        ],
        poolCount: 2
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('Codex Primary')
    const toggle = within(poolCard('codex_primary')).getByRole('switch', {
      name: 'Human + auto parallel'
    })
    expect(toggle).toHaveAttribute('data-state', 'unchecked')
    expect(within(poolCard('devin_backup')).queryByRole('switch')).not.toBeInTheDocument()

    await userEvent.click(toggle)
    expect(mocks.setPoolManualActivityPolicy).toHaveBeenCalledWith(
      'codex_primary',
      'allow_parallel'
    )
    await waitFor(() => expect(mocks.recommend).toHaveBeenCalledTimes(2))
  })

  it('shows the off-peak-only toggle only on discount pools and persists the choice', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'deepseek',
            label: 'DeepSeek',
            config: {
              kind: 'credits',
              costTier: 'credits',
              offPeakDiscount: {
                discountMultiplier: 0.5,
                offPeakWindowsUtc: [{ startUtc: '10:00', endUtc: '01:00' }],
                weekendsAllDay: true,
                timeZone: 'Asia/Shanghai'
              }
            }
          }),
          makePool({ poolId: 'devin_backup', label: 'Devin Backup' })
        ],
        poolCount: 2
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('DeepSeek')
    const toggle = within(poolCard('deepseek')).getByRole('switch', {
      name: 'Off-peak only'
    })
    expect(toggle).toHaveAttribute('data-state', 'unchecked')
    expect(
      within(poolCard('devin_backup')).queryByRole('switch', { name: 'Off-peak only' })
    ).not.toBeInTheDocument()

    await userEvent.click(toggle)
    expect(mocks.setPoolOffPeakOnly).toHaveBeenCalledWith('deepseek', true)
    await waitFor(() => expect(mocks.recommend).toHaveBeenCalledTimes(2))
  })

  it('disables the manual-activity toggle while the policy write is in flight', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'codex_primary',
            label: 'Codex Primary',
            config: {
              admission: {
                windows: [{ windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 }]
              }
            }
          })
        ]
      })
    )
    let resolvePolicy: ((value: boolean) => void) | undefined
    mocks.setPoolManualActivityPolicy.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePolicy = resolve
        })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('Codex Primary')
    const card = poolCard('codex_primary')
    const toggle = within(card).getByRole('switch', { name: 'Human + auto parallel' })
    await userEvent.click(toggle)

    await waitFor(() => expect(toggle).toBeDisabled())
    resolvePolicy?.(true)
    await waitFor(() =>
      expect(within(card).getByRole('switch', { name: 'Human + auto parallel' })).toBeEnabled()
    )
  })

  it('shows the admission hold and clears it after switching to allow_parallel', async () => {
    const admission = {
      windows: [{ windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 }]
    }
    const heldStatus = makeStatus({
      pools: [
        makePool({
          poolId: 'codex_primary',
          label: 'Codex Primary',
          config: { admission },
          snapshot: {
            admission: {
              status: 'held',
              reason: 'manual_activity',
              detail: 'pool codex_primary manual activity hold'
            }
          }
        })
      ]
    })
    const admittedStatus = makeStatus({
      pools: [
        makePool({
          poolId: 'codex_primary',
          label: 'Codex Primary',
          config: { admission: { ...admission, manualActivityPolicy: 'allow_parallel' } },
          snapshot: { admission: { status: 'admitted' } }
        })
      ]
    })
    stubQuotaRoutingApi(heldStatus)
    mocks.getStatus.mockResolvedValueOnce(heldStatus).mockResolvedValue(admittedStatus)
    render(<QuotaRoutingPage />)

    await screen.findByText('Codex Primary')
    const card = poolCard('codex_primary')
    expect(within(card).getByTestId('admission-hold')).toHaveTextContent('manual_activity')

    await userEvent.click(within(card).getByRole('switch', { name: 'Human + auto parallel' }))
    await waitFor(() =>
      expect(mocks.setPoolManualActivityPolicy).toHaveBeenCalledWith(
        'codex_primary',
        'allow_parallel'
      )
    )
    await waitFor(() =>
      expect(within(card).queryByTestId('admission-hold')).not.toBeInTheDocument()
    )
  })

  it('draws live quota windows with reset countdowns and flags stale snapshots', async () => {
    const now = Date.now()
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'codex_primary',
            label: 'Codex Primary',
            snapshot: {
              isStale: true,
              primaryWindow: {
                usedPercent: 18,
                windowMinutes: 300,
                resetsAt: now + 3 * 3_600_000 + 42 * 60_000
              },
              secondaryWindow: {
                usedPercent: 34,
                windowMinutes: 10_080,
                resetsAt: now + 4 * 86_400_000 + 11 * 3_600_000
              }
            }
          })
        ]
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('Codex Primary')
    const card = poolCard('codex_primary')
    expect(within(card).getByText('Stale')).toBeInTheDocument()
    expect(within(card).getByText('5h')).toBeInTheDocument()
    expect(within(card).getByText('7d')).toBeInTheDocument()
    expect(within(card).getByRole('progressbar', { name: '5h' })).toHaveAttribute(
      'aria-valuenow',
      '18'
    )
    expect(within(card).getByRole('progressbar', { name: '7d' })).toHaveAttribute(
      'aria-valuenow',
      '34'
    )
    expect(within(card).getByText(/18% used · resets in 3h 42m/)).toBeInTheDocument()
    expect(within(card).getByText(/34% used · resets in 4d 11h/)).toBeInTheDocument()
  })

  it('never renders an unreported or expired window as 0%', async () => {
    const now = Date.now()
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'codex_primary',
            label: 'Codex Primary',
            snapshot: {
              primaryWindow: { usedPercent: 40, windowMinutes: 300, resetsAt: null },
              secondaryWindow: { usedPercent: 55, windowMinutes: 10_080, resetsAt: now - 60_000 }
            }
          })
        ]
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('Codex Primary')
    const card = poolCard('codex_primary')
    expect(within(card).queryByText('0% used')).not.toBeInTheDocument()
    expect(within(card).getByRole('progressbar', { name: '5h' })).toHaveAttribute(
      'aria-valuenow',
      '40'
    )
    expect(within(card).getByText('Not reported')).toBeInTheDocument()
    expect(within(card).queryByRole('progressbar', { name: '7d' })).not.toBeInTheDocument()
    expect(within(card).queryByText('55% used')).not.toBeInTheDocument()
  })

  it('omits a window row that has no observation at all', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'antigravity',
            label: 'Antigravity',
            snapshot: {
              primaryWindow: {
                usedPercent: 72,
                windowMinutes: 300,
                resetsAt: Date.now() + 3_600_000
              }
            }
          })
        ]
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('Antigravity')
    expect(within(poolCard('antigravity')).getAllByTestId('quota-window')).toHaveLength(1)
  })

  it('reports unknown local budget usage without fabricating a 0% bar', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'deepseek',
            label: 'DeepSeek',
            config: { kind: 'credits', costTier: 'credits' },
            snapshot: {
              source: 'local_budget',
              localBudgetUsedPercent: null
            }
          })
        ]
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('DeepSeek')
    const card = poolCard('deepseek')
    expect(within(card).getByText('No budget usage recorded yet.')).toBeInTheDocument()
    expect(within(card).queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('renders the local budget bar with its cost source and an overrun label', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'devin_budget',
            label: 'Devin Budget',
            snapshot: {
              source: 'local_budget',
              localBudgetUsedPercent: 26,
              localBudgetCostSource: 'estimated'
            }
          }),
          makePool({
            poolId: 'devin_over',
            label: 'Devin Over',
            snapshot: {
              source: 'local_budget',
              localBudgetUsedPercent: 128,
              localBudgetCostSource: 'provider'
            }
          })
        ],
        poolCount: 2
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('Devin Budget')
    expect(
      within(poolCard('devin_budget')).getByText('Local budget · estimated')
    ).toBeInTheDocument()
    expect(
      within(poolCard('devin_budget')).getByRole('progressbar', { name: 'Local budget' })
    ).toHaveAttribute('aria-valuenow', '26')
    expect(within(poolCard('devin_over')).getByText('128% · over budget')).toBeInTheDocument()
  })

  it('marks an active off-peak discount on a credits pool', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date('2026-01-01T18:00:00Z'))
    try {
      stubQuotaRoutingApi(
        makeStatus({
          pools: [
            makePool({
              poolId: 'deepseek',
              label: 'DeepSeek',
              config: {
                kind: 'credits',
                costTier: 'credits',
                offPeakDiscount: { startUtc: '16:30', endUtc: '00:30', discountMultiplier: 0.5 }
              },
              snapshot: { source: 'local_budget', localBudgetUsedPercent: 12 }
            })
          ]
        })
      )
      render(<QuotaRoutingPage />)

      await screen.findByText('DeepSeek')
      expect(within(poolCard('deepseek')).getByText('Off-peak 50% off')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('explains cooldown-only pools without drawing a quota bar', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'codebuddy',
            label: 'CodeBuddy',
            config: { kind: 'rate_limit_only', costTier: 'free' },
            snapshot: { source: 'cooldown_only', recentErrorCount: 3 }
          })
        ]
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('CodeBuddy')
    const card = poolCard('codebuddy')
    expect(within(card).getByText('Cooldown-only pool · no live quota API')).toBeInTheDocument()
    expect(within(card).getByText('3 recent errors')).toBeInTheDocument()
    expect(within(card).queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('drops the rescue recommendation at reset even while the next decision is pending', async () => {
    vi.useFakeTimers()
    try {
      const decision = makeDecision()
      const resetsAt = decision.decidedAt + 2000
      decision.rankedCandidates[0].priority = {
        level: 'P0',
        windowMinutes: 10080,
        effectiveRemainingPercent: 50,
        resetsAt,
        validUntil: resetsAt
      }
      stubQuotaRoutingApi(makeStatus(), decision)
      await act(async () => {
        render(<QuotaRoutingPage />)
      })
      const row = screen.getByTestId('recommended-row')
      expect(row).toHaveTextContent(/P0 Rescue.*7d.*2s.*50%/)
      expect(row).toHaveTextContent(/Affinity \+25/)
      mocks.recommend.mockReturnValueOnce(new Promise(() => {}))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(row).toHaveTextContent(/7d.*1s/)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(mocks.recommend).toHaveBeenCalledTimes(2)
      expect(row).not.toHaveTextContent(/P0|codex:default/)
      // The expired decision is being replaced, not absent: it must never flash the
      // empty-configuration message while the next ranking is still in flight.
      expect(row).not.toHaveTextContent(/No candidates are configured/)
      expect(row).toHaveTextContent(/Ranking candidates/)
    } finally {
      vi.useRealTimers()
    }
  })

  it('switches task tiers through recommend() and expands the full ranking', async () => {
    stubQuotaRoutingApi(makeStatus())
    render(<QuotaRoutingPage />)

    await screen.findByText('Codex Primary')
    expect(mocks.recommend).toHaveBeenCalledWith({ taskTier: 'standard', mode: 'advisory' })
    const preview = screen.getByTestId('live-routing-preview')
    await waitFor(() =>
      expect(within(preview).getByText('codex:default', { exact: false })).toBeInTheDocument()
    )
    expect(within(preview).getByText(/Score 74\.5/)).toBeInTheDocument()
    expect(within(preview).getByText('Headroom +28.4')).toBeInTheDocument()
    // Older hosts omit the optional pacePenalty field; it must render as zero, not NaN.
    expect(preview).not.toHaveTextContent('NaN')
    expect(within(preview).queryByText(/^Pace/)).not.toBeInTheDocument()

    mocks.recommend.mockResolvedValueOnce(makeDecision({ taskTier: 'heavy' }))
    await userEvent.click(within(preview).getByRole('button', { name: 'Heavy' }))
    expect(mocks.recommend).toHaveBeenLastCalledWith({ taskTier: 'heavy', mode: 'advisory' })

    expect(screen.queryByTestId('candidate-ranking')).not.toBeInTheDocument()
    await userEvent.click(within(preview).getByRole('button', { name: /All 2 candidates/ }))
    const table = screen.getByTestId('candidate-ranking')
    expect(within(table).getByText('codex:default')).toBeInTheDocument()
    expect(within(table).getByText('cooldown 9m')).toBeInTheDocument()
  })

  it('renders the pace penalty from the breakdown', async () => {
    const decision = makeDecision()
    decision.rankedCandidates[0].breakdown = {
      ...decision.rankedCandidates[0].breakdown!,
      pacePenalty: 3.25
    }
    stubQuotaRoutingApi(makeStatus(), decision)
    render(<QuotaRoutingPage />)

    const preview = await screen.findByTestId('live-routing-preview')
    expect(await within(preview).findByText('Pace −3.3')).toBeInTheDocument()
  })

  it('lists each pool’s agents with tier support and their current routing status', async () => {
    const base = makeDecision()
    stubQuotaRoutingApi(
      makeStatus({
        pools: [makePool({ poolId: 'codex_primary', label: 'Codex Primary' })],
        candidates: [
          makeCandidate({ candidateId: 'codex:default', modelId: 'gpt-5.4' }),
          makeCandidate({
            candidateId: 'codex:fast',
            profile: 'fast',
            allowedTaskTiers: ['light', 'standard']
          }),
          makeCandidate({ candidateId: 'codex:off', profile: 'off', enabled: false })
        ],
        candidateCount: 3
      }),
      makeDecision({
        rankedCandidates: [
          ...base.rankedCandidates,
          {
            candidateId: 'codex:fast',
            agent: 'codex',
            profile: 'fast',
            poolId: 'codex_primary',
            eligible: true,
            skipReasons: [],
            breakdown: {
              ...base.rankedCandidates[0].breakdown!,
              taskAffinityScore: 12.5,
              totalScore: 60
            },
            summary: 'subscription · 62% left · 2/5 active'
          },
          {
            candidateId: 'codex:off',
            agent: 'codex',
            profile: 'off',
            poolId: 'codex_primary',
            eligible: false,
            skipReasons: ['disabled'],
            breakdown: null,
            summary: 'disabled'
          }
        ]
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('Codex Primary')
    const card = poolCard('codex_primary')
    expect(within(card).getByText('Agents (3)')).toBeInTheDocument()
    const rows = within(card).getAllByTestId('pool-agent-row')
    expect(rows).toHaveLength(3)
    expect(within(rows[0]).getByText('codex:default')).toBeInTheDocument()
    expect(within(rows[0]).getByText(/gpt-5\.4/)).toBeInTheDocument()
    await waitFor(() => expect(within(rows[0]).getByText('Recommended')).toBeInTheDocument())
    expect(within(rows[1]).getByText('Ready')).toBeInTheDocument()
    expect(within(rows[2]).getByText('Disabled')).toBeInTheDocument()
    expect(within(rows[0]).getByText('S')).toHaveAttribute('data-active', 'true')
    expect(within(rows[1]).getByText('H')).toHaveAttribute('data-active', 'false')
  })

  it('filters pools by health and cooling state', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        pools: [
          makePool({
            poolId: 'healthy',
            label: 'Healthy Pool',
            snapshot: { primaryWindow: { usedPercent: 10, windowMinutes: 300, resetsAt: null } }
          }),
          makePool({
            poolId: 'cooling',
            label: 'Cooling Pool',
            snapshot: { cooldownUntil: Date.now() + 300_000 }
          })
        ],
        poolCount: 2
      })
    )
    render(<QuotaRoutingPage />)

    await screen.findByText('Healthy Pool')
    expect(screen.getByTestId('pool-overview')).toHaveTextContent(
      '2 pools · 2 candidates · 4/10 launches in flight · 1 cooling down'
    )

    await userEvent.click(screen.getByRole('button', { name: 'Cooling down 1' }))
    expect(screen.getByText('Cooling Pool')).toBeInTheDocument()
    expect(screen.queryByText('Healthy Pool')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Healthy 1' }))
    expect(screen.getByText('Healthy Pool')).toBeInTheDocument()
    expect(screen.queryByText('Cooling Pool')).not.toBeInTheDocument()
  })

  it('explains how to enable routing when no config exists', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        configLoaded: false,
        configError: null,
        poolCount: 0,
        candidateCount: 0,
        pools: [],
        candidates: []
      })
    )
    render(<QuotaRoutingPage />)

    expect(
      await screen.findByText(/No routing config found — advisory routing is off/)
    ).toBeInTheDocument()
    expect(screen.getByText(/Create agent-quota-routing\.json/)).toBeInTheDocument()
    expect(screen.queryByTestId('live-routing-preview')).not.toBeInTheDocument()
  })

  it('surfaces an invalid config error with the file path', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        configLoaded: false,
        configError: 'Invalid JSON: Unexpected token',
        poolCount: 0,
        candidateCount: 0,
        pools: [],
        candidates: []
      })
    )
    render(<QuotaRoutingPage />)

    expect(await screen.findByText('Invalid JSON: Unexpected token')).toBeInTheDocument()
    expect(screen.getByText('agent-quota-routing.json')).toBeInTheDocument()
  })

  it('closes the page on Escape and via the close button', async () => {
    stubQuotaRoutingApi(makeStatus())
    render(<QuotaRoutingPage />)
    await screen.findByText('Codex Primary')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(mocks.closePage).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByRole('button', { name: 'Close Quota Routing' }))
    expect(mocks.closePage).toHaveBeenCalledTimes(2)
  })

  it('blocks duplicate reloads, re-ranks and clears the success indicator', async () => {
    stubQuotaRoutingApi(makeStatus())
    const request = Promise.withResolvers<QuotaRoutingStatus>()
    mocks.reloadConfig.mockReturnValueOnce(request.promise)
    render(<QuotaRoutingPage />)
    await screen.findByText('Codex Primary')
    expect(mocks.recommend).toHaveBeenCalledTimes(1)

    vi.useFakeTimers()
    try {
      const button = screen.getByRole('button', { name: 'Reload' })
      fireEvent.click(button)
      expect(button).toBeDisabled()
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(button).toHaveAccessibleName(/Reloading/)
      fireEvent.click(button)
      expect(mocks.reloadConfig).toHaveBeenCalledTimes(1)
      await act(async () => {
        request.resolve(makeStatus())
      })
      expect(mocks.recommend).toHaveBeenCalledTimes(2)
      expect(button).toHaveAccessibleName('Reloaded')
      act(() => {
        vi.advanceTimersByTime(1500)
      })
      expect(button).toHaveAccessibleName('Reload')
      expect(button).toBeEnabled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a failed reload and does not report an invalid config as a successful retry', async () => {
    stubQuotaRoutingApi(makeStatus())
    mocks.reloadConfig
      .mockRejectedValueOnce(new Error('File unavailable'))
      .mockResolvedValueOnce(makeStatus({ configLoaded: false, configError: 'Invalid pool' }))
    render(<QuotaRoutingPage />)
    await screen.findByText('Codex Primary')
    const button = screen.getByRole('button', { name: 'Reload' })
    await userEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('File unavailable')
    await userEvent.click(button)
    expect(await screen.findByText('Invalid pool')).toBeInTheDocument()
    expect(screen.queryByText('File unavailable')).not.toBeInTheDocument()
    expect(button).toHaveAccessibleName('Reload')
  })

  it('does not close on Escape while an overlay is visible', async () => {
    stubQuotaRoutingApi(makeStatus())
    mocks.overlayVisible = true
    render(<QuotaRoutingPage />)
    await screen.findByText('Codex Primary')

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(mocks.closePage).not.toHaveBeenCalled())
  })

  it('shows the desktop-only notice in a paired web client', async () => {
    stubQuotaRoutingApi(makeStatus())
    Reflect.set(globalThis, '__ORCA_WEB_CLIENT__', true)
    render(<QuotaRoutingPage />)

    expect(
      await screen.findByText('Quota routing is only available in the Orca desktop app.')
    ).toBeInTheDocument()
    expect(mocks.getStatus).not.toHaveBeenCalled()
  })
})
