import { useCallback, useMemo, useState, type CSSProperties, type RefObject } from 'react'
import { toast } from 'sonner'
import type { Repo } from '../../../../shared/repo-types'
import type { Worktree } from '../../../../shared/worktree/types'
import type {
  TaskWorkbenchDeliverConfirmNotice,
  TaskWorkbenchDeliverConfirmValue
} from '@/components/task-workbench/task-workbench-deliver-confirm'
import { useTaskWorkbenchDeliverAgentField } from '@/hooks/use-task-workbench-deliver-agent-field'
import { useTaskWorkbenchDeliverDirtyTree } from '@/hooks/use-task-workbench-deliver-dirty-tree'
import { taskWorkbenchDeliverDirtyTreeAttention } from '@/lib/task-workbench/task-workbench-deliver-dirty-tree'
import {
  DELIVERY_TERMINAL_MISSING_NOTICE,
  MENTOR_RELEASE_FAILED_NOTICE,
  submitTaskWorkbenchDeliver
} from '@/lib/task-workbench/task-workbench-deliver-submit'
import { useAutoEvolveDeliveryReceipt } from '@/components/auto-evolve-center/use-auto-evolve-delivery-receipt'
import { deliverConfirmPlacement } from './worktree-context-menu-deliver-placement'
import {
  projectWorktreeContextMenuDeliver,
  useWorktreeContextMenuDeliverProjection
} from './worktree-context-menu-deliver-projection'
import { translate } from '@/i18n/i18n'
import {
  resolveWorktreeBranchLabel,
  resolveWorktreeDisplayName
} from '@/lib/worktree-default-display-name'

/**
 * The sidebar workspace row's delivery entry (README §7.11.3 rules 1, 4, 7,
 * §7.11.5): the state the `交付…` item renders, the confirmation it opens, and
 * the one launch path behind its submit.
 *
 * Why the six states are not decided here: `projectTaskWorkbenchDeliver` owns
 * them, and re-deciding any of them (archived? working agent? existing `DELIVER`
 * session?) would give the two entries two opinions about the same workspace.
 * This module translates the sidebar's own rows into the view shape that
 * projection reads, then hands it the id of the row that was right-clicked.
 *
 * Why one module and not four more lines in the menu model: this is exactly what
 * §7.11 needs on this side of the app — projection, three confirm states, one
 * submit — and keeping it together is what lets the menu model stay a layout
 * model. It reads no store slice of its own beyond the row pipeline the sidebar
 * cards already run.
 */

// The projection half lives in `worktree-context-menu-deliver-projection.ts`
// (issue #389 split it out for the file's line budget); re-exported here so
// `AutoEvolveDeliverEntry` keeps one import site.
export {
  NO_SIDEBAR_DELIVER_PROJECTION,
  projectWorktreeContextMenuDeliver,
  useWorktreeContextMenuDeliverProjection
} from './worktree-context-menu-deliver-projection'
export type { WorktreeContextMenuDeliverInput } from './worktree-context-menu-deliver-projection'

/**
 * The delivery launcher, loaded only when a reader actually opens or submits.
 *
 * Why dynamic: `lib/task-workbench/task-workbench-deliver-launch.ts` starts a tab,
 * so it pulls the agent-startup graph (tab launcher, native chat, the localized
 * agent catalog). This hook is mounted on EVERY sidebar row, and an eager import
 * here would put that graph on each row's module path for an action only the
 * confirmation uses. The confirmation itself stays a static import: it is cheap,
 * and the panel must not unmount while the launcher loads.
 */
function loadDeliverLaunch() {
  return import('@/lib/task-workbench/task-workbench-deliver-launch')
}

/** The frozen refusal sentence (§7.11.3 rule 4). The projection emits this
 *  exact pair for `one-writer`; a submit that re-projects into any other
 *  non-launchable state (archived, no workspace) has no sentence of its own in
 *  the frozen vocabulary, and inventing one would add a catalog key. */
const DELIVER_REFUSED_NOTICE = {
  key: 'auto.components.TaskWorkbenchDeliver.disabledWorking',
  fallback: 'A working agent already owns this workspace; delivery waits for one writer.'
}

// Issue #538: the same frozen sentences `AutoEvolveDeliverEntry` uses when an
// accepted Auto Evolve delivery's HEAD cannot be compared or confirmed — the
// sidebar and task page entries now resolve the same receipt, so they refuse
// and confirm identically instead of inventing new copy.
const AE_HEAD_UNKNOWN_NOTICE = {
  key: 'auto.components.auto-evolve-center.delivery.headUnknown',
  fallback: 'This workspace has no readable HEAD; delivery is refused.'
}
const AE_HEAD_MOVED_NOTICE = {
  key: 'auto.components.auto-evolve-center.delivery.headMoved',
  fallback:
    'The workspace HEAD changed after the review; confirm delivering from the current HEAD.'
}

/** The dropdown this row's entry lives in: whether it is open (the item is only
 *  rendered then), where the reader right-clicked (the confirmation opens there),
 *  and the two handles the command needs to close it and measure the row. */
export type WorktreeContextMenuDeliverMenu = {
  menuOpen: boolean
  menuPoint: { x: number; y: number }
  scopeRef: RefObject<HTMLDivElement | null>
  setMenuOpenState: (open: boolean) => void
}

export function useWorktreeContextMenuDeliver(
  worktree: Worktree,
  repo: Repo | null | undefined,
  allWorktrees: readonly Worktree[],
  { menuOpen, menuPoint, scopeRef, setMenuOpenState }: WorktreeContextMenuDeliverMenu
) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [confirmStyle, setConfirmStyle] = useState<CSSProperties | undefined>(undefined)
  // The agent picker and its per-agent model rows (issues #244, #250, #289),
  // through the same hook the task page uses — the light describe at open,
  // then the executing host's quota-routing read. The hook's token discards
  // a stale host answer after the panel closed, reopened or retried.
  const { agentField, refresh: refreshAgentField, retry: retryAgentField, close: closeAgentField } =
    useTaskWorkbenchDeliverAgentField()
  // Issue #728: the panel-open dirty-tree read for this row's worktree; the
  // tick and notice appear only on a non-empty read.
  const { dirtyTree, refresh: refreshDirtyTree, close: closeDirtyTree } =
    useTaskWorkbenchDeliverDirtyTree()
  const active = menuOpen || confirmOpen
  const { projection, latestProjectionInput } = useWorktreeContextMenuDeliverProjection(
    worktree,
    repo,
    active
  )
  // Issue #538: when this workspace is an accepted Auto Evolve delivery still
  // owed a merge writeback, the confirmation must show the reviewed-vs-live
  // HEAD drift and the submit must carry the receipt — the same contract the
  // Reviews column's own entry keeps. `none` leaves delivery untouched. The
  // hook mounts on every sidebar row, so it stays gated on `active` (no feed
  // subscription while the menu is closed) and reads the HEAD through the
  // projection ref — the same freshest-input source the submit re-check uses.
  const getAutoEvolveLiveHead = useCallback(
    () => latestProjectionInput.current.worktree.head,
    [latestProjectionInput]
  )
  const { lookup: autoEvolveLookup, resolve: resolveAutoEvolveDelivery } =
    useAutoEvolveDeliveryReceipt({
      worktreeId: worktree.id,
      active,
      liveHead: worktree.head,
      getLiveHead: getAutoEvolveLiveHead
    })
  const deliverHeadDrift =
    autoEvolveLookup.status === 'ready' ? autoEvolveLookup.headDrift : undefined
  const heading = useMemo(
    () =>
      [repo?.displayName ?? '', resolveWorktreeDisplayName(worktree)]
        .filter((part) => part.trim() !== '')
        .join(' · '),
    [repo, worktree]
  )
  // Why only while the panel is open: the main worktree's branch is a default for
  // the form, not a fact this row renders. A detached or unscanned checkout has
  // no branch name, and then the field correctly starts empty (submit blocked)
  // instead of guessing `main`.
  const defaultTargetBranch = useMemo(() => {
    if (!confirmOpen) {
      return undefined
    }
    const mainWorktree = allWorktrees.find(
      (candidate) => candidate.repoId === worktree.repoId && candidate.isMainWorktree
    )
    const branch = mainWorktree ? resolveWorktreeBranchLabel(mainWorktree).trim() : ''
    return branch === '' ? undefined : branch
  }, [allWorktrees, confirmOpen, worktree.repoId])

  // Issue #728: honor the read only for the workspace it answered — a late
  // answer for a previous target must not offer its tick or notice here.
  const matchedDirtyTree =
    dirtyTree !== undefined && dirtyTree.worktreeId === worktree.id ? dirtyTree : undefined
  const deliverAttention: readonly TaskWorkbenchDeliverConfirmNotice[] =
    matchedDirtyTree === undefined
      ? projection.attention
      : [...projection.attention, taskWorkbenchDeliverDirtyTreeAttention(matchedDirtyTree)]

  const openConfirm = useCallback(() => {
    setConfirmStyle(deliverConfirmPlacement(scopeRef.current, menuPoint))
    setSubmitting(false)
    refreshAgentField(worktree.id)
    refreshDirtyTree(worktree.id)
    setConfirmOpen(true)
  }, [menuPoint, refreshAgentField, refreshDirtyTree, scopeRef, worktree.id])
  const handleDeliverCancel = useCallback(() => {
    closeAgentField()
    closeDirtyTree()
    setConfirmOpen(false)
    setSubmitting(false)
  }, [closeAgentField, closeDirtyTree])
  const handleDeliver = useCallback(() => {
    const action = projection.action
    if (action.kind === 'none') {
      return
    }
    if (action.kind === 'deliver' && !action.enabled) {
      // The item is `aria-disabled` and the view prevents activation, so this is
      // the guard that keeps a future caller from opening a confirmation the
      // projection refused.
      return
    }
    setMenuOpenState(false)
    if (action.kind === 'open-terminal' || action.kind === 'open-session') {
      // Rule 4: the entry opens the session that already exists. Nothing is
      // launched from here, so a second click cannot start a second agent.
      const targetId = projection.workspaceId ?? worktree.id
      void loadDeliverLaunch().then(({ revealTaskWorkbenchDeliverTab }) => {
        if (revealTaskWorkbenchDeliverTab(targetId)) {
          return
        }
        // A stale `open-terminal` row still has a delivery ahead of it, so K4
        // falls back to the confirmation. `open-session` belongs to a delivered
        // workspace: its report is the only thing there is to open, and opening
        // a delivery confirmation would offer a second delivery instead.
        if (action.kind === 'open-terminal') {
          openConfirm()
        }
      })
      return
    }
    openConfirm()
  }, [openConfirm, projection, setMenuOpenState, worktree.id])
  const handleDeliverSubmit = useCallback(
    (value: TaskWorkbenchDeliverConfirmValue) => {
      if (submitting) {
        return
      }
      // Why the guard lives until the panel closes: the launch itself is
      // synchronous once the launcher module is loaded, but the panel stays open
      // after `no-agent`, and a second click there must not be able to start a
      // second agent (§7.11.3 rule 4). Setting it before the wait also stops two
      // clicks in one tick from racing.
      setSubmitting(true)
      void loadDeliverLaunch().then(
        async ({
          revealTaskWorkbenchDeliverTab,
          TASK_WORKBENCH_DELIVER_NO_AGENT_NOTICE
        }) => {
          // Why re-project here (K1): the confirmation is hosted outside the
          // menu and stays open while the row list keeps updating. Opening it
          // proves eligibility only at that moment; a Working owner may have
          // appeared since, or the workspace may have been archived. The
          // launcher re-checks the DELIVER marker, not eligibility, so this is
          // the one place that can still refuse the submit. Existing-session
          // precedence is the projection's, not a local rule: a marker row
          // re-projects to `open-terminal` and is revealed instead.
          const current = projectWorktreeContextMenuDeliver(latestProjectionInput.current)
          const currentAction = current.action
          if (currentAction.kind !== 'deliver' || !currentAction.enabled) {
            if (
              currentAction.kind === 'open-terminal' ||
              currentAction.kind === 'open-session'
            ) {
              revealTaskWorkbenchDeliverTab(current.workspaceId ?? worktree.id)
            } else {
              const notice =
                currentAction.kind === 'deliver'
                  ? currentAction.disabledReason
                  : DELIVER_REFUSED_NOTICE
              // Same frozen sentence the disabled item carries; no new key and
              // no second confirmation copy. Closing the panel is deliberate:
              // the state that allowed it is gone.
              toast.error(translate(notice.key, notice.fallback))
            }
            handleDeliverCancel()
            return
          }
          // Issue #538: resolve the Auto Evolve receipt at submit time, like
          // the eligibility re-projection above — a snapshot push or HEAD move
          // that landed while the panel was open is honoured. `head-unknown`
          // refuses exactly like the Reviews entry; a drift the operator did
          // not confirm against the live HEAD refuses the same way.
          const receiptLookup = resolveAutoEvolveDelivery()
          if (receiptLookup.status === 'head-unknown') {
            handleDeliverCancel()
            toast.error(translate(AE_HEAD_UNKNOWN_NOTICE.key, AE_HEAD_UNKNOWN_NOTICE.fallback))
            return
          }
          if (receiptLookup.status === 'ready' && receiptLookup.headDrift !== undefined) {
            const confirmedLiveHead = (value.confirmedLiveHead ?? '').trim().toLowerCase()
            if (
              confirmedLiveHead !== receiptLookup.headDrift.liveHead.trim().toLowerCase()
            ) {
              setSubmitting(false)
              toast.error(translate(AE_HEAD_MOVED_NOTICE.key, AE_HEAD_MOVED_NOTICE.fallback))
              return
            }
          }
          // Issue #289: the shared submit path re-validates an explicit
          // model against the executing host's current candidates — a
          // candidate disabled or a config Reloaded while the panel was open
          // refuses with `model-unavailable`, never a silent fallback.
          const result = await submitTaskWorkbenchDeliver({
            worktreeId: worktree.id,
            value,
            source: 'sidebar',
            ...(receiptLookup.status === 'ready'
              ? {
                  deliveryReceipt: receiptLookup.receipt,
                  deliveryClaimItemId: receiptLookup.itemId
                }
              : {})
          })
          if (result.ok) {
            handleDeliverCancel()
            return
          }
          if (result.reason === 'model-unavailable') {
            setSubmitting(false)
            refreshAgentField(worktree.id)
            toast.error(
              translate(
                'auto.components.TaskWorkbenchDeliver.modelUnavailable',
                'The selected model is no longer available on this host; refresh and choose again.'
              )
            )
            return
          }
          if (result.reason === 'agent-unavailable') {
            // Issue #250: the pick went stale while the panel was open.
            // Re-read the candidates and re-arm the form so the reader can
            // choose another agent instead of resubmitting the same pick.
            setSubmitting(false)
            refreshAgentField(worktree.id)
            toast.error(
              translate(
                'auto.components.TaskWorkbenchDeliver.agentUnavailable',
                'The selected agent is no longer available on this host; choose another.'
              )
            )
            return
          }
          if (result.reason === 'mentor-release-failed') {
            // Issue #389: the auto-release is part of delivery; a failed one
            // means the Mentor may still be live, so nothing was launched.
            setSubmitting(false)
            const notice = MENTOR_RELEASE_FAILED_NOTICE
            toast.error(translate(notice.key, notice.fallback))
            return
          }
          if (result.reason === 'no-agent') {
            // The panel stays open with its guard still on and the existing
            // terminal copy says why — no new key, no second sentence.
            toast.error(
              translate(
                TASK_WORKBENCH_DELIVER_NO_AGENT_NOTICE.key,
                TASK_WORKBENCH_DELIVER_NO_AGENT_NOTICE.fallback
              )
            )
            return
          }
          if (!revealTaskWorkbenchDeliverTab(worktree.id)) {
            const notice = DELIVERY_TERMINAL_MISSING_NOTICE
            toast.error(translate(notice.key, notice.fallback))
          }
          handleDeliverCancel()
        }
      )
    },
    [
      resolveAutoEvolveDelivery,
      handleDeliverCancel,
      latestProjectionInput,
      refreshAgentField,
      submitting,
      worktree.id
    ]
  )

  return {
    deliverConfirmHeading: heading,
    deliverConfirmOpen: confirmOpen,
    deliverConfirmStyle: confirmStyle,
    deliverDefaultTargetBranch: defaultTargetBranch,
    deliverAgentField: agentField,
    deliverAttention,
    deliverDirtyTree: matchedDirtyTree,
    deliverHeadDrift,
    deliverModelRetry: retryAgentField,
    deliverProjection: projection,
    deliverSubmitting: submitting,
    handleDeliver,
    handleDeliverCancel,
    handleDeliverSubmit
  }
}
