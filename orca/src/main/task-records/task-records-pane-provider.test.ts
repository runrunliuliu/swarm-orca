import { describe, expect, it } from 'vitest'
import type { TerminalTab } from '../../shared/terminal-tab-types'
import type { TuiAgent } from '../../shared/tui-agent'
import type { WorkspaceSessionState } from '../../shared/workspace-session-state-types'
import { usageProviderForPaneKey } from './task-records-pane-provider'

const WORKTREE_ID = 'repo-1::/repo/feature'
const LEAF_ID = '11111111-1111-4111-8111-111111111111'

function tab(id: string, launchAgent?: TuiAgent): TerminalTab {
  return {
    id,
    ptyId: null,
    worktreeId: WORKTREE_ID,
    title: id,
    customTitle: null,
    color: null,
    sortOrder: 0,
    createdAt: 1_000,
    ...(launchAgent ? { launchAgent } : {})
  }
}

/** One session partition holding exactly the tabs a case needs. */
function partitions(tabs: TerminalTab[]): WorkspaceSessionState[] {
  return [
    {
      activeRepoId: null,
      activeWorktreeId: WORKTREE_ID,
      activeTabId: tabs[0]?.id ?? null,
      tabsByWorktree: { [WORKTREE_ID]: tabs },
      terminalLayoutsByTabId: {}
    }
  ]
}

function provider(tabId: string, launchAgent?: TuiAgent): string | undefined {
  return usageProviderForPaneKey(partitions([tab(tabId, launchAgent)]), `${tabId}:${LEAF_ID}`)
}

describe('usage provider for a pane key', () => {
  it('resolves the launch agent of the requested pane across partitions', () => {
    const sessions = [...partitions([tab('tab-1', 'pi')]), ...partitions([tab('tab-2', 'codex-ark')])]
    expect(usageProviderForPaneKey(sessions, `tab-2:${LEAF_ID}`)).toBe('codex')
  })

  it('refuses to guess for an agent it has no usage store for', () => {
    expect(provider('tab-1', 'gemini')).toBeUndefined()
    expect(provider('tab-1', 'cursor')).toBeUndefined()
    // A hand-started agent has no `launchAgent`, so there is nothing to attribute.
    expect(provider('tab-1')).toBeUndefined()
  })

  it('returns undefined for a pane key it cannot parse or find', () => {
    const sessions = partitions([tab('tab-1', 'pi')])
    expect(usageProviderForPaneKey(sessions, 'nope')).toBeUndefined()
    expect(usageProviderForPaneKey(sessions, `tab-9:${LEAF_ID}`)).toBeUndefined()
  })
})
