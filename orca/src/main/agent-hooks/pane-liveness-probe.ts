import type { AgentHookPaneLiveness } from '../../shared/agent-hook-pane-identity'
import { parsePaneKey } from '../../shared/stable-pane-id'

export type LivePaneAgentIdentity = {
  launchToken?: string | null
  worktreeId?: string
}

/**
 * Answer for one pane key, from this runtime's own knowledge.
 *
 * `getLivePane` answers a connected PTY holding the pane (null when none does), and `undefined`
 * when this process has no runtime to ask yet — the startup window, which must stay silent doubt.
 * `hasPersistedTab` answers whether the pane's tab is part of this Orca's session, and null while
 * that question cannot be answered (no store yet).
 */
export function resolvePaneLiveness(args: {
  paneKey: string
  getLivePane: (paneKey: string) => LivePaneAgentIdentity | null | undefined
  hasPersistedTab: (tabId: string) => boolean | null
}): AgentHookPaneLiveness {
  const parsed = parsePaneKey(args.paneKey)
  // Why: a legacy numeric pane key maps to no durable tab, so there is nothing to contradict.
  if (!parsed) {
    return { presence: 'unknown' }
  }
  const live = args.getLivePane(args.paneKey)
  if (live) {
    return {
      presence: 'live',
      ...(live.launchToken ? { launchToken: live.launchToken } : {}),
      ...(live.worktreeId ? { worktreeId: live.worktreeId } : {})
    }
  }
  // Why silent: before the runtime exists there is nothing to ask, so this is the startup window
  // itself rather than a fact about the pane. It must not read as evidence either way.
  if (live === undefined) {
    return { presence: 'unknown' }
  }
  const persistedTab = args.hasPersistedTab(parsed.tabId)
  if (persistedTab === null) {
    return { presence: 'unknown' }
  }
  // Why not live: the layout is history. It can name a pane the renderer has not reattached yet OR
  // one whose process died while Orca was down, and this issue is precisely that a self-consistent
  // historical identity can still be a dead pane. The row still lands, but visibly unconfirmed.
  if (persistedTab) {
    return { presence: 'unconfirmed', reason: 'tab_without_live_pty' }
  }
  // Why only absence from BOTH: that is the one answer that proves nothing here can render the pane.
  return { presence: 'absent' }
}
