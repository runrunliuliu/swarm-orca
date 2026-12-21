import {
  AGENT_STATUS_STALE_AFTER_MS,
  type AgentStatusIpcPayload
} from '../../shared/agent-status-types'
import {
  AGENT_STATUS_HOOK_DEGRADATION_CAPABILITY,
  AGENT_STATUS_HOOK_MISSING_ERROR_CODE,
  agentStatusHookDegradationMessage,
  type RuntimeDegradation
} from '../../shared/runtime-types'
import {
  evaluateTraeCliVersionSupport,
  SUPPORTED_TRAE_HOOK_CLI_VERSIONS
} from '../trae/trae-cli-version'
import type { RuntimePtyWorktreeRecord } from './runtime-terminal-state-records'

/**
 * Bounded observation window before a ready agent pane with no live hook row
 * surfaces as a runtime degradation instead of failing silently.
 */
export const AGENT_STATUS_HOOK_MISSING_AFTER_MS = 30_000

function isLiveHookStatusRow(row: AgentStatusIpcPayload, now: number): boolean {
  if (row.restoredUnconfirmed === true || row.providerSessionOnly === true) {
    return false
  }
  // 'owned' structured-host rows stay fresh past the window while the host runs the provider child.
  if (row.structuredHost === 'owned') {
    return true
  }
  const observedAt = row.evidenceObservedAt ?? row.receivedAt
  return now - observedAt <= AGENT_STATUS_STALE_AFTER_MS
}

export function collectRuntimeAgentStatusDegradations(args: {
  ptys: Iterable<RuntimePtyWorktreeRecord>
  statusRows: readonly AgentStatusIpcPayload[]
  getTerminalHandlesForPtyId: (ptyId: string) => readonly string[]
  now?: number
  hookMissingAfterMs?: number
}): RuntimeDegradation[] {
  const now = args.now ?? Date.now()
  const hookMissingAfterMs = args.hookMissingAfterMs ?? AGENT_STATUS_HOOK_MISSING_AFTER_MS

  const livePaneKeys = new Set<string>()
  const liveTerminalHandles = new Set<string>()
  for (const row of args.statusRows) {
    if (!isLiveHookStatusRow(row, now)) {
      continue
    }
    livePaneKeys.add(row.paneKey)
    if (row.terminalHandle) {
      liveTerminalHandles.add(row.terminalHandle)
    }
  }

  const unsupportedTraeVersions = new Set<string>()
  let unsupportedTraePaneCount = 0
  const missingHookCountsByAgent = new Map<string, number>()
  let missingHookPaneCount = 0

  for (const pty of args.ptys) {
    if (!pty.connected || !pty.launchAgent) {
      continue
    }
    if (pty.launchAgent === 'trae' && pty.observedAgentCliVersion !== null) {
      const support = evaluateTraeCliVersionSupport(pty.observedAgentCliVersion)
      if (support.supported === false) {
        unsupportedTraeVersions.add(support.version)
        unsupportedTraePaneCount += 1
      }
    }
    const hasLiveHookRow =
      (pty.paneKey !== null && livePaneKeys.has(pty.paneKey)) ||
      args.getTerminalHandlesForPtyId(pty.ptyId).some((handle) => liveTerminalHandles.has(handle))
    const hasLiveExplicitStatus =
      pty.lastExplicitAgentStatus != null &&
      now - pty.lastExplicitAgentStatus.updatedAt <= AGENT_STATUS_STALE_AFTER_MS
    const hasLiveTitleStatus = pty.lastAgentStatus !== null && pty.lastAgentStatusObservedLive
    if (hasLiveHookRow || hasLiveExplicitStatus || hasLiveTitleStatus) {
      continue
    }
    if (
      pty.launchAgentObservedAtEpochMs !== null &&
      now - pty.launchAgentObservedAtEpochMs >= hookMissingAfterMs
    ) {
      missingHookPaneCount += 1
      missingHookCountsByAgent.set(
        pty.launchAgent,
        (missingHookCountsByAgent.get(pty.launchAgent) ?? 0) + 1
      )
    }
  }

  const degradations: RuntimeDegradation[] = []
  if (unsupportedTraePaneCount > 0) {
    const versions = [...unsupportedTraeVersions].sort().join(', ')
    const detail = `version=${versions}; panes=${unsupportedTraePaneCount}; supported=${SUPPORTED_TRAE_HOOK_CLI_VERSIONS.join(',')}`
    degradations.push({
      code: AGENT_STATUS_HOOK_MISSING_ERROR_CODE,
      capability: AGENT_STATUS_HOOK_DEGRADATION_CAPABILITY,
      reason: 'unsupported_trae_version',
      message: agentStatusHookDegradationMessage('unsupported_trae_version', detail),
      detail
    })
  }
  if (missingHookPaneCount > 0) {
    const agentSummary = [...missingHookCountsByAgent.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([agent, count]) => `${agent}=${count}`)
      .join(', ')
    const windowSec = Math.round(hookMissingAfterMs / 1000)
    const detail = `panes=${missingHookPaneCount} (${agentSummary}); window=${windowSec}s`
    degradations.push({
      code: AGENT_STATUS_HOOK_MISSING_ERROR_CODE,
      capability: AGENT_STATUS_HOOK_DEGRADATION_CAPABILITY,
      reason: 'hook_missing',
      message: agentStatusHookDegradationMessage('hook_missing', detail),
      detail
    })
  }
  return degradations
}
