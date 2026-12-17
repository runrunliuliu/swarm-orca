import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterStream } from './auto-evolve-center-tabs'
import {
  formatCenterAge,
  formatCenterDuration,
  itemProject,
  partitionCenterItems,
  recentCenterItems,
  reportKpis
} from './auto-evolve-center-model'
import { itemStateLabel } from './auto-evolve-center-labels'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

const ACTIVE_STATES = new Set([
  'Eligible',
  'Candidate',
  'Reserved',
  'Starting',
  'Running',
  'Validating',
  'Reconciling',
  'Unconfirmed'
])

function stateBadgeVariant(state: string): 'secondary' | 'default' | 'outline' | 'destructive' {
  if (state === 'Accepted') {
    return 'secondary'
  }
  if (state === 'ReadyForReview' || state === 'NeedsDecision') {
    return 'default'
  }
  if (['Failed', 'Rejected', 'Blocked'].includes(state)) {
    return 'destructive'
  }
  if (ACTIVE_STATES.has(state)) {
    return 'outline'
  }
  return 'secondary'
}

function modelLabel(item: AutoEvolveItem): string {
  const agent = item.agent || ''
  const model = item.modelId || ''
  if (agent && model) {
    return `${agent}:${model}`
  }
  return agent || model || '—'
}

function RunRow({
  item,
  now,
  onOpenStream
}: {
  item: AutoEvolveItem
  now: number
  onOpenStream: (stream: AutoEvolveCenterStream) => void
}): React.JSX.Element {
  const activityAt = item.activityAt ?? item.startedAt ?? null
  const action =
    item.kind === 'review'
      ? { stream: 'reviews' as const, key: 'review' }
      : item.kind === 'decision'
        ? { stream: 'decisions' as const, key: 'decide' }
        : null
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5">
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
            {item.issue ? `#${item.issue}` : itemProject(item)}
          </span>
          <span className="truncate text-[13px] font-medium text-foreground">{item.title}</span>
          {item.merged === true ? (
            <Badge variant="secondary">
              {translate('auto.components.auto-evolve-center.overview.merged', 'Merged')}
            </Badge>
          ) : null}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
          <Badge variant={stateBadgeVariant(item.state)}>{itemStateLabel(item.state)}</Badge>
          <span className="truncate">{item.reason}</span>
          <span className="text-muted-foreground/70">{itemProject(item)}</span>
          {activityAt !== null ? (
            <span className="tabular-nums">{formatCenterAge(activityAt, now)}</span>
          ) : null}
        </span>
      </div>
      <div className="flex shrink-0 flex-col text-[11px] leading-tight">
        <span className="font-medium text-foreground/90">{modelLabel(item)}</span>
        {item.poolId ? <span className="text-muted-foreground/70">{item.poolId}</span> : null}
      </div>
      <span className="w-14 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">
        {item.durationMs !== null && item.durationMs !== undefined
          ? formatCenterDuration(item.durationMs)
          : '—'}
      </span>
      {action ? (
        <Button size="xs" variant="secondary" onClick={() => onOpenStream(action.stream)}>
          {action.key === 'review'
            ? translate('auto.components.auto-evolve-center.overview.action.review', 'Review')
            : translate('auto.components.auto-evolve-center.overview.action.decide', 'Decide')}
        </Button>
      ) : null}
    </li>
  )
}

/** Overview view (design §8.1 fig.4): pending-work strip, recent runs and
 *  deliveries, and the morning-report summary — the landing view that keeps
 *  the main area useful when no decision or review is waiting. */
export function CenterOverview({
  model,
  snapshot,
  onOpenStream
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  onOpenStream: (stream: AutoEvolveCenterStream) => void
}): React.JSX.Element {
  const { now } = model
  const streams = partitionCenterItems(snapshot)
  const pendingCount = streams.decisionGroups.length + streams.reviews.length
  const firstPending = streams.reviews[0] ?? streams.decisionGroups[0]?.items[0]
  const recent = recentCenterItems(snapshot.items, 8)
  const kpis = reportKpis(snapshot)
  const reports = snapshot.report?.reports ?? []

  return (
    <div className="flex flex-col gap-3" data-testid="auto-evolve-overview">
      {pendingCount > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-border/50 bg-muted/30 px-3 py-2 text-xs">
          <Badge variant="default">
            {translate(
              'auto.components.auto-evolve-center.overview.pendingBadge',
              '{{count}} need you',
              { count: pendingCount }
            )}
          </Badge>
          {firstPending ? (
            <span className="min-w-0 flex-1 truncate text-foreground/90">
              <span className="font-mono text-[11px] text-muted-foreground">
                {firstPending.issue ? `#${firstPending.issue}` : ''}
              </span>{' '}
              {firstPending.title}
            </span>
          ) : null}
          <Button
            size="xs"
            variant="secondary"
            onClick={() => onOpenStream(streams.reviews.length > 0 ? 'reviews' : 'decisions')}
          >
            {translate('auto.components.auto-evolve-center.overview.openPending', 'Open pending')}
          </Button>
        </div>
      ) : (
        <p className="rounded-md border border-dashed border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.overview.quiet',
            'No pending decisions or reviews — routine progress stays in Notifications.'
          )}
        </p>
      )}

      <section className="flex flex-col overflow-hidden rounded-lg bg-card shadow-[inset_0_0_0_1px_var(--border)]">
        <header className="flex items-center justify-between border-b border-border/60 px-4 py-2">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.overview.recentRuns',
              'Recent runs & deliveries'
            )}
          </h3>
          <span className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.overview.recentRunsSub',
              'Newest activity first'
            )}
          </span>
        </header>
        {recent.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.overview.noRuns',
              'No Auto Evolve tasks recorded yet.'
            )}
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-border/50">
            {recent.map((item) => (
              <RunRow key={item.id} item={item} now={now} onOpenStream={onOpenStream} />
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-2 rounded-lg bg-card px-4 py-3 shadow-[inset_0_0_0_1px_var(--border)]">
        <header className="flex items-center justify-between">
          <h3 className="text-xs font-semibold text-foreground">
            {translate('auto.components.auto-evolve-center.overview.report', 'Morning report')}
          </h3>
          {snapshot.report ? (
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.overview.generatedAgo',
                'generated {{age}}',
                { age: formatCenterAge(snapshot.report.generatedAt, now) }
              )}
            </span>
          ) : null}
        </header>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {(
            [
              [
                'delivered',
                translate('auto.components.auto-evolve-center.overview.kpiDelivered', 'Delivered'),
                kpis.delivered
              ],
              [
                'pendingReview',
                translate(
                  'auto.components.auto-evolve-center.overview.kpiPendingReview',
                  'Awaiting review'
                ),
                kpis.pendingReview
              ],
              [
                'avgDuration',
                translate(
                  'auto.components.auto-evolve-center.overview.kpiAvgDuration',
                  'Avg duration'
                ),
                kpis.avgDurationMs !== null ? formatCenterDuration(kpis.avgDurationMs) : '—'
              ],
              [
                'zeroTouch',
                translate(
                  'auto.components.auto-evolve-center.overview.kpiZeroTouch',
                  'Zero-touch'
                ),
                kpis.zeroTouchPercent !== null ? `${kpis.zeroTouchPercent}%` : '—'
              ]
            ] as const
          ).map(([key, label, value]) => (
            <div
              key={key}
              className="flex flex-col gap-0.5 rounded-md bg-muted/30 px-2.5 py-1.5 shadow-[inset_0_0_0_1px_var(--border)]"
            >
              <span className="text-[10.5px] text-muted-foreground">{label}</span>
              <span className="text-sm font-semibold tabular-nums text-foreground">{value}</span>
            </div>
          ))}
        </div>
        {reports.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.overview.noReport',
              'No morning report available for the configured state directories.'
            )}
          </p>
        ) : (
          <div className="scrollbar-sleek flex max-h-56 flex-col gap-2 overflow-y-auto rounded-md bg-muted/20 p-2.5">
            {reports.map((report, index) => (
              <div key={report.repo || index} className="flex flex-col gap-1">
                {reports.length > 1 ? (
                  <span className="text-[10.5px] font-medium text-muted-foreground">
                    {report.project || report.repo}
                  </span>
                ) : null}
                <pre className="whitespace-pre-wrap break-words font-sans text-[11px] leading-relaxed text-foreground/80">
                  {report.markdown}
                </pre>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
