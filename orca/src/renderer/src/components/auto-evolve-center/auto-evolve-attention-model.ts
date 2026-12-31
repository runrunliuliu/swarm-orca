import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveGoalsProposalEntry,
  AutoEvolveGoalProposal,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import {
  decisionGroupActionable,
  partitionCenterItems,
  type DecisionGroup
} from './auto-evolve-center-model'

// ---------------------------------------------------------------------------
// Global attention summary (#392): the one shared data source every entry
// (tasks badge, sidebar, overlay, detail) reads. Counts reuse
// partitionCenterItems/decisionGroupActionable; deliveries and notifications
// never mix into the decision or review numbers.
// ---------------------------------------------------------------------------

export type CenterAttentionImpact = 'high' | 'medium' | 'low' | 'unknown'

export type CenterAttentionDecisionState = 'actionable' | 'pending' | 'expired'

export type CenterAttentionDecision = {
  key: string
  group: DecisionGroup
  question: string
  type: string
  /** Raw backend impact text; the level is a display mapping, never inferred. */
  impact: string
  impactLevel: CenterAttentionImpact
  validUntil: number
  state: CenterAttentionDecisionState
  /** Failed pre-resume checks for `pending` groups; null otherwise. */
  blockedReason: string | null
  readyCount: number
  /** Distinct tasks this decision blocks, deduped by stable identity. */
  blockedTasks: number
  repos: string[]
  items: AutoEvolveItem[]
}

export type CenterAttentionProject = {
  /** Repository identity the blocked tasks belong to. */
  repo: string
  /** Human label (`owner/repo`) when the backend resolved one. */
  project: string | null
  decisionCount: number
  blockedTasks: number
}

/** Issue #770: a pending Goals evolution proposal awaiting an operator
 *  decision. Repo-level configuration — actionable even while the project
 *  is paused or its authorization expired, so it never joins the itemReady
 *  decision groups. */
export type CenterAttentionGoalProposal = {
  repo: string
  project: string | null
  entry: AutoEvolveGoalsProposalEntry
  proposal: AutoEvolveGoalProposal
}

export type CenterAttention = {
  /** Every decision group, ordered for the shared entries: actionable
   *  high-impact first, then deadline, blocked count, stable key. */
  decisions: CenterAttentionDecision[]
  /** Groups a confirm could act on right now. */
  confirmableCount: number
  /** Unexpired groups still waiting on the pre-resume recheck. */
  pendingCount: number
  /** Expired groups plus expired decision records kept as notifications. */
  expiredCount: number
  /** Notification-kind records the backend already classified expired. */
  expiredItems: AutoEvolveItem[]
  /** Distinct tasks blocked across actionable+pending groups. */
  blockedTasks: number
  /** Ordinary reviews, listed separately — never merged into decisions. */
  reviews: AutoEvolveItem[]
  reviewCount: number
  projects: CenterAttentionProject[]
  /** Pending Goals proposals (one per repo at most), repo order stable. */
  goalProposals: CenterAttentionGoalProposal[]
  /** Earliest validUntil among still-valid requests; null when none. */
  nearestValidUntil: number | null
}

const IMPACT_LEVELS: Record<string, CenterAttentionImpact> = {
  critical: 'high',
  high: 'high',
  medium: 'medium',
  moderate: 'medium',
  low: 'low',
  minor: 'low'
}

/** `impact` is free text from the decision card; only an exact known level
 *  maps, anything else — including missing text — stays `unknown`. */
export function decisionImpactLevel(impact: string): CenterAttentionImpact {
  return IMPACT_LEVELS[impact.trim().toLowerCase()] ?? 'unknown'
}

const IMPACT_RANK: Record<CenterAttentionImpact, number> = {
  high: 3,
  medium: 2,
  low: 1,
  unknown: 0
}

/** Stable blocked-task identity: the ledger taskKey when present, else the
 *  linked issue or per-snapshot item id qualified by repo. `item.id` alone embeds the state
 *  dir and revision, so it is not a cross-snapshot identity. */
export function blockedTaskKey(item: AutoEvolveItem): string {
  const stable = item.taskKey || item.delivery?.taskKey || (item.issue > 0 ? `issue:${item.issue}` : item.id)
  return `${item.repo.replace(/^id:/, '')}|${stable}`
}

function attentionState(
  group: DecisionGroup,
  now: number
): { state: CenterAttentionDecisionState; blockedReason: string | null } {
  if (group.validUntil <= now) {
    return { state: 'expired', blockedReason: 'expired' }
  }
  if (decisionGroupActionable(group, now)) {
    return { state: 'actionable', blockedReason: null }
  }
  const anyFailed = (check: (item: AutoEvolveItem) => boolean): boolean =>
    group.items.some((item) => !check(item))
  const failed = (
    [
      ['baseline', anyFailed((item) => item.baselineOk)],
      ['authorization', anyFailed((item) => item.authorizationOk)],
      ['budget', anyFailed((item) => item.budgetOk)]
    ] as const
  )
    .filter(([, failedCheck]) => failedCheck)
    .map(([name]) => name)
  return { state: 'pending', blockedReason: failed.join(',') || 'recheck' }
}

/** The shared attention summary every entry renders from. `now` is the
 *  caller's clock so countdowns and expiry reclassify on the same tick. */
export function centerAttention(
  snapshot: AutoEvolveCenterSnapshot,
  now: number
): CenterAttention {
  const streams = partitionCenterItems(snapshot)
  const liveKeys = new Set<string>()

  const decisions: CenterAttentionDecision[] = streams.decisionGroups.map((group) => {
    const { state, blockedReason } = attentionState(group, now)
    const keys = new Set(group.items.map(blockedTaskKey))
    if (state !== 'expired') {
      for (const key of keys) {
        liveKeys.add(key)
      }
    }
    const impactLevel = decisionImpactLevel(group.decision.impact)
    return {
      group,
      key: group.key,
      question: group.decision.question,
      type: group.decision.type,
      impact: group.decision.impact,
      impactLevel,
      validUntil: group.validUntil,
      state,
      blockedReason,
      readyCount: group.readyCount,
      blockedTasks: keys.size,
      repos: group.repos,
      items: group.items
    }
  })

  const stateRank: Record<CenterAttentionDecisionState, number> = {
    actionable: 0,
    pending: 1,
    expired: 2
  }
  decisions.sort(
    (a, b) =>
      stateRank[a.state] - stateRank[b.state] ||
      IMPACT_RANK[b.impactLevel] - IMPACT_RANK[a.impactLevel] ||
      a.validUntil - b.validUntil ||
      b.blockedTasks - a.blockedTasks ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )

  const expiredItems = streams.notifications.filter(
    (item) => item.reason === 'decision_expired'
  )
  const liveDecisions = decisions.filter((entry) => entry.state !== 'expired')
  const nearestValidUntil =
    liveDecisions.length > 0 ? Math.min(...liveDecisions.map((entry) => entry.validUntil)) : null

  const projectMap = new Map<string, CenterAttentionProject & { keys: Set<string> }>()
  for (const entry of liveDecisions) {
    for (const repo of entry.repos) {
      let project = projectMap.get(repo)
      if (!project) {
        const label = entry.items.find((item) => item.repo === repo)?.project ?? null
        project = { repo, project: label, decisionCount: 0, blockedTasks: 0, keys: new Set() }
        projectMap.set(repo, project)
      }
      project.decisionCount += 1
      for (const item of entry.items) {
        if (item.repo === repo) {
          project.keys.add(blockedTaskKey(item))
        }
      }
    }
  }
  const projects = [...projectMap.values()]
    .map(({ keys, ...project }) => ({ ...project, blockedTasks: keys.size }))
    .sort((a, b) => b.blockedTasks - a.blockedTasks || (a.repo < b.repo ? -1 : 1))

  const goalProposals: CenterAttentionGoalProposal[] = (snapshot.goalProposals ?? [])
    .flatMap((entry) => {
      const proposal = entry.pending
      return proposal
        ? [{ repo: entry.repo, project: entry.project ?? null, entry, proposal }]
        : []
    })
    .sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0))

  return {
    decisions,
    confirmableCount: decisions.filter((entry) => entry.state === 'actionable').length,
    pendingCount: decisions.filter((entry) => entry.state === 'pending').length,
    expiredCount:
      decisions.filter((entry) => entry.state === 'expired').length + expiredItems.length,
    expiredItems,
    blockedTasks: liveKeys.size,
    reviews: streams.reviews,
    reviewCount: streams.reviews.length,
    projects,
    goalProposals,
    nearestValidUntil
  }
}
