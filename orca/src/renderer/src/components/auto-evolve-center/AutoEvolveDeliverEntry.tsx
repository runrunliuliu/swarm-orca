import React, { type CSSProperties } from 'react'
import { toast } from 'sonner'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import { DeliverEntry } from '@/components/task-workbench/task-workbench-deliver-entry'
import {
  TaskWorkbenchDeliverConfirm,
  type TaskWorkbenchDeliverConfirmValue
} from '@/components/task-workbench/task-workbench-deliver-confirm'
import {
  NO_SIDEBAR_DELIVER_PROJECTION,
  projectWorktreeContextMenuDeliver,
  type WorktreeContextMenuDeliverInput
} from '@/components/sidebar/worktree-context-menu-deliver'
import { resolveDashboardCardContext } from '@/components/dashboard/dashboard-card-context'
import { useTaskWorkbenchDeliverAgentField } from '@/hooks/use-task-workbench-deliver-agent-field'
import { useTaskWorkbenchDeliverDirtyTree } from '@/hooks/use-task-workbench-deliver-dirty-tree'
import {
  taskWorkbenchDeliverDirtyTreeAttention,
  type TaskWorkbenchDeliverDirtyTree
} from '@/lib/task-workbench/task-workbench-deliver-dirty-tree'
import {
  DELIVERY_TERMINAL_MISSING_NOTICE,
  MENTOR_RELEASE_FAILED_NOTICE,
  submitTaskWorkbenchDeliver
} from '@/lib/task-workbench/task-workbench-deliver-submit'
import {
  TASK_WORKBENCH_DELIVER_NO_AGENT_NOTICE,
  revealTaskWorkbenchDeliverTab
} from '@/lib/task-workbench/task-workbench-deliver-launch'
import { translate } from '@/i18n/i18n'
import {
  DeliveryQueueStageBadge,
  deliveryQueueStageActive
} from './DeliveryQueueStatus'
import { useAllWorktrees, useRepoById, useWorktreeById } from '@/store/selectors'
import { useAppStore } from '@/store'
import { useWorktreeAgentRows } from '@/components/sidebar/useWorktreeAgentRows'
import { activeMentoredPairMentorHandle, useMentoredPairs } from '@/lib/mentor-pair-state'
import {
  resolveWorktreeBranchLabel,
  resolveWorktreeDisplayName
} from '@/lib/worktree-default-display-name'

const AGENT_UNAVAILABLE_NOTICE = {
  key: 'auto.components.TaskWorkbenchDeliver.agentUnavailable',
  fallback: 'The selected agent is no longer available on this host; choose another.'
}
const MODEL_UNAVAILABLE_NOTICE = {
  key: 'auto.components.TaskWorkbenchDeliver.modelUnavailable',
  fallback:
    'The selected model is no longer available on this host; refresh and choose again.'
}

function aeKeys(key: string): string {
  return `auto.components.auto-evolve-center.delivery.${key}`
}

/**
 * The delivery entry for an Accepted Auto Evolve item (issue #332). It renders
 * the same `DeliverEntry` the task page and the sidebar context menu share,
 * fed by the same `projectWorktreeContextMenuDeliver` projection resolved from
 * the ledger's full `worktreeId` — never a path guess, so two repos sharing a
 * directory cannot be misrouted. Records written before the id existed carry
 * an empty id and simply get no entry; an archived workspace projects to
 * `none` and hides itself, exactly like the sidebar.
 *
 * Accepting a review never starts this: the button only opens the same
 * confirmation, and submit goes through `submitTaskWorkbenchDeliver` with the
 * ledger coordinates (`taskKey`/`attemptId`/`reviewedHead`) so the delivery
 * instruction carries the `record-merge` writeback step.
 */
export function AutoEvolveDeliverEntry({ item }: { item: AutoEvolveItem }): React.JSX.Element {
  const delivery = item.delivery
  const worktreeId = delivery?.worktreeId ?? ''
  const worktree = useWorktreeById(worktreeId === '' ? null : worktreeId)
  const repo = useRepoById(worktree?.repoId ?? null)
  const allWorktrees = useAllWorktrees()

  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [confirmStyle, setConfirmStyle] = React.useState<CSSProperties | undefined>(undefined)
  const entryRef = React.useRef<HTMLSpanElement | null>(null)
  const { agentField, refresh: refreshAgentField, retry: retryAgentField, close: closeAgentField } =
    useTaskWorkbenchDeliverAgentField()
  // Issue #728: this is still a manual Deliver click, so the same dirty-tree
  // notice and commit tick apply; the automatic AD path is a different launch.
  const { dirtyTree, refresh: refreshDirtyTree, close: closeDirtyTree } =
    useTaskWorkbenchDeliverDirtyTree()

  // The same per-worktree row pipeline the sidebar cards run; `active` stays
  // true while the entry is mounted because the projection is rendered, not
  // hidden behind a menu.
  const agentRows = useWorktreeAgentRows(worktreeId, worktree != null)
  // Issue #389: same reviewer-vs-writer rule as the sidebar row — a live Mentor
  // pane must not count as the workspace's single writer.
  const mentoredPairs = useMentoredPairs()
  const mentorTerminalHandles = React.useMemo(() => {
    const handle = activeMentoredPairMentorHandle(mentoredPairs.get(worktreeId))
    return handle != null ? new Set([handle]) : undefined
  }, [mentoredPairs, worktreeId])
  const workspaceStatuses = useAppStore((state) => state.workspaceStatuses)
  const hostedReviewCache = useAppStore((state) => state.hostedReviewCache)
  const prCache = useAppStore((state) => state.prCache)
  const settings = useAppStore((state) => state.settings)
  const workspaceFacts = React.useMemo(() => {
    if (!worktree || !repo) {
      return undefined
    }
    const context = resolveDashboardCardContext(
      {
        ...(workspaceStatuses !== undefined ? { workspaceStatuses } : {}),
        ...(hostedReviewCache !== undefined ? { hostedReviewCache } : {}),
        ...(prCache !== undefined ? { prCache } : {}),
        ...(settings !== undefined ? { settings } : {})
      },
      repo,
      worktree
    )
    return { workspaceStatusId: context.workspaceStatus.id, review: context.review }
  }, [hostedReviewCache, prCache, repo, settings, workspaceStatuses, worktree])

  const projectionInput = React.useMemo<WorktreeContextMenuDeliverInput | null>(() => {
    if (!worktree) {
      return null
    }
    return {
      worktree,
      agentRows,
      workspaceStatusId: workspaceFacts?.workspaceStatusId,
      review: workspaceFacts?.review,
      mentorTerminalHandles
    }
  }, [agentRows, mentorTerminalHandles, worktree, workspaceFacts])
  const projection = React.useMemo(
    () =>
      projectionInput
        ? projectWorktreeContextMenuDeliver(projectionInput)
        : NO_SIDEBAR_DELIVER_PROJECTION,
    [projectionInput]
  )
  // Submit re-projects from the latest rows (K1): a Working owner or an
  // archived flag that arrived while the panel was open must refuse the
  // launch, and a marker session that appeared must be revealed instead.
  const latestProjectionInput = React.useRef<WorktreeContextMenuDeliverInput | null>(null)
  React.useEffect(() => {
    latestProjectionInput.current = projectionInput
  }, [projectionInput])

  const openConfirm = React.useCallback(() => {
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
    setSubmitting(false)
    if (worktreeId !== '') {
      refreshAgentField(worktreeId)
      refreshDirtyTree(worktreeId)
    }
    setConfirmOpen(true)
  }, [refreshAgentField, refreshDirtyTree, worktreeId])
  const closeConfirm = React.useCallback(() => {
    closeAgentField()
    closeDirtyTree()
    setConfirmOpen(false)
    setSubmitting(false)
  }, [closeAgentField, closeDirtyTree])

  const revealDeliverSession = React.useCallback(() => {
    const targetId = projection.workspaceId ?? (worktreeId === '' ? undefined : worktreeId)
    if (targetId === undefined) {
      return
    }
    // K4: a stale `open-terminal` row falls back to the confirmation; an
    // `open-session` row has only its report to reveal.
    if (!revealTaskWorkbenchDeliverTab(targetId) && projection.action.kind === 'open-terminal') {
      openConfirm()
    }
  }, [openConfirm, projection.action.kind, projection.workspaceId, worktreeId])

  const submitDeliver = (value: TaskWorkbenchDeliverConfirmValue): void => {
    const targetId = worktreeId === '' ? undefined : worktreeId
    const receipt = delivery
    if (targetId === undefined || receipt === undefined || submitting) {
      return
    }
    const currentInput = latestProjectionInput.current
    const current = currentInput
      ? projectWorktreeContextMenuDeliver(currentInput)
      : NO_SIDEBAR_DELIVER_PROJECTION
    if (current.workspaceId !== targetId || current.action.kind === 'none') {
      closeConfirm()
      return
    }
    if (current.action.kind === 'deliver' && !current.action.enabled) {
      closeConfirm()
      toast.error(translate(current.action.disabledReason.key, current.action.disabledReason.fallback))
      return
    }
    if (current.action.kind === 'open-session') {
      revealTaskWorkbenchDeliverTab(targetId)
      closeConfirm()
      return
    }
    // An empty store head cannot be compared or trusted, so delivery is refused.
    // When HEAD moved after an accepted review (issue #381), delivery requires
    // explicit confirmation of the current HEAD in the confirmation panel; the
    // instruction then asks the delivery agent to review reviewedHead..HEAD.
    const liveHeadRaw = (currentInput?.worktree.head ?? '').trim()
    const liveHead = liveHeadRaw.toLowerCase()
    const reviewedHead = receipt.reviewedHead.trim().toLowerCase()
    if (liveHead === '') {
      closeConfirm()
      toast.error(
        translate(aeKeys('headUnknown'), 'This workspace has no readable HEAD; delivery is refused.')
      )
      return
    }
    const headMoved = liveHead !== reviewedHead
    if (headMoved) {
      const confirmedLiveHead = (value.confirmedLiveHead ?? '').trim().toLowerCase()
      if (confirmedLiveHead !== liveHead) {
        toast.error(
          translate(
            aeKeys('headMoved'),
            'The workspace HEAD changed after the review; confirm delivering from the current HEAD.'
          )
        )
        return
      }
    }
    setSubmitting(true)
    void submitTaskWorkbenchDeliver({
      worktreeId: targetId,
      value,
      issueNumber: item.issue,
      source: 'task_page',
      deliveryReceipt: {
        taskKey: receipt.taskKey,
        attemptId: receipt.attemptId,
        reviewedHead: receipt.reviewedHead,
        ...(headMoved ? { liveHead: liveHeadRaw } : {})
      },
      // AD4 (issue #699): share the delivery queue's claim with the
      // background launcher before the mentor release runs.
      deliveryClaimItemId: item.id
    }).then((result) => {
      if (result.ok) {
        closeConfirm()
        return
      }
      if (result.reason === 'model-unavailable') {
        setSubmitting(false)
        refreshAgentField(targetId)
        toast.error(translate(MODEL_UNAVAILABLE_NOTICE.key, MODEL_UNAVAILABLE_NOTICE.fallback))
        return
      }
      if (result.reason === 'mentor-release-failed') {
        setSubmitting(false)
        const notice = MENTOR_RELEASE_FAILED_NOTICE
        toast.error(translate(notice.key, notice.fallback))
        return
      }
      if (result.reason === 'agent-unavailable' || result.reason === 'no-agent') {
        if (result.reason === 'agent-unavailable') {
          setSubmitting(false)
          refreshAgentField(targetId)
        }
        const copy =
          result.reason === 'agent-unavailable'
            ? AGENT_UNAVAILABLE_NOTICE
            : TASK_WORKBENCH_DELIVER_NO_AGENT_NOTICE
        toast.error(translate(copy.key, copy.fallback))
        return
      }
      if (!revealTaskWorkbenchDeliverTab(targetId)) {
        const notice = DELIVERY_TERMINAL_MISSING_NOTICE
        toast.error(translate(notice.key, notice.fallback))
      }
      closeConfirm()
    })
  }

  const confirmHeading = worktree
    ? [repo?.displayName ?? '', resolveWorktreeDisplayName(worktree)]
        .filter((part) => part.trim() !== '')
        .join(' · ')
    : ''
  const defaultTargetBranch = React.useMemo(() => {
    if (!confirmOpen || !worktree) {
      return undefined
    }
    const mainWorktree = allWorktrees.find(
      (candidate) => candidate.repoId === worktree.repoId && candidate.isMainWorktree
    )
    const branch = mainWorktree ? resolveWorktreeBranchLabel(mainWorktree).trim() : ''
    return branch === '' ? undefined : branch
  }, [allWorktrees, confirmOpen, worktree])

  const headDrift = React.useMemo(() => {
    const liveHead = (worktree?.head ?? '').trim()
    const reviewedHead = (delivery?.reviewedHead ?? '').trim()
    if (liveHead === '' || reviewedHead === '') {
      return undefined
    }
    if (liveHead.toLowerCase() === reviewedHead.toLowerCase()) {
      return undefined
    }
    return { reviewedHead, liveHead }
  }, [delivery?.reviewedHead, worktree?.head])

  // Issue #728: honor the read only for the workspace it answered.
  const matchedDirtyTree: TaskWorkbenchDeliverDirtyTree | undefined =
    dirtyTree !== undefined && dirtyTree.worktreeId === worktreeId ? dirtyTree : undefined
  const confirmAttention =
    matchedDirtyTree === undefined
      ? projection.attention
      : [...projection.attention, taskWorkbenchDeliverDirtyTreeAttention(matchedDirtyTree)]

  const confirm =
    confirmOpen && projection.action.kind !== 'none' && projection.workspaceId !== undefined ? (
      <TaskWorkbenchDeliverConfirm
        heading={confirmHeading}
        {...(defaultTargetBranch !== undefined ? { defaultTargetBranch } : {})}
        issueNumber={item.issue}
        attention={confirmAttention}
        {...(matchedDirtyTree === undefined ? {} : { dirtyTree: matchedDirtyTree })}
        {...(headDrift !== undefined ? { headDrift } : {})}
        {...(agentField === null ? {} : { agentField })}
        submitting={submitting}
        onModelRetry={retryAgentField}
        onCancel={closeConfirm}
        onClose={closeConfirm}
        onSubmit={submitDeliver}
        style={confirmStyle}
      />
    ) : null

  // A recorded outcome replaces the entry, not accompanies it: merged shows
  // its result and PR link, and a PR already awaiting merge has nothing left
  // to deliver — a second Deliver button would only re-offer a finished step.
  const outcomeRecorded =
    item.merged === true || (item.merged === false && Boolean(item.mergePrUrl))
  // AD6 (issue #701): while the delivery queue owns an in-flight request
  // (executing / pending_merge / closing) the manual entry must not offer a
  // second launch — the stage badge names the live step instead. This guard
  // lives here so every mount (stream row, overview row) shares it.
  const queueActive = deliveryQueueStageActive(item.deliveryQueue)

  return (
    <span className="inline-flex shrink-0 items-center gap-2">
      <MergeState item={item} />
      {queueActive ? (
        <DeliveryQueueStageBadge queue={item.deliveryQueue} />
      ) : outcomeRecorded ? null : (
        <DeliverEntry
          action={projection.action}
          entryRef={entryRef}
          onOpen={openConfirm}
          onReveal={revealDeliverSession}
        />
      )}
      {confirm}
    </span>
  )
}

/** The recorded merge outcome for the item: merged shows the PR link and merge
 *  SHA, an explicit not-merged record shows "awaiting merge", and no record
 *  shows nothing — the delivery writeback has not landed yet. */
function MergeState({ item }: { item: AutoEvolveItem }): React.JSX.Element | null {
  if (item.merged === true) {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <span className="ae-pill ae-pill--success">
          {translate(aeKeys('merged'), 'Merged')}
        </span>
        {item.mergeCommit ? (
          <span className="font-mono text-[10px]">{item.mergeCommit.slice(0, 8)}</span>
        ) : null}
        {item.mergePrUrl ? (
          <a
            href={item.mergePrUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-foreground/80 underline-offset-2 hover:underline"
          >
            {translate(aeKeys('viewPr'), 'PR')}
          </a>
        ) : null}
      </span>
    )
  }
  if (item.merged === false) {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <span className="ae-pill ae-pill--neutral">
          {translate(aeKeys('awaitingMerge'), 'Awaiting merge')}
        </span>
        {item.mergePrUrl ? (
          <a
            href={item.mergePrUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-foreground/80 underline-offset-2 hover:underline"
          >
            {translate(aeKeys('viewPr'), 'PR')}
          </a>
        ) : null}
      </span>
    )
  }
  return null
}
