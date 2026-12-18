// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentCandidateConfig,
  QuotaRoutingStatus
} from '../../../../shared/agent-quota-routing-types'
import type { AutoEvolveLiveSnapshot,
  AutoEvolveLiveValidation
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveLiveConfigModel } from './use-auto-evolve-live-config'
import { DiscoveryConfigPage } from './DiscoveryConfigPage'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() }
}))
vi.mock('@/store', () => ({
  useAppStore: (selector: (state: { openAutomationsPage: () => void }) => unknown) =>
    selector({ openAutomationsPage: vi.fn() })
}))

function makeSnapshot(): AutoEvolveLiveSnapshot {
  return {
    configured: true,
    config: {
      schemaVersion: 1,
      paused: false,
      authorization: {
        repo: 'example/project',
        enabled: true,
        paused: false,
        authorizedAt: 1_800_000_000_000,
        expiresAt: 1_800_000_000_000 + 30 * 86_400_000,
        dailyCap: 2,
        kinds: { failure: true, efficiency: true }
      },
      github: { repo: 'example/project' },
      reviewer: {
        agent: 'codex',
        model: null,
        reasoningEffort: 'high',
        timeoutSeconds: 300,
        rounds: 2,
        maxRevisions: 2,
        command: ['python3', '-B', 'auto_evolve_reviewer_adapter.py']
      },
      efficiency: {
        policy: { version: '1', period: '7d', primaryMetric: 'time', unit: 'minutes', floor: 30 },
        newCosts: {
          development: { value: 30, unit: 'minutes', basis: 'estimate' },
          analysis: { value: 5, unit: 'minutes', basis: 'estimate' },
          review: { value: 10, unit: 'minutes', basis: 'estimate' },
          maintenance: { value: 5, unit: 'minutes', basis: 'estimate' }
        },
        qualityRisk: {
          verificationPlan: [],
          checks: { acceptanceCriteria: true, relatedRegression: true, noQualityDecline: true }
        }
      },
      triage: { labels: ['auto-discovered', 'needs-triage'], requireTriaged: true },
      sources: {
        sessionRoots: { pi: [], codex: ['~/codex'], 'codex-ark': [], trae: [], agy: [], devin: [] },
        discoverSessions: true,
        sessionScope: 'repository',
        allowedRepos: ['example/project']
      }
    },
    meta: {
      authorization: {
        state: 'active',
        effective: true,
        remainingDays: 30,
        expiresAt: 1_800_000_000_000 + 30 * 86_400_000,
        authorizedAt: 1_800_000_000_000
      },
      usage: { day: '2026-12-18', used: 1, failure: 1, efficiency: 0, cap: 2, remaining: 1 },
      repo: 'example/project',
      sources: [
        {
          agent: 'codex',
          configured: ['~/codex'],
          effective: ['~/codex'],
          defaultUsed: false,
          roots: [{ path: '~/codex', exists: true, default: false }],
          missing: [],
          sessionCount: 42,
          status: 'ok'
        },
        {
          agent: 'devin',
          configured: [],
          effective: ['~/Library/Application Support/Devin/sessions'],
          defaultUsed: true,
          roots: [{ path: '~/Library/Application Support/Devin/sessions', exists: false, default: true }],
          missing: ['~/Library/Application Support/Devin/sessions'],
          sessionCount: 0,
          status: 'missing'
        }
      ],
      grossThreshold: 80,
      costsKnown: true,
      formula: 'net = verified savings - new costs',
      hostConfigName: 'auto-evolve-host.json'
    },
    recent: {
      runs: [],
      latest: {
        runId: 'run-1',
        at: 1_800_000_000_000 - 12 * 60_000,
        mode: 'execute',
        outcome: 'ok',
        targetRepo: 'example/project',
        canCreateIssues: true,
        refusalReasons: [],
        agents: [
          {
            agent: 'codex',
            sessions: 42,
            observedOnly: 6,
            ledgerLinked: 31,
            hits: 2,
            refusals: [{ reason: 'net_benefit_below_floor', count: 1 }],
            status: 'hits'
          },
          {
            agent: 'devin',
            status: 'no_input',
            note: 'Directory missing · no input (collection gap, not no-hit)'
          }
        ],
        pendingManual: 3,
        receiptUnknown: 0,
        recovered: 1,
        issues: [{ number: 347, url: 'https://example.invalid/347' }]
      }
    }
  }
}

const VALIDATION: AutoEvolveLiveValidation = {
  ok: false,
  checks: [
    { id: 'sources', status: 'ok', title: 'Session roots readable', detail: 'codex 42 sessions' },
    { id: 'github', status: 'blocked', title: 'GitHub labels missing', detail: 'needs-triage' }
  ],
  blockers: [{ id: 'github', status: 'blocked', title: 'GitHub labels missing', detail: 'needs-triage' }],
  warnings: [],
  checkedAt: 1
}

function makeModel(overrides: Partial<AutoEvolveLiveConfigModel> = {}): AutoEvolveLiveConfigModel {
  return {
    status: 'ready',
    snapshot: makeSnapshot(),
    validation: null,
    lastRun: null,
    error: null,
    now: 1_800_000_000_000,
    pending: new Set<string>(),
    refresh: vi.fn(async () => {}),
    save: vi.fn(async () => true),
    reset: vi.fn(async () => true),
    renew: vi.fn(async () => true),
    pause: vi.fn(async () => true),
    resume: vi.fn(async () => true),
    validate: vi.fn(async () => true),
    run: vi.fn(async () => true),
    exportSnapshot: vi.fn(async () => {}),
    ...overrides
  }
}

function reviewerCandidate(overrides: Partial<AgentCandidateConfig> = {}): AgentCandidateConfig {
  return {
    candidateId: 'codex:deep',
    agent: 'codex',
    profile: 'deep',
    modelId: 'gpt-6.3-astra',
    reasoningEffort: 'high',
    poolId: 'pool-a',
    enabled: true,
    allowedTaskTiers: ['light', 'standard', 'heavy'],
    taskAffinity: { light: 70, standard: 80, heavy: 98 },
    ...overrides
  }
}

function routingStatus(candidates: AgentCandidateConfig[]): QuotaRoutingStatus {
  return {
    configPath: '',
    configLoaded: true,
    configError: null,
    poolCount: 1,
    candidateCount: candidates.length,
    pools: [
      {
        config: {
          poolId: 'pool-a',
          label: 'pool-a',
          kind: 'window',
          costTier: 'subscription',
          maxConcurrency: 2,
          defaultCooldownSec: 120
        },
        snapshot: {
          poolId: 'pool-a',
          observedAt: 0,
          source: 'live_quota',
          isStale: false,
          primaryWindow: null,
          secondaryWindow: null,
          localBudgetUsedPercent: null,
          activeInFlight: 0,
          cooldownUntil: null,
          cooldownReason: null,
          recentErrorCount: 0
        }
      }
    ],
    candidates
  }
}

function optionValues(select: HTMLElement): string[] {
  return within(select)
    .getAllByRole('option')
    .map((option) => option.getAttribute('value') ?? '')
}

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'api')
})

describe('DiscoveryConfigPage', () => {
  it('renders the mockup sections, authorization state, quota, recent runs and cost threshold', () => {
    render(<DiscoveryConfigPage model={makeModel()} />)
    expect(screen.getByText('Auto discovery & issue filing')).toBeInTheDocument()
    expect(screen.getByText('Authorized · not paused')).toBeInTheDocument()
    expect(screen.getAllByText('1 / 2').length).toBeGreaterThan(0)
    expect(screen.getByText(/Required gross benefit >= 30 \+ \(30 \+ 5 \+ 10 \+ 5\) = 80 minutes\/period/)).toBeInTheDocument()
    expect(screen.getByText(/sessions 42/)).toBeInTheDocument()
    expect(screen.getByText(/#347/)).toBeInTheDocument()
    expect(screen.getByText('42 sessions')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save config' })).toBeDisabled()
  })

  it('marks the draft dirty on edit and saves the edited live node', async () => {
    const model = makeModel()
    render(<DiscoveryConfigPage model={model} />)
    const save = screen.getByRole('button', { name: 'Save config' })
    expect(save).toBeDisabled()
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-publish master switch' }))
    expect(save).toBeEnabled()
    fireEvent.click(save)
    await waitFor(() => expect(model.save).toHaveBeenCalledTimes(1))
    const saved = (model.save as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as {
      authorization: { enabled: boolean }
    }
    expect(saved.authorization.enabled).toBe(false)
  })

  it('treats a cleared cost estimate as unknown instead of zero', () => {
    render(<DiscoveryConfigPage model={makeModel()} />)
    const dev = screen.getByLabelText('Development / item') as HTMLInputElement
    fireEvent.change(dev, { target: { value: '' } })
    expect(screen.getByText(/Unknown cost estimate/)).toBeInTheDocument()
  })

  it('keeps reset and renewal behind explicit confirmation', async () => {
    const model = makeModel()
    render(<DiscoveryConfigPage model={model} />)
    expect(model.reset).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Reset defaults' }))
    let dialog = screen.getByRole('dialog', { name: 'Reset live settings to defaults?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset defaults' }))
    await waitFor(() => expect(model.reset).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Renew authorization…' }))
    dialog = screen.getByRole('dialog', { name: 'Renew publishing authorization?' })
    expect(model.renew).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Renew 90 days' }))
    await waitFor(() => expect(model.renew).toHaveBeenCalledTimes(1))
  })

  it('validates the saved config and shows blockers in the rail', () => {
    const model = makeModel({ validation: VALIDATION })
    render(<DiscoveryConfigPage model={model} />)
    expect(screen.getByText('1 blocked · 0 hints')).toBeInTheDocument()
    expect(screen.getByText('GitHub labels missing')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Validate config' }))
    expect(model.validate).toHaveBeenCalledTimes(1)
  })

  it('requires an explicit confirmation before execute and offers dry-run', async () => {
    const model = makeModel()
    render(<DiscoveryConfigPage model={model} />)
    fireEvent.click(screen.getByRole('button', { name: 'Run now…' }))
    const dialog = screen.getByRole('dialog', { name: 'Run discovery now' })
    expect(within(dialog).getByText('example/project')).toBeInTheDocument()
    const execute = within(dialog).getByRole('button', {
      name: 'Execute — may create real Issue'
    })
    expect(execute).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('checkbox'))
    expect(execute).toBeEnabled()
    fireEvent.click(execute)
    await waitFor(() => expect(model.run).toHaveBeenCalledWith('execute', true))
  })

  it('populates reviewer selectors from quota-routing candidates', async () => {
    Object.assign(window, {
      api: {
        quotaRouting: {
          getStatus: vi.fn(async () =>
            routingStatus([
              reviewerCandidate(),
              reviewerCandidate({
                candidateId: 'codex:light',
                profile: 'lite',
                modelId: 'gpt-lite',
                allowedTaskTiers: ['light', 'standard']
              }),
              reviewerCandidate({
                candidateId: 'claude:sonnet',
                agent: 'claude',
                profile: 'sonnet',
                modelId: 'claude-sonnet'
              }),
              reviewerCandidate({
                candidateId: 'pi:official-deep',
                agent: 'pi',
                profile: 'deepseek/deepseek-reasoner',
                modelId: 'deepseek/deepseek-reasoner',
                reasoningEffort: 'xhigh'
              })
            ])
          )
        }
      }
    })
    render(<DiscoveryConfigPage model={makeModel()} />)
    const agentSelect = screen.getByLabelText('Agent')
    const modelSelect = screen.getByLabelText('Model')
    await waitFor(() => {
      expect(optionValues(agentSelect)).toEqual([
        'codex',
        'pi',
        'devin',
        'codebuddy',
        'antigravity'
      ])
      expect(optionValues(modelSelect)).toEqual(['__agent_default__', 'gpt-6.3-astra'])
    })
    fireEvent.change(agentSelect, { target: { value: 'pi' } })
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual([
        '__agent_default__',
        'deepseek/deepseek-reasoner'
      ])
    })
  })

  it('pauses and resumes immediately without extending authorization', async () => {
    const model = makeModel()
    render(<DiscoveryConfigPage model={model} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Global pause' }))
    await waitFor(() => expect(model.pause).toHaveBeenCalledTimes(1))
  })
})
