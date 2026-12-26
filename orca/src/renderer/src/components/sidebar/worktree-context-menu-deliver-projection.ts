import { useEffect, useMemo, useRef } from 'react'
import type { DashboardCard } from '../../../../shared/dashboard-snapshot'
import type { Repo } from '../../../../shared/repo-types'
import type { Worktree } from '../../../../shared/worktree/types'
import { getAgentRowConversationName } from '../../../../shared/agent-row-conversation-name'
import { resolveDashboardCardContext } from '@/components/dashboard/dashboard-card-context'
import { dashboardRowBucketProjection } from '@/components/dashboard/dashboard-row-bucket'
import type { DashboardAgentRow } from '@/components/dashboard/useDashboardData'
import {
  projectTaskWorkbenchDeliver,
  type TaskWorkbenchDeliverProjection
} from '@/components/task-workbench/task-workbench-deliver-state'
import type {
  AgentRowView,
  TaskWorkbenchView
} from '@/components/task-workbench/task-workbench-view'
import { activeMentoredPairMentorHandle, useMentoredPairs } from '@/lib/mentor-pair-state'
import { useAppStore } from '@/store'
import { useWorktreeAgentRows } from './useWorktreeAgentRows'

/**
 * The projection half of the sidebar delivery entry (issue #389 split it out
 * of `worktree-context-menu-deliver.ts` when the Mentor marking pushed that
 * file over its line budget): the live inputs — agent rows, dashboard facts,
 * the recorded Mentor handle — assembled into the one
 * `projectTaskWorkbenchDeliver` call both the rendered item and the submit
 * re-check share.
 */

export type WorktreeContextMenuDeliverInput = {
  /** `head` rides along so a submit-time caller can compare the live HEAD
   *  against a reviewed head (issue #332); the projection itself never reads it. */
  worktree: Pick<Worktree, 'id' | 'isArchived' | 'head'>
  /** The workspace's live agent rows — the same per-worktree pipeline the
   *  sidebar cards render (`useWorktreeAgentRows`), never a second derivation. */
  agentRows: readonly DashboardAgentRow[]
  /** The effective status and review the dashboard card context resolves for
   *  this worktree. Both are optional because a folder row has neither; passing
   *  them is what lets a delivered row stop offering a second delivery. */
  workspaceStatusId?: string
  review?: { number: number; state: 'draft' | 'open' | 'merged' | 'closed' }
  /** Runtime terminal handles of this workspace's read-only Mentor panes
   *  (issue #389). A matching row is marked `mentor` so the projection applies
   *  the reviewer rules instead of the one-writer rule. */
  mentorTerminalHandles?: ReadonlySet<string>
}

/** The value the menu model holds while the menu is closed: nothing to render.
 *  One module constant, so a closed (common) row allocates nothing and the menu
 *  item simply is not there instead of rendering a disabled ghost. */
export const NO_SIDEBAR_DELIVER_PROJECTION: TaskWorkbenchDeliverProjection = {
  state: 'no-workspace',
  action: { kind: 'none' },
  facts: {},
  attention: []
}

/**
 * Only a name the tab itself owns can be the frozen `DELIVER` marker, so the
 * shared resolver runs with generated titles off: `customTitle` wins, then
 * `quickCommandLabel` (the field the launcher writes), then the tab's own title.
 * The sidebar model reads no `tabAutoGenerateTitle` setting, and a generated
 * title could never be the marker — so passing `false` keeps one resolver
 * instead of forking the precedence into this file.
 */
function tabOwnedConversationName(row: DashboardAgentRow): string | undefined {
  return getAgentRowConversationName(row.tab, row.agentType, false) ?? undefined
}

/**
 * One row, in the shape the projection reads.
 *
 * Why the assertion: `AgentRowView.base` is the published `DashboardCard` the
 * dashboard snapshot builds (thirty-odd fields, several store slices each).
 * `projectTaskWorkbenchDeliver` reads four of them — `worktreeId`, `paneKey`,
 * `bucket` and `conversationName` — so this is the minimum honest card for this
 * one decision, not a second snapshot producer. `tokens` is never read here
 * either; `unattributed` is the existing word for "no per-row figure", and the
 * sidebar reads no usage join at all.
 */
function toAgentRowView(
  worktreeId: string,
  archived: boolean,
  row: DashboardAgentRow,
  mentorTerminalHandles?: ReadonlySet<string>
): AgentRowView {
  const base = {
    worktreeId,
    paneKey: row.paneKey,
    // Why the shared projection: `working` here must mean what the card and the
    // board mean, including the decay and display-state rules behind `bucket`.
    bucket: dashboardRowBucketProjection(row).bucket,
    conversationName: tabOwnedConversationName(row)
  }
  const terminalHandle = row.entry.terminalHandle
  return {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: base carries exactly the four DashboardCard fields the projection reads (worktreeId, paneKey, bucket, conversationName) and nothing consumer-local reads any other field of this stand-in card; `AgentRowView.base` is the published snapshot type whose remaining fields require store slices this sidebar row does not have.
    base: base as unknown as DashboardCard,
    tokens: { kind: 'unavailable', reason: 'unattributed' },
    ...(archived ? { archivedWorkspace: true } : {}),
    ...(terminalHandle !== undefined && mentorTerminalHandles?.has(terminalHandle)
      ? { mentor: true }
      : {})
  }
}

/**
 * The projection for the clicked row.
 *
 * `archived` rather than `no-workspace` when the row is archived (issue #31 keeps
 * history visible); its agent rows are marked `archivedWorkspace` for the same
 * reason the workbench marks them — history whatever their live bucket still
 * says (§7.10).
 */
export function projectWorktreeContextMenuDeliver({
  worktree,
  agentRows,
  workspaceStatusId,
  review,
  mentorTerminalHandles
}: WorktreeContextMenuDeliverInput): TaskWorkbenchDeliverProjection {
  const archived = worktree.isArchived === true
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: an explicit workspace id makes the projection read only `workspaces` (id lookup), `agents` and `delivery`; the remaining TaskWorkbenchView fields (identity, title, spend, defaultWorkspace) belong to the workbench page and are never touched on this path, so inventing values for them here would pretend the sidebar has a workbench view.
  const view = {
    workspaces: [
      {
        worktreeId: worktree.id,
        archived,
        ...(workspaceStatusId !== undefined ? { workspaceStatusId } : {}),
        ...(review !== undefined ? { review } : {})
      }
    ],
    agents: agentRows.map((row) =>
      toAgentRowView(worktree.id, archived, row, mentorTerminalHandles)
    )
  } as unknown as TaskWorkbenchView
  return projectTaskWorkbenchDeliver(view, worktree.id)
}

/**
 * The live projection inputs for one sidebar row: the row pipeline, the
 * dashboard facts and the recorded Mentor handle, plus the ref the submit
 * re-check reads after its dynamic import settles.
 */
export function useWorktreeContextMenuDeliverProjection(
  worktree: Worktree,
  repo: Repo | null | undefined,
  active: boolean
): {
  projection: TaskWorkbenchDeliverProjection
  latestProjectionInput: React.RefObject<WorktreeContextMenuDeliverInput>
} {
  const agentRows = useWorktreeAgentRows(worktree.id, active)
  // Issue #389: the workspace's recorded Mentor handle marks its agent row, so
  // a reviewing Mentor gets the reviewer gate and an idle one never blocks.
  const mentoredPairs = useMentoredPairs()
  const mentorTerminalHandles = useMemo(() => {
    if (!active) {
      return undefined
    }
    const handle = activeMentoredPairMentorHandle(mentoredPairs.get(worktree.id))
    return handle ? new Set([handle]) : undefined
  }, [active, mentoredPairs, worktree.id])
  // The same dashboard context the cards read, gated on `active` so a closed row
  // subscribes to nothing. Passing the effective status and review is what lets
  // the projection answer `completed` here, not only on the task page.
  const workspaceStatuses = useAppStore((state) => (active ? state.workspaceStatuses : undefined))
  const hostedReviewCache = useAppStore((state) => (active ? state.hostedReviewCache : undefined))
  const prCache = useAppStore((state) => (active ? state.prCache : undefined))
  const settings = useAppStore((state) => (active ? state.settings : undefined))
  const workspaceFacts = useMemo(() => {
    if (!active) {
      return undefined
    }
    const context = resolveDashboardCardContext(
      {
        ...(workspaceStatuses !== undefined ? { workspaceStatuses } : {}),
        ...(hostedReviewCache !== undefined ? { hostedReviewCache } : {}),
        ...(prCache !== undefined ? { prCache } : {}),
        ...(settings !== undefined ? { settings } : {})
      },
      repo ?? null,
      worktree
    )
    return { workspaceStatusId: context.workspaceStatus.id, review: context.review }
  }, [active, hostedReviewCache, prCache, repo, settings, workspaceStatuses, worktree])
  const projection = useMemo(
    () =>
      active
        ? projectWorktreeContextMenuDeliver({
            worktree,
            agentRows,
            workspaceStatusId: workspaceFacts?.workspaceStatusId,
            review: workspaceFacts?.review,
            mentorTerminalHandles
          })
        : NO_SIDEBAR_DELIVER_PROJECTION,
    [active, agentRows, mentorTerminalHandles, workspaceFacts, worktree]
  )
  // Why a ref and not the memo above: submit re-projects from the latest inputs
  // after the launcher's dynamic import settles (K1). The memo is a render-time
  // value; the ref lets the submit read whatever the row list and the dashboard
  // context say by then — a new Working owner, a marker session, an archived
  // workspace, or a completed status/review — instead of the state the
  // confirmation was opened in.
  const latestProjectionInput = useRef<WorktreeContextMenuDeliverInput>({
    worktree,
    agentRows,
    workspaceStatusId: workspaceFacts?.workspaceStatusId,
    review: workspaceFacts?.review,
    mentorTerminalHandles
  })
  useEffect(() => {
    latestProjectionInput.current = {
      worktree,
      agentRows,
      workspaceStatusId: workspaceFacts?.workspaceStatusId,
      review: workspaceFacts?.review,
      mentorTerminalHandles
    }
  }, [agentRows, mentorTerminalHandles, worktree, workspaceFacts])
  return { projection, latestProjectionInput }
}
