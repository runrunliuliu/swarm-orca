import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { CenterAttention } from './auto-evolve-attention-model'
import {
  AUTO_EVOLVE_CENTER_NAV_VIEWS,
  type AutoEvolveCenterStream,
  type AutoEvolveCenterView
} from './auto-evolve-center-tabs'
import {
  mergeTrainGroups,
  mergeTrainTabVisible
} from './auto-evolve-merge-train-model'
import { notificationNeedsAttention } from './notification-stream-model'

/** Top-nav badge counts and visible views for the Center shell. Issue #770:
 *  pending Goals proposals count toward both the Decisions and Goals tabs. */
export function centerNavState({
  snapshot,
  attention,
  notifications,
  trainKey
}: {
  snapshot: AutoEvolveCenterSnapshot
  attention: CenterAttention
  notifications: AutoEvolveItem[]
  trainKey: string | null
}): {
  counts: Record<AutoEvolveCenterStream, number>
  goalProposalCount: number
  notificationAttentionCount: number
  trainCount: number
  navViews: AutoEvolveCenterView[]
} {
  const notificationAttentionCount = notifications.filter(notificationNeedsAttention).length
  const goalProposalCount = attention.goalProposals.length
  const counts: Record<AutoEvolveCenterStream, number> = {
    decisions: attention.decisions.length + goalProposalCount,
    reviews: attention.reviewCount,
    notifications:
      notificationAttentionCount > 0 ? notificationAttentionCount : notifications.length
  }
  const trainCount = (() => {
    const groups = mergeTrainGroups(snapshot)
    const selectedGroup = groups.find((group) => group.key === trainKey) ?? groups[0]
    return selectedGroup?.train.isolated?.length ?? 0
  })()
  // #717: the Merge Train tab occupies the reserved slot only when a train is
  // enabled or a queue/isolation list exists; otherwise ordinary single-PR
  // delivery is untouched and the tab stays hidden.
  const navViews = mergeTrainTabVisible(snapshot)
    ? AUTO_EVOLVE_CENTER_NAV_VIEWS
    : AUTO_EVOLVE_CENTER_NAV_VIEWS.filter((id) => id !== 'train')
  return {
    counts,
    goalProposalCount,
    notificationAttentionCount,
    trainCount,
    navViews: [...navViews]
  }
}
