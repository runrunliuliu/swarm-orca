import { useMemo } from 'react'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveGoal,
  AutoEvolveGoalsProject
} from '../../../../shared/auto-evolve-center-types'
import { goalHitCounts, goalPriorityPillClass } from './auto-evolve-goals-model'
import { GoalsEditor } from './GoalsEditor'

export function goalRowValid(goal: AutoEvolveGoal): boolean {
  const hasMatch = goal.match.labels.length + goal.match.keywords.length > 0
  return (
    goal.id.trim().length > 0 &&
    goal.title.trim().length > 0 &&
    hasMatch &&
    (!goal.deferred || (goal.reason ?? '').trim().length > 0)
  )
}

export function GoalListPanel({
  project,
  editing,
  draft,
  onDraftChange
}: {
  project: AutoEvolveGoalsProject
  editing: boolean
  draft: AutoEvolveGoal[]
  onDraftChange: (goals: AutoEvolveGoal[]) => void
}): React.JSX.Element {
  const goals = editing ? draft : (project.current?.goals ?? [])
  const hits = useMemo(() => goalHitCounts(project.comparison), [project.comparison])
  if (editing) {
    return <GoalsEditor goals={draft} onChange={onDraftChange} />
  }
  if (goals.length === 0) {
    return (
      <p className="px-1 py-2 text-[11.5px] text-muted-foreground">
        {translate('auto.components.auto-evolve-center.goals.empty', 'No goals configured yet.')}
      </p>
    )
  }
  return (
    <ul className="ae-rows flex flex-col">
      {goals.map((goal) => (
        <li
          key={goal.id}
          className={`flex items-start gap-3 px-1 py-2.5 ${
            goal.deferred ? 'ae-goal-row--deferred' : ''
          }`}
        >
          <span
            className={`ae-pill ${goal.deferred ? 'ae-pill--warning' : goalPriorityPillClass(goal.priority)}`}
          >
            {goal.deferred
              ? translate('auto.components.auto-evolve-center.goals.deferredTag', 'Deferred')
              : goal.priority}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-medium leading-snug text-foreground/90">
              {goal.title}
            </div>
            <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.goals.matchHint',
                'Labels: {{labels}} · Keywords: {{keywords}}',
                {
                  labels: goal.match.labels.join(', ') || '—',
                  keywords: goal.match.keywords.join(', ') || '—'
                }
              )}
            </div>
            {goal.deferred && goal.reason ? (
              <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                {goal.reason}
              </div>
            ) : null}
            {goal.metrics.length > 0 ? (
              <div className="mt-0.5 text-[10.5px] text-muted-foreground/80">
                {translate(
                  'auto.components.auto-evolve-center.goals.metricsValue',
                  'Metrics: {{metrics}}',
                  { metrics: goal.metrics.join(', ') }
                )}
              </div>
            ) : null}
          </div>
          <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground">
            {translate('auto.components.auto-evolve-center.goals.hitCount', '{{count}} matched', {
              count: hits.get(goal.id) ?? 0
            })}
          </span>
        </li>
      ))}
    </ul>
  )
}
