import React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import {
  TASK_WORKBENCH_DELIVER_NO_AGENT_NOTICE,
  revealTaskWorkbenchDeliverTab
} from '@/lib/task-workbench/task-workbench-deliver-launch'
import {
  DELIVERY_TERMINAL_MISSING_NOTICE,
  MENTOR_RELEASE_FAILED_NOTICE,
  submitTaskWorkbenchDeliver
} from '@/lib/task-workbench/task-workbench-deliver-submit'
import { useTaskWorkbenchDeliverAgentField } from '@/hooks/use-task-workbench-deliver-agent-field'
import { useTaskWorkbenchDeliverDirtyTree } from '@/hooks/use-task-workbench-deliver-dirty-tree'
import {
  taskWorkbenchDeliverDirtyTreeAttention,
  type TaskWorkbenchDeliverDirtyTree
} from '@/lib/task-workbench/task-workbench-deliver-dirty-tree'
import { useAutoEvolveDeliveryReceipt } from '../auto-evolve-center/use-auto-evolve-delivery-receipt'
import {
  DeliveryQueueStageBadge,
  deliveryQueueStageActive
} from '../auto-evolve-center/DeliveryQueueStatus'
import {
  deliveryQueueBucketLabel,
  deliveryQueueStageLabel
} from '../auto-evolve-center/auto-evolve-center-labels'
import { TaskWorkbenchPendingAction } from './task-workbench-pending-action'
import {
  TaskWorkbenchDeliverConfirm,
  type TaskWorkbenchDeliverConfirmValue
} from './task-workbench-deliver-confirm'
import { DeliverEntry } from './task-workbench-deliver-entry'
import { projectTaskWorkbenchDeliver } from './task-workbench-deliver-state'
import { DeliverFacts, DeliverStateChip } from './task-workbench-deliver-row-facts'
import type { DeliveryEvidence, TaskWorkbenchLayout, TaskWorkbenchView } from './task-workbench-view'

/**
 * Delivery, as the second fact row of the facts strip (README §7.4.2):
 * `交付 [未读取] 此视图不运行 git / PR 查询 [读取]`, or
 * `交付 3 个提交 · PR #431 草稿 · 检查 5/6 · 评审待处理 [展开]`.
 *
 * What it must never claim (README §7.3.1, §7.5):
 * - `view.delivery === undefined` is "no evidence read yet", not "nothing was
 *   delivered" — it degrades to a labelled fact, not a dashed warning box.
 * - An empty commit count and a missing `checks` entry are absences, so each
 *   count is rendered only when it exists.
 * - The word "Delivered" never appears: a merged PR says `merged`, and a
 *   failure / cancellation / 0-workspace view is simply not delivery evidence.
 *
 * Why the fold is on the row: §7.4.2 moved every section action onto its own
 * heading/row line, so `[Collapse ⌃]` no longer starts a line of its own.
 *
 * Why the delivery entry sits at the row's right end (§7.11): the reader who
 * wants to hand the workspace off is already reading "what do we know about this
 * task from outside the agents", and "delivered" is the fact that follows. It is
 * the last thing on the row, after the fold toggle, and it never adds a second
 * filled primary — the entry and the confirmation's submit are both `outline`
 * (README §7.4.2, §7.11.3 rule 2).
 *
 * The state and the one action come from `projectTaskWorkbenchDeliver`, the same
 * projection the sidebar entry reads, so the two entries cannot disagree about
 * whether this workspace may be delivered (§7.11.3 rule 1, rule 4).
 */

/** Stable id so the toggle's `aria-controls` names exactly the body it unfolds.
 *  One workbench per screen, so a constant id cannot collide. */
const BODY_ID = 'task-workbench-delivery-body'

/** P1b owns reading evidence; the control renders disabled until then
 *  (README §7.4.2 取舍 3). */
const NOT_WIRED = 'Not wired in this build yet'

function deliveryKeys(key: string): string {
  return `auto.components.TaskWorkbenchDelivery.${key}`
}

function deliverKeys(key: string): string {
  return `auto.components.TaskWorkbenchDeliver.${key}`
}

const AGENT_UNAVAILABLE_NOTICE = {
  key: deliverKeys('agentUnavailable'),
  fallback: 'The selected agent is no longer available on this host; choose another.'
}
const MODEL_UNAVAILABLE_NOTICE = {
  key: deliverKeys('modelUnavailable'),
  fallback: 'The selected model is no longer available on this host; refresh and choose again.'
}
// Issue #538: the same frozen sentences `AutoEvolveDeliverEntry` uses — this
// entry resolves the same receipt, so it refuses and confirms identically.
const AE_HEAD_UNKNOWN_NOTICE = {
  key: 'auto.components.auto-evolve-center.delivery.headUnknown',
  fallback: 'This workspace has no readable HEAD; delivery is refused.'
}
const AE_HEAD_MOVED_NOTICE = {
  key: 'auto.components.auto-evolve-center.delivery.headMoved',
  fallback:
    'The workspace HEAD changed after the review; confirm delivering from the current HEAD.'
}

const PULL_REQUEST_STATE_COPY: Record<
  NonNullable<DeliveryEvidence['pullRequest']>['state'],
  string
> = {
  draft: 'draft',
  open: 'open',
  merged: 'merged',
  closed: 'closed'
}

const REVIEW_STATE_COPY: Record<NonNullable<DeliveryEvidence['review']>, string> = {
  pending: 'Review pending',
  approved: 'Review approved',
  'changes-requested': 'Changes requested'
}

function PullRequestChip({
  pullRequest
}: {
  pullRequest: NonNullable<DeliveryEvidence['pullRequest']>
}): React.JSX.Element {
  return (
    <span className="flex shrink-0 items-center gap-1 text-[12px]">
      <span className="shrink-0 tabular-nums text-muted-foreground">
        {translate(deliveryKeys('pullRequestNumber'), 'PR #{{value0}}', {
          value0: String(pullRequest.number)
        })}
      </span>
      <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[11px] ring-1 ring-inset ring-border/60">
        {translate(
          deliveryKeys(`pullRequestState.${pullRequest.state}`),
          PULL_REQUEST_STATE_COPY[pullRequest.state]
        )}
      </span>
    </span>
  )
}

export function TaskWorkbenchDelivery({
  view,
  layout
}: {
  view: TaskWorkbenchView
  layout: TaskWorkbenchLayout
}): React.JSX.Element {
  useTranslation()
  // The layout decides the default and the user's click overrides it until the
  // panel remounts (P1a renders one fixed size per fixture, so a click is the
  // only thing that changes this within a mount).
  const [override, setOverride] = React.useState<boolean | null>(null)
  const delivery = view.delivery
  const expanded = override ?? layout.delivery === 'expanded'
  // The page's own issue number is the only source for the `关闭 issue` tick and
  // for the issue fact; the sidebar/wrapper simply has none (§7.12 A3).
  const issueNumber = view.tracker?.number

  // §7.11's one projection, read here exactly as the sidebar entry reads it.
  const projection = projectTaskWorkbenchDeliver(view)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  // Issue #538: when the delivered workspace is an accepted Auto Evolve item
  // still owed a merge writeback, the confirmation shows the reviewed-vs-live
  // HEAD drift and the submit carries the receipt — the same contract the
  // Reviews column's entry and the sidebar entry keep. `none` is untouched.
  // This shell stays store-free (import boundary), so the hook's own store
  // fallback supplies the live HEAD; only the host id crosses as data.
  // AD6 (issue #701): the lookup also feeds the row's queue-stage chip, so it
  // stays subscribed for the panel's lifetime — one listener on the shared
  // app-resident feed, not a per-row subscription.
  const autoEvolveDelivery = useAutoEvolveDeliveryReceipt({
    worktreeId: projection.workspaceId,
    active: true,
    executionHostId: view.workspaces.find(
      (workspace) => workspace.worktreeId === projection.workspaceId
    )?.executionHostId
  })
  const deliverHeadDrift =
    autoEvolveDelivery.lookup.status === 'ready'
      ? autoEvolveDelivery.lookup.headDrift
      : undefined
  // AD6: the item's sanitized queue projection — stage bucket/stage ride the
  // row so an in-flight or blocked delivery reads the same here as in Center.
  const deliveryQueue =
    autoEvolveDelivery.lookup.status === 'ready' ||
    autoEvolveDelivery.lookup.status === 'head-unknown'
      ? autoEvolveDelivery.lookup.deliveryQueue
      : undefined
  const queueStageText = deliveryQueue
    ? [
        deliveryQueueBucketLabel(deliveryQueue.bucket),
        deliveryQueue.stage ? deliveryQueueStageLabel(deliveryQueue.stage) : ''
      ]
        .filter((part) => part !== '')
        .join(' · ')
    : ''
  // While the queue owns an in-flight request the manual entry yields to the
  // stage badge — a second launch would only be refused by the claim mutex.
  const queueActive = deliveryQueueStageActive(deliveryQueue)
  // Why the guard lives for the whole panel lifetime: the launch is synchronous
  // once it starts, but a second click in the same panel must not be able to
  // start a second agent, and nothing here may clear the guard before the panel
  // closes (the launcher's own store re-check is the other half).
  const [submitting, setSubmitting] = React.useState(false)
  const entryRef = React.useRef<HTMLSpanElement | null>(null)
  const [confirmStyle, setConfirmStyle] = React.useState<React.CSSProperties | undefined>(undefined)
  // The agent picker and its per-agent model rows (issues #244, #250): the
  // hook describes the sync half at open so the panel mounts populated and
  // merges the executing host's configured models when the read lands.
  const { agentField, refresh: refreshAgentField, retry: retryAgentField, close: closeAgentField } =
    useTaskWorkbenchDeliverAgentField()
  // Issue #728: the panel-open dirty-tree read. `undefined` covers pending,
  // clean, failed and non-git reads alike — none of them may offer the commit
  // tick, so they all render exactly like before this feature existed.
  const { dirtyTree, refresh: refreshDirtyTree, close: closeDirtyTree } =
    useTaskWorkbenchDeliverDirtyTree()

  // Why measured: the facts strip clips its children (`overflow-hidden` in
  // TaskWorkbenchFacts.tsx), so the panel is placed with `position: fixed`
  // against the entry's own box instead of nesting an absolute child that would
  // be cut off at the strip's edge.
  const openConfirm = React.useCallback((): void => {
    refreshAgentField(projection.workspaceId)
    refreshDirtyTree(projection.workspaceId)
    const rect = entryRef.current?.getBoundingClientRect()
    setConfirmStyle(
      rect
        ? {
            position: 'fixed',
            top: rect.bottom + 6,
            right: Math.max(8, window.innerWidth - rect.right)
          }
        : undefined
    )
    setConfirmOpen(true)
  }, [projection.workspaceId, refreshAgentField, refreshDirtyTree])

  const closeConfirm = React.useCallback((): void => {
    closeAgentField()
    closeDirtyTree()
    setConfirmOpen(false)
    setSubmitting(false)
  }, [closeAgentField, closeDirtyTree])

  const revealDeliverSession = React.useCallback((): void => {
    const workspaceId = projection.workspaceId
    if (workspaceId === undefined) {
      return
    }
    // K4: a `conversationName` of DELIVER does not prove a marker tab exists
    // (a plain `customTitle` can produce the name). Reveal first; when there is
    // nothing to reveal, fall back to the confirmation, as the sidebar does.
    // `open-session` is the delivered row's action (§7.12): its report is the
    // only thing there is to open, so a stale row must not turn into a second
    // delivery.
    if (
      !revealTaskWorkbenchDeliverTab(workspaceId) &&
      projection.action.kind === 'open-terminal'
    ) {
      openConfirm()
    }
  }, [projection.action.kind, projection.workspaceId, openConfirm])

  // The only launch site for this entry. The three values go to
  // `launchTaskWorkbenchDeliver` untouched: the form decides them, the launcher
  // decides whether a session may start (§7.11.3 rules 3, 4).
  const submitDeliver = (value: TaskWorkbenchDeliverConfirmValue): void => {
    const workspaceId = projection.workspaceId
    if (workspaceId === undefined || submitting) {
      return
    }
    // K1: re-project at submit time. The panel stays mounted across a view
    // change (an agent can start Working, the workspace can be archived), and
    // the launcher only re-checks the DELIVER marker — not this eligibility.
    // A target that moved, disappeared or lost its right to deliver must not
    // launch; the one-writer case states the frozen reason, the rest just close.
    const current = projectTaskWorkbenchDeliver(view)
    if (current.workspaceId !== workspaceId || current.action.kind === 'none') {
      closeConfirm()
      return
    }
    if (current.action.kind === 'deliver' && !current.action.enabled) {
      closeConfirm()
      toast.error(
        translate(current.action.disabledReason.key, current.action.disabledReason.fallback)
      )
      return
    }
    if (current.action.kind === 'open-session') {
      // §7.12: a delivered workspace is not deliverable again. The panel can
      // outlive the state it was opened under (K1), so a completion fact that
      // arrived while it was open turns submit into the row's own action —
      // reveal the existing report — instead of a second delivery.
      revealTaskWorkbenchDeliverTab(workspaceId)
      closeConfirm()
      return
    }
    // `open-terminal` deliberately falls through: the launcher re-checks the
    // live marker, so a real session is revealed (`already-delivering`) and a
    // stale name-only row still launches (K4).
    // Issue #538: resolve the Auto Evolve receipt at submit time — a snapshot
    // push or HEAD move that landed while the panel was open is honoured, and
    // an unconfirmed drift refuses exactly like the Reviews entry.
    const receiptLookup = autoEvolveDelivery.resolve()
    if (receiptLookup.status === 'head-unknown') {
      closeConfirm()
      toast.error(translate(AE_HEAD_UNKNOWN_NOTICE.key, AE_HEAD_UNKNOWN_NOTICE.fallback))
      return
    }
    if (receiptLookup.status === 'ready' && receiptLookup.headDrift !== undefined) {
      const confirmedLiveHead = (value.confirmedLiveHead ?? '').trim().toLowerCase()
      if (confirmedLiveHead !== receiptLookup.headDrift.liveHead.trim().toLowerCase()) {
        toast.error(translate(AE_HEAD_MOVED_NOTICE.key, AE_HEAD_MOVED_NOTICE.fallback))
        return
      }
    }
    setSubmitting(true)
    // Issue #289: the shared submit path re-validates an explicit model
    // against the executing host's current candidates before launch — a
    // candidate disabled or a config Reloaded while the panel was open
    // refuses with `model-unavailable` so the reader re-picks, never a
    // silent fallback to another model.
    void submitTaskWorkbenchDeliver({
      worktreeId: workspaceId,
      value,
      issueNumber,
      source: 'task_page',
      ...(receiptLookup.status === 'ready'
        ? {
            deliveryReceipt: receiptLookup.receipt,
            deliveryClaimItemId: receiptLookup.itemId
          }
        : {})
    }).then((result) => {
      if (result.ok) {
        closeConfirm()
        return
      }
      if (result.reason === 'model-unavailable') {
        setSubmitting(false)
        refreshAgentField(workspaceId)
        toast.error(translate(MODEL_UNAVAILABLE_NOTICE.key, MODEL_UNAVAILABLE_NOTICE.fallback))
        return
      }
      if (result.reason === 'mentor-release-failed') {
        // Issue #389: the auto-release is part of delivery; a failed one means
        // the Mentor may still be live, so nothing was launched and the panel
        // stays open for a retry.
        setSubmitting(false)
        const notice = MENTOR_RELEASE_FAILED_NOTICE
        toast.error(translate(notice.key, notice.fallback))
        return
      }
      if (result.reason === 'agent-unavailable' || result.reason === 'no-agent') {
        // The panel stays open in both cases (issue #250): a stale pick
        // re-reads the candidates so the reader can choose again, and the
        // no-agent case keeps its guard while the shared terminal copy says
        // why (F6).
        if (result.reason === 'agent-unavailable') {
          setSubmitting(false)
          refreshAgentField(workspaceId)
        }
        const copy =
          result.reason === 'agent-unavailable' ? AGENT_UNAVAILABLE_NOTICE : TASK_WORKBENCH_DELIVER_NO_AGENT_NOTICE
        toast.error(translate(copy.key, copy.fallback))
        return
      }
      if (!revealTaskWorkbenchDeliverTab(workspaceId)) {
        const notice = DELIVERY_TERMINAL_MISSING_NOTICE
        toast.error(translate(notice.key, notice.fallback))
      }
      closeConfirm()
    })
  }

  const targetWorkspace =
    projection.workspaceId === undefined
      ? undefined
      : view.workspaces.find((workspace) => workspace.worktreeId === projection.workspaceId)
  const confirmHeading = targetWorkspace
    ? [targetWorkspace.repoName, targetWorkspace.branchName ?? targetWorkspace.worktreeName]
        .filter((part) => part !== '')
        .join(' · ')
    : ''
  // Issue #728: the read answers for the workspace it was started on; if the
  // projection moved while the panel was open, a stale tree must not offer
  // its tick or its notice for the new target.
  const matchedDirtyTree: TaskWorkbenchDeliverDirtyTree | undefined =
    dirtyTree !== undefined && dirtyTree.worktreeId === projection.workspaceId
      ? dirtyTree
      : undefined
  const confirmAttention =
    matchedDirtyTree === undefined
      ? projection.attention
      : [...projection.attention, taskWorkbenchDeliverDirtyTreeAttention(matchedDirtyTree)]
  // `open-terminal` is included on purpose: a failed reveal opens this panel
  // (K4), and submit re-projects before deciding whether to launch (K1).
  const confirm =
    confirmOpen && projection.action.kind !== 'none' && projection.workspaceId !== undefined ? (
      <TaskWorkbenchDeliverConfirm
        heading={confirmHeading}
        {...(view.targetBranchDefault !== undefined
          ? { defaultTargetBranch: view.targetBranchDefault }
          : {})}
        {...(issueNumber === undefined ? {} : { issueNumber })}
        attention={confirmAttention}
        {...(matchedDirtyTree === undefined ? {} : { dirtyTree: matchedDirtyTree })}
        {...(deliverHeadDrift !== undefined ? { headDrift: deliverHeadDrift } : {})}
        {...(agentField === null ? {} : { agentField })}
        submitting={submitting}
        onModelRetry={retryAgentField}
        onCancel={closeConfirm}
        onClose={closeConfirm}
        onSubmit={submitDeliver}
        style={confirmStyle}
      />
    ) : null

  const entry = queueActive ? (
    <DeliveryQueueStageBadge queue={deliveryQueue} />
  ) : (
    <DeliverEntry
      action={projection.action}
      entryRef={entryRef}
      onOpen={openConfirm}
      onReveal={revealDeliverSession}
    />
  )

  const queueStageChip =
    queueStageText === '' ? null : (
      <span
        className="text-[12px] text-muted-foreground"
        data-testid="task-workbench-delivery-queue-stage"
      >
        {queueStageText}
      </span>
    )

  const label = (
    <span className="shrink-0 text-[12px] font-semibold text-foreground">
      {translate(deliveryKeys('heading'), 'Delivery')}
    </span>
  )

  if (delivery === undefined) {
    return (
      <section
        data-testid="task-workbench-delivery"
        className="flex min-w-0 items-center gap-2 px-3 py-2"
      >
        {label}
        <DeliverStateChip projection={projection} />
        {queueStageChip}
        <DeliverFacts projection={projection} delivery={delivery} />
        <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">
          {translate(
            deliveryKeys('noEvidence'),
            'This view runs no git or PR lookup, so nothing here says the task was delivered.'
          )}
        </span>
        <TaskWorkbenchPendingAction
          label={translate(deliveryKeys('read'), 'Load evidence')}
          hint={translate(deliveryKeys('notWired'), NOT_WIRED)}
          testId="task-workbench-delivery-read"
        />
        {entry}
        {confirm}
      </section>
    )
  }

  const commitCount = delivery.commits?.count ?? 0
  const pullRequest = delivery.pullRequest
  const checks = delivery.checks
  const review = delivery.review

  return (
    <section data-testid="task-workbench-delivery" className="px-3 py-2">
      <Collapsible open={expanded} onOpenChange={setOverride}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {label}

          <DeliverStateChip projection={projection} />
          {queueStageChip}
          <DeliverFacts projection={projection} delivery={delivery} />

          {commitCount > 0 ? (
            <span className="text-[12px] tabular-nums" data-testid="task-workbench-delivery-commits">
              {translate(deliveryKeys('commitCount'), '{{value0}} commits', {
                value0: String(commitCount)
              })}
            </span>
          ) : null}

          {pullRequest ? <PullRequestChip pullRequest={pullRequest} /> : null}

          {checks ? (
            <span className="text-[12px] tabular-nums" data-testid="task-workbench-delivery-checks">
              {translate(deliveryKeys('checksCount'), 'checks {{value0}}/{{value1}}', {
                value0: String(checks.passing),
                value1: String(checks.total)
              })}
            </span>
          ) : null}

          {review ? (
            <span className="text-[12px] text-muted-foreground" data-testid="task-workbench-delivery-review">
              {translate(deliveryKeys(`review.${review}`), REVIEW_STATE_COPY[review])}
            </span>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="task-workbench-delivery-toggle"
            aria-expanded={expanded}
            aria-controls={BODY_ID}
            onClick={() => setOverride(!expanded)}
            className="ml-auto shrink-0"
          >
            <span className="text-muted-foreground">
              {expanded
                ? translate(deliveryKeys('collapse'), 'Collapse')
                : translate(deliveryKeys('expand'), 'Expand')}
            </span>
            <ChevronDown
              aria-hidden="true"
              className={cn('size-3.5 transition-transform', expanded && 'rotate-180')}
            />
          </Button>

          {/* Rule 1: one action, one row line — the entry is the row's right end,
              after the fold toggle, never a row of its own. */}
          {entry}
        </div>

        <CollapsibleContent id={BODY_ID}>
          {/* Why the testid sits on the inner element: Radix keeps an empty
              CollapsibleContent node mounted while collapsed, so an id on the
              wrapper would be "present" with no content — a DOM assertion that
              lies about what is on screen. Presence now means content. */}
          <div
            data-testid="task-workbench-delivery-body"
            className="mt-1.5 flex flex-col gap-0.5 text-[12px] text-muted-foreground"
          >
            {delivery.commits?.lastSubject ? (
              <span className="min-w-0 truncate">
                {translate(deliveryKeys('lastCommit'), 'Last commit: {{value0}}', {
                  value0: delivery.commits.lastSubject
                })}
              </span>
            ) : null}

            {pullRequest?.url && pullRequest.title ? (
              <a
                href={pullRequest.url}
                target="_blank"
                rel="noreferrer"
                className="min-w-0 truncate text-foreground underline-offset-4 hover:underline"
              >
                {pullRequest.title}
              </a>
            ) : null}

            {review ? (
              <span>
                {translate(deliveryKeys('reviewDetail'), 'Review state: {{value0}}', {
                  value0: translate(deliveryKeys(`review.${review}`), REVIEW_STATE_COPY[review])
                })}
              </span>
            ) : null}

            <span className="text-muted-foreground/80">
              {translate(
                deliveryKeys('readOnly'),
                'Read-only evidence. This view runs no git, polling or PR refresh.'
              )}
            </span>
          </div>
        </CollapsibleContent>
      </Collapsible>
      {confirm}
    </section>
  )
}
