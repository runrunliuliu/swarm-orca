// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import type {
  PoolRuntimeSnapshot,
  RankedCandidate
} from '../../../../shared/agent-quota-routing-types'
import { indexQuotaRecommendations } from '@/hooks/useQuotaRoutingRecommendation'
import type { IndexedQuotaRecommendations } from '@/hooks/useQuotaRoutingRecommendation'
import type { TabAgentLaunchOption } from './tab-agent-launch-options'

type RuntimeFileList = { files: string[]; loading: boolean; loadError: string | null }
const fileListMock = vi.hoisted(() => {
  const state: RuntimeFileList = { files: [], loading: false, loadError: null }
  return { current: state }
})
const reserveLaunchMock = vi.hoisted(() => vi.fn(() => Promise.resolve()))
vi.mock('../quick-open-file-list', () => ({
  useRuntimeFileListForWorktree: () => fileListMock.current
}))

const tabSearchMock = vi.hoisted(() => {
  const results: unknown[] = []
  return { results }
})
vi.mock('./use-open-tab-search', () => ({
  useOpenTabSearch: () => ({ query: '', results: tabSearchMock.results })
}))

import TabBarCreateEntry from './TabBarCreateEntry'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let container: HTMLDivElement
let root: Root

const AGENT_OPTIONS: TabAgentLaunchOption[] = [
  { agent: 'devin', aliases: ['devin'], label: 'Devin' },
  { agent: 'codex', aliases: ['codex'], label: 'Codex' }
]

function candidate(
  overrides: Partial<RankedCandidate> & { candidateId: string; agent: string }
): RankedCandidate {
  return {
    profile: 'default',
    poolId: `${overrides.agent}_pool`,
    eligible: true,
    skipReasons: [],
    breakdown: null,
    summary: 'subscription · 67% left',
    ...overrides
  }
}

function pool(poolId: string): PoolRuntimeSnapshot {
  return {
    poolId,
    observedAt: 1,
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

function recommendations(
  rankedCandidates: RankedCandidate[],
  selectedCandidateId: string | null
): IndexedQuotaRecommendations {
  const decision = {
    schemaVersion: 1 as const,
    decisionId: 'dec',
    decidedAt: Date.now(),
    mode: 'advisory' as const,
    taskTier: 'standard' as const,
    requiredCapabilities: [],
    selectedCandidateId,
    rankedCandidates,
    poolSnapshots: Object.fromEntries(
      rankedCandidates.map((entry) => [entry.poolId, pool(entry.poolId)])
    )
  }
  return indexQuotaRecommendations(decision)!
}

const TOP_DEVIN = candidate({
  candidateId: 'devin:sub',
  agent: 'devin',
  modelId: 'deepseek-v4.1-flash'
})

function renderEntry(props: Record<string, unknown> = {}): void {
  act(() => {
    root.render(
      <TooltipProvider>
        <TabBarCreateEntry
          worktreeId="wt"
          groupId="g"
          menuOpen
          agentOptions={AGENT_OPTIONS}
          onOpenEntry={vi.fn().mockResolvedValue(undefined)}
          {...props}
        />
      </TooltipProvider>
    )
  })
}

function setQuery(value: string): void {
  const input = container.querySelector('input')!
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value'
  )?.set
  act(() => {
    nativeSetter?.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

function submit(): void {
  act(() => {
    container
      .querySelector('form')!
      .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
}

function agentRow(label: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
    el.textContent?.includes(label)
  )
  expect(row, `agent row for ${label}`).toBeDefined()
  return row!
}

beforeEach(() => {
  fileListMock.current = { files: [], loading: false, loadError: null }
  tabSearchMock.results = []
  useAppStore.setState(
    { ...useAppStore.getInitialState(), browserDefaultSearchEngine: null } satisfies AppState,
    true
  )
  Object.assign(window, { api: { quotaRouting: { reserveLaunch: reserveLaunchMock } } })
  reserveLaunchMock.mockClear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
  Object.assign(window, { api: undefined })
})

describe('TabBarCreateEntry quota recommendations', () => {
  it('decorates the recommended agent row and launches it with the displayed model', () => {
    const onLaunchAgent = vi.fn()
    renderEntry({
      onLaunchAgent,
      quotaRecommendations: recommendations(
        [
          TOP_DEVIN,
          candidate({
            candidateId: 'codex:deep',
            agent: 'codex',
            poolId: 'codex_pool',
            eligible: false,
            skipReasons: ['pool_cooldown'],
            summary: 'subscription · cooling down'
          })
        ],
        'devin:sub'
      )
    })
    setQuery('devin')

    const devinRow = agentRow('Devin')
    expect(devinRow.textContent).toContain('Recommended')
    expect(devinRow.textContent).toContain('deepseek-v4.1-flash')
    expect(devinRow.textContent).toContain('subscription · 67% left')

    act(() => devinRow.click())

    expect(onLaunchAgent).toHaveBeenCalledWith('devin', 'deepseek-v4.1-flash')
    expect(reserveLaunchMock).toHaveBeenCalledWith('devin_pool')
  })

  it('submits the recommended agent with its model on Enter', () => {
    const onLaunchAgent = vi.fn()
    renderEntry({
      onLaunchAgent,
      quotaRecommendations: recommendations([TOP_DEVIN], 'devin:sub')
    })
    setQuery('devin')

    // The agent row ranks first, so the default selection submits it.
    expect(agentRow('Devin').getAttribute('aria-selected')).toBe('true')
    submit()

    expect(onLaunchAgent).toHaveBeenCalledWith('devin', 'deepseek-v4.1-flash')
  })

  it('launches a non-recommended agent without a model override', () => {
    const onLaunchAgent = vi.fn()
    renderEntry({
      onLaunchAgent,
      quotaRecommendations: recommendations([TOP_DEVIN], 'devin:sub')
    })
    setQuery('codex')

    const codexRow = agentRow('Codex')
    expect(codexRow.textContent).not.toContain('Recommended')

    act(() => codexRow.click())

    expect(onLaunchAgent).toHaveBeenCalledWith('codex')
  })

  it('clears the typed query when the worktree changes', () => {
    renderEntry({ quotaRecommendations: recommendations([TOP_DEVIN], 'devin:sub') })
    setQuery('devin')
    expect(container.querySelector('input')?.value).toBe('devin')

    renderEntry({ worktreeId: 'wt-2' })

    expect(container.querySelector('input')?.value).toBe('')
  })

  it('surfaces the recommendation basis on the selected row without moving focus', () => {
    renderEntry({
      onLaunchAgent: vi.fn(),
      quotaRecommendations: recommendations([TOP_DEVIN], 'devin:sub')
    })
    setQuery('devin')

    const input = container.querySelector('input')
    act(() => input?.focus())
    const devinRow = agentRow('Devin')
    expect(devinRow.getAttribute('aria-selected')).toBe('true')

    // Keyboard selection forces the Radix tooltip open; it must not steal input focus.
    expect(document.body.textContent).toContain('devin_pool')
    expect(document.activeElement).toBe(input)
  })

  it('drops the model override when the displayed P0 rescue already expired', () => {
    const onLaunchAgent = vi.fn()
    const expired = candidate({
      candidateId: 'devin:sub',
      agent: 'devin',
      modelId: 'deepseek-v4.1-flash',
      priority: {
        level: 'P0',
        windowMinutes: 300,
        resetsAt: Date.now(),
        effectiveRemainingPercent: 90,
        validUntil: Date.now() - 1
      }
    })
    renderEntry({
      onLaunchAgent,
      quotaRecommendations: recommendations([expired], 'devin:sub')
    })
    setQuery('devin')

    act(() => agentRow('Devin').click())

    expect(onLaunchAgent).toHaveBeenCalledWith('devin')
    expect(reserveLaunchMock).not.toHaveBeenCalled()
  })
})
