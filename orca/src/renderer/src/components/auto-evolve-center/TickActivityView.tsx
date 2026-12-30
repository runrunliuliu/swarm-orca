import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import {
  isManualResumableAutoEvolveStop,
  type AutoEvolveCenterSnapshot,
  type AutoEvolveStop,
  type AutoEvolveTickAction,
  type AutoEvolveTickEvent,
  type AutoEvolveTickLog
} from '../../../../shared/auto-evolve-center-types'
import { candidateReasonLabel, stopCodeLabel, stopScopeLabel } from './auto-evolve-center-labels'
import { sameAutoEvolveRepo } from './auto-evolve-goals-index'
import {
  formatCenterAge,
  formatCenterRemaining,
  formatCenterTimestamp,
  uniqueStops
} from './auto-evolve-center-model'
import {
  blockerItems,
  buildTimeline,
  healthKpis,
  logEntryEarlyExit,
  logLineSummary,
  summarizeHealth,
  timelineFilterMatch,
  type ActivityFilter,
  type HealthKpis,
  type HealthVerdict,
  type TickGrade,
  type TimelineItem
} from './tick-activity-health'
import {
  rebindRuntimeButtonLabel,
  RuntimeRebindConfirmForm,
  runtimeRestartedHintText
} from './RuntimeRebindConfirm'
import { AutonomousDecisionRecordsSection } from './AutonomousDecisionRecordsSection'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { trackAutoEvolveCenterUiFeedback } from './auto-evolve-center-diagnostics'

const LOG_POLL_INTERVAL_MS = 15_000
const DEFAULT_RESUME_REASON = 'Pool quota recovered to admitted'
const DEFAULT_RESUME_GLOBAL_REASON = 'Operator confirmed the global stop is cleared'
const DEFAULT_TAKEOVER_REASON = 'Cross-restart reconcile stuck; releasing the slot manually'

function actionPillClass(action: AutoEvolveTickAction): string {
  switch (action) {
    case 'launched':
    case 'resumed':
      return 'ae-pill--success'
    case 'reconciled':
      return 'ae-pill--info'
    case 'paused':
      return 'ae-pill--warning'
    case 'failed':
      return 'ae-pill--danger'
    default:
      return 'ae-pill--neutral'
  }
}

function gradePillClass(grade: TickGrade): string {
  switch (grade) {
    case 'error':
      return 'ae-pill--danger'
    case 'warn':
      return 'ae-pill--warning'
    case 'ok':
      return 'ae-pill--success'
    case 'info':
    case 'wait':
      return 'ae-pill--info'
  }
  return 'ae-pill--neutral'
}

function gradeLabel(grade: TickGrade): string {
  switch (grade) {
    case 'error':
      return translate('auto.components.auto-evolve-center.activity.grade.error', 'Error')
    case 'warn':
      return translate('auto.components.auto-evolve-center.activity.grade.warn', 'Blocked')
    case 'ok':
      return translate('auto.components.auto-evolve-center.activity.grade.ok', 'Launched')
    case 'info':
      return translate('auto.components.auto-evolve-center.activity.grade.info', 'Settled')
    case 'wait':
      return translate('auto.components.auto-evolve-center.activity.grade.wait', 'Waiting')
  }
  return translate('auto.components.auto-evolve-center.activity.grade.event', 'Event')
}

function actionLabel(action: AutoEvolveTickAction): string {
  switch (action) {
    case 'launched':
      return translate('auto.components.auto-evolve-center.activity.action.launched', 'launched')
    case 'reconciled':
      return translate(
        'auto.components.auto-evolve-center.activity.action.reconciled',
        'reconciled'
      )
    case 'paused':
      return translate('auto.components.auto-evolve-center.activity.action.paused', 'paused')
    case 'no_launch':
      return translate('auto.components.auto-evolve-center.activity.action.noLaunch', 'no launch')
    case 'resumed':
      return translate('auto.components.auto-evolve-center.activity.action.resumed', 'resumed')
    case 'failed':
      return translate('auto.components.auto-evolve-center.activity.action.failed', 'failed')
    default:
      return translate('auto.components.auto-evolve-center.activity.action.event', 'event')
  }
}

function isHighlightedEvent(event: AutoEvolveTickEvent): boolean {
  return event.action === 'paused' || event.action === 'failed'
}

function activityStopKey(stop: AutoEvolveStop): string {
  return `${stop.repo}-${stop.scope ?? ''}-${stop.target ?? ''}-${stop.code}-${
    stop.triggeredAt ?? ''
  }`
}

function PoolStopCard({
  stop,
  pending,
  focused = false,
  onResume,
  onResumeGlobal,
  onRebindRuntime
}: {
  stop: AutoEvolveStop
  pending: boolean
  focused?: boolean
  onResume: (repo: string, poolId: string, reason: string) => Promise<boolean>
  onResumeGlobal: (repo: string, target: string, reason: string) => Promise<boolean>
  onRebindRuntime: (repo: string, reason: string) => Promise<boolean>
}): React.JSX.Element {
  const cardRef = useRef<HTMLDivElement>(null)
  const [confirming, setConfirming] = useState(false)
  const canResume = isManualResumableAutoEvolveStop(stop)
  const canResumeGlobal = stop.scope === 'global' && stop.resumable === true
  const canRebind = stop.rebindable === true && Boolean(stop.repo)
  const [reason, setReason] = useState(
    stop.scope === 'global' ? DEFAULT_RESUME_GLOBAL_REASON : DEFAULT_RESUME_REASON
  )

  useEffect(() => {
    if (focused) {
      cardRef.current?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [focused])

  const submitResume = async (): Promise<void> => {
    const trimmed = reason.trim()
    if (!trimmed || (stop.scope === 'pool' && !stop.target)) {
      return
    }
    const ok =
      stop.scope === 'global'
        ? await onResumeGlobal(stop.repo, stop.target ?? '', trimmed)
        : await onResume(stop.repo, stop.target ?? '', trimmed)
    if (ok) {
      setConfirming(false)
    }
  }

  return (
    <div
      ref={cardRef}
      className="ae-pending ae-pending--decision flex flex-col gap-2 px-3.5 py-2.5"
      data-testid={`active-stop-${stop.scope ?? 'unknown'}-${stop.target || 'all'}`}
      data-activity-stop-key={activityStopKey(stop)}
      data-focused={focused ? 'true' : undefined}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="ae-pill ae-pill--xs ae-pill--warning">{stopScopeLabel(stop)}</span>
          <span className="font-medium text-foreground">{stopCodeLabel(stop.code)}</span>
          {stop.project ? (
            <span className="text-[11px] text-muted-foreground">{stop.project}</span>
          ) : null}
          {stop.scope === 'pool' && stop.poolAdmitted === true ? (
            <span className="ae-pill ae-pill--xs ae-pill--success">
              {translate(
                'auto.components.auto-evolve-center.activity.poolAdmitted',
                'Quota admitted'
              )}
            </span>
          ) : stop.scope === 'pool' ? (
            <span className="ae-pill ae-pill--xs ae-pill--neutral">
              {translate(
                'auto.components.auto-evolve-center.activity.poolNotAdmitted',
                'Not yet admitted'
              )}
            </span>
          ) : null}
        </div>
        {canRebind && !confirming ? (
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => setConfirming(true)}
          >
            {rebindRuntimeButtonLabel()}
          </Button>
        ) : canResumeGlobal && !confirming ? (
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setReason(DEFAULT_RESUME_GLOBAL_REASON)
              setConfirming(true)
            }}
          >
            {translate('auto.components.auto-evolve-center.activity.resumeGlobal', 'Resume')}
          </Button>
        ) : canResume && !confirming ? (
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setReason(DEFAULT_RESUME_REASON)
              setConfirming(true)
            }}
          >
            {translate('auto.components.auto-evolve-center.activity.resumePool', 'Resume pool')}
          </Button>
        ) : null}
      </div>
      {canRebind ? (
        <p className="break-words text-[11.5px] font-medium text-foreground">
          {runtimeRestartedHintText()}
        </p>
      ) : null}
      {stop.reason ? (
        <p className="break-words text-[11.5px] text-muted-foreground">{stop.reason}</p>
      ) : null}
      {stop.triggeredAt ? (
        <span className="text-[10.5px] tabular-nums text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.activity.triggeredAt',
            'Triggered {{time}}',
            { time: formatCenterTimestamp(stop.triggeredAt) }
          )}
          {stop.poolObservedAt
            ? ` · ${translate(
                'auto.components.auto-evolve-center.activity.observedAt',
                'Quota observed {{time}}',
                { time: formatCenterTimestamp(stop.poolObservedAt) }
              )}`
            : ''}
        </span>
      ) : null}
      {confirming && canRebind ? (
        <RuntimeRebindConfirmForm
          repo={stop.repo}
          pending={pending}
          onConfirm={onRebindRuntime}
          onCancel={() => setConfirming(false)}
        />
      ) : confirming && (canResume || canResumeGlobal) ? (
        <div className="ae-inner mt-1 flex flex-col gap-2 rounded-md p-2.5">
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.resumeConfirmHint',
              'Resuming runs collect_facts + ops.resume recheck on the backend and never bypasses scheduler gates.'
            )}
          </p>
          <input
            type="text"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            aria-label={translate(
              'auto.components.auto-evolve-center.activity.resumeReasonLabel',
              'Resume reason'
            )}
            className="h-7 rounded border border-border bg-background px-2 text-xs text-foreground"
          />
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              disabled={pending || !reason.trim()}
              onClick={() => void submitResume()}
            >
              {translate(
                'auto.components.auto-evolve-center.activity.confirmResume',
                'Confirm resume'
              )}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={pending}
              onClick={() => setConfirming(false)}
            >
              {translate('auto.components.auto-evolve-center.activity.cancel', 'Cancel')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function verdictBannerClass(level: HealthVerdict['level']): string {
  switch (level) {
    case 'action':
      return 'ae-pending ae-pending--decision'
    case 'wait':
      return 'ae-pending'
    case 'ok':
      return 'ae-card'
  }
  return 'ae-card'
}

function verdictPillClass(level: HealthVerdict['level']): string {
  switch (level) {
    case 'action':
      return 'ae-pill--danger'
    case 'wait':
      return 'ae-pill--warning'
    case 'ok':
      return 'ae-pill--success'
  }
  return 'ae-pill--neutral'
}

function KpiCell({
  label,
  status,
  value,
  sub
}: {
  label: string
  status?: 'ok' | 'warn' | 'error' | 'neutral'
  value: string
  sub?: string
}): React.JSX.Element {
  const valueClass =
    status === 'ok'
      ? 'text-status-success'
      : status === 'warn'
        ? 'text-status-warning'
        : status === 'error'
          ? 'text-destructive'
          : 'text-foreground'
  return (
    <div className="ae-inner flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-3 py-2">
      <span className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
        <span className="truncate">{label}</span>
        {status && status !== 'neutral' ? (
          <span
            className={cn(
              'ae-pill ae-pill--xs',
              status === 'ok'
                ? 'ae-pill--success'
                : status === 'warn'
                  ? 'ae-pill--warning'
                  : 'ae-pill--danger'
            )}
          >
            {status === 'ok'
              ? translate('auto.components.auto-evolve-center.activity.kpi.online', 'online')
              : status === 'warn'
                ? translate('auto.components.auto-evolve-center.activity.kpi.warn', 'check')
                : translate('auto.components.auto-evolve-center.activity.kpi.error', 'alert')}
          </span>
        ) : null}
      </span>
      <span className={cn('truncate text-sm font-semibold tabular-nums', valueClass)}>{value}</span>
      {sub ? <span className="truncate text-[10.5px] text-muted-foreground">{sub}</span> : null}
    </div>
  )
}

function heartbeatKpi(
  kpis: HealthKpis,
  now: number
): {
  status: 'ok' | 'warn' | 'error' | 'neutral'
  value: string
  sub: string
} {
  const { status, ageMs, intervalMs } = kpis.heartbeat
  if (status === 'unknown' || ageMs === null) {
    return {
      status: 'neutral',
      value: '—',
      sub: translate(
        'auto.components.auto-evolve-center.activity.kpi.noTicks',
        'No scheduler tick recorded yet'
      )
    }
  }
  const intervalText = intervalMs
    ? translate('auto.components.auto-evolve-center.activity.kpi.interval', 'every ~{{interval}}', {
        interval: formatCenterRemaining(intervalMs)
      })
    : ''
  if (status === 'ok') {
    return {
      status: 'ok',
      value: formatCenterAge(now - ageMs, now).replace(' ago', ''),
      sub: intervalText
    }
  }
  return {
    status: status === 'warn' ? 'warn' : 'error',
    value: formatCenterAge(now - ageMs, now).replace(' ago', ''),
    sub:
      status === 'warn'
        ? translate(
            'auto.components.auto-evolve-center.activity.kpi.heartbeatLate',
            'Tick overdue — next round may be stuck'
          )
        : translate(
            'auto.components.auto-evolve-center.activity.kpi.heartbeatStale',
            'No tick for several intervals'
          )
  }
}

function HealthBanner({
  verdict,
  kpis,
  now
}: {
  verdict: HealthVerdict
  kpis: HealthKpis
  now: number
}): React.JSX.Element {
  const heartbeat = heartbeatKpi(kpis, now)
  const slotsValue =
    kpis.slots.max !== null ? `${kpis.slots.held} / ${kpis.slots.max}` : `${kpis.slots.held}`
  const slotsStatus =
    kpis.slots.max !== null && kpis.slots.held >= kpis.slots.max && kpis.slots.held > 0
      ? ('warn' as const)
      : ('neutral' as const)
  const auth = kpis.authorization
  const authValue =
    auth?.remainingMs !== null && auth?.remainingMs !== undefined
      ? auth.remainingMs <= 0
        ? translate('auto.components.auto-evolve-center.activity.kpi.authExpired', 'expired')
        : formatCenterRemaining(auth.remainingMs)
      : '—'
  const authStatus = auth?.alert
    ? auth.remainingMs !== null && auth.remainingMs <= 0
      ? ('error' as const)
      : ('warn' as const)
    : ('neutral' as const)
  const authSub = auth
    ? translate(
        'auto.components.auto-evolve-center.activity.kpi.authUsage',
        '{{used}} / {{max}} starts',
        { used: auth.used ?? '—', max: auth.max ?? '—' }
      )
    : undefined
  const poolsValue = kpis.pools.total > 0 ? `${kpis.pools.admitted} / ${kpis.pools.total}` : '—'
  const poolsStatus =
    kpis.pools.stopped > 0
      ? ('warn' as const)
      : kpis.pools.total > 0
        ? ('ok' as const)
        : ('neutral' as const)
  const poolsSub =
    kpis.pools.stopped > 0
      ? translate(
          'auto.components.auto-evolve-center.activity.kpi.poolsStopped',
          '{{count}} pool stop(s)',
          { count: kpis.pools.stopped }
        )
      : undefined

  return (
    <section className={verdictBannerClass(verdict.level)} data-testid="auto-evolve-health-banner">
      <div className="flex flex-wrap items-center gap-2 px-4 py-2.5">
        <span className={`ae-pill ae-pill--xs ${verdictPillClass(verdict.level)}`}>
          {verdict.title}
        </span>
        <span className="text-xs font-medium text-foreground">{verdict.detail}</span>
      </div>
      <div className="flex flex-wrap gap-2 px-4 pb-3">
        <KpiCell
          label={translate(
            'auto.components.auto-evolve-center.activity.kpi.heartbeat',
            'Scheduler heartbeat'
          )}
          status={heartbeat.status}
          value={heartbeat.value}
          sub={heartbeat.sub}
        />
        <KpiCell
          label={translate(
            'auto.components.auto-evolve-center.activity.kpi.slots',
            'Execution slots'
          )}
          status={slotsStatus}
          value={slotsValue}
          sub={translate('auto.components.auto-evolve-center.activity.kpi.slotsHeld', 'held / max')}
        />
        <KpiCell
          label={translate(
            'auto.components.auto-evolve-center.activity.kpi.authorization',
            'Authorization'
          )}
          status={authStatus}
          value={authValue}
          sub={authSub}
        />
        <KpiCell
          label={translate(
            'auto.components.auto-evolve-center.activity.kpi.pools',
            'Quota pool admission'
          )}
          status={poolsStatus}
          value={poolsValue}
          sub={poolsSub}
        />
      </div>
    </section>
  )
}

function TakeoverConfirm({
  repo,
  attemptId,
  taskKey,
  pending,
  onConfirm,
  onCancel
}: {
  repo: string
  attemptId: string
  taskKey?: string
  pending: boolean
  onConfirm: (
    repo: string,
    attemptId: string,
    options: {
      taskKey?: string
      process: 'running' | 'exited' | 'unknown'
      reason: string
    }
  ) => Promise<boolean>
  onCancel: () => void
}): React.JSX.Element {
  const [process, setProcess] = useState<'running' | 'exited' | 'unknown'>('unknown')
  const [reason, setReason] = useState(DEFAULT_TAKEOVER_REASON)
  return (
    <div className="ae-inner mt-1 flex flex-col gap-2 rounded-md p-2.5">
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.activity.takeoverHint',
          'Takeover settles the attempt as ManualTakeover on both stores: the workspace and archive are kept, the slot is released, and the issue is not re-dispatched. Choose whether the original agent process is still running.'
        )}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.activity.takeoverProcess',
            'Original process'
          )}
          <select
            value={process}
            onChange={(event) => {
              const value = event.target.value
              if (value === 'running' || value === 'exited' || value === 'unknown') {
                setProcess(value)
              }
            }}
            className="h-7 rounded border border-border bg-background px-1.5 text-xs text-foreground"
          >
            <option value="unknown">
              {translate(
                'auto.components.auto-evolve-center.activity.takeoverProcessUnknown',
                'unknown (pauses pool)'
              )}
            </option>
            <option value="exited">
              {translate(
                'auto.components.auto-evolve-center.activity.takeoverProcessExited',
                'exited'
              )}
            </option>
            <option value="running">
              {translate(
                'auto.components.auto-evolve-center.activity.takeoverProcessRunning',
                'still running'
              )}
            </option>
          </select>
        </label>
        <input
          type="text"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          aria-label={translate(
            'auto.components.auto-evolve-center.activity.takeoverReasonLabel',
            'Takeover reason'
          )}
          className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground"
        />
      </div>
      <div className="flex items-center gap-2">
        <Button
          size="xs"
          variant="destructive"
          disabled={pending || !reason.trim()}
          onClick={() =>
            void onConfirm(repo, attemptId, { taskKey, process, reason: reason.trim() })
          }
        >
          {translate(
            'auto.components.auto-evolve-center.activity.confirmTakeover',
            'Confirm takeover'
          )}
        </Button>
        <Button size="xs" variant="ghost" disabled={pending} onClick={onCancel}>
          {translate('auto.components.auto-evolve-center.activity.cancel', 'Cancel')}
        </Button>
      </div>
    </div>
  )
}

function BlockerCard({
  item,
  pending,
  onTakeover
}: {
  item: ReturnType<typeof blockerItems>[number]
  pending: boolean
  onTakeover: (
    repo: string,
    attemptId: string,
    options: {
      taskKey?: string
      process: 'running' | 'exited' | 'unknown'
      reason: string
    }
  ) => Promise<boolean>
}): React.JSX.Element {
  const [confirming, setConfirming] = useState(false)
  const project = item.project.project || item.project.repo
  return (
    <div
      className="ae-pending ae-pending--decision flex flex-col gap-2 px-3.5 py-2.5"
      data-testid={`tick-blocker-${item.attemptId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="ae-pill ae-pill--xs ae-pill--danger">
            {translate('auto.components.auto-evolve-center.activity.blockerSlotHeld', 'Slot held')}
          </span>
          {item.issue !== null ? (
            <span className="font-mono text-[11px] text-muted-foreground">#{item.issue}</span>
          ) : null}
          <span className="font-medium text-foreground">{item.error}</span>
          {item.rounds > 1 ? (
            <span className="ae-pill ae-pill--xs ae-pill--neutral">
              {translate(
                'auto.components.auto-evolve-center.activity.blockerRounds',
                '{{count}} rounds',
                { count: item.rounds }
              )}
            </span>
          ) : null}
          {item.attemptState ? (
            <span className="ae-pill ae-pill--xs ae-pill--neutral">{item.attemptState}</span>
          ) : null}
          <span className="text-[11px] text-muted-foreground">{project}</span>
        </div>
        {!confirming ? (
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => setConfirming(true)}
          >
            {translate(
              'auto.components.auto-evolve-center.activity.takeoverButton',
              'Take over & release slot'
            )}
          </Button>
        ) : null}
      </div>
      <p className="break-words text-[11.5px] text-muted-foreground">
        {item.attemptReason
          ? translate(
              'auto.components.auto-evolve-center.activity.blockerDescReason',
              'Reconciliation keeps failing for this attempt ({{reason}}); it holds its slot until taken over or settled.',
              { reason: item.attemptReason }
            )
          : translate(
              'auto.components.auto-evolve-center.activity.blockerDesc',
              'Reconciliation keeps failing for this attempt; it holds its slot until taken over or settled.'
            )}
        {item.lastAt
          ? ` · ${translate(
              'auto.components.auto-evolve-center.activity.blockerLastAt',
              'last {{time}}',
              { time: formatCenterTimestamp(item.lastAt) }
            )}`
          : ''}
      </p>
      {confirming ? (
        <TakeoverConfirm
          repo={item.project.repo}
          attemptId={item.attemptId}
          taskKey={item.taskKey || undefined}
          pending={pending}
          onConfirm={async (repo, attemptId, options) => {
            const ok = await onTakeover(repo, attemptId, options)
            if (ok) {
              setConfirming(false)
            }
            return ok
          }}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </div>
  )
}

function TimelineRow({
  item,
  expanded,
  focused = false,
  onToggle
}: {
  item: TimelineItem
  expanded: boolean
  focused?: boolean
  onToggle: () => void
}): React.JSX.Element {
  if (item.kind === 'log') {
    const exit = item.error
    return (
      <div
        className="flex flex-col gap-1.5 px-4 py-2.5"
        data-testid={`tick-log-exit-${item.entry.lineNumber}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className={`ae-pill ae-pill--xs ${gradePillClass(item.grade)}`}>
              {translate(
                'auto.components.auto-evolve-center.activity.grade.scriptExit',
                'Script early exit'
              )}
            </span>
            <span className="font-medium text-foreground">
              {translate('auto.components.auto-evolve-center.activity.tickExited', 'tick exited')} ·{' '}
              {exit}
            </span>
            <span className="text-[11px] text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.activity.logMerged',
                'merged from tick.log — never reached the scheduler'
              )}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[10.5px] tabular-nums text-muted-foreground">
              {formatCenterTimestamp(item.at)}
            </span>
            <Button size="xs" variant="ghost" onClick={onToggle}>
              {expanded
                ? translate('auto.components.auto-evolve-center.activity.hideJson', 'Hide JSON')
                : translate('auto.components.auto-evolve-center.activity.showJson', 'Details')}
            </Button>
          </div>
        </div>
        {expanded && item.entry.parsed ? (
          <pre className="ae-inner max-h-64 overflow-auto rounded-md p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
            {JSON.stringify(item.entry.parsed, null, 2)}
          </pre>
        ) : null}
      </div>
    )
  }

  const event = item.event
  const highlighted = isHighlightedEvent(event) || item.grade === 'error' || item.grade === 'warn'
  const poolStop =
    event.action === 'event' &&
    event.poolId &&
    (event.kind === 'paused' || event.kind === 'additional-stop')
  const noCandidate = event.action === 'no_launch' && event.reason === 'no_candidate'
  const candidateReasons = noCandidate ? event.candidateSupply?.reasons.slice(0, 3) : undefined
  return (
    <div
      className={cn(
        'flex flex-col gap-1.5 px-4 py-2.5',
        (highlighted || focused) && 'ae-row--decision'
      )}
      data-testid={`tick-event-${event.action}`}
      data-tick-id={event.id}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className={`ae-pill ae-pill--xs ${gradePillClass(item.grade)}`}>
            {gradeLabel(item.grade)}
          </span>
          <span className={`ae-pill ae-pill--xs ${actionPillClass(event.action)}`}>
            {poolStop
              ? translate(
                  'auto.components.auto-evolve-center.activity.action.poolStopped',
                  'pool stopped'
                )
              : actionLabel(event.action)}
          </span>
          <span className="ae-pill ae-pill--xs ae-pill--neutral">{event.mode}</span>
          <span
            className={cn('font-medium', highlighted ? 'text-foreground' : 'text-foreground/90')}
          >
            {noCandidate
              ? translate(
                  'auto.components.auto-evolve-center.activity.noCandidate',
                  'No eligible issues'
                )
              : event.reason
                ? stopCodeLabel(event.reason)
                : event.kind}
          </span>
          {event.issue ? (
            <span className="font-mono text-[11px] text-muted-foreground">#{event.issue}</span>
          ) : null}
          {event.poolId ? (
            <span className="ae-pill ae-pill--xs ae-pill--neutral">{event.poolId}</span>
          ) : null}
          {event.project ? (
            <span className="text-[11px] text-muted-foreground">{event.project}</span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[10.5px] tabular-nums text-muted-foreground">
            {formatCenterTimestamp(event.at)}
          </span>
          {event.detail && Object.keys(event.detail).length > 0 ? (
            <Button size="xs" variant="ghost" onClick={onToggle}>
              {expanded
                ? translate('auto.components.auto-evolve-center.activity.hideJson', 'Hide JSON')
                : translate('auto.components.auto-evolve-center.activity.showJson', 'Details')}
            </Button>
          ) : null}
        </div>
      </div>
      {candidateReasons?.length ? (
        <span className="text-[11px] text-muted-foreground">
          {candidateReasons.map(candidateReasonLabel).join(' · ')}
        </span>
      ) : null}
      {item.reconcileErrors.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          {event.reconcileSummary ? (
            <span className="text-[11px] text-muted-foreground">{event.reconcileSummary}</span>
          ) : null}
          {item.reconcileErrors.map((error) => (
            <span
              key={`${error.attemptId}-${error.error}`}
              className="ae-pill ae-pill--xs ae-pill--danger self-start font-mono"
            >
              {translate(
                'auto.components.auto-evolve-center.activity.reconcileError',
                'reconcile error: {{attempt}} → {{error}}',
                {
                  attempt: error.attemptId ? error.attemptId.slice(0, 12) : '—',
                  error: error.error
                }
              )}
            </span>
          ))}
        </div>
      ) : event.reconcileSummary ? (
        <span className="text-[11px] text-muted-foreground">{event.reconcileSummary}</span>
      ) : null}
      {expanded && event.detail ? (
        <pre className="ae-inner max-h-64 overflow-auto rounded-md p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
          {JSON.stringify(event.detail, null, 2)}
        </pre>
      ) : null}
    </div>
  )
}

const FILTER_IDS: ActivityFilter[] = ['all', 'blocked', 'progress', 'waiting']

/**
 * Tick activity health panel (#414):
 * - health verdict banner + heartbeat/slot/authorization/pool KPIs;
 * - actionable reconcile-error blockers with confirmed manual takeover;
 * - graded timeline merging SQLite ticks and tick.log early exits;
 * - compact one-line tick log summaries behind a JSON expander.
 */
export function TickActivityView({
  model,
  snapshot,
  focusStop = null,
  onOpenPlan
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  focusStop?: { repo: string; poolId?: string } | null
  onOpenPlan?: (repo: string) => void
}): React.JSX.Element {
  const { pending, refresh, resumePool, resumeGlobal, rebindRuntime, takeover, loadTickLog } = model
  const [filter, setFilter] = useState<ActivityFilter>('all')
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set())
  const [focusedTickId, setFocusedTickId] = useState<string | null>(null)
  const [expandedLogLines, setExpandedLogLines] = useState<ReadonlySet<number>>(new Set())
  const [tickLog, setTickLog] = useState<AutoEvolveTickLog | null>(null)
  const [logError, setLogError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const handleJumpToTick = useCallback((tickEventId: string) => {
    const finishFeedback = trackAutoEvolveCenterUiFeedback('expand-filter', 'jump-to-tick')
    setFilter('all')
    setFocusedTickId(tickEventId)
    setExpandedIds((prev) => {
      const next = new Set(prev)
      next.add(tickEventId)
      return next
    })
    finishFeedback()
  }, [])

  const refreshLog = useCallback(async () => {
    try {
      const next = await loadTickLog(200)
      setTickLog(next)
      setLogError(null)
    } catch (cause) {
      setLogError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [loadTickLog])

  const handleManualRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      await Promise.all([refresh(), refreshLog()])
    } finally {
      setRefreshing(false)
    }
  }, [refresh, refreshLog])

  useEffect(() => {
    void refreshLog()
  }, [refreshLog])

  useEffect(() => {
    if (!autoRefresh) {
      return
    }
    // The snapshot feed already polls every 15s; this timer only tails the
    // tick log so log entries never drift from the shared snapshot.
    const timer = window.setInterval(() => {
      void refreshLog()
    }, LOG_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [autoRefresh, refreshLog])

  const stops = useMemo(() => uniqueStops(snapshot.stops), [snapshot.stops])
  const focusedStopKey = useMemo(() => {
    if (!focusStop?.poolId) {
      return null
    }
    const matches = stops.filter(
      (stop) =>
        stop.scope === 'pool' &&
        sameAutoEvolveRepo(stop.repo, focusStop.repo) &&
        stop.target === focusStop.poolId
    )
    const match = matches.find(isManualResumableAutoEvolveStop) ?? matches[0]
    return match ? activityStopKey(match) : null
  }, [stops, focusStop])
  const now = model.now
  const verdict = useMemo(() => summarizeHealth(snapshot, now), [snapshot, now])
  const kpis = useMemo(() => healthKpis(snapshot, now), [snapshot, now])
  const blockers = useMemo(() => blockerItems(snapshot.health), [snapshot.health])
  const timeline = useMemo(() => buildTimeline(snapshot, tickLog), [snapshot, tickLog])
  const filteredTimeline = useMemo(
    () => timeline.filter((item) => timelineFilterMatch(item, filter)),
    [timeline, filter]
  )
  const filterCounts = useMemo(() => {
    const counts: Record<ActivityFilter, number> = {
      all: timeline.length,
      blocked: 0,
      progress: 0,
      waiting: 0
    }
    for (const item of timeline) {
      if (item.grade === 'error' || item.grade === 'warn') {
        counts.blocked += 1
      }
      if (item.grade === 'wait') {
        counts.waiting += 1
      }
      if (
        item.kind === 'tick' &&
        (item.event.action === 'launched' ||
          item.event.action === 'resumed' ||
          item.event.action === 'reconciled')
      ) {
        counts.progress += 1
      }
    }
    return counts
  }, [timeline])

  const toggleExpanded = (id: string): void => {
    const collapsing = expandedIds.has(id)
    const finishFeedback = trackAutoEvolveCenterUiFeedback(
      'expand-filter',
      collapsing ? 'collapse-item' : 'expand-item'
    )
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
    finishFeedback()
  }

  const toggleLogLine = (lineNumber: number): void => {
    const collapsing = expandedLogLines.has(lineNumber)
    const finishFeedback = trackAutoEvolveCenterUiFeedback(
      'expand-filter',
      collapsing ? 'collapse-log-line' : 'expand-log-line'
    )
    setExpandedLogLines((prev) => {
      const next = new Set(prev)
      if (next.has(lineNumber)) {
        next.delete(lineNumber)
      } else {
        next.add(lineNumber)
      }
      return next
    })
    finishFeedback()
  }

  const filterLabels: Record<ActivityFilter, string> = {
    all: translate('auto.components.auto-evolve-center.activity.filter.all', 'All'),
    blocked: translate('auto.components.auto-evolve-center.activity.filter.blocked', 'Blocked'),
    progress: translate(
      'auto.components.auto-evolve-center.activity.filter.progress',
      'Launched & settled'
    ),
    waiting: translate('auto.components.auto-evolve-center.activity.filter.waiting', 'Normal waits')
  }
  const filterButtons = FILTER_IDS.map((id) => ({
    id,
    label: filterLabels[id],
    count: filterCounts[id]
  }))

  return (
    <div className="flex flex-col gap-4" data-testid="auto-evolve-tick-activity">
      <section className="ae-card flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.title',
              'Scheduler ticks & live log'
            )}
          </h2>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.subtitle',
              'Health verdict, graded tick outcomes, blocking stops, and read-only tail of the host-configured tick log.'
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(event) => setAutoRefresh(event.target.checked)}
              className="rounded border-border"
            />
            {translate('auto.components.auto-evolve-center.activity.autoRefresh', 'Auto-refresh')}
            <span className="text-[10.5px]">
              {translate(
                'auto.components.auto-evolve-center.activity.autoRefreshSync',
                'state + log'
              )}
            </span>
          </label>
          <Button
            size="xs"
            variant="outline"
            disabled={refreshing}
            onClick={() => void handleManualRefresh()}
          >
            {refreshing
              ? translate('auto.components.auto-evolve-center.activity.refreshing', 'Refreshing…')
              : translate('auto.components.auto-evolve-center.activity.refresh', 'Refresh')}
          </Button>
        </div>
      </section>

      {verdict && kpis ? <HealthBanner verdict={verdict} kpis={kpis} now={now} /> : null}

      {blockers.length > 0 ? (
        <section className="flex flex-col gap-2" data-testid="auto-evolve-blockers">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.blockersTitle',
              'Actionable blockers ({{count}})',
              { count: blockers.length }
            )}
          </h3>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.blockersSubtitle',
              'Only real slot-holding or reconciliation failures — normal human-activity yields stay below.'
            )}
          </p>
          {blockers.map((item) => (
            <BlockerCard
              key={`${item.project.repo}-${item.attemptId}`}
              item={item}
              pending={pending.has(`takeover:${item.project.repo}:${item.attemptId}`)}
              onTakeover={takeover}
            />
          ))}
        </section>
      ) : null}

      {stops.length > 0 ? (
        <section className="flex flex-col gap-2" data-testid="auto-evolve-active-stops">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.activeStops',
              'Active stops ({{count}})',
              { count: stops.length }
            )}
          </h3>
          {stops.map((stop) => (
            <PoolStopCard
              key={activityStopKey(stop)}
              stop={stop}
              focused={activityStopKey(stop) === focusedStopKey}
              pending={
                stop.rebindable
                  ? pending.has(`rebind-runtime:${stop.repo}`)
                  : stop.scope === 'global' && stop.resumable
                    ? pending.has(`resume-global:${stop.repo}:${stop.target ?? ''}`)
                    : pending.has(`resume-pool:${stop.repo}:${stop.target ?? ''}`)
              }
              onResume={resumePool}
              onResumeGlobal={resumeGlobal}
              onRebindRuntime={rebindRuntime}
            />
          ))}
        </section>
      ) : null}

      <AutonomousDecisionRecordsSection
        records={snapshot.decisionRecords}
        now={model.now}
        onJumpToTick={handleJumpToTick}
        onOpenPlan={onOpenPlan}
      />

      <section className="ae-card flex flex-col overflow-hidden">
        <div className="ae-hairline-b flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.recentTicks',
              'Graded tick activity ({{count}})',
              { count: filteredTimeline.length }
            )}
          </h3>
          <div className="flex flex-wrap items-center gap-1">
            {filterButtons.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={filter === item.id}
                onClick={() => {
                  const finishFeedback = trackAutoEvolveCenterUiFeedback('expand-filter', 'filter')
                  setFilter(item.id)
                  finishFeedback()
                }}
                className={cn(
                  'rounded-full px-2 py-0.5 text-[11px] transition-colors',
                  filter === item.id
                    ? 'bg-foreground/10 font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {item.label} {item.count}
              </button>
            ))}
          </div>
        </div>
        {filteredTimeline.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.emptyTicks',
              'No scheduler tick events recorded yet.'
            )}
          </p>
        ) : (
          <div className="ae-rows flex flex-col">
            {filteredTimeline.map((item) => (
              <TimelineRow
                key={item.id}
                item={item}
                expanded={
                  item.kind === 'log'
                    ? expandedLogLines.has(item.entry.lineNumber)
                    : expandedIds.has(item.id)
                }
                focused={item.kind === 'tick' && item.id === focusedTickId}
                onToggle={() =>
                  item.kind === 'log'
                    ? toggleLogLine(item.entry.lineNumber)
                    : toggleExpanded(item.id)
                }
              />
            ))}
          </div>
        )}
      </section>

      <section className="ae-card flex flex-col overflow-hidden" data-testid="auto-evolve-tick-log">
        <div className="ae-hairline-b flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <h3 className="text-xs font-semibold text-foreground">
            {translate('auto.components.auto-evolve-center.activity.liveLogTitle', 'Tick log tail')}
          </h3>
          {tickLog?.updatedAt ? (
            <span className="text-[10.5px] tabular-nums text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.activity.logUpdatedAt',
                'Updated {{time}}',
                { time: formatCenterTimestamp(tickLog.updatedAt) }
              )}
              {tickLog.truncated
                ? ` · ${translate(
                    'auto.components.auto-evolve-center.activity.truncated',
                    'tail only'
                  )}`
                : ''}
            </span>
          ) : null}
        </div>
        {logError ? (
          <p className="px-4 py-3 text-xs text-destructive">{logError}</p>
        ) : !tickLog || !tickLog.configured ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.logUnconfigured',
              'No host tick log is configured. Set ORCA_AUTO_EVOLVE_TICK_LOG or tickLogPath in auto-evolve-center.json.'
            )}
          </p>
        ) : !tickLog.available ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.logUnavailable',
              'Tick log is currently unavailable ({{reason}}).',
              { reason: tickLog.error ?? 'unavailable' }
            )}
          </p>
        ) : tickLog.entries.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.logEmpty',
              'Tick log is empty.'
            )}
          </p>
        ) : (
          <div className="ae-rows flex max-h-96 flex-col overflow-y-auto font-mono text-[11px]">
            {tickLog.entries.map((entry) => {
              const hasJson = Boolean(entry.parsed)
              const expanded = expandedLogLines.has(entry.lineNumber)
              const highlighted = logEntryEarlyExit(entry) !== null
              return (
                <div
                  key={entry.lineNumber}
                  className={cn(
                    'flex flex-col gap-1 px-3 py-1.5',
                    highlighted && 'ae-row--decision'
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2">
                      <span className="shrink-0 select-none tabular-nums text-muted-foreground">
                        {entry.lineNumber}
                      </span>
                      <span className="break-all text-foreground/90">{logLineSummary(entry)}</span>
                    </div>
                    {hasJson ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        className="shrink-0"
                        onClick={() => toggleLogLine(entry.lineNumber)}
                      >
                        {expanded
                          ? translate(
                              'auto.components.auto-evolve-center.activity.hideJson',
                              'Hide JSON'
                            )
                          : translate(
                              'auto.components.auto-evolve-center.activity.formatJson',
                              'JSON'
                            )}
                      </Button>
                    ) : null}
                  </div>
                  {expanded && entry.parsed ? (
                    <pre className="ae-inner max-h-60 overflow-auto rounded p-2 text-[10.5px] leading-relaxed">
                      {JSON.stringify(entry.parsed, null, 2)}
                    </pre>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
