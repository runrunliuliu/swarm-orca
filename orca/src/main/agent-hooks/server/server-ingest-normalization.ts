import { buildSpoolHookBody, type SpoolRecord } from '../../../shared/agent-hook-spool'
import {
  judgeAgentHookPaneIdentity,
  type AgentHookPaneLiveness
} from '../../../shared/agent-hook-pane-identity'
import { track } from '../../telemetry/client'
import { UNCONFIRMED_PANE_IDENTITY_WARN_MAX } from './server-constants'
import { normalizeHookPayload } from '../../../shared/agent-hook-listener'
import { isAgentHookSource, type AgentHookSource } from '../../../shared/agent-hook-relay'
import { isOpenCodeSharedServerPost } from '../../../shared/agent-hook-listener/opencode-session-registry'
import type { NormalizedLocalHook } from './server-types'
import { AgentHookServerOpenCodeBinder } from './server-opencode-binder'

export abstract class AgentHookServerIngestNormalization extends AgentHookServerOpenCodeBinder {
  protected setClaudeBackgroundEvidence(
    paneKey: string,
    hasRunningTask: boolean,
    hasActiveCron: boolean
  ): void {
    if (hasRunningTask) {
      this.state.claudeRunningNonAgentTaskPaneKeys.add(paneKey)
    } else {
      this.state.claudeRunningNonAgentTaskPaneKeys.delete(paneKey)
    }
    if (hasActiveCron) {
      this.state.claudeActiveSessionCronPaneKeys.add(paneKey)
    } else {
      this.state.claudeActiveSessionCronPaneKeys.delete(paneKey)
    }
  }

  protected normalizeLocalHookPayload(source: AgentHookSource, body: unknown): NormalizedLocalHook {
    if (source !== 'claude' || typeof body !== 'object' || body === null) {
      const event = normalizeHookPayload(this.state, source, body, this.env)
      if (
        event &&
        event.hookEventName === 'SessionStart' &&
        isOpenCodeSharedServerPost(source, body)
      ) {
        // Why: a birth just arrived; bind it now instead of waiting out the poll interval.
        this.kickOpenCodeBinder()
      }
      return { event }
    }
    const rawPaneKey = (body as Record<string, unknown>).paneKey
    const paneKey = typeof rawPaneKey === 'string' ? rawPaneKey.trim() : ''
    if (!paneKey) {
      return { event: normalizeHookPayload(this.state, source, body, this.env) }
    }
    const previousRunningTask = this.state.claudeRunningNonAgentTaskPaneKeys.has(paneKey)
    const previousActiveCron = this.state.claudeActiveSessionCronPaneKeys.has(paneKey)
    const event = normalizeHookPayload(this.state, source, body, this.env)
    const nextRunningTask = this.state.claudeRunningNonAgentTaskPaneKeys.has(paneKey)
    const nextActiveCron = this.state.claudeActiveSessionCronPaneKeys.has(paneKey)
    this.setClaudeBackgroundEvidence(paneKey, previousRunningTask, previousActiveCron)
    if (!event || event.paneKey !== paneKey) {
      return { event }
    }
    // Why: nested CLIs may inherit the pane key; only accepted statuses may mutate its background-work gate.
    return {
      event,
      onAccepted: () => this.setClaudeBackgroundEvidence(paneKey, nextRunningTask, nextActiveCron)
    }
  }

  /**
   * Drop an event whose claimed pane identity this runtime can prove wrong.
   *
   * The claim is the pane key plus the launch token minted into that pane's environment. A shared
   * provider daemon replays the *first* pane's claim from every later session's hook children, so
   * the write would land on another workspace's dead pane with nothing looking wrong (#182).
   * Rejection is visible: one telemetry count and one log line per drop, never a silent no-op.
   */
  protected shouldRejectHookPaneIdentity(
    event: { paneKey: string; launchToken?: string; worktreeId?: string },
    source: string
  ): boolean {
    const probe = this.paneLivenessProbe
    if (!probe) {
      return false
    }
    let liveness: AgentHookPaneLiveness
    try {
      liveness = probe(this.resolvePaneKeyAlias(event.paneKey))
    } catch (error) {
      // Why: the probe reads live runtime state; a probe failure is doubt, and doubt must not
      // retire a pane's status.
      console.warn('[agent-hooks] pane liveness probe failed', error)
      return false
    }
    const rejection = judgeAgentHookPaneIdentity({
      liveness,
      launchToken: event.launchToken,
      worktreeId: event.worktreeId
    })
    if (liveness.presence === 'unconfirmed') {
      this.reportUnconfirmedPaneIdentity(event.paneKey, source)
    }
    if (!rejection) {
      return false
    }
    track('agent_hook_identity_rejected', { reason: rejection })
    console.warn(`[agent-hooks] dropped ${source} hook for ${event.paneKey}: ${rejection}`)
    return true
  }

  /**
   * Say out loud that a row is backed by a session tab and no live PTY.
   *
   * The event is still accepted — the pane may simply not be reattached yet — but a restored tab
   * whose process is gone used to be indistinguishable from that startup window. A per-event count
   * and one log line per pane keep the difference visible without a grace-period state machine.
   */
  protected reportUnconfirmedPaneIdentity(paneKey: string, source: string): void {
    track('agent_hook_identity_unconfirmed', { reason: 'tab_without_live_pty' })
    if (this.unconfirmedPaneIdentityWarned.has(paneKey)) {
      return
    }
    this.unconfirmedPaneIdentityWarned.add(paneKey)
    while (this.unconfirmedPaneIdentityWarned.size > UNCONFIRMED_PANE_IDENTITY_WARN_MAX) {
      const oldest = this.unconfirmedPaneIdentityWarned.values().next().value
      if (oldest === undefined) {
        break
      }
      this.unconfirmedPaneIdentityWarned.delete(oldest)
    }
    console.warn(
      `[agent-hooks] ${source} hook for ${paneKey} has a session tab but no live PTY; row kept unconfirmed`
    )
  }

  // Spool records are durable replay evidence, not a live observation.
  protected ingestSpoolRecord(record: SpoolRecord): void {
    if (!isAgentHookSource(record.source)) {
      return
    }
    const body = this.normalizeHookBodyPaneKeyAlias(buildSpoolHookBody(record))
    const normalized = this.normalizeLocalHookPayload(record.source, body)
    if (!normalized.event) {
      return
    }
    if (this.shouldRejectHookPaneIdentity(normalized.event, record.source)) {
      return
    }
    const replay = { ...normalized.event, isReplay: true as const }
    const statusDisposition = this.getAgentStatusDisposition(replay.paneKey, {
      source: record.source,
      hookEventName: replay.hookEventName,
      isReplay: true,
      hasExplicitPrompt: replay.hasExplicitPrompt,
      launchToken: replay.launchToken
    })
    if (statusDisposition === 'suppress') {
      return
    }
    const event = statusDisposition === 'restart' ? { ...replay, launchToken: undefined } : replay
    if (statusDisposition === 'restart') {
      this.observations.rebind(event.paneKey)
    }
    this.recordCurrentAuthorityObservation(event)
    this.applyNormalizedStatus(event, normalized.onAccepted)
    if (event.payload.state !== 'done') {
      this.withdrawReplayObservation(this.resolvePaneKeyAlias(event.paneKey))
    }
  }
}
