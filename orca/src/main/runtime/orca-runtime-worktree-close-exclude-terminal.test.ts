import { describe, expect, it, vi } from 'vitest'
import { makePaneKey } from '../../shared/stable-pane-id'
import type { RuntimeLeafRecord } from './runtime-terminal-state-records'
import {
  CANARY_INCARNATION_ID,
  CANARY_LEAF_ID,
  CANARY_PTY_ID,
  CANARY_TAB_ID,
  createHarness,
  INCARNATION_ID,
  LEAF_ID,
  OTHER_WORKTREE_ID,
  PTY_ID,
  REPO_ID,
  TAB_ID,
  WORKTREE_ID,
  WORKTREE_PATH,
  type CloseContinuityHarness
} from './__fixtures__/orca-runtime-terminal-close-continuity-fixtures'

function leafHandle(
  runtime: CloseContinuityHarness['runtime'],
  tabId: string,
  leafId: string
): string {
  const leaf = [...runtime['leaves'].values()].find(
    (candidate) => candidate.tabId === tabId && candidate.leafId === leafId
  ) as RuntimeLeafRecord | undefined
  if (!leaf) {
    throw new Error(`fixture leaf missing: ${tabId}/${leafId}`)
  }
  return runtime['issueHandle'](leaf)
}

// The continuity store registers a repo but no resolvable worktree inventory;
// selector resolution itself is covered by resolveWorktreeSelector's own tests.
function stubWorktreeResolution(runtime: CloseContinuityHarness['runtime']): void {
  vi.spyOn(
    runtime as unknown as {
      resolveWorktreeSelector: (selector: string) => Promise<unknown>
    },
    'resolveWorktreeSelector'
  ).mockResolvedValue({ id: WORKTREE_ID, repoId: REPO_ID, path: WORKTREE_PATH })
}

describe('closeTerminalsForWorktree excludeTerminal (#808)', () => {
  it('keeps the excluded terminal tab and PTY while closing the rest', async () => {
    const harness = createHarness({
      includeCanary: true,
      publishMobileSurface: true,
      registerPtyBacked: true
    })
    const { runtime } = harness
    const selfHandle = leafHandle(runtime, TAB_ID, LEAF_ID)
    stubWorktreeResolution(runtime)
    harness.setCloseTerminalTabAction(() => {})
    harness.setVerifiedStopResult(true)
    harness.setStopAndWaitAction((stoppingPtyId) => {
      runtime.onPtyExit(stoppingPtyId, 0)
    })
    harness.editSession((session) => ({
      ...session,
      sleepingAgentSessionsByPaneKey: {
        ...session.sleepingAgentSessionsByPaneKey,
        [makePaneKey(TAB_ID, LEAF_ID)]: { worktreeId: WORKTREE_ID } as never,
        [makePaneKey(CANARY_TAB_ID, CANARY_LEAF_ID)]: { worktreeId: WORKTREE_ID } as never
      }
    }))

    const result = await runtime.closeTerminalsForWorktree(`id:${WORKTREE_ID}`, {
      excludeTerminal: selfHandle
    })

    expect(result).toMatchObject({
      closed: 1,
      stopped: 1,
      retiredSurfaces: true,
      excludedTerminal: selfHandle
    })
    expect(harness.stopAndWait).toHaveBeenCalledWith(CANARY_PTY_ID)
    expect(harness.stopAndWait).not.toHaveBeenCalledWith(PTY_ID)
    const session = harness.getSession()
    expect(session.tabsByWorktree[WORKTREE_ID]?.map((tab) => tab.id)).toEqual([TAB_ID])
    expect(session.terminalPtyIncarnationsByPaneKey).toEqual({
      [makePaneKey(TAB_ID, LEAF_ID)]: INCARNATION_ID
    })
    expect(Object.keys(session.sleepingAgentSessionsByPaneKey ?? {})).toEqual([
      makePaneKey(TAB_ID, LEAF_ID)
    ])
  })

  it('rejects an unknown or stale excludeTerminal instead of closing everything', async () => {
    const harness = createHarness({
      includeCanary: true,
      publishMobileSurface: true,
      registerPtyBacked: true
    })
    const { runtime } = harness
    stubWorktreeResolution(runtime)
    harness.setVerifiedStopResult(true)

    await expect(
      runtime.closeTerminalsForWorktree(`id:${WORKTREE_ID}`, {
        excludeTerminal: 'term_does_not_exist'
      })
    ).rejects.toThrow('terminal_handle_stale')

    expect(harness.stopAndWait).not.toHaveBeenCalled()
    expect(harness.getSession().tabsByWorktree[WORKTREE_ID]).toHaveLength(2)
  })

  it('treats an excludeTerminal owned by another worktree as a no-op', async () => {
    const harness = createHarness({
      includeCanary: true,
      publishMobileSurface: true,
      registerPtyBacked: true
    })
    const { runtime } = harness
    runtime.registerPty('pty-foreign', OTHER_WORKTREE_ID, null)
    const foreignPty = runtime['ptysById'].get('pty-foreign')
    if (!foreignPty) {
      throw new Error('fixture foreign pty missing')
    }
    const foreignHandle = runtime['issuePtyHandle'](foreignPty)
    stubWorktreeResolution(runtime)
    harness.setCloseTerminalTabAction(() => {})
    harness.setVerifiedStopResult(true)
    harness.setStopAndWaitAction((stoppingPtyId) => {
      if (stoppingPtyId === CANARY_PTY_ID) {
        runtime.onPtyExit(stoppingPtyId, 0, CANARY_INCARNATION_ID)
      } else {
        runtime.onPtyExit(stoppingPtyId, 0, INCARNATION_ID)
      }
    })

    const result = await runtime.closeTerminalsForWorktree(`id:${WORKTREE_ID}`, {
      excludeTerminal: foreignHandle
    })

    expect(result).toMatchObject({ closed: 2, stopped: 2, retiredSurfaces: true })
    expect(result.excludedTerminal).toBeUndefined()
    expect(harness.getSession().tabsByWorktree[WORKTREE_ID]).toEqual([])
  })
})
