import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import {
  retryGateReasonLabel,
  itemStateLabel,
  itemStatusLabel,
  taskFlowReasonLabel
} from './auto-evolve-center-labels'
import { itemProject, itemTaskFlowMerged } from './auto-evolve-center-model'
import { AutoEvolveDeliverEntry } from './AutoEvolveDeliverEntry'
import { DeliveryQueueStatus } from './DeliveryQueueStatus'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

export function DeliveryHint({ item }: { item: AutoEvolveItem }): React.JSX.Element | null {
  const hint = item.deliveryHint ?? item.delivery?.deliveryHint
  if (!hint) {
    return null
  }
  const details = [
    hint.hint,
    hint.restartLevel !== 'none' && `${hint.restartScopes.join(', ')} · ${hint.restartLevel}`,
    hint.e2eLevel !== 'not-required' && `E2E · ${hint.e2eLevel}`
  ].filter(Boolean)
  if (!details.length && !hint.checklist.length) {
    return null
  }
  return (
    <div className="space-y-1 break-words text-xs">
      {details.length > 0 && <p>{details.join(' · ')}</p>}
      {hint.checklist.length > 0 && (
        <ul className="list-disc pl-4 text-muted-foreground">
          {hint.checklist.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function ItemChecks({ item }: { item: AutoEvolveItem }): React.JSX.Element {
  const checks: { ok: boolean; label: string }[] = [
    {
      ok: item.baselineOk,
      label: translate('auto.components.auto-evolve-center.item.baseline', 'baseline')
    },
    {
      ok: item.authorizationOk,
      label: translate('auto.components.auto-evolve-center.item.authorization', 'authorization')
    },
    {
      ok: item.budgetOk,
      label: translate('auto.components.auto-evolve-center.item.budget', 'budget')
    }
  ]
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {checks.map((check) => (
        <Badge key={check.label} variant={check.ok ? 'secondary' : 'destructive'}>
          {check.ok ? '✓' : '✕'} {check.label}
        </Badge>
      ))}
      {item.decisionBlockers?.map((reason) => (
        <span key={reason} className="w-full break-words text-xs text-destructive">
          {reason}
        </span>
      ))}
    </span>
  )
}

function ItemTitle({ item }: { item: AutoEvolveItem }): React.JSX.Element {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className="truncate text-[13px] font-medium text-foreground">{item.title}</span>
      <span className="font-mono text-[10px] text-muted-foreground">
        {itemProject(item)}
        {item.issue ? `#${item.issue}` : ''}
      </span>
      {item.head ? (
        <span className="font-mono text-[10px] text-muted-foreground/70">
          {item.head.slice(0, 8)}
        </span>
      ) : null}
    </span>
  )
}

/** Reviews stream: verified deliveries of any classified risk awaiting an accept/reject. */
export function ReviewStream({
  model,
  items
}: {
  model: AutoEvolveCenterModel
  items: AutoEvolveItem[]
}): React.JSX.Element {
  const { pending, review } = model
  if (items.length === 0) {
    return (
      <p className="rounded-md border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.stream.emptyReviews',
          'No deliveries awaiting review.'
        )}
      </p>
    )
  }
  return (
    <div className="flex flex-col gap-2" data-testid="review-stream">
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.stream.reviewNote',
          'Accepted means the review passed — it never merges or deploys automatically.'
        )}
      </p>
      {items.map((item) => {
        const busy = pending.has(`review:${item.id}`)
        const taskFlowReview = item.taskFlow?.state === 'pending_review'
        const flowReason = item.taskFlow?.reason
          ? taskFlowReasonLabel(item.taskFlow.reason)
          : null
        const detail = taskFlowReview
          ? [itemStatusLabel(item), flowReason].filter(Boolean).join(' · ')
          : item.verificationCommand || item.reason
        // Review is bound to a verified head, not permission to resume execution.
        const ready = Boolean(item.head)
        return (
          <article
            key={item.id}
            data-testid="review-item"
            className="flex flex-col gap-1.5 rounded-lg bg-card px-4 py-3 shadow-[inset_0_0_0_1px_var(--border)]"
          >
            <ItemTitle item={item} />
            <div className="flex flex-wrap items-center gap-2">
              <code className="break-all text-xs text-muted-foreground">{detail}</code>
            </div>
            <DeliveryHint item={item} />
            <div className="flex items-center gap-2 border-t border-border/50 pt-2">
              {taskFlowReview ? (
                <TaskFlowActions model={model} item={item} />
              ) : (
                <>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || !ready}
                    onClick={() => void review(item.id, 'accepted')}
                  >
                    {translate('auto.components.auto-evolve-center.review.accept', 'Accept')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void review(item.id, 'rejected')}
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
          </article>
        )
      })}
    </div>
  )
}

/** Accepted-pending-delivery column (issue #332): items whose review passed
 *  and now wait for the operator's Deliver entry. They are never counted in
 *  the pending-review pill — acceptance already happened. */
export function DeliveryStream({
  model,
  items
}: {
  model: AutoEvolveCenterModel
  items: AutoEvolveItem[]
}): React.JSX.Element | null {
  if (items.length === 0) {
    return null
  }
  return (
    <div className="flex flex-col gap-2" data-testid="delivery-stream">
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.stream.deliveryNote',
          'Accepted and awaiting delivery — accepting never merges or deploys automatically.'
        )}
      </p>
      {items.map((item) => (
        <article
          key={item.id}
          data-testid="delivery-item"
          className="flex flex-col gap-1.5 rounded-lg bg-card px-4 py-3 shadow-[inset_0_0_0_1px_var(--border)]"
        >
          <ItemTitle item={item} />
          <DeliveryHint item={item} />
          <DeliveryQueueStatus model={model} item={item} />
          <div className="flex flex-wrap items-center gap-2 border-t border-border/50 pt-2">
            <ItemChecks item={item} />
            <span className="min-w-0 flex-1" />
            <AutoEvolveDeliverEntry item={item} />
            <TaskFlowActions model={model} item={item} />
          </div>
        </article>
      ))}
    </div>
  )
}

/** Operator retry approval for a terminal Failed/Cancelled attempt (#592).
 *  The button only appears while the scheduler reports the displayed attempt
 *  eligible; the backend re-verifies every proof before flipping permission. */
function RetryApproval({
  model,
  item
}: {
  model: AutoEvolveCenterModel
  item: AutoEvolveItem
}): React.JSX.Element | null {
  const retry = item.retry
  const taskKey = item.taskKey
  const [confirming, setConfirming] = useState(false)
  const [reason, setReason] = useState('')
  if (!retry || !taskKey) {
    return null
  }
  const pending = model.pending.has(`authorize-retry:${item.repo}:${retry.attemptId}`)
  if (retry.authorized) {
    return (
      <span className="mt-0.5 block text-[11px] text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.retry.authorized',
          'Retry authorized — applies to the next generation only.'
        )}
      </span>
    )
  }
  if (!retry.eligible) {
    return (
      <span className="mt-0.5 block text-[11px] text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.retry.blocked',
          'Retry blocked: {{reason}}',
          { reason: retry.reason ? retryGateReasonLabel(retry.reason) : '—' }
        )}
      </span>
    )
  }
  if (!confirming) {
    return (
      <span className="mt-0.5 block">
        <Button
          size="xs"
          variant="outline"
          disabled={pending}
          onClick={() => setConfirming(true)}
        >
          {translate(
            'auto.components.auto-evolve-center.retry.authorizeButton',
            'Authorize retry'
          )}
        </Button>
      </span>
    )
  }
  return (
    <span className="mt-1 flex flex-col gap-1.5">
      <span className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.retry.hint',
          'Approves exactly one new generation for this attempt. The scheduler still requires the recorded process-exit and workspace-disposal proofs; a later failure does not re-arm retry.'
        )}
      </span>
      <span className="flex items-center gap-2">
        <input
          type="text"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          aria-label={translate(
            'auto.components.auto-evolve-center.retry.reasonLabel',
            'Retry reason'
          )}
          className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground"
        />
        <Button
          size="xs"
          disabled={pending || !reason.trim()}
          onClick={() =>
            void model
              .authorizeRetry(item.repo, taskKey, retry.attemptId, reason.trim())
              .then((ok) => {
                if (ok) {
                  setConfirming(false)
                  setReason('')
                }
              })
          }
        >
          {translate(
            'auto.components.auto-evolve-center.retry.confirm',
            'Confirm retry'
          )}
        </Button>
        <Button size="xs" variant="ghost" disabled={pending} onClick={() => setConfirming(false)}>
          {translate('auto.components.auto-evolve-center.activity.cancel', 'Cancel')}
        </Button>
      </span>
    </span>
  )
}

/** Only an http(s) URL becomes an anchor; the flow's PR link is server-derived
 *  but the renderer still refuses any other scheme before rendering it. */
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

/** Task-level recovery/delivery actions (#623/#629). Each action binds to the
 *  displayed item id; the backend re-derives eligibility, the reviewed head and
 *  the merge proof from its own flow, so a stale click cannot fabricate a
 *  delivery. A button only appears when the flow already holds the branch/head
 *  the backend requires; otherwise we say what is missing instead of guessing. */
export function TaskFlowActions({
  model,
  item
}: {
  model: AutoEvolveCenterModel
  item: AutoEvolveItem
}): React.JSX.Element | null {
  const flow = item.taskFlow
  if (!flow || flow.state === 'merged') {
    return null
  }
  const targetBranch = flow.targetBranch?.trim() || ''
  const reverifyPending = model.pending.has(`task-reverify:${item.id}`)
  const reviewPending = model.pending.has(`task-review:${item.id}`)
  const syncPending = model.pending.has(`task-sync-delivery:${item.id}`)
  // Mirrors auto_evolve_center.py: reverify needs an eligible failed/pending
  // flow; review needs pending_review plus the flow's head and branch; sync
  // proves a merge against a branch (pending_merge already carries its head).
  const canReverify =
    flow.reverifyEligible === true &&
    (flow.state === 'failed' || flow.state === 'pending_reverify')
  const canReview =
    flow.state === 'pending_review' && Boolean(flow.headSha) && Boolean(targetBranch)
  const canSync =
    Boolean(targetBranch) && (flow.state === 'pending_merge' || Boolean(flow.headSha))
  const missingFacts = (flow.state === 'pending_review' && !canReview) || !canSync
  return (
    <span className="mt-1 flex flex-wrap items-center gap-1.5">
      {canReverify ? (
        <Button
          size="xs"
          variant="outline"
          disabled={reverifyPending}
          onClick={() => void model.taskReverify(item.id)}
        >
          {translate('auto.components.auto-evolve-center.taskFlow.reverify', 'Re-verify')}
        </Button>
      ) : null}
      {canReview ? (
        <>
          <Button
            size="xs"
            variant="secondary"
            disabled={reviewPending}
            onClick={() => void model.taskReview(item.id, 'accepted', targetBranch)}
          >
            {translate('auto.components.auto-evolve-center.taskFlow.accept', 'Accept task')}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={reviewPending}
            onClick={() => void model.taskReview(item.id, 'rejected', targetBranch)}
          >
            {translate('auto.components.auto-evolve-center.taskFlow.reject', 'Send back')}
          </Button>
        </>
      ) : null}
      {canSync ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={syncPending}
          onClick={() => void model.taskSyncDelivery(item.id, targetBranch)}
        >
          {translate('auto.components.auto-evolve-center.taskFlow.sync', 'Sync delivery')}
        </Button>
      ) : null}
      {missingFacts ? (
        <span className="text-[11px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.taskFlow.missingFacts',
            'Target branch or head not recorded yet — action unavailable.'
          )}
        </span>
      ) : null}
    </span>
  )
}

/** Notifications stream: informational only — nothing here requires an answer. */
export function NotificationStream({
  model,
  items
}: {
  model: AutoEvolveCenterModel
  items: AutoEvolveItem[]
}): React.JSX.Element {
  if (items.length === 0) {
    return (
      <p className="rounded-md border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.stream.emptyNotifications',
          'No notifications.'
        )}
      </p>
    )
  }
  return (
    <ul className="flex flex-col gap-1.5" data-testid="notification-stream">
      {items.map((item) => {
        const merged = itemTaskFlowMerged(item)
        const prUrl = merged ? safeWebUrl(item.taskFlow?.prUrl) : null
        const flowReason = item.taskFlow?.reason
        // A merged task is delivered history: show the flow's own label and
        // commit/PR instead of the stale attempt state and failure reason.
        const reason = merged
          ? ''
          : flowReason
            ? taskFlowReasonLabel(flowReason)
            : item.reason
        return (
          <li
            key={item.id}
            className="flex items-start gap-2 rounded-md bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
          >
            <span
              className={
                merged
                  ? 'mt-1.5 size-1.5 flex-none rounded-full bg-status-success'
                  : 'mt-1.5 size-1.5 flex-none rounded-full bg-muted-foreground/50'
              }
              aria-hidden
            />
            <span className="min-w-0">
              <ItemTitle item={item} />
              <span className="mt-0.5 block truncate">
                {itemStatusLabel(item)}
                {reason ? ` · ${reason}` : ''}
              </span>
              {merged ? (
                <span className="mt-0.5 flex flex-wrap items-center gap-2">
                  {item.taskFlow?.commit ? (
                    <span className="font-mono text-[10px]">
                      {item.taskFlow.commit.slice(0, 8)}
                    </span>
                  ) : null}
                  {prUrl ? (
                    <a
                      href={prUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[11px] underline-offset-2 hover:underline"
                    >
                      {translate('auto.components.auto-evolve-center.taskFlow.viewPr', 'PR')}
                    </a>
                  ) : null}
                </span>
              ) : null}
              {merged ? (
                // Keep the underlying attempt inspectable as history without
                // presenting it as the current failure.
                <span className="mt-0.5 block truncate text-[11px] opacity-80">
                  {translate(
                    'auto.components.auto-evolve-center.taskFlow.history',
                    'Historical attempt: {{state}}{{reason}}',
                    {
                      state: itemStateLabel(item.state),
                      reason: item.reason ? ` · ${item.reason}` : ''
                    }
                  )}
                </span>
              ) : null}
              {item.occupancy && (
                <span className="mt-0.5 block">
                  {translate('auto.components.auto-evolve-center.claim', 'Claim')}{' '}
                  {item.occupancy.issueClaim} ·{' '}
                  {translate('auto.components.auto-evolve-center.slot', 'Slot')}{' '}
                  {item.occupancy.executionSlot} ·{' '}
                  {translate('auto.components.auto-evolve-center.reservation', 'Reservation')}{' '}
                  {item.occupancy.reservation}
                </span>
              )}
              {merged ? null : <RetryApproval model={model} item={item} />}
              <TaskFlowActions model={model} item={item} />
            </span>
          </li>
        )
      })}
    </ul>
  )
}
