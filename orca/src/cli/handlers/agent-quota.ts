import type { CommandHandler } from '../dispatch'
import { printResult } from '../format'
import { RuntimeClientError } from '../runtime/types'
import {
  formatDurationMinutes,
  formatWindowPeriodLabel
} from '../../shared/agent-quota-rank-summary'
import type {
  PoolRuntimeSnapshot,
  PoolWindowObservation,
  RankedCandidate,
  RoutingDecisionSnapshot
} from '../../shared/agent-quota-routing-types'

function formatWindow(window: PoolWindowObservation | null): string | null {
  if (!window) {
    return null
  }
  return `${Math.round(window.windowMinutes)}m window ${Math.round(window.usedPercent)}% used`
}

function formatPoolSnapshot(poolId: string, snapshot: PoolRuntimeSnapshot): string {
  const parts = [`${snapshot.source}${snapshot.isStale ? ' (stale)' : ''}`]
  const primary = formatWindow(snapshot.primaryWindow)
  const secondary = formatWindow(snapshot.secondaryWindow)
  if (primary) {
    parts.push(primary)
  }
  if (secondary) {
    parts.push(secondary)
  }
  if (snapshot.localBudgetUsedPercent !== null) {
    parts.push(`local budget ${Math.round(snapshot.localBudgetUsedPercent)}%`)
  }
  parts.push(`in-flight ${snapshot.activeInFlight}`)
  if (snapshot.cooldownUntil !== null) {
    const reason = snapshot.cooldownReason ? ` (${snapshot.cooldownReason})` : ''
    parts.push(`cooldown until ${new Date(snapshot.cooldownUntil).toISOString()}${reason}`)
  }
  if (snapshot.recentErrorCount > 0) {
    parts.push(`${snapshot.recentErrorCount} recent errors`)
  }
  return `  ${poolId} — ${parts.join(' · ')}`
}

function formatRescueTag(candidate: RankedCandidate, decidedAt: number): string | null {
  if (candidate.priority?.level !== 'P0') {
    return null
  }
  const windowLabel = formatWindowPeriodLabel(candidate.priority.windowMinutes)
  const remaining = formatDurationMinutes(Math.max(0, candidate.priority.resetsAt - decidedAt))
  return `P0 Rescue · ${windowLabel} resets in ${remaining}`
}

function formatCandidateLine(candidate: RankedCandidate, index: number, decidedAt: number): string {
  const base = `  ${index + 1}. ${candidate.candidateId} (${candidate.agent}/${candidate.profile}, pool ${candidate.poolId})`
  if (candidate.eligible) {
    const score = candidate.breakdown?.quantizedScore ?? 0
    const rescueTag = formatRescueTag(candidate, decidedAt)
    const detail = rescueTag ? `${rescueTag} · ${candidate.summary}` : candidate.summary
    return `${base} — score ${score} — ${detail}`
  }
  return `${base} — skipped: ${candidate.skipReasons.join(', ')} — ${candidate.summary}`
}

export function formatAgentQuotaRecommendation(snapshot: RoutingDecisionSnapshot): string {
  if (snapshot.rankedCandidates.length === 0) {
    return 'No agent candidates are configured for quota routing.'
  }
  const top = snapshot.selectedCandidateId
    ? snapshot.rankedCandidates.find((candidate) => candidate.candidateId === snapshot.selectedCandidateId)
    : undefined
  const topRescueTag = top ? formatRescueTag(top, snapshot.decidedAt) : null
  const lines = [
    top
      ? `Top pick: ${top.candidateId} — score ${top.breakdown?.quantizedScore ?? 0}${
          topRescueTag ? ` (${topRescueTag})` : ''
        }`
      : 'Top pick: none — every candidate was skipped',
    `${snapshot.mode} · task tier ${snapshot.taskTier} · decision ${snapshot.decisionId}`
  ]
  const poolIds = Object.keys(snapshot.poolSnapshots)
  if (poolIds.length > 0) {
    lines.push('Pools:')
    for (const poolId of poolIds) {
      const snapshotEntry = snapshot.poolSnapshots[poolId]
      if (snapshotEntry) {
        lines.push(formatPoolSnapshot(poolId, snapshotEntry))
      }
    }
  }
  lines.push('Candidates:')
  snapshot.rankedCandidates.forEach((candidate, index) => {
    lines.push(formatCandidateLine(candidate, index, snapshot.decidedAt))
  })
  return lines.join('\n')
}

export const AGENT_QUOTA_HANDLERS: Record<string, CommandHandler> = {
  'agent recommend': async ({ client, flags, json }) => {
    const taskTier = flags.get('task-tier')
    if (taskTier === true) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Flag --task-tier requires a value: light, standard, or heavy.'
      )
    }
    const result = await client.call<RoutingDecisionSnapshot>(
      'agent.quota.recommend',
      typeof taskTier === 'string' ? { taskTier } : {}
    )
    printResult(result, json, formatAgentQuotaRecommendation)
  }
}
