import type { AgentHookPaneLiveness } from '../../shared/agent-hook-pane-identity'
import { parsePaneKey } from '../../shared/stable-pane-id'

export type LivePaneAgentIdentity = {
  launchToken?: string | null
  worktreeId?: string
}

/**
 * Answer for one pane key, from this runtime's own knowledge.
 *
 * `getLivePane` answers a connected PTY holding the pane (null when none does). `hasPersistedTab`
 * answers whether the pane's tab is part of this Orca's session, and null while that question
 * cannot be answered (no store yet), which keeps the answer `unknown` instead of absent.
 */
export function resolvePaneLiveness(args: {
  paneKey: string
  getLivePane: (paneKey: string) => LivePaneAgentIdentity | null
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
  const persistedTab = args.hasPersistedTab(parsed.tabId)
  if (persistedTab === null) {
    return { presence: 'unknown' }
  }
  // Why a persisted tab is doubt, not liveness: a tab in the session is either a pane the renderer
  // has not reattached yet or one whose process died while Orca was down. The layout is history, so
  // it can never attest a live PTY; only absence from BOTH the runtime and the session is proof that
  // nothing here can render the pane.
  return persistedTab ? { presence: 'unknown' } : { presence: 'absent' }
}
