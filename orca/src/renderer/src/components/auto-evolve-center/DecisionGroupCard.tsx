import { useCallback } from 'react'
import { Bot } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { sendToBotPayload } from '@/lib/send-to-bot'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { AutoEvolveDecisionScope } from '../../../../shared/auto-evolve-center-types'
import type { DecisionGroup } from './auto-evolve-center-model'
import {
  decisionGroupActionable,
  formatCenterRemaining,
  isDecisionOptionSubmittable,
  itemProject
} from './auto-evolve-center-model'
import { decisionOptionLabel } from './auto-evolve-center-labels'
import { ProjectBadge, ProjectDot } from './ProjectBadge'
import { sameAutoEvolveProjectRepo } from './auto-evolve-project-filter'

export function decisionTypeLabel(type: string): string {
  switch (type) {
    case 'product':
      return translate('auto.components.auto-evolve-center.type.product', 'Product')
    case 'technical':
      return translate('auto.components.auto-evolve-center.type.technical', 'Technical')
    case 'permission':
      return translate('auto.components.auto-evolve-center.type.permission', 'Permission')
    case 'resource':
      return translate('auto.components.auto-evolve-center.type.resource', 'Resource')
    case 'delivery':
      return translate('auto.components.auto-evolve-center.type.delivery', 'Delivery')
    default:
      return type
  }
}

function scopeLabel(scope: AutoEvolveDecisionScope): string {
  switch (scope) {
    case 'once':
      return translate('auto.components.auto-evolve-center.scope.once', 'This time only')
    case 'project':
      return translate(
        'auto.components.auto-evolve-center.scope.project',
        'Allow for this project from now on'
      )
    case 'all':
      return translate(
        'auto.components.auto-evolve-center.scope.all',
        'Allow for all authorized projects'
      )
    case 'deny':
      return translate('auto.components.auto-evolve-center.scope.deny', 'Never allow this option')
  }
}

export { scopeLabel }

/**
 * One aggregated decision card (design §8.1 fig.2): same `decision.key` items
 * share one answer; each affected task is re-verified independently by the
 * backend before it resumes.
 */
export function DecisionGroupCard({
  group,
  now,
  pending,
  highlighted = false,
  stale = false,
  showProjectBadges = false,
  onOpenDetail
}: {
  group: DecisionGroup
  now: number
  pending: boolean
  highlighted?: boolean
  /** Stale snapshot (#392): display-only, every confirm path stays disabled. */
  stale?: boolean
  showProjectBadges?: boolean
  onOpenDetail: (choice: string | null) => void
}): React.JSX.Element {
  const { decision } = group
  const actionable = decisionGroupActionable(group, now)
  const expired = group.validUntil <= now
  const recommended = decision.recommended
  const crossProject = group.repos.length > 1
  const renderProjectBadges = showProjectBadges || crossProject
  const sendToBot = useCallback(() => {
    void sendToBotPayload({
      kind: 'auto-evolve-decision',
      key: group.key,
      question: decision.question,
      ...(decision.consequence ? { consequence: decision.consequence } : {}),
      ...(decision.type ? { type: decision.type } : {})
    }).then((result) => {
      if (result.status === 'failed') {
        toast.error(translate('bot.sendToBot.failed', 'Could not send to BOT.'))
      }
    })
  }, [decision.consequence, decision.question, decision.type, group.key])
  return (
    <article
      data-testid="decision-group-card"
      data-decision-key={group.key}
      data-highlighted={highlighted ? 'true' : undefined}
      className={cn(
        'flex flex-col gap-2.5 rounded-lg bg-card px-4 py-3.5 shadow-[inset_0_0_0_1px_var(--border)]',
        crossProject && 'ae-decision-card--cross',
        highlighted && 'ring-2 ring-status-warning/60'
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {renderProjectBadges
          ? group.repos.map((repo) => {
              const projectItem = group.items.find((item) =>
                sameAutoEvolveProjectRepo(item.repo, repo)
              )
              return (
                <ProjectBadge
                  key={repo}
                  repo={repo}
                  project={projectItem ? itemProject(projectItem) : undefined}
                  compact
                />
              )
            })
          : null}
        {crossProject ? (
          <Badge variant="outline" className="ae-decision-across">
            {translate(
              'auto.components.auto-evolve-center.card.acrossProjects',
              'Across {{count}} projects',
              { count: group.repos.length }
            )}
          </Badge>
        ) : null}
        <Badge variant="outline">{decisionTypeLabel(decision.type)}</Badge>
        <Badge variant="secondary">
          {translate('auto.components.auto-evolve-center.card.blocked', 'Blocking {{count}}', {
            count: group.items.length
          })}
        </Badge>
        {decision.reversibility ? <Badge variant="outline">{decision.reversibility}</Badge> : null}
        {expired ? (
          <Badge variant="destructive">
            {translate('auto.components.auto-evolve-center.card.expired', 'Expired')}
          </Badge>
        ) : !actionable ? (
          <Badge variant="secondary">
            {translate('auto.components.auto-evolve-center.card.notReady', 'Recheck pending')}
          </Badge>
        ) : null}
        <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.card.validFor',
            'Valid for {{time}} · each task re-verified',
            { time: formatCenterRemaining(Math.max(0, group.validUntil - now)) }
          )}
        </span>
      </div>
      <h3 className="text-sm font-semibold text-foreground">{decision.question}</h3>
      {decision.consequence ? (
        <p className="text-xs text-muted-foreground">{decision.consequence}</p>
      ) : null}
      {decision.options.length > 0 ? (
        <div className="grid gap-2 sm:grid-cols-2">
          {decision.options.map((option) => {
            const comparison = decision.comparison?.[option]
            const isRecommended = option === recommended
            const submittable = isDecisionOptionSubmittable(decision, option)
            const comparisonText = comparison
              ? [
                  comparison.benefit &&
                    translate(
                      'auto.components.auto-evolve-center.card.benefit',
                      'Benefit: {{value}}',
                      { value: comparison.benefit }
                    ),
                  comparison.cost &&
                    translate('auto.components.auto-evolve-center.card.cost', 'Cost: {{value}}', {
                      value: comparison.cost
                    }),
                  comparison.risk &&
                    translate('auto.components.auto-evolve-center.card.risk', 'Risk: {{value}}', {
                      value: comparison.risk
                    })
                ]
                  .filter(Boolean)
                  .join(' · ')
              : ''
            if (!submittable) {
              return (
                <div
                  key={option}
                  className="flex flex-col gap-1 rounded-md border border-dashed border-border/80 bg-muted/20 px-3 py-2 text-left"
                >
                  <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    {decisionOptionLabel(decision.type, option)}
                    <Badge variant="outline">
                      {translate(
                        'auto.components.auto-evolve-center.permission.notSubmittable',
                        'Not submittable'
                      )}
                    </Badge>
                  </span>
                  {comparisonText ? (
                    <span className="text-[11px] leading-snug text-muted-foreground">
                      {comparisonText}
                    </span>
                  ) : null}
                </div>
              )
            }
            return (
              <button
                key={option}
                type="button"
                disabled={pending || expired || stale}
                onClick={() => onOpenDetail(option)}
                className="flex flex-col gap-1 rounded-md bg-muted/40 px-3 py-2 text-left shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-muted/70 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  {decisionOptionLabel(decision.type, option)}
                  {isRecommended ? (
                    <Badge variant="secondary">
                      {translate('auto.components.auto-evolve-center.card.recommended', 'Rec.')}
                    </Badge>
                  ) : null}
                </span>
                {comparisonText ? (
                  <span className="text-[11px] leading-snug text-muted-foreground">
                    {comparisonText}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
        <span>{translate('auto.components.auto-evolve-center.card.blockedTasks', 'Blocked:')}</span>
        {group.items.map((item) => (
          <span
            key={item.id}
            className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground/80"
            title={item.title}
          >
            <ProjectDot repo={item.repo} className="ae-project-dot--compact" />
            {itemProject(item)}
            {item.issue ? `#${item.issue}` : ''}
          </span>
        ))}
        {group.items[0]?.head ? (
          <span className="ml-auto font-mono">
            {translate('auto.components.auto-evolve-center.card.head', 'head')}{' '}
            {group.items[0].head.slice(0, 8)}
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-2 border-t border-border/60 pt-2">
        <Button size="sm" variant="ghost" onClick={sendToBot}>
          <Bot className="size-3.5" />
          {translate('bot.sendToBot.label', 'Send to BOT')}
        </Button>
        <Button
          size="sm"
          disabled={pending || !actionable || stale}
          onClick={() => onOpenDetail(null)}
        >
          {translate('auto.components.auto-evolve-center.card.choose', 'Choose…')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onOpenDetail(null)}>
          {translate('auto.components.auto-evolve-center.card.details', 'Evidence & rollback')}
        </Button>
      </div>
    </article>
  )
}
