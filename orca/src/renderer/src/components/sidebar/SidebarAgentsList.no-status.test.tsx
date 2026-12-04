// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import { applyWebSessionTabsSnapshot } from '@/runtime/web-session-tabs-sync'
import {
  ENV,
  NOW,
  LEAF_ID,
  makeSnapshot,
  makeState,
  resetWebSessionTabsSyncTestState
} from '@/runtime/web-session-tabs-sync-test-harness'
import SidebarAgentsList from './SidebarAgentsList'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('renders a missing-status host pane through the real sidebar pipeline and removes it on close', () => {
  resetWebSessionTabsSyncTestState()
  vi.stubGlobal('api', { ui: { set: vi.fn().mockResolvedValue(undefined) } })
  const initial = makeState()
  const patch = applyWebSessionTabsSnapshot(
    initial,
    makeSnapshot([
      {
        type: 'terminal',
        id: 'surface-1',
        parentTabId: 'host-tab',
        leafId: LEAF_ID,
        title: 'Review changes',
        status: 'ready',
        terminal: 'term-1',
        launchAgent: 'trae',
        isActive: true
      }
    ]),
    ENV,
    NOW
  )
  useAppStore.setState({
    ...initial,
    ...patch,
    agentsVisibleHostIds: null,
    agentsFilterRepoIds: [],
    agentsCompactMode: false,
    agentsShowSearch: false,
    agentStatusByPaneKey: {},
    retainedAgentsByPaneKey: {}
  })
  const view = render(
    <TooltipProvider>
      <SidebarAgentsList
        readFilter="all"
        setReadFilter={vi.fn()}
        groupBy="none"
        setGroupBy={vi.fn()}
        query=""
        setQuery={vi.fn()}
      />
    </TooltipProvider>
  )
  expect(view.getByText('Review changes')).toBeTruthy()
  expect(view.getByText('No status reported')).toBeTruthy()
  expect(view.getByLabelText('No status reported')).toBeTruthy()
  expect(useAppStore.getState().agentStatusByPaneKey).toEqual({})
  act(() => {
    useAppStore.setState(
      applyWebSessionTabsSnapshot({ ...initial, ...patch }, makeSnapshot([]), ENV, NOW)
    )
  })
  expect(view.queryByText('Review changes')).toBeNull()
})
