import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveCenterSnapshot } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterView } from './auto-evolve-center-tabs'
import { GoalsGuardrailsCard, GoalsStatsCard, GoalsSummaryCard } from './GoalsRailCards'
import {
  activePolicies,
  formatCenterRemaining,
  formatCenterTimestamp,
  runProject,
  runSummary,
  centerRunState,
  uniqueStops
} from './auto-evolve-center-model'
import { stopCodeLabel, stopScopeLabel } from './auto-evolve-center-labels'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { TickActivityRail } from './TickActivityRail'
import { NotificationSummaryRail } from './NotificationSummaryRail'
import { scopeLabel } from './DecisionGroupCard'
import { ProjectBadge, ProjectDot } from './ProjectBadge'
import { autoEvolveProjectSummaries } from './auto-evolve-project-filter'
import { centerAttention } from './auto-evolve-attention-model'

function runStatePillClass(kind: ReturnType<typeof centerRunState>['kind']): string {
  if (kind === 'running') {
    return 'ae-pill--success'
  }
  if (kind === 'paused' || kind === 'exhausted') {
    return 'ae-pill--warning'
  }
  return 'ae-pill--neutral'
}

function RunMetric({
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

/** Right rail: live authorization guardrails plus persisted explicit policies. */
export function CenterRail({
  model,
  snapshot,
  view
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  view?: AutoEvolveCenterView
}): React.JSX.Element {
  const { now, pending, revoke } = model
  const summary = runSummary(snapshot.runs, now)
  const runState = centerRunState(snapshot.runs, snapshot.stops, now)
  const { active, expired } = activePolicies(snapshot.policies, now)
  const stops = uniqueStops(snapshot.stops)
  const showProjectBadges = autoEvolveProjectSummaries(snapshot, now).length > 1
  const attention = model.attention ?? centerAttention(snapshot, now)
  const decisionsByProject =
    view === 'decisions' && showProjectBadges ? attention.projects : []
  const crossProjectDecisionCount =
    view === 'decisions' && showProjectBadges
      ? attention.decisions.filter((entry) => entry.repos.length > 1).length
      : 0
  // Usage percent exists only against a real cap (#718): an uncapped
  // authorization shows starts used, never a fabricated percentage.
  const usagePercent =
    summary.max > 0 ? Math.min(100, Math.round((summary.used / summary.max) * 100)) : null

  return (
    <aside className="flex min-w-0 flex-col gap-3" data-testid="auto-evolve-rail">
      {decisionsByProject.length > 0 ? (
        <section
          className="ae-card flex flex-col gap-2 px-4 py-3"
          data-testid="auto-evolve-rail-decisions-by-project"
        >
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.rail.decisionsByProject',
              'Pending decisions by project'
            )}
          </h3>
          <ul className="flex flex-col gap-1.5">
            {decisionsByProject.map((project) => (
              <li
                key={project.repo}
                className="ae-inner flex items-center gap-2 rounded-md px-2.5 py-1.5"
              >
                <ProjectDot repo={project.repo} />
                <span className="min-w-0 flex-1 truncate text-xs text-foreground/90">
                  {project.project ?? project.repo}
                </span>
                <span className="ae-pill ae-pill--xs ae-pill--warning tabular-nums">
                  {project.decisionCount}
                </span>
              </li>
            ))}
          </ul>
          {crossProjectDecisionCount > 0 ? (
            <span className="text-[10.5px] text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.rail.crossProjectDecisions',
                '{{count}} decisions span multiple projects',
                { count: crossProjectDecisionCount }
              )}
            </span>
          ) : null}
        </section>
      ) : null}
      {view === 'notifications' ? <NotificationSummaryRail snapshot={snapshot} now={now} /> : null}
      <section className="ae-card flex flex-col gap-2 px-4 py-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.rail.guardrails',
              'Authorization & guardrails'
            )}
          </h3>
          <span className={`ae-pill ${runStatePillClass(runState.kind)}`}>
            {runState.kind === 'running'
              ? translate('auto.components.auto-evolve-center.runStrip.running', 'running')
              : runState.kind === 'exhausted'
                ? translate(
                    'auto.components.auto-evolve-center.runStrip.exhausted',
                    'round limit reached'
                  )
                : runState.kind === 'expired'
                  ? translate(
                      'auto.components.auto-evolve-center.runStrip.expired',
                      'authorization expired'
                    )
                  : runState.kind === 'none'
                    ? translate(
                        'auto.components.auto-evolve-center.rail.noRuns',
                        'No active authorization reported.'
                      )
                    : translate('auto.components.auto-evolve-center.runStrip.paused', 'paused')}
          </span>
        </div>
        {snapshot.runs.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.rail.noRuns',
              'No active authorization reported.'
            )}
          </p>
        ) : (
          <>
            <div className="flex flex-col gap-1">
              <RunMetric
                label={translate('auto.components.auto-evolve-center.rail.progress', 'Starts used')}
                value={
                  summary.max > 0
                    ? `${summary.used} / ${summary.max}`
                    : translate('auto.components.auto-evolve-center.rail.unlimited', 'uncapped')
                }
              />
              {usagePercent !== null ? (
                <div
                  className="ae-bar"
                  role="progressbar"
                  aria-valuenow={usagePercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={translate(
                    'auto.components.auto-evolve-center.rail.usage',
                    'Authorization usage'
                  )}
                >
                  <i style={{ width: `${usagePercent}%` }} />
                </div>
              ) : null}
            </div>
            <RunMetric
              label={translate('auto.components.auto-evolve-center.rail.pausedRuns', 'Paused runs')}
              value={`${summary.pausedCount} / ${snapshot.runs.length}`}
            />
            {snapshot.runs.map((run) => (
              <RunMetric
                key={run.repo}
                label={
                  <span className="ae-rail-project-label">
                    {showProjectBadges ? <ProjectDot repo={run.repo} /> : null}
                    {runProject(run)}
                  </span>
                }
                value={`${run.startsUsed}/${run.maxStarts} · ${
                  run.paused
                    ? translate('auto.components.auto-evolve-center.runStrip.paused', 'paused')
                    : formatCenterRemaining(Math.max(0, run.deadlineAt - now))
                }`}
              />
            ))}
          </>
        )}
      </section>

      {stops.length > 0 ? (
        <section
          className="ae-card flex flex-col gap-2 px-4 py-3"
          data-testid="auto-evolve-rail-stops"
        >
          <h3 className="text-xs font-semibold text-foreground">
            {translate('auto.components.auto-evolve-center.rail.stops', 'Guardrail stops')}
          </h3>
          {stops.map((stop, index) => (
            <div
              key={`${stop.scope}-${stop.target}-${stop.code}-${index}`}
              className="ae-inner flex flex-col gap-0.5 rounded-md px-2.5 py-1.5"
            >
              <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-foreground/90">
                {showProjectBadges && stop.repo ? (
                  <ProjectBadge repo={stop.repo} project={stop.project} compact />
                ) : null}
                <span className="font-medium">{stopScopeLabel(stop)}</span>
                <span className="text-muted-foreground">·</span>
                <span>{stopCodeLabel(stop.code)}</span>
                {stop.scope === 'pool' && stop.poolAdmitted ? (
                  <span className="ae-pill ae-pill--xs ae-pill--success">
                    {translate('auto.components.auto-evolve-center.stop.admitted', 'admitted')}
                  </span>
                ) : null}
              </span>
              {stop.reason ? (
                <span className="break-words text-[11px] text-muted-foreground">{stop.reason}</span>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}

      {view === 'activity' ? <TickActivityRail snapshot={snapshot} now={now} /> : null}

      {view === 'goals'
        ? (snapshot.goals ?? [])
            .filter((project) => project.stats !== null)
            .map((project) => <GoalsStatsCard key={project.repo} project={project} />)
        : null}
      {view === 'goals' ? <GoalsGuardrailsCard projects={snapshot.goals ?? []} /> : null}
      <GoalsSummaryCard projects={snapshot.goals ?? []} />

      <section className="ae-card flex flex-col gap-2 px-4 py-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold text-foreground">
            {translate('auto.components.auto-evolve-center.rail.policies', 'Explicit policies')}
          </h3>
          <span className="text-[10px] text-muted-foreground">
            {translate('auto.components.auto-evolve-center.rail.revokeHint', 'revocable anytime')}
          </span>
        </div>
        {active.length === 0 && expired.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.rail.noPolicies',
              'No persisted policies yet.'
            )}
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {[...active, ...expired].map((policy) => {
              const isExpired = expired.includes(policy)
              const busy = pending.has(`revoke:${policy.id}`)
              return (
                <li key={policy.id} className="ae-inner flex flex-col gap-1 rounded-md px-2.5 py-2">
                  <span className="text-[11.5px] font-medium leading-snug text-foreground/90">
                    {policy.question} · {policy.choice}
                  </span>
                  <span className="flex flex-wrap items-center justify-between gap-1 text-[10.5px] text-muted-foreground">
                    <span>
                      {translate(
                        'auto.components.auto-evolve-center.rail.policyMeta',
                        'v{{version}} · {{scope}} · {{projects}}',
                        {
                          version: policy.version,
                          scope: scopeLabel(policy.scope),
                          projects: policy.projects.join(', ') || '—'
                        }
                      )}
                    </span>
                    <span className="tabular-nums">
                      {isExpired
                        ? translate(
                            'auto.components.auto-evolve-center.rail.expiredAt',
                            'expired {{time}}',
                            { time: formatCenterTimestamp(policy.expiresAt) }
                          )
                        : translate(
                            'auto.components.auto-evolve-center.rail.expiresIn',
                            'expires in {{time}}',
                            { time: formatCenterRemaining(policy.expiresAt - now) }
                          )}
                    </span>
                  </span>
                  {!isExpired ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      className="self-start"
                      disabled={busy}
                      onClick={() => void revoke(policy.id)}
                    >
                      {translate('auto.components.auto-evolve-center.rail.revoke', 'Revoke')}
                    </Button>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </aside>
  )
}
