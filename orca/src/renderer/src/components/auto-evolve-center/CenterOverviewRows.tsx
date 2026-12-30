import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterStream } from './auto-evolve-center-tabs'
import {
  formatCenterAge,
  formatCenterDuration,
  itemProject,
  itemTaskFlowMerged
} from './auto-evolve-center-model'
import {
  deliveryQueueBucketLabel,
  itemStatusLabel,
  taskFlowReasonLabel
} from './auto-evolve-center-labels'
import { AutoEvolveDeliverEntry } from './AutoEvolveDeliverEntry'

/** Quiet status dot + label for recent rows (#718): one hue per outcome, no
 *  pill chrome — the list stays scannable next to the metrics band. */
function statusDotClass(item: AutoEvolveItem): string {
  if (itemTaskFlowMerged(item) || item.state === 'Accepted') {
    return 'bg-status-success'
  }
  if (item.taskFlow?.state === 'pending_review' || item.state === 'ReadyForReview') {
    return 'bg-[var(--ae-info)]'
  }
  if (item.state === 'NeedsDecision') {
    return 'bg-status-warning'
  }
  if (['Failed', 'Rejected', 'Blocked'].includes(item.state)) {
    return 'bg-destructive'
  }
  return 'bg-muted-foreground/50'
}

function modelLabel(item: AutoEvolveItem): string {
  const agent = item.agent || ''
  const model = item.modelId || ''
  if (agent && model) {
    return `${agent}:${model}`
  }
  return agent || model || '—'
}

export function CenterRunRow({
  item,
  now,
  onOpenStream
}: {
  item: AutoEvolveItem
  now: number
  onOpenStream: (stream: AutoEvolveCenterStream) => void
}): React.JSX.Element {
  const activityAt = item.activityAt ?? item.startedAt ?? null
  const taskFlowMerged = item.taskFlow?.state === 'merged'
  const merged = itemTaskFlowMerged(item)
  const action =
    item.kind === 'review'
      ? { stream: 'reviews' as const, key: 'review' }
      : item.kind === 'decision'
        ? { stream: 'decisions' as const, key: 'decide' }
        : null
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5">
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
            {item.issue ? `#${item.issue}` : itemProject(item)}
          </span>
          <span className="truncate text-[13px] font-medium text-foreground">{item.title}</span>
          {merged && !taskFlowMerged && item.kind !== 'delivery' ? (
            <span className="text-[11px] font-medium [color:var(--status-success)]">
              {translate('auto.components.auto-evolve-center.overview.merged', 'Merged')}
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className={cn('size-1.5 rounded-full', statusDotClass(item))} aria-hidden />
            {item.kind === 'delivery' && item.merged == null && !taskFlowMerged
              ? item.deliveryQueue
                ? // AD6 (issue #701): the queue bucket names the live stage so
                  // Overview agrees with the DeliveryStream projection.
                  deliveryQueueBucketLabel(item.deliveryQueue.bucket)
                : translate(
                    'auto.components.auto-evolve-center.delivery.acceptedPending',
                    'Accepted · awaiting delivery'
                  )
              : itemStatusLabel(item)}
          </span>
          <span className="truncate">
            {item.taskFlow
              ? item.taskFlow.reason
                ? taskFlowReasonLabel(item.taskFlow.reason)
                : null
              : item.reason}
          </span>
          <span className="text-muted-foreground/70">{itemProject(item)}</span>
          {activityAt !== null ? (
            <span className="tabular-nums">{formatCenterAge(activityAt, now)}</span>
          ) : null}
        </span>
      </div>
      <div className="flex shrink-0 flex-col text-[11px] leading-tight">
        <span className="font-medium text-foreground/90">{modelLabel(item)}</span>
        {item.poolId ? <span className="text-muted-foreground/70">{item.poolId}</span> : null}
      </div>
      <span className="w-14 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">
        {item.durationMs !== null && item.durationMs !== undefined
          ? formatCenterDuration(item.durationMs)
          : '—'}
      </span>
      {item.kind === 'delivery' ? (
        // Issue #332: the overview row carries the same shared Deliver entry
        // and merge state as the reviews column — merged shows its PR link,
        // recorded-but-unmerged shows "awaiting merge".
        <AutoEvolveDeliverEntry item={item} />
      ) : action ? (
        <Button
          size="xs"
          variant={action.key === 'review' ? 'default' : 'secondary'}
          onClick={() => onOpenStream(action.stream)}
        >
          {action.key === 'review'
            ? translate('auto.components.auto-evolve-center.overview.action.review', 'Review')
            : translate('auto.components.auto-evolve-center.overview.action.decide', 'Decide')}
        </Button>
      ) : null}
    </li>
  )
}

export function NeedsYouRow({
  kind,
  title,
  sub,
  actionLabel,
  onOpen,
  testId
}: {
  kind: 'review' | 'decision'
  title: string
  sub: string
  actionLabel: string
  onOpen: (opener: HTMLElement) => void
  testId: string
}): React.JSX.Element {
  return (
    <li
      data-testid={testId}
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5',
        kind === 'review' ? 'ae-row--pending' : 'ae-row--decision'
      )}
    >
      <span
        className={cn(
          'ae-pill ae-pill--xs',
          kind === 'review' ? 'ae-pill--info' : 'ae-pill--warning'
        )}
      >
        {kind === 'review'
          ? translate('auto.components.auto-evolve-center.needsYou.review', 'Review')
          : translate('auto.components.auto-evolve-center.needsYou.decision', 'Decision')}
      </span>
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
        <span className="truncate text-[13px] font-medium text-foreground">{title}</span>
        <span className="truncate text-[11px] text-muted-foreground">{sub}</span>
      </div>
      <Button
        size="xs"
        variant={kind === 'review' ? 'default' : 'secondary'}
        onClick={(event) => onOpen(event.currentTarget)}
      >
        {actionLabel}
      </Button>
    </li>
  )
}
