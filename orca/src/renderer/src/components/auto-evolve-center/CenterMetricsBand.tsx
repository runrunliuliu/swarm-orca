import { translate } from '@/i18n/i18n'
import type { AutoEvolveCenterSnapshot } from '../../../../shared/auto-evolve-center-types'
import {
  formatCenterRemaining,
  runProject,
  runSummary
} from './auto-evolve-center-model'
import { centerRunBuckets, overviewDeliveryMetric } from './auto-evolve-center-metrics'
import { centerAttention } from './auto-evolve-attention-model'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

function MetricCell({
  label,
  value,
  sub,
  valueClassName
}: {
  label: string
  value: React.ReactNode
  sub?: React.ReactNode
  valueClassName?: string
}): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 px-4 py-3">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className={`text-lg font-semibold tabular-nums text-foreground ${valueClassName ?? ''}`}>
        {value}
      </span>
      {sub ? <span className="truncate text-[11px] text-muted-foreground">{sub}</span> : null}
    </div>
  )
}

/**
 * Overview metrics band (#718, design-13): one full-width strip directly under
 * the nav showing delivery volume with its honest period, the in-flight run
 * buckets (running / validating / queued), the shared needs-you count with a
 * review/decision breakdown, and the earliest live authorization deadline.
 * Missing values render as unknown, never as a guessed period.
 */
export function CenterMetricsBand({
  model,
  snapshot
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
}): React.JSX.Element {
  const { now } = model
  const delivery = overviewDeliveryMetric(snapshot.items, now)
  const buckets = centerRunBuckets(snapshot.items)
  const inFlight = buckets.running + buckets.validating + buckets.queued
  const attention = model.attention ?? centerAttention(snapshot, now)
  const needsYou = attention.confirmableCount + attention.pendingCount + attention.reviewCount
  const decisionCount = attention.confirmableCount + attention.pendingCount
  // #783: the cockpit's decision-wait signal rides the morning report; take the
  // longest wait across the (already project-filtered) report entries.
  const longestWaitMs = (snapshot.report?.reports ?? []).reduce<number | null>(
    (longest, report) => {
      const waited = report.cockpit?.attention.longestWaitMs ?? null
      if (waited === null) {
        return longest
      }
      return longest === null ? waited : Math.max(longest, waited)
    },
    null
  )
  const summary = runSummary(snapshot.runs, now)
  const earliestLive = snapshot.runs
    .filter((run) => !run.paused && run.deadlineAt > now)
    .sort((a, b) => a.deadlineAt - b.deadlineAt)[0]

  const deliverySub =
    delivery.period === 'today'
      ? translate('auto.components.auto-evolve-center.metrics.deliveredToday', 'Delivered today')
      : delivery.period === 'snapshot'
        ? translate('auto.components.auto-evolve-center.metrics.deliveredSnapshot', 'This snapshot')
        : translate('auto.components.auto-evolve-center.metrics.periodUnknown', 'Period unknown')

  return (
    <section
      className="ae-metrics grid grid-cols-2 overflow-hidden rounded-[var(--radius)] lg:grid-cols-4"
      data-testid="auto-evolve-metrics"
      aria-label={translate('auto.components.auto-evolve-center.metrics.title', 'Overview metrics')}
    >
      <MetricCell
        label={translate('auto.components.auto-evolve-center.metrics.delivered', 'Delivered')}
        value={delivery.period === 'unknown' ? '—' : delivery.delivered}
        sub={deliverySub}
        valueClassName="[color:var(--status-success)]"
      />
      <MetricCell
        label={translate('auto.components.auto-evolve-center.metrics.inFlight', 'In flight')}
        value={inFlight}
        sub={translate(
          'auto.components.auto-evolve-center.metrics.buckets',
          '{{running}} running · {{validating}} validating · {{queued}} queued',
          {
            running: buckets.running,
            validating: buckets.validating,
            queued: buckets.queued
          }
        )}
      />
      <MetricCell
        label={translate('auto.components.auto-evolve-center.metrics.needsYou', 'Needs you')}
        value={needsYou}
        valueClassName={needsYou > 0 ? '[color:var(--ae-warning-text)]' : undefined}
        sub={
          needsYou > 0
            ? [
                translate(
                  'auto.components.auto-evolve-center.metrics.needsYouBreakdown',
                  '{{reviews}} reviews · {{decisions}} decisions',
                  { reviews: attention.reviewCount, decisions: decisionCount }
                ),
                longestWaitMs !== null
                  ? translate(
                      'auto.components.auto-evolve-center.metrics.longestWait',
                      'longest wait {{time}}',
                      { time: formatCenterRemaining(longestWaitMs) }
                    )
                  : null
              ]
                .filter(Boolean)
                .join(' · ')
            : translate(
                'auto.components.auto-evolve-center.metrics.needsYouNone',
                'nothing pending'
              )
        }
      />
      <MetricCell
        label={translate(
          'auto.components.auto-evolve-center.metrics.authLeft',
          'Authorization left'
        )}
        value={
          summary.remainingMs !== null ? formatCenterRemaining(summary.remainingMs) : '—'
        }
        sub={
          earliestLive
            ? runProject(earliestLive)
            : translate(
                'auto.components.auto-evolve-center.metrics.authNone',
                'no active authorization'
              )
        }
      />
    </section>
  )
}
