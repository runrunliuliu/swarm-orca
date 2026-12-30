import React, { useCallback, useState } from 'react'
import { ArrowRight, Clock, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useModalReturnFocus } from '@/hooks/useModalReturnFocus'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { blockedTaskKey } from './auto-evolve-attention-model'
import type { AutoEvolveAttentionSummary } from './auto-evolve-sidebar-attention'
import { formatCenterRemaining, itemProject, type DecisionGroup } from './auto-evolve-center-model'
import { decisionOptionLabel } from './auto-evolve-center-labels'
import { decisionTypeLabel } from './DecisionGroupCard'
import { AutoEvolvePopoverQueueRows } from './AutoEvolvePopoverQueueRows'
import {
  captureAutoEvolveReturnLocation,
  navigateToAutoEvolveCenter
} from './auto-evolve-navigation'
import './auto-evolve-center.css'

type AutoEvolveQuickDecisionsPopoverProps = {
  summary: AutoEvolveAttentionSummary
  now: number
  side?: 'right' | 'bottom'
  align?: 'start' | 'center' | 'end'
  trigger: React.ReactElement
}

function previewQuestion({ type, question }: DecisionGroup['decision']): string {
  // The Mentor envelope repeats the issue and puts the attempt ID before the review.
  const body =
    type === 'mentor_escalate'
      ? question
          .replace(/^Mentor escalated mentored attempt \S+ on issue #\S+ at checkpoint \S+\. /, '')
          .replace(
            / Leave this decision pending to keep waiting with the Mentor pair bound, or use takeover\/cancel to stop the attempt\.$/,
            ''
          )
      : question
  return (body.trim() || question).replace(/[a-zA-Z0-9_./:-]{32,}/g, '…').replace(/\s+/g, ' ')
}

function recheckReasons(group: DecisionGroup): string[] {
  const reasons = new Set<string>()
  for (const item of group.items) {
    if (!item.baselineOk) {
      reasons.add(translate('auto.components.auto-evolve-center.item.baseline', 'baseline'))
    }
    if (!item.authorizationOk) {
      reasons.add(
        translate('auto.components.auto-evolve-center.item.authorization', 'authorization')
      )
    }
    if (!item.budgetOk) {
      reasons.add(translate('auto.components.auto-evolve-center.item.budget', 'budget'))
    }
    for (const reason of item.decisionBlockers ?? []) {
      reasons.add(reason)
    }
  }
  return [...reasons]
}

/**
 * Anchored read-only decision preview popover (issue #393, design 08).
 * Strictly read-only: previews blocking decisions and jumps into
 * Tasks → Auto Evolve → Decisions/Reviews without approving, widening scope,
 * or snoozing. Closing via Esc, outside click, or Close restores prior focus
 * (including active terminal split pane, unsent input, and scroll position).
 */
export function AutoEvolveQuickDecisionsPopover({
  summary,
  now,
  side = 'right',
  align = 'start',
  trigger
}: AutoEvolveQuickDecisionsPopoverProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const { captureReturnFocus, skipReturnFocus } = useModalReturnFocus(open)

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        captureReturnFocus()
      }
      setOpen(nextOpen)
    },
    [captureReturnFocus]
  )

  const jumpToDecision = useCallback(
    (group: DecisionGroup, openEvidence: boolean) => {
      const returnLocation = captureAutoEvolveReturnLocation()
      skipReturnFocus()
      setOpen(false)
      navigateToAutoEvolveCenter({
        view: 'decisions',
        group,
        openEvidence,
        returnLocation
      })
    },
    [skipReturnFocus]
  )

  const jumpToView = useCallback(
    (
      view: 'overview' | 'decisions' | 'reviews' | 'activity',
      activityStop?: { repo: string; poolId?: string }
    ) => {
      const returnLocation = captureAutoEvolveReturnLocation()
      skipReturnFocus()
      setOpen(false)
      navigateToAutoEvolveCenter({ view, activityStop, returnLocation })
    },
    [skipReturnFocus]
  )

  const handleCloseAutoFocus = useCallback((event: Event) => {
    // Prevent Radix from yanking focus back to the sidebar trigger when returning
    // to the terminal; useModalReturnFocus restores the exact terminal split leaf.
    if (useAppStore.getState().activeView === 'terminal') {
      event.preventDefault()
    }
  }, [])

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={8}
        collisionPadding={12}
        wheelScroll
        onCloseAutoFocus={handleCloseAutoFocus}
        data-testid="auto-evolve-quick-decisions-popover"
        className="ae-scope flex max-h-[min(640px,var(--radix-popover-content-available-height,78vh))] w-[min(460px,calc(100vw-24px))] max-w-[var(--radix-popover-content-available-width,calc(100vw-24px))] flex-col"
      >
        <div className="ae-hairline-b flex shrink-0 items-center gap-2 px-4 py-3">
          <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">
            {summary.decisionCount > 0
              ? translate('auto.components.auto-evolve-center.popover.title', 'Needs your decision')
              : translate(
                  'auto.components.auto-evolve-center.popover.titleAttention',
                  'Auto Evolve needs attention'
                )}
          </h2>
          <span className="min-w-0 truncate text-xs tabular-nums text-muted-foreground">
            {[
              summary.decisionCount > 0
                ? translate(
                    'auto.components.auto-evolve-center.popover.summary',
                    '{{decisions}} decisions · blocking {{blocked}}',
                    {
                      decisions: summary.decisionCount,
                      blocked: summary.blockedTaskCount
                    }
                  )
                : null,
              summary.circuitBreakStops.length > 0
                ? translate(
                    'auto.components.auto-evolve-center.popover.guardrailStops',
                    '{{count}} guardrail stops',
                    { count: summary.circuitBreakStops.length }
                  )
                : null,
              summary.resumablePoolStops.length > 0
                ? translate(
                    'auto.components.auto-evolve-center.popover.poolResume',
                    '{{count}} pools ready to resume',
                    { count: summary.resumablePoolStops.length }
                  )
                : null,
              summary.reviewCount > 0
                ? translate(
                    'auto.components.auto-evolve-center.popover.pendingReviews',
                    '{{count}} pending reviews',
                    { count: summary.reviewCount }
                  )
                : null,
              summary.pendingDeliveryCount > 0
                ? translate(
                    'auto.components.auto-evolve-center.popover.pendingDeliveries',
                    '{{count}} awaiting delivery',
                    { count: summary.pendingDeliveryCount }
                  )
                : null
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="ml-auto shrink-0"
            onClick={() => setOpen(false)}
            aria-label={translate('auto.components.auto-evolve-center.popover.close', 'Close')}
          >
            <X className="size-3.5" />
          </Button>
        </div>

        <div
          tabIndex={0}
          role="region"
          aria-label={translate(
            'auto.components.auto-evolve-center.popover.title',
            'Needs your decision'
          )}
          className="scrollbar-sleek ae-rows min-h-0 overflow-y-auto overscroll-contain focus-visible:outline-offset-[-2px]"
        >
          {summary.decisionGroups.map((group) => {
            const { decision } = group
            const blockedTasks = new Set(group.items.map(blockedTaskKey)).size
            const tasks = group.items.map(
              (item) => itemProject(item) + (item.issue ? ' #' + item.issue : '')
            )
            const reasons = recheckReasons(group)
            const mentor = decision.type === 'mentor_escalate'
            const expired = group.validUntil <= now
            const remainingText = expired
              ? translate('auto.components.auto-evolve-center.card.expired', 'Expired')
              : translate('auto.components.auto-evolve-center.popover.dueIn', 'Due in {{time}}', {
                  time: formatCenterRemaining(Math.max(0, group.validUntil - now))
                })
            const recommended = decision.recommended
            const recommendedDetail = recommended ? decision.comparison?.[recommended] : undefined
            const choice =
              mentor && recommended === 'continue'
                ? translate('auto.components.auto-evolve-center.popover.resume', 'Continue')
                : decisionOptionLabel(decision.type, recommended)
            const details = [
              decision.question,
              decision.impact,
              decision.consequence,
              recommended &&
                translate(
                  'auto.components.auto-evolve-center.popover.recommended',
                  'Recommended: {{choice}}',
                  { choice: recommended }
                ),
              recommendedDetail?.benefit,
              recommendedDetail?.cost,
              recommendedDetail?.risk,
              decision.evidence,
              decision.rollback
            ].filter(Boolean)

            return (
              <div
                key={group.key}
                data-testid="auto-evolve-popover-decision-item"
                data-decision-key={group.key}
                className="flex flex-col gap-2.5 px-4 py-3.5 text-xs wrap-anywhere"
              >
                <div className="flex items-center gap-2">
                  <h3 className="flex min-w-0 flex-1 gap-1 font-semibold" title={tasks.join(', ')}>
                    <span className="truncate">{itemProject(group.items[0])}</span>
                    {group.items[0].issue > 0 && (
                      <span className="shrink-0">#{group.items[0].issue}</span>
                    )}
                    {tasks.length > 1 && <span className="shrink-0">+{tasks.length - 1}</span>}
                  </h3>
                  <span
                    className={
                      expired
                        ? 'ml-auto inline-flex shrink-0 items-center gap-1 text-xs font-medium text-destructive tabular-nums'
                        : 'ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-status-warning tabular-nums'
                    }
                  >
                    <Clock className="size-3 shrink-0" aria-hidden />
                    {remainingText}
                  </span>
                </div>

                <p className="line-clamp-3 text-sm leading-snug font-normal">
                  {previewQuestion(decision)}
                </p>
                {recommended && (
                  <p className="line-clamp-2 text-status-success">
                    {translate(
                      'auto.components.auto-evolve-center.popover.recommended',
                      'Recommended: {{choice}}',
                      { choice }
                    )}
                  </p>
                )}
                {reasons.length > 0 && (
                  <p className="text-destructive">
                    {translate(
                      'auto.components.auto-evolve-center.card.notReady',
                      'Recheck pending'
                    )}{' '}
                    · {reasons.join(' · ')}
                  </p>
                )}
                <details className="text-muted-foreground">
                  <summary className="cursor-pointer">
                    {mentor
                      ? translate(
                          'auto.components.auto-evolve-center.popover.mentor',
                          'Mentor escalation'
                        )
                      : decisionTypeLabel(decision.type)}
                    {' · '}
                    {translate(
                      'auto.components.auto-evolve-center.popover.details',
                      'Full details'
                    )}
                  </summary>
                  <div className="mt-2 space-y-2 leading-relaxed whitespace-pre-wrap">
                    <p>{tasks.join(', ')}</p>
                    {details.map((text, index) => (
                      <p key={index}>{text}</p>
                    ))}
                  </div>
                </details>

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    className="max-w-full"
                    onClick={() => jumpToDecision(group, true)}
                  >
                    <span className="truncate">
                      {translate(
                        'auto.components.auto-evolve-center.popover.openEvidence',
                        'Compare options & evidence'
                      )}
                    </span>
                    <ArrowRight className="size-3" />
                  </Button>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {translate(
                      'auto.components.auto-evolve-center.card.blocked',
                      'Blocking {{count}}',
                      { count: blockedTasks }
                    )}
                  </span>
                </div>
              </div>
            )
          })}
          <AutoEvolvePopoverQueueRows summary={summary} onJump={jumpToView} />
        </div>
        <button
          type="button"
          onClick={() => jumpToView(summary.decisionCount > 0 ? 'decisions' : 'overview')}
          className="flex w-full shrink-0 items-center gap-2 border-t border-border px-4 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-accent"
        >
          <span className="min-w-0 flex-1 truncate">
            {summary.decisionCount > 0
              ? translate(
                  'auto.components.auto-evolve-center.popover.openCenter',
                  'Open Decision Center'
                )
              : translate(
                  'auto.components.auto-evolve-center.popover.openCenterAll',
                  'Open Auto Evolve'
                )}
          </span>
          <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      </PopoverContent>
    </Popover>
  )
}
