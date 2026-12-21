import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveStop,
  AutoEvolveTickAction,
  AutoEvolveTickEvent,
  AutoEvolveTickLog
} from '../../../../shared/auto-evolve-center-types'
import { candidateReasonLabel, stopCodeLabel, stopScopeLabel } from './auto-evolve-center-labels'
import { formatCenterTimestamp, uniqueStops } from './auto-evolve-center-model'
import {
  rebindRuntimeButtonLabel,
  RuntimeRebindConfirmForm,
  runtimeRestartedHintText
} from './RuntimeRebindConfirm'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

const LOG_POLL_INTERVAL_MS = 15_000
const DEFAULT_RESUME_REASON = 'Pool quota recovered to admitted'

type ActivityFilter = 'all' | 'issues' | 'launched' | 'reconciled' | 'no_launch'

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

function actionLabel(action: AutoEvolveTickAction): string {
  switch (action) {
    case 'launched':
      return translate('auto.components.auto-evolve-center.activity.action.launched', 'launched')
    case 'reconciled':
      return translate('auto.components.auto-evolve-center.activity.action.reconciled', 'reconciled')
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

function logEntryHighlighted(parsed: Record<string, unknown> | null | undefined): boolean {
  if (!parsed) {
    return false
  }
  if (typeof parsed.error === 'string' && parsed.error.length > 0) {
    return true
  }
  const result = parsed.result
  if (result && typeof result === 'object') {
    const action = (result as Record<string, unknown>).action
    if (action === 'paused' || action === 'failed') {
      return true
    }
  }
  return false
}

function PoolStopCard({
  stop,
  pending,
  onResume,
  onRebindRuntime
}: {
  stop: AutoEvolveStop
  pending: boolean
  onResume: (repo: string, poolId: string, reason: string) => Promise<boolean>
  onRebindRuntime: (repo: string, reason: string) => Promise<boolean>
}): React.JSX.Element {
  const [confirming, setConfirming] = useState(false)
  const canResume = stop.scope === 'pool' && Boolean(stop.target) && stop.poolAdmitted === true
  const canRebind = stop.rebindable === true && Boolean(stop.repo)
  const [reason, setReason] = useState(DEFAULT_RESUME_REASON)

  const submitResume = async (): Promise<void> => {
    if (!stop.target || !reason.trim()) {
      return
    }
    const ok = await onResume(stop.repo, stop.target, reason.trim())
    if (ok) {
      setConfirming(false)
    }
  }

  return (
    <div
      className="ae-pending ae-pending--decision flex flex-col gap-2 px-3.5 py-2.5"
      data-testid={`active-stop-${stop.scope ?? 'unknown'}-${stop.target || 'all'}`}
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
      ) : confirming && canResume ? (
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

/**
 * Tick activity & live scheduler log view (#365):
 * - surfaces active stops and offers explicit-confirmation pool resume when admitted;
 * - lists recent scheduler tick summaries with paused/failed highlights & collapsible JSON;
 * - tails the host-configured trusted tick log (never accepts a path from UI).
 */
export function TickActivityView({
  model,
  snapshot
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
}): React.JSX.Element {
  const { pending, refresh, resumePool, rebindRuntime, loadTickLog } = model
  const [filter, setFilter] = useState<ActivityFilter>('all')
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set())
  const [expandedLogLines, setExpandedLogLines] = useState<ReadonlySet<number>>(new Set())
  const [tickLog, setTickLog] = useState<AutoEvolveTickLog | null>(null)
  const [logError, setLogError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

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
    const timer = window.setInterval(() => {
      void refreshLog()
    }, LOG_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [autoRefresh, refreshLog])

  const stops = useMemo(() => uniqueStops(snapshot.stops), [snapshot.stops])
  const ticks = snapshot.ticks ?? []
  const filteredTicks = useMemo(() => {
    if (filter === 'all') {
      return ticks
    }
    if (filter === 'issues') {
      return ticks.filter(isHighlightedEvent)
    }
    return ticks.filter((event) => event.action === filter)
  }, [filter, ticks])

  const toggleExpanded = (id: string): void => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const toggleLogLine = (lineNumber: number): void => {
    setExpandedLogLines((prev) => {
      const next = new Set(prev)
      if (next.has(lineNumber)) {
        next.delete(lineNumber)
      } else {
        next.add(lineNumber)
      }
      return next
    })
  }

  const filterButtons: { id: ActivityFilter; label: string }[] = [
    {
      id: 'all',
      label: translate('auto.components.auto-evolve-center.activity.filter.all', 'All')
    },
    {
      id: 'issues',
      label: translate(
        'auto.components.auto-evolve-center.activity.filter.pausedFailed',
        'Paused & failed'
      )
    },
    {
      id: 'launched',
      label: translate('auto.components.auto-evolve-center.activity.filter.launched', 'Launched')
    },
    {
      id: 'reconciled',
      label: translate(
        'auto.components.auto-evolve-center.activity.filter.reconciled',
        'Reconciled'
      )
    },
    {
      id: 'no_launch',
      label: translate('auto.components.auto-evolve-center.activity.filter.noLaunch', 'No launch')
    }
  ]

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
              'Recent tick outcomes, blocking stops, and read-only tail of the host-configured tick log.'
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

      {stops.length > 0 ? (
        <section className="flex flex-col gap-2" data-testid="auto-evolve-active-stops">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.activeStops',
              'Active stops ({{count}})',
              { count: stops.length }
            )}
          </h3>
          {stops.map((stop, index) => (
            <PoolStopCard
              key={`${stop.repo}-${stop.scope}-${stop.target}-${stop.code}-${index}`}
              stop={stop}
              pending={
                stop.rebindable
                  ? pending.has(`rebind-runtime:${stop.repo}`)
                  : pending.has(`resume-pool:${stop.repo}:${stop.target ?? ''}`)
              }
              onResume={resumePool}
              onRebindRuntime={rebindRuntime}
            />
          ))}
        </section>
      ) : null}

      <section className="ae-card flex flex-col overflow-hidden">
        <div className="ae-hairline-b flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.recentTicks',
              'Recent tick activity ({{count}})',
              { count: filteredTicks.length }
            )}
          </h3>
          <div className="flex flex-wrap items-center gap-1">
            {filterButtons.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={filter === item.id}
                onClick={() => setFilter(item.id)}
                className={cn(
                  'rounded-full px-2 py-0.5 text-[11px] transition-colors',
                  filter === item.id
                    ? 'bg-foreground/10 font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        {filteredTicks.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.emptyTicks',
              'No scheduler tick events recorded yet.'
            )}
          </p>
        ) : (
          <div className="ae-rows flex flex-col">
            {filteredTicks.map((event) => {
              const expanded = expandedIds.has(event.id)
              const highlighted = isHighlightedEvent(event)
              const poolStop =
                event.action === 'event' &&
                event.poolId &&
                (event.kind === 'paused' || event.kind === 'additional-stop')
              const noCandidate = event.action === 'no_launch' && event.reason === 'no_candidate'
              const candidateReasons = noCandidate
                ? event.candidateSupply?.reasons.slice(0, 3)
                : undefined
              return (
                <div
                  key={event.id}
                  className={cn(
                    'flex flex-col gap-1.5 px-4 py-2.5',
                    highlighted && 'ae-row--decision'
                  )}
                  data-testid={`tick-event-${event.action}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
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
                        className={cn(
                          'font-medium',
                          highlighted ? 'text-foreground' : 'text-foreground/90'
                        )}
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
                        <span className="font-mono text-[11px] text-muted-foreground">
                          #{event.issue}
                        </span>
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
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => toggleExpanded(event.id)}
                        >
                          {expanded
                            ? translate(
                                'auto.components.auto-evolve-center.activity.hideJson',
                                'Hide JSON'
                              )
                            : translate(
                                'auto.components.auto-evolve-center.activity.showJson',
                                'Details'
                              )}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  {candidateReasons?.length ? (
                    <span className="text-[11px] text-muted-foreground">
                      {candidateReasons.map(candidateReasonLabel).join(' · ')}
                    </span>
                  ) : null}
                  {event.reconcileSummary ? (
                    <span className="text-[11px] text-muted-foreground">
                      {event.reconcileSummary}
                    </span>
                  ) : null}
                  {expanded && event.detail ? (
                    <pre className="ae-inner max-h-64 overflow-auto rounded-md p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
                      {JSON.stringify(event.detail, null, 2)}
                    </pre>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section className="ae-card flex flex-col overflow-hidden" data-testid="auto-evolve-tick-log">
        <div className="ae-hairline-b flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.activity.liveLogTitle',
              'Tick log tail'
            )}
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
              const highlighted = logEntryHighlighted(entry.parsed)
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
                      <span className="break-all text-foreground/90">{entry.raw}</span>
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
