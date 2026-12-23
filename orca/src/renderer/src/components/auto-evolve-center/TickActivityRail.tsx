import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveHealthProject
} from '../../../../shared/auto-evolve-center-types'
import { estimateTickInterval, heartbeatStatus } from './tick-activity-health'
import { formatCenterAge, formatCenterTimestamp, uniqueStops } from './auto-evolve-center-model'

function CheckRow({
  ok,
  warn,
  label,
  value
}: {
  ok: boolean
  warn?: boolean
  label: string
  value: string
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-2 text-[11.5px]">
      <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <span
          className={ok ? 'text-status-success' : warn ? 'text-status-warning' : 'text-destructive'}
        >
          ●
        </span>
        <span className="truncate">{label}</span>
      </span>
      <span className="shrink-0 font-medium tabular-nums text-foreground/90">{value}</span>
    </div>
  )
}

function projectChecks(
  project: AutoEvolveHealthProject,
  now: number,
  intervalMs: number | null
): { label: string; ok: boolean; warn: boolean; value: string }[] {
  const heartbeat = heartbeatStatus(project.lastTickAt, now, intervalMs)
  const heartbeatValue =
    heartbeat.status === 'unknown'
      ? translate('auto.components.auto-evolve-center.rail.noTicks', 'no ticks yet')
      : `${formatCenterAge(now - (heartbeat.ageMs ?? 0), now)} · ${project.lastTickAction ?? '—'}`
  const runtimeValue =
    project.runtimeAligned === true
      ? translate('auto.components.auto-evolve-center.rail.runtimeAligned', 'aligned')
      : project.runtimeAligned === false
        ? translate('auto.components.auto-evolve-center.rail.runtimeMismatch', 'mismatch')
        : '—'
  const worktrees = project.worktrees
  const worktreeValue =
    worktrees?.active !== null && worktrees?.active !== undefined
      ? translate(
          'auto.components.auto-evolve-center.rail.worktreesActive',
          '{{active}} active{{truncated}}',
          {
            active: worktrees.active,
            truncated: worktrees.truncated
              ? translate(
                  'auto.components.auto-evolve-center.rail.worktreesTruncated',
                  ' · truncated'
                )
              : ''
          }
        )
      : '—'
  const errors = project.reconcileErrors?.length ?? 0
  const concurrency = project.concurrency
  return [
    {
      label: translate(
        'auto.components.auto-evolve-center.rail.checkScheduler',
        'Scheduler heartbeat'
      ),
      ok: heartbeat.status === 'ok',
      warn: heartbeat.status === 'warn',
      value: heartbeatValue
    },
    {
      label: translate('auto.components.auto-evolve-center.rail.checkRuntime', 'Runtime alignment'),
      ok: project.runtimeAligned === true,
      warn: project.runtimeAligned === null || project.runtimeAligned === undefined,
      value: runtimeValue
    },
    {
      label: translate('auto.components.auto-evolve-center.rail.checkWorktrees', 'Worktree scope'),
      ok: worktrees?.truncated !== true,
      warn: worktrees?.truncated === true,
      value: worktreeValue
    },
    ...(concurrency
      ? [
          {
            label:
              concurrency.poolId ??
              translate(
                'auto.components.auto-evolve-center.rail.executionSlots',
                'Execution slots'
              ),
            ok: concurrency.reason === null,
            warn: concurrency.reason !== null,
            value: `${concurrency.currentActive} / ${concurrency.maxActive}${
              concurrency.reason ? ` · ${concurrency.reason.replaceAll('_', ' ')}` : ''
            }`
          }
        ]
      : []),
    {
      label: translate(
        'auto.components.auto-evolve-center.rail.checkReconcile',
        'Reconcile errors'
      ),
      ok: errors === 0,
      warn: false,
      value: `${errors}`
    }
  ]
}

/** Activity-view rail: scheduler environment checks + live pool admission (#414). */
export function TickActivityRail({
  snapshot,
  now
}: {
  snapshot: AutoEvolveCenterSnapshot
  now: number
}): React.JSX.Element | null {
  const health = snapshot.health
  if (!health) {
    return null
  }
  const projects = health.projects ?? []
  if (projects.length === 0 && !health.launch) {
    return null
  }
  const interval = estimateTickInterval(snapshot.ticks ?? [])
  const stops = uniqueStops(snapshot.stops)
  const poolStops = stops.filter((stop) => stop.scope === 'pool')

  const poolRows: {
    poolId: string
    project: string
    admitted: boolean
    observedAt: number | null
    stopped: boolean
  }[] = []
  for (const project of projects) {
    for (const [poolId, pool] of Object.entries(project.pools ?? {})) {
      poolRows.push({
        poolId,
        project: project.project || project.repo,
        admitted: pool.admitted,
        observedAt: pool.observedAt ?? null,
        stopped: poolStops.some((stop) => stop.target === poolId)
      })
    }
  }
  for (const stop of poolStops) {
    if (stop.target && !poolRows.some((row) => row.poolId === stop.target)) {
      poolRows.push({
        poolId: stop.target,
        project: stop.project || '',
        admitted: stop.poolAdmitted === true,
        observedAt: stop.poolObservedAt ?? null,
        stopped: true
      })
    }
  }

  const agents = health.launch?.allowedAgents ?? null
  const checksOk = projects.every((project) =>
    projectChecks(project, now, interval).every((check) => check.ok || check.warn)
  )

  return (
    <>
      <section
        className="ae-card flex flex-col gap-2 px-4 py-3"
        data-testid="auto-evolve-env-check"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.rail.envHealth',
              'Runtime environment check'
            )}
          </h3>
          <span
            className={`ae-pill ae-pill--xs ${checksOk ? 'ae-pill--success' : 'ae-pill--warning'}`}
          >
            {checksOk
              ? translate('auto.components.auto-evolve-center.rail.envOk', 'nominal')
              : translate('auto.components.auto-evolve-center.rail.envWarn', 'check')}
          </span>
        </div>
        {projects.map((project) => (
          <div key={project.repo} className="flex flex-col gap-1.5">
            <span className="text-[10.5px] font-medium text-muted-foreground">
              {project.project || project.repo}
            </span>
            {projectChecks(project, now, interval).map((check) => (
              <CheckRow
                key={`${project.repo}-${check.label}`}
                ok={check.ok}
                warn={check.warn}
                label={check.label}
                value={check.value}
              />
            ))}
          </div>
        ))}
        {health.launch ? (
          <div className="flex flex-col gap-1 border-t border-border/60 pt-2">
            <span className="text-[10.5px] text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.rail.allowedAgents',
                'Allowed agents (launch.json)'
              )}
            </span>
            {health.launch.configured ? (
              <div className="flex flex-wrap gap-1">
                {(agents ?? []).map((agent) => (
                  <span key={agent} className="ae-pill ae-pill--xs ae-pill--neutral font-mono">
                    {agent}
                  </span>
                ))}
                {health.launch.startupAgent ? (
                  <span className="ae-pill ae-pill--xs ae-pill--info font-mono">
                    {health.launch.startupAgent}
                  </span>
                ) : null}
                {agents === null && !health.launch.startupAgent ? (
                  <span className="text-[10.5px] text-muted-foreground">
                    {translate(
                      'auto.components.auto-evolve-center.rail.noAgentConfig',
                      'no whitelist configured'
                    )}
                  </span>
                ) : null}
              </div>
            ) : (
              <span className="text-[10.5px] text-muted-foreground">
                {translate(
                  'auto.components.auto-evolve-center.rail.launchNotConfigured',
                  'Launch file not configured on this host'
                )}
              </span>
            )}
          </div>
        ) : null}
      </section>

      {poolRows.length > 0 ? (
        <section
          className="ae-card flex flex-col gap-1.5 px-4 py-3"
          data-testid="auto-evolve-pool-rail"
        >
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.rail.poolAdmission',
              'Quota pool admission'
            )}
          </h3>
          {poolRows.map((row) => (
            <div
              key={`${row.project}-${row.poolId}`}
              className="flex items-center justify-between gap-2 text-[11.5px]"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  className={
                    row.admitted
                      ? 'text-status-success'
                      : row.stopped
                        ? 'text-status-warning'
                        : 'text-muted-foreground'
                  }
                >
                  ●
                </span>
                <span className="truncate font-mono text-foreground/90">{row.poolId}</span>
              </span>
              <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground">
                {row.admitted
                  ? translate('auto.components.auto-evolve-center.rail.poolAdmitted', 'admitted')
                  : row.stopped
                    ? translate('auto.components.auto-evolve-center.rail.poolStopped', 'stopped')
                    : translate(
                        'auto.components.auto-evolve-center.rail.poolNotAdmitted',
                        'not admitted'
                      )}
                {row.observedAt ? ` · ${formatCenterTimestamp(row.observedAt)}` : ''}
              </span>
            </div>
          ))}
          {poolStops.length > 0 ? (
            <p className="text-[10.5px] text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.rail.poolResumeHint',
                'Stopped pools are rechecked and resumed from Active stops above.'
              )}
            </p>
          ) : null}
        </section>
      ) : null}
    </>
  )
}
