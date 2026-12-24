import { translate } from '@/i18n/i18n'
import type { AutoEvolveGoalsProject } from '../../../../shared/auto-evolve-center-types'
import {
  formatGoalDurationMs,
  formatGoalRate,
  goalPriorityPillClass,
  goalVersionLabel,
  goalsMode,
  goalsModePillClass,
  goalsProjectLabel,
  statsForCurrentVersion,
  type AutoEvolveGoalsMode
} from './auto-evolve-goals-model'

function goalsModeShortLabel(mode: AutoEvolveGoalsMode): string {
  switch (mode) {
    case 'authoritative-fallback':
      return translate(
        'auto.components.auto-evolve-center.goalsRail.modeFallback',
        'fallback'
      )
    case 'authoritative':
      return translate(
        'auto.components.auto-evolve-center.goalsRail.modeAuthoritative',
        'authoritative'
      )
    case 'observe':
      return translate('auto.components.auto-evolve-center.goalsRail.modeObserve', 'observe')
    case 'invalid':
      return translate('auto.components.auto-evolve-center.goalsRail.modeInvalid', 'invalid')
    default:
      return translate(
        'auto.components.auto-evolve-center.goalsRail.modeUnconfigured',
        'not configured'
      )
  }
}

function RailMetric({
  label,
  value
}: {
  label: React.ReactNode
  value: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-3 text-[11.5px]">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums text-foreground/90">{value}</span>
    </div>
  )
}

/** AE-14: per-version outcomes over really executed attempts only. Missing
 *  durations/interventions render as unknown, never as zero. */
export function GoalsStatsCard({ project }: { project: AutoEvolveGoalsProject }): React.JSX.Element {
  const stats = project.stats
  const current = statsForCurrentVersion(stats, project.current?.version)
  const history = (stats?.stats ?? []).filter((row) => row !== current).slice(0, 3)
  const rows = [...(current ? [current] : []), ...history]
  return (
    <section className="ae-card flex flex-col gap-2 px-4 py-3" data-testid="ae-goals-stats">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-foreground">
          {translate(
            'auto.components.auto-evolve-center.goalsRail.statsTitle',
            'Outcomes by goals version'
          )}
        </h3>
        <span className="ae-pill ae-pill--neutral ae-pill--xs">
          {translate('auto.components.auto-evolve-center.goalsRail.executedOnly', 'executed only')}
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.goalsRail.noStats',
            'No executed attempts recorded yet.'
          )}
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {rows.map((row) => {
            const isCurrent = row === current
            const unknowns = row.durationUnknown + row.interventionUnknown
            return (
              <li key={row.label} className="ae-inner flex flex-col gap-1 rounded-md px-2.5 py-2">
                <span className="flex items-center justify-between text-[11.5px] font-medium text-foreground/90">
                  <span>
                    {goalVersionLabel(row.version)}
                    <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">
                      {goalsProjectLabel(project)}
                    </span>
                  </span>
                  {isCurrent ? (
                    <span className="text-[10px] font-normal text-status-success">
                      {translate(
                        'auto.components.auto-evolve-center.goalsRail.current',
                        'current'
                      )}
                    </span>
                  ) : null}
                </span>
                <RailMetric
                  label={translate(
                    'auto.components.auto-evolve-center.goalsRail.sample',
                    'Sample'
                  )}
                  value={`${row.sampleSize}`}
                />
                <RailMetric
                  label={translate(
                    'auto.components.auto-evolve-center.goalsRail.completion',
                    'Completion'
                  )}
                  value={formatGoalRate(row.completionRate)}
                />
                <RailMetric
                  label={translate(
                    'auto.components.auto-evolve-center.goalsRail.avgDuration',
                    'Avg duration'
                  )}
                  value={formatGoalDurationMs(row.avgDurationMs)}
                />
                <RailMetric
                  label={translate(
                    'auto.components.auto-evolve-center.goalsRail.intervention',
                    'Intervention rate'
                  )}
                  value={formatGoalRate(row.interventionRate)}
                />
                {unknowns > 0 ? (
                  <span className="text-[10px] text-muted-foreground">
                    {translate(
                      'auto.components.auto-evolve-center.goalsRail.unknown',
                      '{{count}} unknown field(s) — never counted as zero',
                      { count: unknowns }
                    )}
                  </span>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      <p className="text-[10.5px] leading-snug text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.goalsRail.methodology',
          'Executed attempts only; unexecuted suggestions excluded; ranking deltas are not claimed as benefit.'
        )}
      </p>
    </section>
  )
}

/** Persistent goals summary: top active goals plus deferred entries per
 *  project, visible from every center subview. */
export function GoalsSummaryCard({
  projects
}: {
  projects: readonly AutoEvolveGoalsProject[]
}): React.JSX.Element | null {
  const configured = projects.filter((project) => (project.current?.goals.length ?? 0) > 0)
  if (configured.length === 0) {
    return null
  }
  return (
    <section className="ae-card flex flex-col gap-2 px-4 py-3" data-testid="ae-goals-summary">
      <h3 className="text-xs font-semibold text-foreground">
        {translate('auto.components.auto-evolve-center.goalsRail.summary', 'Goals summary')}
      </h3>
      <ul className="flex flex-col gap-1.5">
        {configured.map((project) => {
          const goals = project.current?.goals ?? []
          const active = goals.filter((goal) => !goal.deferred).slice(0, 2)
          const deferred = goals.filter((goal) => goal.deferred)
          return (
            <li key={project.repo} className="flex flex-col gap-0.5">
              <span className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                <span className="font-medium text-foreground/80">{goalsProjectLabel(project)}</span>
                <span className="flex items-center gap-1.5 tabular-nums">
                  <span
                    className={`ae-pill ae-pill--xs ${goalsModePillClass(goalsMode(project))}`}
                  >
                    {goalsModeShortLabel(goalsMode(project))}
                  </span>
                  {goalVersionLabel(project.current?.version)}
                </span>
              </span>
              {active.map((goal) => (
                <span
                  key={goal.id}
                  className="flex items-center gap-1.5 text-[11px] text-foreground/85"
                >
                  <span className={`ae-pill ae-pill--xs ${goalPriorityPillClass(goal.priority)}`}>
                    {goal.priority}
                  </span>
                  <span className="truncate">{goal.title}</span>
                </span>
              ))}
              {deferred.map((goal) => (
                <span
                  key={goal.id}
                  className="flex items-center gap-1.5 text-[11px] text-muted-foreground"
                >
                  <span className="ae-pill ae-pill--warning ae-pill--xs">
                    {translate('auto.components.auto-evolve-center.goals.deferredTag', 'Deferred')}
                  </span>
                  <span className="truncate">{goal.title}</span>
                </span>
              ))}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** AE-G4 guardrails card, shown only inside the Goals subview. The bullets
 *  stay true in every mode: authoritative versions let the agent ranking pick
 *  the launch, observe versions only annotate the comparison. */
export function GoalsGuardrailsCard({
  projects
}: {
  projects: readonly AutoEvolveGoalsProject[]
}): React.JSX.Element {
  const items = [
    translate(
      'auto.components.auto-evolve-center.goalsRail.guard1',
      'Only versions saved as authoritative let the agent ranking pick the launch; observe versions annotate the comparison only.'
    ),
    translate(
      'auto.components.auto-evolve-center.goalsRail.guard2',
      'Goals never widen admission: waiting, excluded, over-budget or unauthorized items stay out.'
    ),
    translate(
      'auto.components.auto-evolve-center.goalsRail.guard3',
      'Safe fallback: missing config, judge failure or a stale ranking reverts to the rule baseline with the reason shown.'
    )
  ]
  const modes = projects
    .filter((project) => (project.current?.goals.length ?? 0) > 0)
    .map((project) => ({ project, mode: goalsMode(project) }))
  return (
    <section className="ae-card flex flex-col gap-2 px-4 py-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-foreground">
          {translate(
            'auto.components.auto-evolve-center.goalsRail.guardTitle',
            'Goals ranking guardrails'
          )}
        </h3>
        <span className="ae-pill ae-pill--neutral ae-pill--xs">
          {translate('auto.components.auto-evolve-center.goalsRail.perVersion', 'per-version')}
        </span>
      </div>
      {modes.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {modes.map(({ project, mode }) => (
            <li
              key={project.repo}
              className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground"
            >
              <span className="flex items-center gap-1.5">
                <span className="truncate">{goalsProjectLabel(project)}</span>
                <span className={`ae-pill ae-pill--xs ${goalsModePillClass(mode)}`}>
                  {goalsModeShortLabel(mode)}
                </span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <ul className="flex flex-col gap-1.5">
        {items.map((item) => (
          <li key={item} className="text-[11px] leading-snug text-muted-foreground">
            {item}
          </li>
        ))}
      </ul>
    </section>
  )
}
