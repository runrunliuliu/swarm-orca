import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { Worktree } from '../../../../shared/worktree/types'
import type { TaskListRow } from '@/lib/task-workbench/task-list'
import {
  centerRunState,
  partitionCenterItems,
  type CenterRunState,
  type DecisionGroup
} from './auto-evolve-center-model'
import { sameAutoEvolveRepo } from './auto-evolve-goals-index'

export type AutoEvolveAttentionSummary = {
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

function normalizeRepoId(repo: string): string {
  return repo.replace(/^id:/, '')
}

function blockedTaskIdentity(item: AutoEvolveItem): string {
  if (item.issue > 0) {
    return `${normalizeRepoId(item.repo)}#${item.issue}`
  }
  return item.id
}

export function countDeduplicatedBlockedTasks(items: readonly AutoEvolveItem[]): number {
  const seen = new Set<string>()
  for (const item of items) {
    if (item.kind !== 'decision') {
      continue
    }
    seen.add(blockedTaskIdentity(item))
  }
  return seen.size
}

/** Stable version fingerprint for a decision group so navigation can detect drift. */
export function decisionGroupSignature(group: DecisionGroup): string {
  const ids = group.items.map((item) => item.id).sort().join(',')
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
  const streams = partitionCenterItems(snapshot)
  const decisionGroups = streams.decisionGroups
  const decisionItems = snapshot.items.filter((item) => item.kind === 'decision')
  const blockedTaskCount = countDeduplicatedBlockedTasks(decisionItems)
  const validDeadlines = decisionGroups
    .map((group) => group.validUntil)
    .filter((ts) => Number.isFinite(ts) && ts > 0)
  const nearestDeadlineAt = validDeadlines.length > 0 ? Math.min(...validDeadlines) : null
  const nearestRemainingMs =
    nearestDeadlineAt !== null ? Math.max(0, nearestDeadlineAt - now) : null
  const reviewCount = streams.reviews.length

  return {
    runState: centerRunState(snapshot.runs, snapshot.stops, now),
    decisionGroups,
    decisionCount: decisionGroups.length,
    blockedTaskCount,
    nearestDeadlineAt,
    nearestRemainingMs,
    reviewCount,
    hasPending: decisionGroups.length > 0 || reviewCount > 0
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
    blockedTaskCount: countDeduplicatedBlockedTasks(matchedItems),
    decisionGroups,
    primaryDecisionKey: decisionGroups[0]?.key ?? null
  }
}

/** Verified project association: matches only by repo id (never by fuzzy name). */
export function blockedDecisionsForRepo(
  snapshot: AutoEvolveCenterSnapshot | null,
  repoId: string
): VerifiedBlockedSummary {
  if (!snapshot) {
    return { blockedTaskCount: 0, decisionGroups: [], primaryDecisionKey: null }
  }
  const streams = partitionCenterItems(snapshot)
  const matched = snapshot.items.filter(
    (item) => item.kind === 'decision' && sameAutoEvolveRepo(item.repo, repoId)
  )
  return summarizeMatchedDecisionItems(matched, streams.decisionGroups)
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
  if (
    worktree.linkedWorkItem?.type === 'issue' &&
    worktree.linkedWorkItem.number === item.issue
  ) {
    return true
  }
  return false
}

/** Verified worktree association: exact worktreeId or (repoId + linked issue number). */
export function blockedDecisionsForWorktree(
  snapshot: AutoEvolveCenterSnapshot | null,
  worktree: Worktree
): VerifiedBlockedSummary {
  if (!snapshot) {
    return { blockedTaskCount: 0, decisionGroups: [], primaryDecisionKey: null }
  }
  const streams = partitionCenterItems(snapshot)
  const matched = snapshot.items.filter((item) => itemMatchesWorktreeVerified(item, worktree))
  return summarizeMatchedDecisionItems(matched, streams.decisionGroups)
}

/** Verified task-row association: exact tracker (repoId + issue number) or verified workspace. */
export function blockedDecisionsForTaskRow(
  snapshot: AutoEvolveCenterSnapshot | null,
  row: TaskListRow
): VerifiedBlockedSummary {
  if (!snapshot) {
    return { blockedTaskCount: 0, decisionGroups: [], primaryDecisionKey: null }
  }
  const streams = partitionCenterItems(snapshot)
  const tracker = row.tracker
  const matched = snapshot.items.filter((item) => {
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
  return summarizeMatchedDecisionItems(matched, streams.decisionGroups)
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
