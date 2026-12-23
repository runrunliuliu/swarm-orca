import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type {
  AutoEvolveDecisionRecord,
  AutoEvolveDecisionRecordAction
} from '../../../../shared/auto-evolve-center-types'
import { stopCodeLabel } from './auto-evolve-center-labels'
import { formatCenterTimestamp } from './auto-evolve-center-model'

type TimeWindowFilter = 'all' | '1h' | '24h' | '7d'

const TIME_WINDOW_MS: Record<Exclude<TimeWindowFilter, 'all'>, number> = {
  '1h': 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000
}

export function decisionRecordActionLabel(action: AutoEvolveDecisionRecordAction): string {
  switch (action) {
    case 'plan_recommended':
      return translate(
        'auto.components.auto-evolve-center.decisions.action.planRecommended',
        'Plan recommended'
      )
    case 'launched':
      return translate('auto.components.auto-evolve-center.decisions.action.launched', 'Launched')
    case 'skipped':
      return translate('auto.components.auto-evolve-center.decisions.action.skipped', 'Skipped')
    case 'waiting':
      return translate('auto.components.auto-evolve-center.decisions.action.waiting', 'Waiting')
    case 'paused':
      return translate('auto.components.auto-evolve-center.decisions.action.paused', 'Paused')
    case 'resumed':
      return translate('auto.components.auto-evolve-center.decisions.action.resumed', 'Resumed')
    case 'no_launch':
      return translate('auto.components.auto-evolve-center.decisions.action.noLaunch', 'No launch')
    case 'failed':
      return translate('auto.components.auto-evolve-center.decisions.action.failed', 'Failed')
    case 'reconciled':
      return translate(
        'auto.components.auto-evolve-center.decisions.action.reconciled',
        'Reconciled'
      )
    default:
      return translate('auto.components.auto-evolve-center.decisions.action.unknown', 'Unknown')
  }
}

export function decisionRecordActionPillClass(action: AutoEvolveDecisionRecordAction): string {
  switch (action) {
    case 'launched':
    case 'resumed':
      return 'ae-pill--success'
    case 'plan_recommended':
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

export function decisionRecordReasonLabel(reasonCode: string): string {
  if (reasonCode === 'summary_only_unknown') {
    return translate(
      'auto.components.auto-evolve-center.decisions.reason.summaryOnlyUnknown',
      'Unknown (summary only)'
    )
  }
  return stopCodeLabel(reasonCode)
}

export function AutonomousDecisionRecordsSection({
  records,
  now,
  onJumpToTick,
  onOpenPlan
}: {
  records: readonly AutoEvolveDecisionRecord[] | undefined
  now: number
  onJumpToTick?: (tickEventId: string) => void
  onOpenPlan?: (repo: string) => void
}): React.JSX.Element {
  const [projectFilter, setProjectFilter] = useState<string>('all')
  const [timeFilter, setTimeFilter] = useState<TimeWindowFilter>('all')

  const projects = useMemo(() => {
    const names = new Set<string>()
    for (const record of records ?? []) {
      const label = record.project || record.repo
      if (label) {
        names.add(label)
      }
    }
    return [...names].sort()
  }, [records])

  const filtered = useMemo(() => {
    const list = records ?? []
    const cutoff = timeFilter === 'all' ? null : now - TIME_WINDOW_MS[timeFilter]
    return list.filter((record) => {
      if (projectFilter !== 'all' && (record.project || record.repo) !== projectFilter) {
        return false
      }
      if (cutoff !== null && record.at < cutoff) {
        return false
      }
      return true
    })
  }, [records, projectFilter, timeFilter, now])

  const timeButtons: { id: TimeWindowFilter; label: string }[] = [
    { id: 'all', label: translate('auto.components.auto-evolve-center.decisions.time.all', 'All') },
    { id: '1h', label: '1h' },
    { id: '24h', label: '24h' },
    { id: '7d', label: '7d' }
  ]

  return (
    <section
      className="ae-card flex flex-col overflow-hidden"
      data-testid="auto-evolve-decision-records"
    >
      <div className="ae-hairline-b flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.decisions.title',
              'Autonomous decision records ({{count}})',
              { count: filtered.length }
            )}
          </h3>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.decisions.subtitle',
              'Plan recommendations are shown separately from actual scheduler launches; summary-only snapshots stay marked unknown.'
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {projects.length > 0 ? (
            <select
              aria-label={translate(
                'auto.components.auto-evolve-center.decisions.projectFilter',
                'Filter by project'
              )}
              value={projectFilter}
              onChange={(event) => setProjectFilter(event.target.value)}
              className="h-6 rounded border border-border bg-background px-2 text-[11px] text-foreground"
            >
              <option value="all">
                {translate(
                  'auto.components.auto-evolve-center.decisions.allProjects',
                  'All projects'
                )}
              </option>
              {projects.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          ) : null}
          <div className="flex items-center gap-1">
            {timeButtons.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={timeFilter === item.id}
                onClick={() => setTimeFilter(item.id)}
                className={cn(
                  'rounded-full px-2 py-0.5 text-[11px] transition-colors',
                  timeFilter === item.id
                    ? 'bg-foreground/10 font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {filtered.length === 0 ? (
        <p className="px-4 py-5 text-center text-xs text-muted-foreground">
          {records === undefined
            ? translate(
                'auto.components.auto-evolve-center.decisions.legacyEmpty',
                'No per-item decision records in this snapshot.'
              )
            : translate(
                'auto.components.auto-evolve-center.decisions.empty',
                'No decision records match the current filter.'
              )}
        </p>
      ) : (
        <div className="ae-rows flex flex-col">
          {filtered.map((record) => {
            const isTick = record.evidenceRef.kind === 'tick' && Boolean(record.evidenceRef.tickEventId)
            const isPlan = record.evidenceRef.kind === 'plan'
            return (
              <div
                key={record.id}
                className="flex flex-col gap-1 px-4 py-2.5"
                data-testid={`decision-record-${record.action}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span
                      className={`ae-pill ae-pill--xs ${decisionRecordActionPillClass(record.action)}`}
                    >
                      {decisionRecordActionLabel(record.action)}
                    </span>
                    <span className="ae-pill ae-pill--xs ae-pill--neutral">
                      {record.source === 'plan'
                        ? translate('auto.components.auto-evolve-center.decisions.sourcePlan', 'Plan')
                        : translate(
                            'auto.components.auto-evolve-center.decisions.sourceScheduler',
                            'Scheduler'
                          )}
                    </span>
                    {record.issue ? (
                      <span className="font-mono text-[11px] text-foreground">
                        #{record.issue}
                      </span>
                    ) : null}
                    <span className="font-medium text-foreground/90">
                      {decisionRecordReasonLabel(record.reasonCode)}
                    </span>
                    {record.project ? (
                      <span className="text-[11px] text-muted-foreground">{record.project}</span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[10.5px] tabular-nums text-muted-foreground">
                      {formatCenterTimestamp(record.at)}
                    </span>
                    {isTick && onJumpToTick && record.evidenceRef.tickEventId ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => onJumpToTick(record.evidenceRef.tickEventId!)}
                      >
                        {translate(
                          'auto.components.auto-evolve-center.decisions.viewTick',
                          'View tick'
                        )}
                      </Button>
                    ) : null}
                    {isPlan && onOpenPlan ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => onOpenPlan(record.repo)}
                      >
                        {translate(
                          'auto.components.auto-evolve-center.decisions.viewPlan',
                          'View plan'
                        )}
                      </Button>
                    ) : null}
                  </div>
                </div>
                {record.title || record.summary ? (
                  <p className="truncate text-[11px] text-muted-foreground">
                    {record.title ? `${record.title}` : ''}
                    {record.title && record.summary ? ' · ' : ''}
                    {record.summary ?? ''}
                  </p>
                ) : null}
                {isPlan && record.evidenceRef.snapshotName ? (
                  <span className="font-mono text-[10px] text-muted-foreground/80">
                    {record.evidenceRef.snapshotName}
                    {record.evidenceRef.planStatus ? ` · ${record.evidenceRef.planStatus}` : ''}
                  </span>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
