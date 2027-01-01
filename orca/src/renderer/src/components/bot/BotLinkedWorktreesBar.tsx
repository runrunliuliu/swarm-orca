import { useState } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { translate } from '@/i18n/i18n'
import { activateAndRevealWorktree } from '@/lib/worktree-activation'
import { useAppStore } from '@/store'
import type { BotTask, BotContextAction } from '../../../../shared/bot-context'
import { botIssue } from '../../../../shared/bot-dispatch'
import type { Worktree } from '../../../../shared/worktree/types'
import { useWorktreeActivityStatus } from '../sidebar/use-worktree-activity-status'
import { useWorktreeCardReviewDetails } from '../sidebar/use-worktree-card-review-details'
import { useWorktreeCardLifecycleEffects } from '../sidebar/use-worktree-card-lifecycle-effects'

function WorktreeChip({
  worktree,
  onJump,
  refresh
}: {
  worktree: Worktree
  onJump: () => void
  refresh: boolean
}): React.JSX.Element {
  const status = useWorktreeActivityStatus(worktree.id)
  const repo = useAppStore((s) => s.repos.find((item) => item.id === worktree.repoId))
  const settings = useAppStore((s) => s.settings)
  const newCardStyle = settings?.experimentalNewWorktreeCardStyle === true
  const review = useWorktreeCardReviewDetails({
    worktree,
    repo,
    settings,
    newCardStyle,
    projectGroups: useAppStore((s) => s.projectGroups),
    cardProps: useAppStore((s) => s.worktreeCardProperties)
  })
  useWorktreeCardLifecycleEffects({
    ...review,
    worktree,
    repo,
    newCardStyle,
    fetchHostedReviewForBranch: useAppStore((s) => s.fetchHostedReviewForBranch),
    fetchIssue: useAppStore((s) => s.fetchIssue),
    fetchLinearIssue: useAppStore((s) => s.fetchLinearIssue),
    shouldRefreshHostedReview: refresh && !worktree.isArchived,
    hoverDetailsOpen: false,
    showIssue: false,
    showLinearIssue: false
  })
  const pr = review.prDisplay
  const state = worktree.isArchived ? 'archived' : status === 'permission' ? 'waiting' : status
  return (
    <Button
      size="xs"
      variant="outline"
      title={worktree.path}
      onClick={() => {
        if (activateAndRevealWorktree(worktree.id, { executionHostId: worktree.hostId })) {
          onJump()
        }
      }}
    >
      <span className="max-w-24 truncate">{worktree.displayName || review.branch}</span>
      <span>{state}</span>
      {pr && (
        <span>
          {pr.provider === 'gitlab' ? 'MR' : 'PR'} #{pr.number} · {pr.status ?? pr.state ?? '?'}
        </span>
      )}
    </Button>
  )
}

type Link = Extract<BotContextAction, { kind: 'link' }>
export function BotLinkedWorktreesBar({
  task,
  run,
  onJump
}: {
  task: BotTask
  run?: (action: Link) => void
  onJump: () => void
}): React.JSX.Element {
  const [issue, setIssue] = useState('')
  const catalog = useAppStore((s) => s.worktreesByRepo)
  const trees = Object.values(catalog).flat()
  const linked = task.linkedWorktrees ?? []
  const issues = task.linkedIssues ?? []
  const base = { kind: 'link', taskId: task.taskId } as const
  const available = trees.filter((tree) => !tree.isBare && !linked.includes(tree.id))
  function remove(fields: Pick<Link, 'issue' | 'worktree'>): React.JSX.Element | null {
    return run ? (
      <Button
        size="xs"
        variant="ghost"
        aria-label={translate('bot.links.unlink', 'Unlink {{name}}', {
          name: fields.issue ?? fields.worktree ?? ''
        })}
        onClick={() => run({ ...base, ...fields, remove: true })}
      >
        <X className="size-3" />
      </Button>
    ) : null
  }
  return (
    <div
      className={
        run ? 'flex min-w-0 flex-col gap-1.5' : 'flex min-w-0 items-center overflow-hidden text-xs'
      }
    >
      {(run ? linked : linked.slice(0, 1)).map((id, index) => {
        const matches = trees.filter((tree) => tree.id === id)
        return (
          <div key={id} className="flex min-w-0 items-center gap-1">
            {matches.length === 1 ? (
              <WorktreeChip worktree={matches[0]} onJump={onJump} refresh={!run || index > 0} />
            ) : (
              <span className="truncate" title={id}>
                {translate('bot.links.unavailable', 'Unavailable')} · {id}
              </span>
            )}
            {remove({ worktree: id })}
          </div>
        )
      })}
      {(run ? issues : issues.slice(0, linked.length ? 0 : 1)).map((value) => (
        <div key={value} className="flex min-w-0 items-center gap-1">
          <span className="truncate" title={value}>
            {value}
          </span>
          {remove({ issue: value })}
        </div>
      ))}
      {run && (
        <>
          <Select
            value=""
            onValueChange={(id) => {
              const tree = available.find((item) => item.id === id)
              if (tree) {
                run({ ...base, worktree: id, repo: tree.repoId })
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={translate('bot.links.worktree', 'Link worktree')}>
              <SelectValue placeholder={translate('bot.links.worktree', 'Link worktree')} />
            </SelectTrigger>
            <SelectContent>
              {available.map((tree) => (
                <SelectItem key={tree.id} value={tree.id}>
                  {tree.displayName} · {tree.path}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex items-center gap-1">
            <Input
              aria-label="Issue"
              placeholder="#42 / HTTPS URL"
              value={issue}
              onChange={(e) => setIssue(e.target.value)}
            />
            <Button
              size="xs"
              variant="outline"
              disabled={!botIssue.safeParse(issue).success}
              onClick={() => {
                run({ ...base, issue: issue.trim() })
                setIssue('')
              }}
            >
              {translate('bot.links.issue', 'Link issue')}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
