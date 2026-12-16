import { rendererOwnedAgentStatusQuietDelay } from '@/components/terminal-pane/renderer-owned-agent-status-registry'
import { observeAgentHookCompletionForNotification } from '@/hooks/agent-hook-completion-notifications'
import type { RuntimeMobileSessionTabsResult } from '../../../../shared/runtime-types'
import { normalizeTurnCompletedAtField } from '../../../../shared/agent-status-field-normalization'
import { pickParsedAgentStatusPayload } from '../../../../shared/agent-status-types'
import { useAppStore } from '../../store'
import { getRemoteRuntimePtyEnvironmentId, toRemoteRuntimePtyId } from '../runtime-terminal-stream'
import {
  hostAgentStatusEndsClientTurn,
  isClientOwnedAgentStatus,
  remapHostAgentStatus
} from './agent-status-primitives'
import type { HostSessionMirrorPatchFrame } from './mirror-settle'
import { latestSessionTabsSnapshotByWorktree } from './state'
import { sessionTabsFreshnessKey } from './tracking'

/** Finish a contested host completion even if the host has no further changes to publish. */
export function scheduleMirroredCompletionSettles(
  snapshots: readonly RuntimeMobileSessionTabsResult[],
  frames: readonly HostSessionMirrorPatchFrame[],
  allowCompletionNotification = false
): void {
  const snapshotsByWorktree = new Map<string, RuntimeMobileSessionTabsResult[]>()
  for (const snapshot of snapshots) {
    const entries = snapshotsByWorktree.get(snapshot.worktree) ?? []
    entries.push(snapshot)
    snapshotsByWorktree.set(snapshot.worktree, entries)
  }
  for (const { environmentId, worktreeId, decision } of frames) {
    if (!decision.apply) {
      continue
    }
    const key = sessionTabsFreshnessKey(environmentId, worktreeId)
    const publication = latestSessionTabsSnapshotByWorktree.get(key)
    if (!publication) {
      continue
    }
    const snapshot = snapshotsByWorktree
      .get(worktreeId)
      ?.findLast(
        (entry) =>
          entry.publicationEpoch === publication.publicationEpoch &&
          entry.snapshotVersion === publication.snapshotVersion
      )
    if (!snapshot) {
      continue
    }
    const state = useAppStore.getState()
    for (const surface of snapshot.tabs) {
      if (surface.type !== 'terminal') {
        continue
      }
      const host = remapHostAgentStatus(surface)
      if (!host?.tabId || !hostAgentStatusEndsClientTurn(host)) {
        continue
      }
      const { paneKey, tabId } = host
      const ptyId = state.terminalLayoutsByTabId[tabId]?.ptyIdsByLeafId?.[surface.leafId]
      const client = state.agentStatusByPaneKey[paneKey]
      if (
        !isClientOwnedAgentStatus(paneKey, client) ||
        client.state !== 'working' ||
        !ptyId ||
        getRemoteRuntimePtyEnvironmentId(ptyId) !== environmentId ||
        (surface.status === 'ready' &&
          ptyId !== toRemoteRuntimePtyId(surface.terminal, environmentId))
      ) {
        continue
      }
      const settleWorktreeId = host.worktreeId ?? snapshot.worktree
      const turnCompletedAt = normalizeTurnCompletedAtField(surface.turnCompletedAt, host.state)
      const completed = {
        ...host,
        worktreeId: settleWorktreeId,
        connectionId: host.connectionId === undefined ? environmentId : host.connectionId,
        mirroredEvidenceReceivedAt: Date.now()
      }
      const settle = (): void => {
        // A newer host frame, rebind, or client turn invalidates the candidate.
        if (latestSessionTabsSnapshotByWorktree.get(key) !== publication) {
          return
        }
        const current = useAppStore.getState()
        const entry = current.agentStatusByPaneKey[paneKey]
        if (
          entry?.state !== 'working' ||
          entry.mirroredEvidenceReceivedAt !== undefined ||
          entry.stateStartedAt !== client.stateStartedAt ||
          entry.prompt !== client.prompt ||
          entry.agentType !== client.agentType ||
          current.terminalLayoutsByTabId[tabId]?.ptyIdsByLeafId?.[surface.leafId] !== ptyId
        ) {
          return
        }
        const remaining = rendererOwnedAgentStatusQuietDelay(paneKey, environmentId)
        if (remaining > 0) {
          setTimeout(settle, remaining)
          return
        }
        useAppStore.setState({
          agentStatusByPaneKey: { ...current.agentStatusByPaneKey, [paneKey]: completed },
          agentStatusEpoch: current.agentStatusEpoch + 1,
          sortEpoch: current.sortEpoch + 1
        })
        useAppStore.getState().scheduleAgentStatusFreshness()
        if (allowCompletionNotification) {
          observeAgentHookCompletionForNotification({
            paneKey,
            worktreeId: settleWorktreeId,
            payload: {
              ...pickParsedAgentStatusPayload({
                ...completed,
                ...(turnCompletedAt !== undefined ? { turnCompletedAt } : {})
              }),
              stateStartedAt: completed.stateStartedAt
            }
          })
        }
      }
      setTimeout(settle, rendererOwnedAgentStatusQuietDelay(paneKey, environmentId))
    }
  }
}
