import { agentHookServer } from './server'
import { resolvePaneLiveness, type LivePaneAgentIdentity } from './pane-liveness-probe'
import type { AgentHookPaneLivenessProbe } from '../../shared/agent-hook-pane-identity'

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
export function buildPaneLivenessProbe(deps: {
  getRuntime: () => PaneLivenessRuntime | null | undefined
  getStore: () => PaneLivenessStore | null | undefined
}): AgentHookPaneLivenessProbe {
  return (paneKey) => {
    const store = deps.getStore()
    return resolvePaneLiveness({
      paneKey,
      getLivePane: (key) => {
        // Why undefined (not null) with no runtime: the question is unasked, which the probe must
        // report as silent doubt rather than as "this pane has no PTY".
        const runtime = deps.getRuntime()
        return runtime ? runtime.getLivePaneAgentIdentity(key) : undefined
      },
      // Why null (not false) without a store: the question is unanswered, and an unanswered
      // question must never reject a hook.
      hasPersistedTab: (tabId) => (store ? store.getWorktreeIdForTab(tabId) !== undefined : null)
    })
  }
}

/** Install the probe built by {@link buildPaneLivenessProbe} on the listener singleton. */
export function installPaneLivenessProbe(deps: {
  getRuntime: () => PaneLivenessRuntime | null | undefined
  getStore: () => PaneLivenessStore | null | undefined
}): void {
  agentHookServer.setPaneLivenessProbe(buildPaneLivenessProbe(deps))
}
