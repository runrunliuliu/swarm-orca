// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  QuotaPoolConfig,
  QuotaRoutingStatus
} from '../../../../shared/agent-quota-routing-types'

const mocks = vi.hoisted(() => ({
  closePage: vi.fn(),
  getStatus: vi.fn(),
  reloadConfig: vi.fn(),
  setPoolCooldown: vi.fn(),
  clearPoolCooldown: vi.fn(),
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
  cooldownUntil?: number | null
  cooldownReason?: string | null
}): QuotaRoutingStatus['pools'][number] {
  const config: QuotaPoolConfig = {
    poolId: overrides.poolId,
    label: overrides.label,
    kind: 'window',
    costTier: 'subscription',
    maxConcurrency: 5,
    defaultCooldownSec: 600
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
      cooldownUntil: overrides.cooldownUntil ?? null,
      cooldownReason: overrides.cooldownReason ?? null,
      recentErrorCount: 0
    }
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
    ...overrides
  }
}

function stubQuotaRoutingApi(status: QuotaRoutingStatus): void {
  mocks.getStatus.mockResolvedValue(status)
  mocks.reloadConfig.mockResolvedValue(status)
  mocks.setPoolCooldown.mockResolvedValue(undefined)
  mocks.clearPoolCooldown.mockResolvedValue(true)
  Object.assign(window, {
    api: {
      quotaRouting: {
        getStatus: mocks.getStatus,
        reloadConfig: mocks.reloadConfig,
        setPoolCooldown: mocks.setPoolCooldown,
        clearPoolCooldown: mocks.clearPoolCooldown
      }
    }
  })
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
            cooldownUntil: Date.now() + 600_000,
            cooldownReason: 'rate_limit'
          })
        ],
        poolCount: 2
      })
    )
    render(<QuotaRoutingPage />)

    expect(await screen.findByText('Codex Primary')).toBeInTheDocument()
    expect(screen.getByText('Devin Backup')).toBeInTheDocument()
    expect(screen.getByText(/cooling down, \d+m left \(rate_limit\)/)).toBeInTheDocument()

    await userEvent.click(screen.getAllByRole('button', { name: 'Cool down' })[0])
    expect(mocks.setPoolCooldown).toHaveBeenCalledWith('codex_primary', undefined, 'manual')

    await userEvent.click(screen.getByRole('button', { name: 'Clear cooldown' }))
    expect(mocks.clearPoolCooldown).toHaveBeenCalledWith('devin_backup')
  })

  it('explains how to enable routing when no config exists', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        configLoaded: false,
        configError: null,
        poolCount: 0,
        candidateCount: 0,
        pools: []
      })
    )
    render(<QuotaRoutingPage />)

    expect(
      await screen.findByText(/No routing config found — advisory routing is off/)
    ).toBeInTheDocument()
    expect(screen.getByText(/Create agent-quota-routing\.json/)).toBeInTheDocument()
  })

  it('surfaces an invalid config error with the file path', async () => {
    stubQuotaRoutingApi(
      makeStatus({
        configLoaded: false,
        configError: 'Invalid JSON: Unexpected token',
        poolCount: 0,
        candidateCount: 0,
        pools: []
      })
    )
    render(<QuotaRoutingPage />)

    expect(await screen.findByText('Invalid JSON: Unexpected token')).toBeInTheDocument()
    expect(screen.getByText('/tmp/orca-user-data/agent-quota-routing.json')).toBeInTheDocument()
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

  it('reloads the config from the Reload button', async () => {
    stubQuotaRoutingApi(makeStatus())
    render(<QuotaRoutingPage />)
    await screen.findByText('Codex Primary')

    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(mocks.reloadConfig).toHaveBeenCalledTimes(1)
  })

  it('does not close on Escape while an overlay is visible', async () => {
    stubQuotaRoutingApi(makeStatus())
    mocks.overlayVisible = true
    render(<QuotaRoutingPage />)
    await screen.findByText('Codex Primary')

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(mocks.closePage).not.toHaveBeenCalled())
  })
})
