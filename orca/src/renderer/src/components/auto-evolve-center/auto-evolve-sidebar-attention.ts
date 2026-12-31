import {
  autoEvolvePoolResumeCandidates,
  autoEvolvePoolResumeKey,
  isCircuitBreakAutoEvolveStop,
  type AutoEvolveCenterSnapshot,
  type AutoEvolveItem,
  type AutoEvolveStop
} from '../../../../shared/auto-evolve-center-types'
import type { Worktree } from '../../../../shared/worktree/types'
import type { TaskListRow } from '@/lib/task-workbench/task-list'
import { sameAutoEvolveRepo } from './auto-evolve-goals-index'
import {
  centerRunState,
  decisionGroupSignature,
  partitionCenterItems,
  uniqueStops,
  evaluateRequestedDecision,
  type CenterRunState,
  type DecisionGroup,
  type RequestedDecisionEvaluation
} from './auto-evolve-center-model'
import { blockedTaskKey, centerAttention } from './auto-evolve-attention-model'

export { decisionGroupSignature, evaluateRequestedDecision, type RequestedDecisionEvaluation }

export type AutoEvolveAttentionSummary = {
  now: number
  runState: CenterRunState
  decisionGroups: DecisionGroup[]
  decisionCount: number
  /** Deduplicated count of tasks currently blocked by pending decisions. */
  blockedTaskCount: number
  /** Earliest validUntil among pending decision groups, or null when none exist. */
  nearestDeadlineAt: number | null
  /** Milliseconds until nearestDeadlineAt (clamped at 0), or null when none exist. */
  nearestRemainingMs: number | null
  /** Independent count of pending reviews (never merged into decisionCount). */
  reviewCount: number
  /** Guardrail stops that need a human (quota waits and manual pauses excluded). */
  circuitBreakStops: AutoEvolveStop[]
  /** Admitted quota-wait pools awaiting the manual Activity resume flow (#712). */
  resumablePoolStops: AutoEvolveStop[]
  /** Accepted deliveries still owed a merge/delivery record. */
  pendingDeliveryCount: number
  /** Pending Goals evolution proposals awaiting a decision (#770). */
  goalProposalCount: number
  hasPending: boolean
}

export type VerifiedBlockedSummary = {
  blockedTaskCount: number
  decisionGroups: DecisionGroup[]
  primaryDecisionKey: string | null
}

export function summarizeAutoEvolveAttention(
  snapshot: AutoEvolveCenterSnapshot,
  now: number
): AutoEvolveAttentionSummary {
  const attention = centerAttention(snapshot, now)
  const streams = partitionCenterItems(snapshot)
  const decisionGroups = attention.decisions
    .filter((entry) => entry.state !== 'expired')
    .map((entry) => entry.group)
  const nearestDeadlineAt = attention.nearestValidUntil
  const poolResumeCandidates = autoEvolvePoolResumeCandidates(snapshot.stops)
  const poolCandidateByKey = new Map(
    poolResumeCandidates.map((candidate) => [candidate.key, candidate])
  )
  const resumePoolKeys = new Set(poolResumeCandidates.map((candidate) => candidate.key))
  const emittedPoolCircuitKeys = new Set<string>()
  const circuitBreakStops = uniqueStops(snapshot.stops)
    .filter(isCircuitBreakAutoEvolveStop)
    .flatMap((stop): AutoEvolveStop[] => {
      const poolKey = autoEvolvePoolResumeKey(stop)
      if (poolKey !== null && resumePoolKeys.has(poolKey)) {
        if (emittedPoolCircuitKeys.has(poolKey)) {
          return []
        }
        emittedPoolCircuitKeys.add(poolKey)
        return [poolCandidateByKey.get(poolKey)?.stop ?? stop]
      }
      return [stop]
    })
  const resumablePoolStops = poolResumeCandidates
    .filter((candidate) => !candidate.circuitBreak)
    .map((candidate) => candidate.stop)
  // A delivery leaves the pending set once its merge outcome is recorded:
  // merged === true (already excluded by the stream) or merged === false with
  // a PR url awaiting merge confirmation.
  const pendingDeliveryCount = streams.deliveries.filter(
    (item) => !(item.merged === false && Boolean(item.mergePrUrl))
  ).length
  return {
    now,
    runState: centerRunState(snapshot.runs, snapshot.stops, now),
    decisionGroups,
    decisionCount: decisionGroups.length,
    blockedTaskCount: attention.blockedTasks,
    nearestDeadlineAt,
    nearestRemainingMs: nearestDeadlineAt === null ? null : nearestDeadlineAt - now,
    reviewCount: attention.reviewCount,
    circuitBreakStops,
    resumablePoolStops,
    pendingDeliveryCount,
    goalProposalCount: attention.goalProposals.length,
    hasPending:
      decisionGroups.length > 0 ||
      attention.reviewCount > 0 ||
      attention.goalProposals.length > 0 ||
      circuitBreakStops.length > 0 ||
      resumablePoolStops.length > 0 ||
      pendingDeliveryCount > 0
  }
}

function summarizeMatchedDecisionItems(
  matchedItems: readonly AutoEvolveItem[],
  allGroups: readonly DecisionGroup[]
): VerifiedBlockedSummary {
  if (matchedItems.length === 0) {
    return { blockedTaskCount: 0, decisionGroups: [], primaryDecisionKey: null }
  }
  const matchedKeys = new Set(
    matchedItems
      .map((item) => item.decision?.key)
      .filter((key): key is string => typeof key === 'string' && key.length > 0)
  )
  const decisionGroups = allGroups.filter((group) => matchedKeys.has(group.key))
  return {
    blockedTaskCount: new Set(matchedItems.map(blockedTaskKey)).size,
    decisionGroups,
    primaryDecisionKey: decisionGroups[0]?.key ?? null
  }
}

/** Verified project association: matches only by repo id (never by fuzzy name). */
export function blockedDecisionsForRepo(
  groups: readonly DecisionGroup[],
  repoId: string
): VerifiedBlockedSummary {
  const matched = groups
    .flatMap((group) => group.items)
    .filter((item) => item.kind === 'decision' && sameAutoEvolveRepo(item.repo, repoId))
  return summarizeMatchedDecisionItems(matched, groups)
}

function itemMatchesWorktreeVerified(item: AutoEvolveItem, worktree: Worktree): boolean {
  if (item.kind !== 'decision') {
    return false
  }
  if (item.delivery?.worktreeId && item.delivery.worktreeId === worktree.id) {
    return true
  }
  if (!sameAutoEvolveRepo(item.repo, worktree.repoId) || item.issue <= 0) {
    return false
  }
  if (worktree.linkedIssue === item.issue) {
    return true
  }
  if (worktree.linkedWorkItem?.type === 'issue' && worktree.linkedWorkItem.number === item.issue) {
    return true
  }
  return false
}

/** Verified worktree association: exact worktreeId or (repoId + linked issue number). */
export function blockedDecisionsForWorktree(
  groups: readonly DecisionGroup[],
  worktree: Worktree
): VerifiedBlockedSummary {
  const matched = groups
    .flatMap((group) => group.items)
    .filter((item) => itemMatchesWorktreeVerified(item, worktree))
  return summarizeMatchedDecisionItems(matched, groups)
}

/** Verified task-row association: exact tracker (repoId + issue number) or verified workspace. */
export function blockedDecisionsForTaskRow(
  groups: readonly DecisionGroup[],
  row: TaskListRow
): VerifiedBlockedSummary {
  const tracker = row.tracker
  const matched = groups
    .flatMap((group) => group.items)
    .filter((item) => {
      if (item.kind !== 'decision') {
        return false
      }
      if (
        tracker &&
        (tracker.provider === 'github' ||
          tracker.provider === 'gitlab' ||
          tracker.provider === 'gitea') &&
        tracker.type === 'issue' &&
        item.issue === tracker.number &&
        sameAutoEvolveRepo(item.repo, tracker.repoId)
      ) {
        return true
      }
      return row.workspaces.some((workspace) => itemMatchesWorktreeVerified(item, workspace))
    })
  return summarizeMatchedDecisionItems(matched, groups)
}
