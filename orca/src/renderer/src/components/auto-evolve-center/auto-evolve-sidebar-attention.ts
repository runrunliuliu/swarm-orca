import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { Worktree } from '../../../../shared/worktree/types'
import type { TaskListRow } from '@/lib/task-workbench/task-list'
import { sameAutoEvolveRepo } from './auto-evolve-goals-index'
import { centerRunState, type CenterRunState, type DecisionGroup } from './auto-evolve-center-model'
import { blockedTaskKey, centerAttention } from './auto-evolve-attention-model'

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
  hasPending: boolean
}

export type VerifiedBlockedSummary = {
  blockedTaskCount: number
  decisionGroups: DecisionGroup[]
  primaryDecisionKey: string | null
}

export type RequestedDecisionEvaluation =
  | { status: 'missing' }
  | { status: 'expired'; group: DecisionGroup }
  | { status: 'changed'; group: DecisionGroup }
  | { status: 'matched'; group: DecisionGroup }

/** Stable version fingerprint for a decision group so navigation can detect drift. */
export function decisionGroupSignature(group: DecisionGroup): string {
  const ids = group.items
    .map((item) => item.id)
    .sort()
    .join(',')
  const options = group.decision.options.join('\u0000')
  return [
    group.key,
    ids,
    String(group.validUntil),
    group.decision.question,
    options,
    group.decision.recommended,
    group.decision.consequence
  ].join('|')
}

export function summarizeAutoEvolveAttention(
  snapshot: AutoEvolveCenterSnapshot,
  now: number
): AutoEvolveAttentionSummary {
  const attention = centerAttention(snapshot, now)
  const decisionGroups = attention.decisions
    .filter((entry) => entry.state !== 'expired')
    .map((entry) => entry.group)
  const nearestDeadlineAt = attention.nearestValidUntil
  return {
    now,
    runState: centerRunState(snapshot.runs, snapshot.stops, now),
    decisionGroups,
    decisionCount: decisionGroups.length,
    blockedTaskCount: attention.blockedTasks,
    nearestDeadlineAt,
    nearestRemainingMs: nearestDeadlineAt === null ? null : nearestDeadlineAt - now,
    reviewCount: attention.reviewCount,
    hasPending: decisionGroups.length > 0 || attention.reviewCount > 0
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
        (tracker.provider === 'github' || tracker.provider === 'gitlab') &&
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

/** Evaluate a deep-linked decision request against the freshly re-read groups.
 *  Never falls back to another decision group when the target is gone or stale. */
export function evaluateRequestedDecision(
  groups: readonly DecisionGroup[],
  request: { key: string; signature?: string },
  now: number
): RequestedDecisionEvaluation {
  const group = groups.find((candidate) => candidate.key === request.key)
  if (!group) {
    return { status: 'missing' }
  }
  if (group.validUntil <= now) {
    return { status: 'expired', group }
  }
  if (request.signature && decisionGroupSignature(group) !== request.signature) {
    return { status: 'changed', group }
  }
  return { status: 'matched', group }
}
