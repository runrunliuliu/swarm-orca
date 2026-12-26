import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { BotLaunchTarget } from './bot-launch-target'

export type BotSessionRestartResult =
  | { status: 'restarted'; tab: TerminalTab }
  | { status: 'aborted' }
  | { status: 'unavailable'; target: Extract<BotLaunchTarget, { kind: 'unavailable' }> }
  | { status: 'failed' }

export type BotSessionRestartDeps = {
  /** Resolves (and reserves, for recommended targets) the next launch target. */
  resolveTarget: () => Promise<BotLaunchTarget>
  /** Pre-kill hook: persist whatever the v1.1 task layer needs; v1.0 records metadata. */
  snapshot: (tab: TerminalTab | undefined) => void | Promise<void>
  stopTab: (tabId: string) => void
  launch: (target: BotLaunchTarget) => Promise<TerminalTab | null>
  /** Releases the pool reservation a resolved recommended target holds when the
   *  restart aborts before the launch completes. */
  releaseTarget?: (target: BotLaunchTarget) => void
}

/**
 * Safe restart ordering: validate the next target first, snapshot the outgoing
 * session, only then stop the old PTY and launch the replacement. A cancelled
 * or unavailable target never touches the running process.
 */
export async function runBotSessionRestart(args: {
  tabId: string
  tab?: TerminalTab
  deps: BotSessionRestartDeps
}): Promise<BotSessionRestartResult> {
  const { tabId, tab, deps } = args
  const target = await deps.resolveTarget()
  if (target.kind === 'unavailable') {
    return { status: 'unavailable', target }
  }
  try {
    await deps.snapshot(tab)
    deps.stopTab(tabId)
    const launched = await deps.launch(target)
    if (!launched) {
      return { status: 'failed' }
    }
    return { status: 'restarted', tab: launched }
  } catch (error) {
    deps.releaseTarget?.(target)
    throw error
  }
}
