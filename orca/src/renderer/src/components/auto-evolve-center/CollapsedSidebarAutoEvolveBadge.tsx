import React from 'react'
import { Activity, Bell, FileText } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { useAutoEvolveCenterSnapshot } from './auto-evolve-center-store'
import { summarizeAutoEvolveAttention } from './auto-evolve-attention-model'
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
    const { status, snapshot, now } = useAutoEvolveCenterSnapshot()
    if (status === 'unconfigured' || !snapshot) {
      return null
    }

    const summary = summarizeAutoEvolveAttention(snapshot, now)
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
    if (summary.reviewCount > 0) {
      parts.push(
        translate(
          'auto.components.auto-evolve-center.popover.pendingReviews',
          '{{count}} pending reviews',
          { count: summary.reviewCount }
        )
      )
    }
    const accessibleLabel = parts.join(', ')

    if (summary.decisionCount > 0) {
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
              className="ae-scope ae-pill ae-pill--warning ml-1 cursor-pointer tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Bell className="size-3 shrink-0" aria-hidden />
              <span>{summary.decisionCount}</span>
              {summary.reviewCount > 0 ? (
                <span className="opacity-75">· {summary.reviewCount}</span>
              ) : null}
            </button>
          }
        />
      )
    }

    if (summary.reviewCount > 0) {
      return (
        <button
          type="button"
          data-testid="collapsed-sidebar-auto-evolve-badge"
          aria-label={accessibleLabel}
          onClick={() => navigateToAutoEvolveCenter({ view: 'reviews' })}
          className="ae-scope ae-pill ae-pill--info ml-1 cursor-pointer tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <FileText className="size-3 shrink-0" aria-hidden />
          <span>{summary.reviewCount}</span>
        </button>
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
