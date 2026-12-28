import type { AgentStatusClearIpcPayload } from '../shared/agent-status-types'

/**
 * Pane whose synthetic spinner a hook-status clear retires, or null to leave every spinner
 * running. Connection-scoped transient clears carry no pane key on purpose: losing an SSH
 * transport is not evidence that the remote PTY stopped working, so they must not idle it.
 */
export function getSyntheticTitleSpinnerPaneKeyToStop(
  clear: AgentStatusClearIpcPayload
): string | null {
  return 'paneKey' in clear ? clear.paneKey : null
}

export type SyntheticTitleSpinnerEntry<TProfile> = {
  frame: number
  profile: TProfile
}

export type SyntheticTitleSpinnerTick<TProfile> = {
  paneKey: string
  ptyId: string
  frame: number
  profile: TProfile
}

export function advanceSyntheticTitleSpinnerEntries<
  TProfile,
  TEntry extends SyntheticTitleSpinnerEntry<TProfile> = SyntheticTitleSpinnerEntry<TProfile>
>(args: {
  entries: Map<string, TEntry>
  frameCount: number
  getPtyIdForPaneKey: (paneKey: string) => string | null | undefined
  /** Called before an unmapped entry is dropped so the owner can retire its side state. */
  onDrop?: (paneKey: string, entry: TEntry) => void
}): SyntheticTitleSpinnerTick<TProfile>[] {
  if (args.frameCount <= 0) {
    return []
  }

  const ticks: SyntheticTitleSpinnerTick<TProfile>[] = []
  for (const [paneKey, entry] of args.entries) {
    const ptyId = args.getPtyIdForPaneKey(paneKey)
    if (!ptyId) {
      args.onDrop?.(paneKey, entry)
      args.entries.delete(paneKey)
      continue
    }
    entry.frame = (entry.frame + 1) % args.frameCount
    ticks.push({ paneKey, ptyId, frame: entry.frame, profile: entry.profile })
  }
  return ticks
}
