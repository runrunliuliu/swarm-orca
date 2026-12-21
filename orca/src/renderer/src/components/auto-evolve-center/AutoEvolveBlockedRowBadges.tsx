import React from 'react'
import { Clock } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import type { TaskListRow } from '@/lib/task-workbench/task-list'
import type { Worktree } from '../../../../shared/worktree/types'
import { useAutoEvolveCenterSnapshot } from './auto-evolve-center-store'
import {
  blockedDecisionsForRepo,
  blockedDecisionsForTaskRow,
  blockedDecisionsForWorktree
} from './auto-evolve-attention-model'
import { navigateToAutoEvolveCenter } from './auto-evolve-navigation'
import './auto-evolve-center.css'

/** Repo-header blocked indicator; only renders on verified repo-id association. */
export const RepoHeaderAutoEvolveBlockedBadge = React.memo(
  function RepoHeaderAutoEvolveBlockedBadge({ repoId }: { repoId: string }) {
    const { status, snapshot } = useAutoEvolveCenterSnapshot()
    if (status === 'unconfigured' || !snapshot) {
      return null
    }
    const blocked = blockedDecisionsForRepo(snapshot, repoId)
    if (blocked.blockedTaskCount === 0) {
      return null
    }
    const targetGroup = blocked.decisionGroups[0]
    return (
      <button
        type="button"
        data-testid="repo-auto-evolve-blocked-badge"
        data-repo-header-action=""
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          navigateToAutoEvolveCenter({
            view: 'decisions',
            group: targetGroup,
            openEvidence: true
          })
        }}
        className="ae-scope ae-pill ae-pill--warning ae-pill--xs shrink-0 cursor-pointer tabular-nums"
        aria-label={translate(
          'auto.components.auto-evolve-center.row.repoBlockedAria',
          '{{count}} tasks blocked by pending Auto Evolve decisions',
          { count: blocked.blockedTaskCount }
        )}
      >
        {translate(
          'auto.components.auto-evolve-center.row.blockedShort',
          'Blocked {{count}}',
          { count: blocked.blockedTaskCount }
        )}
      </button>
    )
  }
)

/** Worktree-row blocked indicator; only renders on verified worktreeId or (repoId + issue). */
export const WorktreeRowAutoEvolveBlockedBadge = React.memo(
  function WorktreeRowAutoEvolveBlockedBadge({
    worktree,
    onPointerDown
  }: {
    worktree: Worktree
    onPointerDown?: React.PointerEventHandler<HTMLElement>
  }) {
    const { status, snapshot } = useAutoEvolveCenterSnapshot()
    if (status === 'unconfigured' || !snapshot) {
      return null
    }
    const blocked = blockedDecisionsForWorktree(snapshot, worktree)
    if (blocked.blockedTaskCount === 0) {
      return null
    }
    const targetGroup = blocked.decisionGroups[0]
    return (
      <button
        type="button"
        data-testid="worktree-auto-evolve-blocked-badge"
        onPointerDown={(event) => {
          event.stopPropagation()
          onPointerDown?.(event)
        }}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          navigateToAutoEvolveCenter({
            view: 'decisions',
            group: targetGroup,
            openEvidence: true
          })
        }}
        className="ae-scope ae-pill ae-pill--warning ae-pill--xs shrink-0 cursor-pointer"
        aria-label={translate(
          'auto.components.auto-evolve-center.row.worktreeBlockedAria',
          'Worktree blocked by pending Auto Evolve decision'
        )}
        title={targetGroup?.decision.question}
      >
        <Clock className="size-2.5 shrink-0" aria-hidden />
      </button>
    )
  }
)

/** Task-row blocked indicator; only renders on verified tracker or verified workspace match. */
export const TaskRowAutoEvolveBlockedBadge = React.memo(function TaskRowAutoEvolveBlockedBadge({
  row
}: {
  row: TaskListRow
}) {
  const { status, snapshot } = useAutoEvolveCenterSnapshot()
  if (status === 'unconfigured' || !snapshot) {
    return null
  }
  const blocked = blockedDecisionsForTaskRow(snapshot, row)
  if (blocked.blockedTaskCount === 0) {
    return null
  }
  const targetGroup = blocked.decisionGroups[0]
  return (
    <span
      role="button"
      tabIndex={0}
      data-testid="task-auto-evolve-blocked-badge"
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        navigateToAutoEvolveCenter({
          view: 'decisions',
          group: targetGroup,
          openEvidence: true
        })
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          event.stopPropagation()
          navigateToAutoEvolveCenter({
            view: 'decisions',
            group: targetGroup,
            openEvidence: true
          })
        }
      }}
      className="ae-scope ae-pill ae-pill--warning ae-pill--xs shrink-0 cursor-pointer"
      aria-label={translate(
        'auto.components.auto-evolve-center.row.taskBlockedAria',
        'Blocked by pending Auto Evolve decision'
      )}
    >
      <Clock className="size-2.5 shrink-0" aria-hidden />
      {translate('auto.components.auto-evolve-center.row.decisionPending', 'Decision')}
    </span>
  )
})
