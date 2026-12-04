import { agentHookServer } from './server'
import { resolvePaneLiveness, type LivePaneAgentIdentity } from './pane-liveness-probe'

/** The slice of the terminal runtime the probe reads; structural so both hosts satisfy it. */
export type PaneLivenessRuntime = {
  getLivePaneAgentIdentity(paneKey: string): LivePaneAgentIdentity | null
}

/** The slice of the store the probe reads. */
export type PaneLivenessStore = {
  getWorktreeIdForTab(tabId: string): string | undefined
}

/**
 * Hand the hook listener this host's pane knowledge.
 *
 * Both hosts read through getters because the listener binds before the runtime (and, on the
 * desktop, before the first window) exists; a snapshot would freeze that "not there yet" answer and
 * turn every later hook into doubt.
 */
export function installPaneLivenessProbe(deps: {
  getRuntime: () => PaneLivenessRuntime | null | undefined
  getStore: () => PaneLivenessStore | null | undefined
}): void {
  agentHookServer.setPaneLivenessProbe((paneKey) => {
    const store = deps.getStore()
    return resolvePaneLiveness({
      paneKey,
      getLivePane: (key) => deps.getRuntime()?.getLivePaneAgentIdentity(key) ?? null,
      // Why null (not false) without a store: the question is unanswered, and an unanswered
      // question must never reject a hook.
      hasPersistedTab: (tabId) => (store ? store.getWorktreeIdForTab(tabId) !== undefined : null)
    })
  })
}
