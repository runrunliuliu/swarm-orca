import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import {
  formatCenterAge,
  formatCenterDuration,
  itemProject,
  itemTaskFlowMerged
} from './auto-evolve-center-model'
import {
  itemStatusLabel,
  taskFlowReasonLabel
} from './auto-evolve-center-labels'
import { DeliveryHint, ItemChecks, TaskFlowActions } from './ItemStreams'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

/**
 * Review detail overlay (#718): the same accept/send-back verdicts the
 * Reviews stream offers, opened in place from the overview's needs-you list
 * so Esc returns focus to the triggering row. Nothing is pre-approved — the
 * user still picks a verdict explicitly.
 */
export function ReviewDetailSheet({
  item,
  model,
  focusReturnRef,
  onClose
}: {
  item: AutoEvolveItem | null
  model: AutoEvolveCenterModel
  focusReturnRef?: React.RefObject<HTMLElement | null>
  onClose: () => void
}): React.JSX.Element {
  const { now, pending, review } = model
  if (!item || itemTaskFlowMerged(item)) {
    return <Sheet open={false} onOpenChange={(open) => !open && onClose()} />
  }
  const busy = pending.has(`review:${item.id}`)
  const taskFlowReview = item.taskFlow?.state === 'pending_review'
  const flowReason = item.taskFlow?.reason ? taskFlowReasonLabel(item.taskFlow.reason) : null
  const detail = taskFlowReview
    ? [itemStatusLabel(item), flowReason].filter(Boolean).join(' · ')
    : item.verificationCommand || item.reason
  const ready = Boolean(item.head)
  const activityAt = item.activityAt ?? item.startedAt ?? null

  const submit = async (verdict: 'accepted' | 'rejected'): Promise<void> => {
    const ok = await review(item.id, verdict)
    if (ok) {
      onClose()
    }
  }

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        className="w-full overflow-hidden sm:max-w-[560px]"
        data-testid="review-detail-sheet"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          focusReturnRef?.current?.focus()
        }}
      >
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-1.5 pr-8">
            <Badge variant="outline">
              {translate('auto.components.auto-evolve-center.reviewSheet.kind', 'Review')}
            </Badge>
            <Badge variant="secondary">{itemStatusLabel(item)}</Badge>
            {item.issue ? <Badge variant="outline">#{item.issue}</Badge> : null}
          </div>
          <SheetTitle className="mt-2">{item.title}</SheetTitle>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
            <span>{itemProject(item)}</span>
            {activityAt !== null ? (
              <span className="tabular-nums">
                {translate(
                  'auto.components.auto-evolve-center.reviewSheet.activeAgo',
                  'active {{age}}',
                  { age: formatCenterAge(activityAt, now) }
                )}
              </span>
            ) : null}
            {item.durationMs !== null && item.durationMs !== undefined ? (
              <span className="tabular-nums">
                {formatCenterDuration(item.durationMs)}
              </span>
            ) : null}
          </div>
        </SheetHeader>

        <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
          <section className="flex flex-col gap-1.5">
            <h4 className="text-xs font-semibold text-foreground">
              {translate(
                'auto.components.auto-evolve-center.reviewSheet.detailTitle',
                'Verification & context'
              )}
            </h4>
            <div className="flex flex-col gap-1.5 rounded-md bg-muted/30 px-3 py-2.5 text-xs">
              {detail ? <p className="break-words text-foreground/90">{detail}</p> : null}
              {item.head ? (
                <p className="font-mono text-[11px] text-muted-foreground">
                  {item.head.slice(0, 12)}
                </p>
              ) : null}
              <ItemChecks item={item} />
              <DeliveryHint item={item} />
            </div>
          </section>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 px-5 py-3">
          {taskFlowReview ? (
            <TaskFlowActions model={model} item={item} />
          ) : (
            <>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || !ready}
                onClick={() => void submit('accepted')}
              >
                {translate('auto.components.auto-evolve-center.review.accept', 'Accept')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void submit('rejected')}
              >
                {translate('auto.components.auto-evolve-center.review.reject', 'Send back')}
              </Button>
              {!ready ? (
                <span className="text-[11px] text-muted-foreground">
                  {translate(
                    'auto.components.auto-evolve-center.review.notReady',
                    'Recheck pending — verdicts stay available once facts are fresh.'
                  )}
                </span>
              ) : null}
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
