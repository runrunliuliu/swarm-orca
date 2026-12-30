import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveDeliveryQueue,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import {
  deliveryAttentionLabel,
  deliveryQueueBucketLabel,
  deliveryQueueStageLabel
} from './auto-evolve-center-labels'
import { formatCenterAge, formatCenterTimestamp } from './auto-evolve-center-model'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

/** Buckets where a delivery is actively in flight: the manual Deliver entry
 *  must not offer a second launch while the queue owns the request (AD6). */
const ACTIVE_DELIVERY_BUCKETS = new Set(['executing', 'pending_merge', 'closing'])

export function deliveryQueueStageActive(queue: AutoEvolveDeliveryQueue | undefined): boolean {
  return queue?.bucket != null && ACTIVE_DELIVERY_BUCKETS.has(queue.bucket)
}

/** Only http(s) becomes an anchor; the queue's PR link is server-derived but
 *  the renderer still refuses any other scheme before rendering it. */
function safeWebUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null
  }
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : null
  } catch {
    return null
  }
}

function queuePrUrl(queue: AutoEvolveDeliveryQueue): string | null {
  return (
    safeWebUrl(queue.resolved?.prUrl) ??
    safeWebUrl(queue.launch?.existingPullRequest?.url) ??
    null
  )
}

function bucketPillClass(queue: AutoEvolveDeliveryQueue): string {
  if (queue.humanNeeded === true || queue.bucket === 'blocked') {
    return 'ae-pill--danger'
  }
  switch (queue.bucket) {
    case 'delivered':
      return 'ae-pill--success'
    case 'executing':
    case 'pending_merge':
    case 'closing':
      return 'ae-pill--info'
    case null:
    case undefined:
    default:
      return 'ae-pill--neutral'
  }
}

/** AD6 (issue #701): the per-task delivery-queue projection — stage bucket,
 *  agent/model, PR, last step, block reason and the server-validated queue
 *  operations. Every field comes from `item.deliveryQueue`; the requestKey
 *  fence means a stale click is refused server-side, never retried blindly. */
export function DeliveryQueueStatus({
  model,
  item
}: {
  model: AutoEvolveCenterModel
  item: AutoEvolveItem
}): React.JSX.Element | null {
  const queue = item.deliveryQueue
  if (!queue) {
    return null
  }
  const requestKey = queue.requestKey ?? null
  const agent = queue.agent ?? item.agent ?? ''
  const modelId = queue.model ?? item.modelId ?? ''
  const agentModel = [agent, modelId].filter(Boolean).join(':')
  const targetBranch = queue.target?.branch ?? ''
  const prUrl = queuePrUrl(queue)
  const lastStepAt = queue.stageAt ?? queue.lastError?.at ?? null
  const lastStep = queue.lastStage ?? queue.stage ?? null
  // A recovered request keeps its lastError on the fold; only a live blocked
  // bucket may still show it, or a delivered item would read as broken.
  const blockReason =
    queue.humanNeeded === true
      ? deliveryAttentionLabel(queue.attention)
      : queue.bucket === 'blocked' && queue.lastError?.code
        ? queue.lastError.code.replace(/_/g, ' ')
        : ''
  const promotePending =
    requestKey !== null &&
    model.pending.has(`delivery-promote:${item.id}:${requestKey}`)
  const retryPending =
    requestKey !== null && model.pending.has(`delivery-retry:${item.id}:${requestKey}`)
  const operations = queue.operations ?? []

  return (
    <div
      className="flex flex-col gap-1.5 rounded-md border border-border/60 bg-muted/20 px-3 py-2"
      data-testid="delivery-queue-status"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={`ae-pill ${bucketPillClass(queue)}`}>
          {deliveryQueueBucketLabel(queue.bucket)}
        </span>
        {queue.stage ? (
          <span className="text-[11px] text-muted-foreground">
            {deliveryQueueStageLabel(queue.stage)}
          </span>
        ) : null}
        {agentModel ? (
          <span className="font-mono text-[10px] text-muted-foreground/80">{agentModel}</span>
        ) : null}
        {targetBranch ? (
          <span className="font-mono text-[10px] text-muted-foreground/80">
            {queue.target?.remote ? `${queue.target.remote}:` : ''}
            {targetBranch}
          </span>
        ) : null}
        {prUrl ? (
          <a
            href={prUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-foreground/80 underline-offset-2 hover:underline"
          >
            {translate('auto.components.auto-evolve-center.deliveryQueue.viewPr', 'PR')}
          </a>
        ) : null}
        <span className="min-w-0 flex-1" />
        {operations.includes('promote') ? (
          <Button
            size="xs"
            variant="secondary"
            disabled={requestKey === null || promotePending}
            onClick={() => {
              if (requestKey !== null) {
                void model.deliveryPromote(item.id, requestKey)
              }
            }}
          >
            {translate(
              'auto.components.auto-evolve-center.deliveryQueue.sendNow',
              'Send now'
            )}
          </Button>
        ) : null}
        {operations.includes('retry') ? (
          <Button
            size="xs"
            variant="outline"
            disabled={requestKey === null || retryPending}
            onClick={() => {
              if (requestKey !== null) {
                void model.deliveryRetry(item.id, requestKey)
              }
            }}
          >
            {translate('auto.components.auto-evolve-center.deliveryQueue.retry', 'Retry')}
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
        {lastStep ? (
          <span>
            {translate(
              'auto.components.auto-evolve-center.deliveryQueue.lastStep',
              'Last step'
            )}
            : {deliveryQueueStageLabel(lastStep)}
            {lastStepAt !== null ? ` · ${formatCenterAge(lastStepAt, model.now)}` : ''}
          </span>
        ) : null}
        {queue.nextCheckAt != null &&
        (queue.bucket === 'queued' || queue.bucket === 'blocked') ? (
          <span>
            {translate(
              'auto.components.auto-evolve-center.deliveryQueue.nextCheck',
              'Next check'
            )}{' '}
            {formatCenterTimestamp(queue.nextCheckAt)}
          </span>
        ) : null}
        {queue.claims !== undefined && queue.claims > 0 ? (
          <span>
            {translate(
              'auto.components.auto-evolve-center.deliveryQueue.attempts',
              'Attempts'
            )}{' '}
            {queue.claims}
          </span>
        ) : null}
      </div>
      {blockReason ? (
        <p
          className={
            queue.humanNeeded === true
              ? 'break-words text-[11px] text-destructive'
              : 'break-words text-[11px] text-muted-foreground'
          }
        >
          {queue.humanNeeded === true
            ? translate(
                'auto.components.auto-evolve-center.deliveryQueue.needsHuman',
                'Needs attention: {{reason}}',
                { reason: blockReason }
              )
            : blockReason}
        </p>
      ) : null}
    </div>
  )
}

/** Compact stage badge for the active-delivery guard: shown instead of the
 *  launch entry while the queue owns the request (AD6). */
export function DeliveryQueueStageBadge({
  queue
}: {
  queue: AutoEvolveDeliveryQueue | undefined
}): React.JSX.Element | null {
  if (!queue || !deliveryQueueStageActive(queue)) {
    return null
  }
  return (
    <Badge variant="secondary" data-testid="delivery-queue-active-badge">
      {deliveryQueueBucketLabel(queue.bucket)}
      {queue.stage ? ` · ${deliveryQueueStageLabel(queue.stage)}` : ''}
    </Badge>
  )
}
