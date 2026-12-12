// @vitest-environment happy-dom

import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { AppState } from '@/store/types'
import type {
  PoolRuntimeSnapshot,
  RankedCandidate
} from '../../../../shared/agent-quota-routing-types'
import { indexQuotaRecommendations } from '@/hooks/useQuotaRoutingRecommendation'
import type { IndexedQuotaRecommendations } from '@/hooks/useQuotaRoutingRecommendation'

const { launchAgentInNewTabMock, useDetectedAgentsMock, reserveLaunchMock, shortcutLabelMock } =
  vi.hoisted(() => {
    const shortcutLabelMock: { current: string | null } = { current: null }
    return {
      launchAgentInNewTabMock: vi.fn((_args: unknown) => null),
      useDetectedAgentsMock: vi.fn(() => ({ detectedIds: ['devin', 'codex'] })),
      reserveLaunchMock: vi.fn(() => Promise.resolve()),
      shortcutLabelMock
    }
  })

vi.mock('@/hooks/useDetectedAgents', () => ({
  useDetectedAgents: useDetectedAgentsMock
}))

vi.mock('@/hooks/useAgentDetectionTarget', () => ({
  useAgentDetectionTargetForWorktree: () => undefined
}))

vi.mock('@/hooks/useShortcutLabel', () => ({
  useOptionalShortcutLabel: () => shortcutLabelMock.current
}))

vi.mock('@/lib/agent-catalog', async () => {
  const ReactActual = await vi.importActual<typeof React>('react')
  return {
    getAgentCatalog: () => [
      { id: 'devin', label: 'Devin' },
      { id: 'codex', label: 'Codex' }
    ],
    AgentIcon: ({ agent }: { agent: string }) => ReactActual.createElement('span', null, agent)
  }
})

vi.mock('@/components/ui/dropdown-menu', async () => {
  const ReactActual = await vi.importActual<typeof React>('react')
  return {
    DropdownMenuItem: ({
      children,
      onSelect,
      ...props
    }: {
      children: React.ReactNode
      onSelect?: () => void
    }) =>
      ReactActual.createElement(
        'div',
        { ...props, role: 'menuitem', onClick: () => onSelect?.() },
        children
      ),
    DropdownMenuShortcut: ({ children }: { children: React.ReactNode }) =>
      ReactActual.createElement('span', null, children)
  }
})

vi.mock('@/i18n/i18n', () => ({
  translate: (_key: string, fallback: string, values?: Record<string, string>) =>
    Object.entries(values ?? {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, value),
      fallback
    )
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), message: vi.fn() }
}))

vi.mock('@/lib/launch-agent-in-new-tab', () => ({
  launchAgentInNewTab: launchAgentInNewTabMock
}))

import { QuickLaunchAgentMenuItems } from './QuickLaunchButton'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let container: HTMLDivElement
let root: Root

/** `getInitialState().settings` is a partial snapshot, so the merge needs the store's own type. */
function stateWithSettings(overrides: Partial<AppState['settings']>): AppState {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: see the doc comment above.
  return {
    ...useAppStore.getInitialState(),
    settings: { ...useAppStore.getInitialState().settings, ...overrides }
  } as AppState
}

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

function renderItems(quotaRecommendations?: IndexedQuotaRecommendations | null): void {
  act(() => {
    root.render(
      <TooltipProvider>
        <QuickLaunchAgentMenuItems
          worktreeId="wt"
          groupId="g"
          onFocusTerminal={vi.fn()}
          {...(quotaRecommendations !== undefined ? { quotaRecommendations } : {})}
        />
      </TooltipProvider>
    )
  })
}

function agentRow(label: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
    el.textContent?.includes(label)
  )
  expect(row, `agent row for ${label}`).toBeDefined()
  return row!
}

beforeEach(() => {
  useDetectedAgentsMock.mockClear()
  launchAgentInNewTabMock.mockClear()
  useAppStore.setState(stateWithSettings({ defaultTuiAgent: null, disabledTuiAgents: [] }), true)
  Object.assign(window, { api: { quotaRouting: { reserveLaunch: reserveLaunchMock } } })
  reserveLaunchMock.mockClear()
  shortcutLabelMock.current = null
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

describe('QuickLaunchAgentMenuItems quota recommendations', () => {
  it('badges the recommended row and launches it with the displayed model', () => {
    renderItems(recommendations([TOP_DEVIN], 'devin:sub'))

    const devinRow = agentRow('Devin')
    expect(devinRow.textContent).toContain('Recommended')
    expect(devinRow.textContent).toContain('deepseek-v4.1-flash')
    expect(devinRow.textContent).toContain('subscription · 67% left')
    // The Radix tooltip replaces the native title so hover never double-prompts.
    expect(devinRow.getAttribute('title')).toBeNull()
    expect(devinRow.getAttribute('aria-description')).toContain('devin_pool')

    act(() => devinRow.click())

    expect(launchAgentInNewTabMock).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'devin', model: 'deepseek-v4.1-flash' })
    )
    expect(reserveLaunchMock).toHaveBeenCalledWith('devin_pool')
  })

  it('launches a plain row without a model override', () => {
    renderItems(recommendations([TOP_DEVIN], 'devin:sub'))

    const codexRow = agentRow('Codex')
    expect(codexRow.getAttribute('title')).toBe('Launch Codex in a new terminal')
    act(() => codexRow.click())

    expect(launchAgentInNewTabMock).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'codex' })
    )
    expect(launchAgentInNewTabMock.mock.calls[0][0]).not.toHaveProperty('model')
  })

  it('keeps the default-agent shortcut on the recommended row', () => {
    shortcutLabelMock.current = '⌘⇧T'
    useAppStore.setState(
      stateWithSettings({ defaultTuiAgent: 'devin', disabledTuiAgents: [] }),
      true
    )
    renderItems(recommendations([TOP_DEVIN], 'devin:sub'))

    expect(agentRow('Devin').textContent).toContain('⌘⇧T')
  })

  it('renders no recommendation chrome without a snapshot', () => {
    renderItems(null)

    expect(container.textContent).not.toContain('Recommended')
    act(() => agentRow('Devin').click())
    expect(launchAgentInNewTabMock.mock.calls[0][0]).not.toHaveProperty('model')
  })
})
