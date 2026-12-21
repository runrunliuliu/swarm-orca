import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeMobileSessionTerminalClientTab } from '../../../../shared/runtime-types'
import { makePaneKey } from '../../../../shared/stable-pane-id'
import { toWebTerminalSurfaceTabId } from '../../../../shared/terminal-surface-id'
import { buildSanitizedTabsByWorktree } from '@/lib/workspace-session'
import { applyWebSessionTabsSnapshot } from '@/runtime/web-session-tabs-sync'
import {
  ENV,
  WT,
  NOW,
  LEAF_ID,
  SECOND_LEAF_ID,
  makeSnapshot,
  makeState,
  resetWebSessionTabsSyncTestState
} from '@/runtime/web-session-tabs-sync-test-harness'
import { buildActivityEvents, type BuildActivityEventsArgs } from './activity-event-builder'
import { buildAgentPaneThreads } from './activity-thread-builder'
import { appendActivityNoStatusThreads } from './activity-no-status-threads'
import {
  activityThreadRowCopy,
  threadAgentState,
  threadAgentStateLabel
} from './activity-thread-presentation'
import { buildActivityThreadGroups } from './activity-thread-grouping'
import { isClearableActivityThread } from './activity-clear-completed'

vi.mock('@/store', () => ({ useAppStore: { setState: vi.fn() } }))
vi.mock('@/hooks/agent-hook-completion-notifications', () => ({
  observeAgentHookCompletionForNotification: vi.fn()
}))

const TAB = 'host-agent-tab'
const PANE = makePaneKey(toWebTerminalSurfaceTabId(TAB), LEAF_ID)

function surface(
  overrides: Partial<Extract<RuntimeMobileSessionTerminalClientTab, { status: 'ready' }>> = {}
): RuntimeMobileSessionTerminalClientTab {
  return {
    type: 'terminal',
    id: 'surface-1',
    parentTabId: TAB,
    leafId: LEAF_ID,
    title: 'Review changes',
    status: 'ready',
    terminal: 'term-1',
    launchAgent: 'trae',
    isActive: true,
    ...overrides
  }
}

function apply(surfaces: RuntimeMobileSessionTerminalClientTab[], state = makeState()) {
  return { ...state, ...applyWebSessionTabsSnapshot(state, makeSnapshot(surfaces), ENV, NOW) }
}

function project(state: ReturnType<typeof makeState>) {
  const args: BuildActivityEventsArgs = {
    agentStatusByPaneKey: state.agentStatusByPaneKey,
    retainedAgentsByPaneKey: {},
    tabsByWorktree: state.tabsByWorktree,
    unifiedTabsByWorktree: state.unifiedTabsByWorktree,
    worktreeMap: new Map(),
    repoMap: new Map(),
    acknowledgedAgentsByPaneKey: {},
    now: NOW
  }
  return appendActivityNoStatusThreads(buildAgentPaneThreads(buildActivityEvents(args)), args)
}

describe('host-published agent panes without hook status', () => {
  beforeEach(resetWebSessionTabsSyncTestState)

  it('keeps the pane navigable without inventing state, unread activity or history', () => {
    const state = apply([surface()])
    const threads = project(state)
    expect(threads).toHaveLength(1)
    expect(threads[0]).toMatchObject({
      paneKey: PANE,
      paneTitle: 'Review changes',
      agentType: 'trae',
      noStatusEvidence: true,
      currentAgentState: null,
      currentAgentEntry: null,
      latestEvent: null,
      events: [],
      unread: false,
      worktree: { id: WT, hostId: `runtime:${ENV}` }
    })
    expect(state.agentStatusByPaneKey).toEqual({})
    expect(threadAgentState(threads[0])).toBe('unverifiable')
    expect(threadAgentStateLabel(threads[0])).toBe('No status reported')
    expect(activityThreadRowCopy(threads[0]).statusLine).toBe('No status reported')
    expect(isClearableActivityThread(threads[0])).toBe(false)
    expect(buildActivityThreadGroups(threads, 'status')[0].key).toBe('no-evidence')
  })

  it('does not classify a shell or an unbound pending pane as an agent', () => {
    expect(project(apply([surface({ launchAgent: undefined })]))).toEqual([])
    expect(project(apply([{ ...surface(), status: 'pending-handle', terminal: null }]))).toEqual([])
  })

  it('replaces the navigation hint with real hook state when it arrives', () => {
    const initial = apply([surface()])
    const next = apply(
      [
        surface({
          agentStatus: {
            paneKey: makePaneKey(TAB, LEAF_ID),
            state: 'working',
            prompt: 'Review',
            agentType: 'trae',
            updatedAt: NOW,
            stateStartedAt: NOW,
            stateHistory: []
          }
        })
      ],
      initial
    )
    const threads = project(next)
    expect(threads).toHaveLength(1)
    expect(threads[0].noStatusEvidence).toBeUndefined()
    expect(threadAgentState(threads[0])).toBe('working')
    expect(next.tabsByWorktree[WT][0].mirroredAgentPanesWithoutStatus).toEqual([])
  })

  it('lets an existing client status own the pane without a duplicate fallback', () => {
    const state = apply([surface()])
    state.agentStatusByPaneKey = {
      [PANE]: {
        paneKey: PANE,
        state: 'working',
        prompt: 'Review',
        agentType: 'trae',
        updatedAt: NOW,
        stateStartedAt: NOW,
        stateHistory: []
      }
    }
    const threads = project(state)
    expect(threads).toHaveLength(1)
    expect(threads[0].noStatusEvidence).toBeUndefined()
  })

  it('does not let a restoredUnconfirmed residual row hide a ready mirrored agent pane', () => {
    const state = apply([surface()])
    state.agentStatusByPaneKey = {
      [PANE]: {
        paneKey: PANE,
        state: 'working',
        prompt: 'Old session',
        agentType: 'trae',
        updatedAt: NOW - 1_000,
        stateStartedAt: NOW - 1_000,
        stateHistory: [],
        restoredUnconfirmed: true
      }
    }
    const threads = project(state)
    expect(threads).toHaveLength(1)
    expect(threads[0].noStatusEvidence).toBe(true)
    expect(threadAgentState(threads[0])).toBe('unverifiable')
  })

  it('preserves per-leaf identity in split tabs without labelling a shell sibling', () => {
    const second = surface({
      id: 'surface-2',
      leafId: SECOND_LEAF_ID,
      terminal: 'term-2',
      title: 'Second agent',
      launchAgent: 'codex',
      isActive: false
    })
    const threads = project(apply([surface(), second]))
    expect(threads.map((thread) => [thread.paneKey, thread.agentType])).toEqual([
      [PANE, 'trae'],
      [makePaneKey(toWebTerminalSurfaceTabId(TAB), SECOND_LEAF_ID), 'codex']
    ])
    expect(project(apply([surface({ launchAgent: undefined }), second]))).toHaveLength(1)
  })

  it('removes hints when readiness, agent identity or the pane disappears', () => {
    const initial = apply([surface()])
    expect(
      project(apply([{ ...surface(), status: 'pending-handle', terminal: null }], initial))
    ).toEqual([])
    expect(project(apply([surface({ launchAgent: undefined })], initial))).toEqual([])
    expect(project(apply([], initial))).toEqual([])
  })

  it('never persists navigation hints as evidence for a later session', () => {
    const state = apply([surface()])
    const sanitized = buildSanitizedTabsByWorktree(state.tabsByWorktree)
    expect(sanitized[WT][0].mirroredAgentPanesWithoutStatus).toBeUndefined()
    expect(project({ ...state, tabsByWorktree: sanitized })).toEqual([])
  })

  it('reuses identical mirrored tabs but detects a hint changing', () => {
    const initial = apply([surface()])
    expect(apply([surface()], initial).tabsByWorktree[WT]).toBe(initial.tabsByWorktree[WT])
    expect(apply([surface({ launchAgent: undefined })], initial).tabsByWorktree[WT]).not.toBe(
      initial.tabsByWorktree[WT]
    )
  })
})
