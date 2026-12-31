import React from 'react'
import { Activity, Bell } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { useSidebarAttention } from './auto-evolve-center-store'
import { formatCenterRemaining } from './auto-evolve-center-model'
import { navigateToAutoEvolveCenter } from './auto-evolve-navigation'
import { AutoEvolveQuickDecisionsPopover } from './AutoEvolveQuickDecisionsPopover'
import { sidebarRunDotClass, sidebarRunStateLabel } from './SidebarAutoEvolveAttention'
import './auto-evolve-center.css'

/**
 * Accessible Auto Evolve indicator shown in the titlebar when the left sidebar
 * is collapsed (issue #393). Preserves decision/review visibility and opens the
 * same read-only anchored popover without expanding the sidebar.
 */
export const CollapsedSidebarAutoEvolveBadge = React.memo(
  function CollapsedSidebarAutoEvolveBadge() {
    const summary = useSidebarAttention()
    if (!summary) {
      return null
    }

    const { now } = summary
    const runLabel = sidebarRunStateLabel(summary.runState.kind)
    const dotClass = sidebarRunDotClass(summary.runState.kind)
    const parts = [
      `${translate('auto.components.auto-evolve-center.runStrip.title', 'Auto Evolve')}: ${runLabel}`
    ]
    if (summary.decisionCount > 0) {
      parts.push(
        translate(
          'auto.components.auto-evolve-center.sidebar.pendingDecisions',
          '{{count}} decisions pending',
          { count: summary.decisionCount }
        )
      )
      parts.push(
        translate(
          'auto.components.auto-evolve-center.sidebar.blockingCount',
          'Blocking {{count}} tasks',
          { count: summary.blockedTaskCount }
        )
      )
      if (summary.nearestRemainingMs !== null) {
        parts.push(
          summary.nearestRemainingMs === 0
            ? translate('auto.components.auto-evolve-center.sidebar.expiredDue', 'Decision expired')
            : translate(
                'auto.components.auto-evolve-center.sidebar.nearestDue',
                'Nearest due in {{time}}',
                { time: formatCenterRemaining(summary.nearestRemainingMs) }
              )
        )
      }
    }
    if (summary.circuitBreakStops.length > 0) {
      parts.push(
        translate(
          'auto.components.auto-evolve-center.popover.guardrailStops',
          '{{count}} guardrail stops',
          { count: summary.circuitBreakStops.length }
        )
      )
    }
    if (summary.resumablePoolStops.length > 0) {
      parts.push(
        translate(
          'auto.components.auto-evolve-center.popover.poolResume',
          '{{count}} pools ready to resume',
          { count: summary.resumablePoolStops.length }
        )
      )
    }
    if (summary.pendingDeliveryCount > 0) {
      parts.push(
        translate(
          'auto.components.auto-evolve-center.popover.pendingDeliveries',
          '{{count}} awaiting delivery',
          { count: summary.pendingDeliveryCount }
        )
      )
    }
    if (summary.reviewCount > 0) {
      parts.push(
        translate(
          'auto.components.auto-evolve-center.popover.pendingReviews',
          '{{count}} pending reviews',
          { count: summary.reviewCount }
        )
      )
    }
    if (summary.goalProposalCount > 0) {
      parts.push(
        translate(
          'auto.components.auto-evolve-center.popover.pendingGoalProposals',
          '{{count}} Goals proposals',
          { count: summary.goalProposalCount }
        )
      )
    }
    const accessibleLabel = parts.join(', ')

    if (summary.hasPending) {
      const otherCount =
        summary.circuitBreakStops.length +
        summary.resumablePoolStops.length +
        summary.pendingDeliveryCount +
        summary.reviewCount +
        summary.goalProposalCount
      const badgeCount = summary.decisionCount > 0 ? summary.decisionCount : otherCount
      const urgent = summary.decisionCount > 0 || summary.circuitBreakStops.length > 0
      return (
        <AutoEvolveQuickDecisionsPopover
          summary={summary}
          now={now}
          side="bottom"
          align="start"
          trigger={
            <button
              type="button"
              data-testid="collapsed-sidebar-auto-evolve-badge"
              aria-label={accessibleLabel}
              className={cn(
                'ae-scope ae-pill ml-1 cursor-pointer tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                urgent ? 'ae-pill--warning' : 'ae-pill--info'
              )}
            >
              <Bell className="size-3 shrink-0" aria-hidden />
              <span>{badgeCount}</span>
              {summary.decisionCount > 0 && otherCount > 0 ? (
                <span className="opacity-75">· {otherCount}</span>
              ) : null}
            </button>
          }
        />
      )
    }

    return (
      <button
        type="button"
        data-testid="collapsed-sidebar-auto-evolve-badge"
        aria-label={accessibleLabel}
        onClick={() => navigateToAutoEvolveCenter({ view: 'overview' })}
        className="sidebar-toggle ml-0.5 inline-flex items-center gap-1"
      >
        <Activity className="size-3.5" aria-hidden />
        <span className={cn('size-1.5 rounded-full', dotClass)} aria-hidden />
      </button>
    )
  }
)
