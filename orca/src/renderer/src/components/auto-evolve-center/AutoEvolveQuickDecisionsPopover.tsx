import React, { useCallback, useState } from 'react'
import { ArrowRight, ChevronRight, Clock, FileText, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useModalReturnFocus } from '@/hooks/useModalReturnFocus'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { blockedTaskKey } from './auto-evolve-attention-model'
import type { AutoEvolveAttentionSummary } from './auto-evolve-sidebar-attention'
import {
  formatCenterRemaining,
  itemProject,
  type DecisionGroup
} from './auto-evolve-center-model'
import { decisionTypeLabel } from './DecisionGroupCard'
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

function decisionGroupProjects(group: DecisionGroup): string[] {
  return [...new Set(group.items.map((item) => itemProject(item)))]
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
    (view: 'decisions' | 'reviews') => {
      const returnLocation = captureAutoEvolveReturnLocation()
      skipReturnFocus()
      setOpen(false)
      navigateToAutoEvolveCenter({ view, returnLocation })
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
        className="w-[min(460px,calc(100vw-24px))]"
      >
        <div className="ae-scope -m-4 flex max-h-[min(78vh,640px)] flex-col">
        <div className="ae-hairline-b flex items-center gap-2 px-4 py-3">
          <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.popover.title',
              'Needs your decision'
            )}
          </h2>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.popover.summary',
              '{{decisions}} decisions · blocking {{blocked}}',
              {
                decisions: summary.decisionCount,
                blocked: summary.blockedTaskCount
              }
            )}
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

        <div className="scrollbar-sleek ae-rows min-h-0 flex-1 overflow-y-auto">
          {summary.decisionGroups.map((group) => {
            const { decision } = group
            const blockedTasks = new Set(group.items.map(blockedTaskKey)).size
            const projects = decisionGroupProjects(group)
            const expired = group.validUntil <= now
            const remainingText = expired
              ? translate('auto.components.auto-evolve-center.card.expired', 'Expired')
              : translate(
                  'auto.components.auto-evolve-center.popover.dueIn',
                  'Due in {{time}}',
                  { time: formatCenterRemaining(Math.max(0, group.validUntil - now)) }
                )
            const recommended = decision.recommended
            const recommendedDetail = recommended ? decision.comparison?.[recommended] : undefined
            const rationale =
              recommendedDetail?.benefit ||
              recommendedDetail?.cost ||
              recommendedDetail?.risk ||
              ''

            return (
              <div
                key={group.key}
                data-testid="auto-evolve-popover-decision-item"
                data-decision-key={group.key}
                className="flex flex-col gap-2 px-4 py-3.5"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="ae-pill ae-pill--warning ae-pill--xs">
                    {decisionTypeLabel(decision.type)}
                  </span>
                  {decision.impact ? (
                    <span className="ae-pill ae-pill--neutral ae-pill--xs ae-pill--wrap">
                      {decision.impact}
                    </span>
                  ) : null}
                  <span className="min-w-0 truncate text-muted-foreground">
                    {projects.join(', ')}
                  </span>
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

                <h3 className="break-words text-sm font-semibold leading-snug text-foreground">
                  {decision.question}
                </h3>

                <p className="break-words text-xs leading-relaxed text-muted-foreground">
                  {decision.consequence
                    ? decision.consequence
                    : translate(
                        'auto.components.auto-evolve-center.popover.blockedFallback',
                        'Blocking {{count}} task(s) until decided; no automatic approval on expiry.',
                        { count: blockedTasks }
                      )}
                </p>

                {recommended ? (
                  <p className="break-words text-xs leading-relaxed text-muted-foreground">
                    <span className="font-medium text-status-success">
                      {translate(
                        'auto.components.auto-evolve-center.popover.recommended',
                        'Recommended: {{choice}}',
                        { choice: recommended }
                      )}
                    </span>
                    {rationale ? ` — ${rationale}` : null}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => jumpToDecision(group, true)}
                  >
                    {translate(
                      'auto.components.auto-evolve-center.popover.openEvidence',
                      'Compare options & evidence'
                    )}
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
        </div>

        <div className="ae-rows border-t border-border">
          {summary.reviewCount > 0 ? (
            <button
              type="button"
              onClick={() => jumpToView('reviews')}
              className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-xs transition-colors hover:bg-accent"
            >
              <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                {translate(
                  'auto.components.auto-evolve-center.popover.pendingReviews',
                  '{{count}} pending reviews',
                  { count: summary.reviewCount }
                )}
              </span>
              <span className="shrink-0 text-muted-foreground">
                {translate(
                  'auto.components.auto-evolve-center.popover.handleLater',
                  'Review queue'
                )}
              </span>
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => jumpToView('decisions')}
            className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-accent"
          >
            <span className="min-w-0 flex-1 truncate">
              {translate(
                'auto.components.auto-evolve-center.popover.openCenter',
                'Open Decision Center'
              )}
            </span>
            <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
