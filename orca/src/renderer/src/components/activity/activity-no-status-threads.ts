import { makePaneKey } from '../../../../shared/stable-pane-id'
import type { BuildActivityEventsArgs } from './activity-event-builder'
import {
  buildActivityTabHostIndex,
  resolveActivityEventOwner,
  type ActivityEventOwner
} from './activity-event-builder-context'
import type { AgentPaneThread } from './activity-thread-types'

/** Keep host-published agent panes navigable without inventing status or turn history. */
export function appendActivityNoStatusThreads(
  threads: AgentPaneThread[],
  args: BuildActivityEventsArgs
): AgentPaneThread[] {
  const represented = new Set(threads.map((thread) => thread.paneKey))
  const hostIndex = buildActivityTabHostIndex(args.unifiedTabsByWorktree)
  const ownerCache = new Map<string, ActivityEventOwner>()
  const missing: AgentPaneThread[] = []
  for (const [worktreeId, tabs] of Object.entries(args.tabsByWorktree)) {
    for (const tab of tabs) {
      for (const pane of tab.mirroredAgentPanesWithoutStatus ?? []) {
        const paneKey = makePaneKey(tab.id, pane.leafId)
        // A real client status (including one hidden by Clear completed) still owns its pane,
        // while an unconfirmed hydrated residual row must not hide a ready agent pane.
        const existingStatus = args.agentStatusByPaneKey[paneKey]
        if (represented.has(paneKey) || (existingStatus && existingStatus.restoredUnconfirmed !== true)) {
          continue
        }
        const { worktree, repo } = resolveActivityEventOwner(
          args,
          { worktreeId, tab },
          {},
          pane.ptyId,
          hostIndex,
          ownerCache
        )
        represented.add(paneKey)
        missing.push({
          paneKey,
          paneTitle: tab.customTitle ?? pane.title,
          tab,
          worktree,
          repo,
          agentType: pane.agent,
          noStatusEvidence: true,
          currentAgentState: null,
          currentAgentEntry: null,
          responsePreview: '',
          latestTimestamp: tab.createdAt,
          latestEvent: null,
          events: [],
          unread: false
        })
      }
    }
  }
  return missing.length ? [...threads, ...missing] : threads
}
