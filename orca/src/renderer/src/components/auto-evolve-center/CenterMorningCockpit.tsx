import { useState } from 'react'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveCenterReport } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterView } from './auto-evolve-center-tabs'
import {
  aggregateMorningCockpit,
  cockpitAnomaly,
  cockpitDeltas,
  cockpitFailureRate,
  cockpitLeadSummary,
  cockpitProjectRows,
  cockpitSparklinePoints,
  cockpitZeroTouchRate,
  COCKPIT_FAILURE_RATE_THRESHOLD,
  type CockpitAggregate,
  type CockpitDelta,
  type CockpitProjectRow
} from './auto-evolve-morning-cockpit'
import { formatCenterDuration, formatCenterRemaining } from './auto-evolve-center-model'
import { ProjectBadge } from './ProjectBadge'

type ReportEntry = AutoEvolveCenterReport['reports'][number]

function pctText(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`
}

function Sparkline({
  values,
  tone
}: {
  values: readonly (number | null)[]
  tone: 'success' | 'danger' | 'warning'
}): React.JSX.Element | null {
  const segments = cockpitSparklinePoints(values)
  if (segments.length === 0) {
    return null
  }
  const color =
    tone === 'success'
      ? 'var(--status-success)'
      : tone === 'danger'
        ? 'var(--destructive)'
        : 'var(--ae-warning-text)'
  const known = values.filter((value): value is number => value !== null)
  const last = known.length > 0 ? known[known.length - 1] : null
  const lastIndex = last === null ? -1 : values.lastIndexOf(last)
  const step = values.length > 1 ? 60 / (values.length - 1) : 0
  const min = Math.min(...known)
  const max = Math.max(...known)
  const span = max - min || 1
  const lastY =
    last === null ? 10 : 18 - ((last - min) / span) * 16
  return (
    <svg
      className="ae-cockpit-spark"
      viewBox="0 0 60 20"
      fill="none"
      aria-hidden="true"
      data-testid="cockpit-sparkline"
    >
      {segments.map((points, index) => (
        <polyline
          key={index}
          points={points}
          stroke={color}
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {lastIndex >= 0 ? (
        <circle cx={(lastIndex * step).toFixed(1)} cy={lastY.toFixed(1)} r="2.2" fill={color} />
      ) : null}
    </svg>
  )
}

function DeltaChip({
  delta,
  metric
}: {
  delta: CockpitDelta
  metric: 'throughput' | 'failure' | 'touch' | 'lead'
}): React.JSX.Element | null {
  if (delta.value === null) {
    return null
  }
  const abs = Math.abs(delta.value)
  const sign = delta.value > 0 ? '↑ +' : delta.value < 0 ? '↓ −' : '· '
  let text: string
  if (delta.kind === 'ratio') {
    text = `${sign}${Math.round(abs * 100)}%`
  } else if (delta.kind === 'points') {
    text = `${sign}${Math.round(abs)}pp`
  } else {
    text = `${sign}${formatCenterDuration(abs)}`
  }
  let tone = 'ae-cockpit-delta--warn'
  if (delta.value !== 0) {
    const up = delta.value > 0
    if (metric === 'failure') {
      tone = up ? 'ae-cockpit-delta--bad' : 'ae-cockpit-delta--good'
    } else if (metric === 'lead') {
      tone = up ? 'ae-cockpit-delta--warn' : 'ae-cockpit-delta--good'
    } else {
      // throughput & zero-touch: up is good, down is a warning not a failure.
      tone = up ? 'ae-cockpit-delta--good' : 'ae-cockpit-delta--warn'
    }
  }
  return <span className={`ae-cockpit-delta ${tone}`}>{text}</span>
}

function KpiCell({
  label,
  delta,
  metric,
  value,
  frac,
  sparkValues,
  sparkTone,
  foot,
  alert
}: {
  label: string
  delta: CockpitDelta | null
  metric: 'throughput' | 'failure' | 'touch' | 'lead'
  value: React.ReactNode
  frac?: string
  sparkValues: readonly (number | null)[]
  sparkTone: 'success' | 'danger' | 'warning'
  foot: React.ReactNode
  alert?: boolean
}): React.JSX.Element {
  return (
    <div className={`ae-cockpit-cell${alert ? ' ae-cockpit-cell--alert' : ''}`}>
      <div className="ae-cockpit-cell-top">
        <span className="ae-cockpit-label">{label}</span>
        {delta ? <DeltaChip delta={delta} metric={metric} /> : null}
      </div>
      <div className="ae-cockpit-cell-main">
        <div className="ae-cockpit-val-group">
          <span className="ae-cockpit-val">{value}</span>
          {frac ? <span className="ae-cockpit-frac">{frac}</span> : null}
        </div>
        <Sparkline values={sparkValues} tone={sparkTone} />
      </div>
      <div className="ae-cockpit-foot">{foot}</div>
    </div>
  )
}

function dailyFailureRates(aggregate: CockpitAggregate): (number | null)[] {
  return aggregate.daily.map((day) =>
    day.ended > 0 ? day.failed / day.ended : null
  )
}

function dailyTouchRates(aggregate: CockpitAggregate): (number | null)[] {
  return aggregate.daily.map((day) =>
    day.delivered > 0 ? day.zeroTouch / day.delivered : null
  )
}

function cockpitStatus(
  row: Pick<CockpitProjectRow, 'day' | 'overdueCount'>,
  stopped: boolean
): { tone: 'green' | 'amber' | 'red'; label: string } {
  if (stopped) {
    return {
      tone: 'red',
      label: translate('auto.components.auto-evolve-center.cockpit.statusStopped', 'Stopped')
    }
  }
  const rate = cockpitFailureRate(row.day)
  if ((rate !== null && rate > COCKPIT_FAILURE_RATE_THRESHOLD) || row.overdueCount > 0) {
    return {
      tone: 'amber',
      label:
        rate !== null && rate > COCKPIT_FAILURE_RATE_THRESHOLD
          ? translate(
              'auto.components.auto-evolve-center.cockpit.statusFailure',
              'Failure rate high'
            )
          : translate(
              'auto.components.auto-evolve-center.cockpit.statusBacklog',
              'Decision backlog'
            )
    }
  }
  return {
    tone: 'green',
    label: translate('auto.components.auto-evolve-center.cockpit.statusHealthy', 'Healthy')
  }
}

function ProjectCockpitRow({
  row,
  aggregate,
  stoppedRepos,
  showBadge
}: {
  row: CockpitProjectRow | { summary: true; aggregate: CockpitAggregate }
  aggregate: CockpitAggregate
  stoppedRepos?: ReadonlySet<string>
  showBadge: boolean
}): React.JSX.Element {
  const isSummary = 'summary' in row
  const day = isSummary ? aggregate.day : row.day
  const week = isSummary ? aggregate.week : row.week
  const attentionCount = isSummary ? aggregate.attention.count : row.attentionCount
  const longestWait = isSummary ? aggregate.attention.longestWaitMs : row.longestWaitMs
  const overdue = isSummary ? aggregate.attention.overdueCount : row.overdueCount
  const status = isSummary
    ? (() => {
        const anomaly = cockpitAnomaly(aggregate)
        if (anomaly.failureRateHigh) {
          return { tone: 'amber' as const, label: translate('auto.components.auto-evolve-center.cockpit.statusFailure', 'Failure rate high') }
        }
        if (anomaly.overdueWaits) {
          return { tone: 'amber' as const, label: translate('auto.components.auto-evolve-center.cockpit.statusBacklog', 'Decision backlog') }
        }
        return { tone: 'green' as const, label: translate('auto.components.auto-evolve-center.cockpit.statusHealthy', 'Healthy') }
      })()
    : cockpitStatus(
        { day, overdueCount: overdue },
        row.repo !== '' && stoppedRepos?.has(row.repo) === true
      )
  const failDay = cockpitFailureRate(day)
  const failWeek = cockpitFailureRate(week)
  const touch = cockpitZeroTouchRate(day)
  const touchWeek = cockpitZeroTouchRate(week)
  const lead = cockpitLeadSummary(day.leadTimes)
  return (
    <tr className={isSummary ? 'ae-cockpit-row--summary' : undefined}>
      <td>
        {isSummary ? (
          translate('auto.components.auto-evolve-center.cockpit.summaryRow', 'All projects')
        ) : showBadge ? (
          <ProjectBadge repo={row.repo} project={row.project} compact />
        ) : (
          row.project
        )}
      </td>
      <td>
        {day.delivered}
        <span className="ae-cockpit-sub">
          {' '}
          ({(week.delivered / 7).toFixed(1)})
        </span>
      </td>
      <td className={failDay !== null && failDay > COCKPIT_FAILURE_RATE_THRESHOLD ? 'ae-cockpit-danger-text' : undefined}>
        {pctText(failDay)}
        {failDay !== null ? ` (${day.failed}/${day.ended})` : ''}
        <span className="ae-cockpit-sub"> · 7d {pctText(failWeek)}</span>
      </td>
      <td>
        {pctText(touch.rate)}
        {touch.rate !== null ? ` (${day.zeroTouch}/${day.delivered})` : ''}
        <span className="ae-cockpit-sub"> · 7d {pctText(touchWeek.rate)}</span>
      </td>
      <td>{lead.p50Ms !== null ? formatCenterDuration(lead.p50Ms) : '—'}</td>
      <td>
        {attentionCount}
        <span className="ae-cockpit-sub">
          {' '}
          · {longestWait !== null ? formatCenterRemaining(longestWait) : '—'}
        </span>
        {overdue > 0 ? <span className="ae-cockpit-sub ae-cockpit-warn-text"> ⚠{overdue}</span> : null}
      </td>
      <td>
        <span className={`ae-cockpit-status ae-cockpit-status--${status.tone}`}>{status.label}</span>
      </td>
    </tr>
  )
}

/**
 * Morning-report cockpit (issue #783, design-21): the 4-KPI strip with 7d
 * baseline deltas and sparklines, the exception-first anomaly band, and the
 * per-project comparison table. Reads only the structured `cockpit` payloads
 * the backend attaches to each (already project-filtered) report entry;
 * renders nothing when no report carries stats so older backends degrade to
 * the previous markdown-only view.
 */
export function CenterMorningCockpit({
  reports,
  onOpenView,
  stoppedRepos,
  showProjectBadges = false
}: {
  reports: readonly ReportEntry[]
  onOpenView: (view: AutoEvolveCenterView) => void
  stoppedRepos?: ReadonlySet<string>
  showProjectBadges?: boolean
}): React.JSX.Element | null {
  const aggregate = aggregateMorningCockpit(reports)
  const [windowMode, setWindowMode] = useState<'day' | 'week'>('day')
  if (!aggregate) {
    return null
  }
  const primary = windowMode === 'day' ? aggregate.day : aggregate.week
  const baseline = windowMode === 'day' ? aggregate.week : aggregate.day
  const baselineIsWeek = windowMode === 'day'
  const deltas = cockpitDeltas(aggregate.day, aggregate.week)
  const anomaly = cockpitAnomaly(aggregate)
  const rows = cockpitProjectRows(reports)
  const showAnomaly = anomaly.failureRateHigh || anomaly.overdueWaits
  const failRate = cockpitFailureRate(primary)
  const touch = cockpitZeroTouchRate(primary)
  const touchBaseline = cockpitZeroTouchRate(baseline)
  const lead = cockpitLeadSummary(primary.leadTimes)
  const weekDailyAvg = aggregate.week.delivered / 7

  const throughputFoot = baselineIsWeek
    ? translate(
        'auto.components.auto-evolve-center.cockpit.footThroughputWeek',
        '7d total {{total}} · daily avg {{avg}}',
        { total: aggregate.week.delivered, avg: weekDailyAvg.toFixed(1) }
      )
    : translate(
        'auto.components.auto-evolve-center.cockpit.footThroughputDay',
        '24h {{day}} · 7d daily avg {{avg}}',
        { day: aggregate.day.delivered, avg: weekDailyAvg.toFixed(1) }
      )
  const failureFoot = translate(
    'auto.components.auto-evolve-center.cockpit.footFailureBaseline',
    '{{window}} baseline {{pct}} ({{failed}}/{{ended}})',
    {
      window: baselineIsWeek ? '7d' : '24h',
      pct: pctText(cockpitFailureRate(baseline)),
      failed: baseline.failed,
      ended: baseline.ended
    }
  )
  const touchFoot = translate(
    'auto.components.auto-evolve-center.cockpit.footTouchBaseline',
    '{{window}} baseline {{pct}} · manual takeovers {{count}}',
    {
      window: baselineIsWeek ? '7d' : '24h',
      pct: pctText(touchBaseline.rate),
      count: primary.takeover
    }
  )
  const leadFoot = translate(
    'auto.components.auto-evolve-center.cockpit.footLeadTimes',
    'mean {{mean}} · P90 {{p90}} (n={{n}})',
    {
      mean: lead.meanMs !== null ? formatCenterDuration(lead.meanMs) : '—',
      p90: lead.p90Ms !== null ? formatCenterDuration(lead.p90Ms) : '—',
      n: lead.n
    }
  )

  return (
    <div className="ae-cockpit" data-testid="auto-evolve-cockpit">
      <div className="ae-cockpit-window-switch">
        <button
          type="button"
          className={`ae-cockpit-window-btn${windowMode === 'day' ? ' ae-cockpit-window-btn--active' : ''}`}
          onClick={() => setWindowMode('day')}
          aria-pressed={windowMode === 'day'}
        >
          {translate('auto.components.auto-evolve-center.cockpit.windowDay', '24h vs 7d')}
        </button>
        <button
          type="button"
          className={`ae-cockpit-window-btn${windowMode === 'week' ? ' ae-cockpit-window-btn--active' : ''}`}
          onClick={() => setWindowMode('week')}
          aria-pressed={windowMode === 'week'}
        >
          {translate('auto.components.auto-evolve-center.cockpit.windowWeek', '7d summary')}
        </button>
      </div>
      <div className="ae-cockpit-kpis">
        <KpiCell
          label={translate(
            'auto.components.auto-evolve-center.cockpit.throughput',
            'Issue throughput'
          )}
          delta={windowMode === 'day' ? deltas.throughput : null}
          metric="throughput"
          value={primary.delivered}
          frac={windowMode === 'day' ? '/ 24h' : '/ 7d'}
          sparkValues={aggregate.daily.map((day) => day.delivered)}
          sparkTone="success"
          foot={throughputFoot}
        />
        <KpiCell
          label={translate(
            'auto.components.auto-evolve-center.cockpit.failureRate',
            'Task failure rate'
          )}
          delta={windowMode === 'day' ? deltas.failureRate : null}
          metric="failure"
          value={pctText(failRate)}
          frac={failRate !== null ? `(${primary.failed}/${primary.ended})` : undefined}
          sparkValues={dailyFailureRates(aggregate)}
          sparkTone="danger"
          foot={
            <>
              {failureFoot}
              {failRate !== null && failRate > COCKPIT_FAILURE_RATE_THRESHOLD ? (
                <span className="ae-cockpit-warn-text">
                  {' '}
                  · {translate(
                    'auto.components.auto-evolve-center.cockpit.aboveThreshold',
                    'above threshold {{threshold}}',
                    { threshold: `${Math.round(COCKPIT_FAILURE_RATE_THRESHOLD * 100)}%` }
                  )}
                </span>
              ) : null}
            </>
          }
          alert={failRate !== null && failRate > COCKPIT_FAILURE_RATE_THRESHOLD}
        />
        <KpiCell
          label={translate(
            'auto.components.auto-evolve-center.cockpit.zeroTouch',
            'First-pass rate (Zero-touch)'
          )}
          delta={windowMode === 'day' ? deltas.zeroTouch : null}
          metric="touch"
          value={pctText(touch.rate)}
          frac={touch.rate !== null ? `(${primary.zeroTouch}/${primary.delivered})` : undefined}
          sparkValues={dailyTouchRates(aggregate)}
          sparkTone="warning"
          foot={touchFoot}
        />
        <KpiCell
          label={translate(
            'auto.components.auto-evolve-center.cockpit.leadTime',
            'Delivery lead time'
          )}
          delta={windowMode === 'day' ? deltas.lead : null}
          metric="lead"
          value={lead.p50Ms !== null ? formatCenterDuration(lead.p50Ms) : '—'}
          frac={lead.p50Ms !== null ? 'P50' : undefined}
          sparkValues={aggregate.daily.map((day) => day.lead.p50Ms)}
          sparkTone="success"
          foot={leadFoot}
        />
      </div>

      {showAnomaly ? (
        <div className="ae-cockpit-anomaly" data-testid="auto-evolve-cockpit-anomaly">
          <div className="ae-cockpit-anomaly-head">
            <span className="ae-cockpit-anomaly-title">
              {translate('auto.components.auto-evolve-center.cockpit.anomalyTitle', 'Anomaly attribution')}
            </span>
            <span className="ae-cockpit-anomaly-hint">
              {translate(
                'auto.components.auto-evolve-center.cockpit.anomalyHint',
                'Click a cause to locate the task or decision'
              )}
            </span>
          </div>
          <div className="ae-cockpit-chips">
            {aggregate.topFailures.slice(0, 4).map((failure) => {
              const share =
                aggregate.week.failed > 0
                  ? Math.round((failure.count / aggregate.week.failed) * 100)
                  : 0
              return (
                <button
                  key={failure.code}
                  type="button"
                  className="ae-cockpit-chip"
                  onClick={() => onOpenView('notifications')}
                >
                  <span className="ae-cockpit-chip-code">{failure.code}</span>
                  <span>
                    {failure.count}× ({share}%)
                    {failure.issue !== null ? ` · #${failure.issue}` : ''}
                  </span>
                  <span className="ae-cockpit-chip-act">
                    {translate('auto.components.auto-evolve-center.cockpit.locate', 'Locate')}
                  </span>
                </button>
              )
            })}
            {aggregate.attention.overdue.map((wait, index) => (
              <button
                key={`${wait.taskKey ?? 'wait'}-${index}`}
                type="button"
                className="ae-cockpit-chip"
                onClick={() => onOpenView('decisions')}
              >
                <span className="ae-cockpit-chip-code ae-cockpit-chip-code--warn">
                  {translate(
                    'auto.components.auto-evolve-center.cockpit.overdueChip',
                    'wait >12h'
                  )}
                </span>
                <span>
                  {wait.issue !== null ? `#${wait.issue}` : (wait.taskKey ?? '—')} (
                  {formatCenterRemaining(wait.waitedMs)})
                </span>
                <span className="ae-cockpit-chip-act">
                  {translate('auto.components.auto-evolve-center.cockpit.goDecide', 'Decide')}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="ae-cockpit-section">
        <div className="ae-cockpit-section-head">
          <span>
            {translate(
              'auto.components.auto-evolve-center.cockpit.tableTitle',
              'Per-project cockpit (24h · 7d baseline in parentheses)'
            )}
          </span>
          <span className="ae-cockpit-section-hint">
            {translate(
              'auto.components.auto-evolve-center.cockpit.tableHint',
              'n=0 samples show —'
            )}
          </span>
        </div>
        <table className="ae-cockpit-table">
          <thead>
            <tr>
              <th>{translate('auto.components.auto-evolve-center.cockpit.colProject', 'Project')}</th>
              <th>{translate('auto.components.auto-evolve-center.cockpit.colThroughput', 'Throughput (7d avg)')}</th>
              <th>{translate('auto.components.auto-evolve-center.cockpit.colFailure', 'Failure rate (24h / 7d)')}</th>
              <th>{translate('auto.components.auto-evolve-center.cockpit.colZeroTouch', 'First-pass rate')}</th>
              <th>{translate('auto.components.auto-evolve-center.cockpit.colLead', 'P50 lead')}</th>
              <th>{translate('auto.components.auto-evolve-center.cockpit.colAttention', 'Pending · longest wait')}</th>
              <th>{translate('auto.components.auto-evolve-center.cockpit.colStatus', 'Status')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.length > 1 ? (
              <ProjectCockpitRow
                row={{ summary: true, aggregate }}
                aggregate={aggregate}
                stoppedRepos={stoppedRepos}
                showBadge={showProjectBadges}
              />
            ) : null}
            {rows.map((row) => (
              <ProjectCockpitRow
                key={row.repo || row.project}
                row={row}
                aggregate={aggregate}
                stoppedRepos={stoppedRepos}
                showBadge={showProjectBadges}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
