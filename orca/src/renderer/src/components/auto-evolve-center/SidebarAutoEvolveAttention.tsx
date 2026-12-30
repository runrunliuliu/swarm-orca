import React from 'react'
import { Activity, Bell, ChevronRight, FileText } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { useSidebarAttention } from './auto-evolve-center-store'
import { formatCenterRemaining, type CenterRunState } from './auto-evolve-center-model'
import { navigateToAutoEvolveCenter } from './auto-evolve-navigation'
import { AutoEvolveQuickDecisionsPopover } from './AutoEvolveQuickDecisionsPopover'
import './auto-evolve-center.css'

export function sidebarRunStateLabel(kind: CenterRunState['kind']): string {
  switch (kind) {
    case 'running':
      return translate('auto.components.auto-evolve-center.sidebar.running', 'Running')
    case 'paused':
      return translate('auto.components.auto-evolve-center.sidebar.paused', 'Paused')
    case 'exhausted':
      return translate('auto.components.auto-evolve-center.sidebar.exhausted', 'Limit reached')
    case 'expired':
      return translate('auto.components.auto-evolve-center.sidebar.expired', 'Expired')
    case 'none':
      return translate('auto.components.auto-evolve-center.sidebar.idle', 'Idle')
  }
}

export function sidebarRunDotClass(kind: CenterRunState['kind']): string {
  if (kind === 'running') {
    return 'bg-status-success'
  }
  if (kind === 'paused' || kind === 'exhausted') {
    return 'bg-status-warning'
  }
  return 'bg-muted-foreground/50'
}

/**
 * Persistent global Auto Evolve signal in the expanded left sidebar (issue #393, design 07).
 * Collapses to one compact row when there are zero pending decisions and zero reviews.
 */
export const SidebarAutoEvolveAttention = React.memo(function SidebarAutoEvolveAttention() {
  const summary = useSidebarAttention()
  if (!summary) {
    return null
  }

  const { now } = summary
  const runLabel = sidebarRunStateLabel(summary.runState.kind)
  const dotClass = sidebarRunDotClass(summary.runState.kind)

  if (!summary.hasPending) {
    return (
      <div className="ae-scope pt-1" data-testid="sidebar-auto-evolve-attention">
        <button
          type="button"
          onClick={() => navigateToAutoEvolveCenter({ view: 'overview' })}
          data-testid="sidebar-auto-evolve-compact-row"
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] font-medium tracking-tight text-worktree-sidebar-foreground/70 transition-colors hover:bg-worktree-sidebar-foreground/8"
        >
          <Activity
            className="size-4 shrink-0 text-worktree-sidebar-foreground/40"
            strokeWidth={1.75}
          />
          <span className="min-w-0 flex-1 truncate">
            {translate('auto.components.auto-evolve-center.runStrip.title', 'Auto Evolve')}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-normal text-worktree-sidebar-foreground/60">
            <span className={cn('size-1.5 rounded-full', dotClass)} aria-hidden />
            {runLabel}
          </span>
        </button>
      </div>
    )
  }

  const deadlineLabel =
    summary.nearestRemainingMs === null
      ? null
      : summary.nearestRemainingMs === 0
        ? translate('auto.components.auto-evolve-center.sidebar.expiredDue', 'Decision expired')
        : translate(
            'auto.components.auto-evolve-center.sidebar.nearestDue',
            'Nearest due in {{time}}',
            { time: formatCenterRemaining(summary.nearestRemainingMs) }
          )

  const attentionParts = (
    [
      summary.circuitBreakStops.length > 0
        ? {
            kind: 'stops',
            text: translate(
              'auto.components.auto-evolve-center.popover.guardrailStops',
              '{{count}} guardrail stops',
              { count: summary.circuitBreakStops.length }
            )
          }
        : null,
      summary.resumablePoolStops.length > 0
        ? {
            kind: 'pools',
            text: translate(
              'auto.components.auto-evolve-center.popover.poolResume',
              '{{count}} pools ready to resume',
              { count: summary.resumablePoolStops.length }
            )
          }
        : null,
      summary.pendingDeliveryCount > 0
        ? {
            kind: 'deliveries',
            text: translate(
              'auto.components.auto-evolve-center.popover.pendingDeliveries',
              '{{count}} awaiting delivery',
              { count: summary.pendingDeliveryCount }
            )
          }
        : null,
      summary.reviewCount > 0
        ? {
            kind: 'reviews',
            text: translate(
              'auto.components.auto-evolve-center.popover.pendingReviews',
              '{{count}} pending reviews',
              { count: summary.reviewCount }
            )
          }
        : null
    ] as const
  ).filter((part): part is { kind: string; text: string } => part !== null)

  const primaryKind =
    summary.decisionCount > 0
      ? 'decisions'
      : summary.circuitBreakStops.length > 0
        ? 'stops'
        : summary.resumablePoolStops.length > 0
          ? 'pools'
          : summary.pendingDeliveryCount > 0
            ? 'deliveries'
            : 'reviews'
  const primaryLabel =
    primaryKind === 'decisions'
      ? translate(
          'auto.components.auto-evolve-center.sidebar.pendingDecisions',
          '{{count}} decisions pending',
          { count: summary.decisionCount }
        )
      : (attentionParts.find((part) => part.kind === primaryKind)?.text ??
        attentionParts.map((part) => part.text).join(' · '))
  const secondaryParts =
    primaryKind === 'decisions'
      ? attentionParts.map((part) => part.text)
      : attentionParts.filter((part) => part.kind !== primaryKind).map((part) => part.text)

  return (
    <div className="ae-scope flex flex-col gap-1 pt-1" data-testid="sidebar-auto-evolve-attention">
      <button
        type="button"
        onClick={() => navigateToAutoEvolveCenter({ view: 'overview' })}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] font-medium tracking-tight text-worktree-sidebar-foreground/85 transition-colors hover:bg-worktree-sidebar-foreground/8"
      >
        <Activity
          className="size-4 shrink-0 text-worktree-sidebar-foreground/45"
          strokeWidth={1.75}
        />
        <span className="min-w-0 flex-1 truncate">
          {translate('auto.components.auto-evolve-center.runStrip.title', 'Auto Evolve')}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-normal text-worktree-sidebar-foreground/65">
          <span className={cn('size-1.5 rounded-full', dotClass)} aria-hidden />
          {runLabel}
        </span>
      </button>

      <AutoEvolveQuickDecisionsPopover
        summary={summary}
        now={now}
        side="right"
        align="start"
        trigger={
          <button
            type="button"
            data-testid="sidebar-auto-evolve-decisions-trigger"
            className="ae-pending ae-pending--decision flex w-full flex-col gap-1 px-2.5 py-2 text-left transition-colors hover:brightness-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="flex w-full items-center gap-1.5 text-xs font-semibold text-status-warning">
              <Bell className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate tabular-nums">{primaryLabel}</span>
              <ChevronRight className="size-3.5 shrink-0 opacity-80" aria-hidden />
            </span>
            {summary.decisionCount > 0 ? (
              <>
                <span className="text-[11px] leading-snug tabular-nums text-worktree-sidebar-foreground/75">
                  {translate(
                    'auto.components.auto-evolve-center.sidebar.blockingCount',
                    'Blocking {{count}} tasks',
                    { count: summary.blockedTaskCount }
                  )}
                </span>
                {deadlineLabel ? (
                  <span
                    className={cn(
                      'text-[11px] leading-snug tabular-nums',
                      summary.nearestRemainingMs === 0 ? 'text-destructive' : 'text-status-warning'
                    )}
                  >
                    {deadlineLabel}
                  </span>
                ) : null}
              </>
            ) : null}
            {secondaryParts.length > 0 ? (
              <span className="text-[11px] leading-snug tabular-nums text-worktree-sidebar-foreground/75">
                {secondaryParts.join(' · ')}
              </span>
            ) : null}
          </button>
        }
      />

      {summary.reviewCount > 0 ? (
        <button
          type="button"
          data-testid="sidebar-auto-evolve-reviews-link"
          onClick={() => navigateToAutoEvolveCenter({ view: 'reviews' })}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs font-medium text-worktree-sidebar-foreground/70 transition-colors hover:bg-worktree-sidebar-foreground/8 hover:text-worktree-sidebar-foreground"
        >
          <FileText
            className="size-3.5 shrink-0 text-worktree-sidebar-foreground/40"
            strokeWidth={1.75}
          />
          <span className="min-w-0 flex-1 truncate">
            {translate('auto.components.auto-evolve-center.stream.reviews', 'Reviews')}
          </span>
          <span className="ae-pill ae-pill--info ae-pill--xs tabular-nums">
            {summary.reviewCount}
          </span>
        </button>
      ) : null}
    </div>
  )
})
