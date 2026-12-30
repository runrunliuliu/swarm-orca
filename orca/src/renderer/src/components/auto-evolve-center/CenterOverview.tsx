import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterStream, AutoEvolveCenterView } from './auto-evolve-center-tabs'
import {
  formatCenterAge,
  formatCenterDuration,
  itemProject,
  itemTaskFlowMerged,
  recentCenterItems,
  renewableCenterRuns,
  reportKpis
} from './auto-evolve-center-model'
import { centerAttention } from './auto-evolve-attention-model'
import {
  deliveryQueueBucketLabel,
  itemStatusLabel,
  taskFlowReasonLabel
} from './auto-evolve-center-labels'
import { AutoEvolveDeliverEntry } from './AutoEvolveDeliverEntry'
import { CandidateSupplyBanner } from './CandidateSupplyBanner'
import { RuntimeRebindBanner } from './RuntimeRebindConfirm'
import { AuthorizationRenewBanner } from './AuthorizationRenewConfirm'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

function statePillClass(state: string): string {
  if (state === 'Accepted') {
    return 'ae-pill--success'
  }
  if (state === 'ReadyForReview') {
    return 'ae-pill--info'
  }
  if (state === 'NeedsDecision') {
    return 'ae-pill--warning'
  }
  if (['Failed', 'Rejected', 'Blocked'].includes(state)) {
    return 'ae-pill--danger'
  }
  return 'ae-pill--neutral'
}

/** A task-flow state owns the pill colour: a recovered/merged Failed attempt is
 *  never red, and intermediate states read as progress, not failure. */
function taskFlowPillClass(state: string): string {
  switch (state) {
    case 'merged':
      return 'ae-pill--success'
    case 'pending_reverify':
    case 'pending_review':
    case 'pending_merge':
      return 'ae-pill--info'
    case 'failed':
      return 'ae-pill--danger'
    default:
      return 'ae-pill--neutral'
  }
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
  // A task-flow merge is delivered even when the historical attempt is Failed;
  // show it once, in the state slot, instead of a still-failing attempt label.
  const taskFlowMerged = item.taskFlow?.state === 'merged'
  const merged = itemTaskFlowMerged(item)
  const action =
    item.kind === 'review'
      ? { stream: 'reviews' as const, key: 'review' }
      : item.kind === 'decision'
        ? { stream: 'decisions' as const, key: 'decide' }
        : null
  return (
    <li
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5',
        action?.key === 'review' && 'ae-row--pending',
        action?.key === 'decide' && 'ae-row--decision'
      )}
    >
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
            {item.issue ? `#${item.issue}` : itemProject(item)}
          </span>
          <span className="truncate text-[13px] font-medium text-foreground">{item.title}</span>
          {/* Delivery-kind rows render their own merge state inside
              AutoEvolveDeliverEntry; a second Merged pill here would say it
              twice. A task-flow merge already reads "Merged" in the state
              slot, so only an attempt-level merge gets this extra pill. */}
          {merged && !taskFlowMerged && item.kind !== 'delivery' ? (
            <span className="ae-pill ae-pill--success">
              {translate('auto.components.auto-evolve-center.overview.merged', 'Merged')}
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
          <span
            className={cn(
              'ae-pill',
              item.taskFlow
                ? taskFlowPillClass(item.taskFlow.state)
                : statePillClass(item.state)
            )}
          >
            {item.kind === 'delivery' && item.merged == null && !taskFlowMerged
              ? item.deliveryQueue
                ? // AD6 (issue #701): the queue bucket names the live stage so
                  // Overview agrees with the DeliveryStream projection.
                  deliveryQueueBucketLabel(item.deliveryQueue.bucket)
                : translate(
                    'auto.components.auto-evolve-center.delivery.acceptedPending',
                    'Accepted · awaiting delivery'
                  )
              : itemStatusLabel(item)}
          </span>
          <span className="truncate">
            {item.taskFlow
              ? item.taskFlow.reason
                ? taskFlowReasonLabel(item.taskFlow.reason)
                : null
              : item.reason}
          </span>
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
      {item.kind === 'delivery' ? (
        // Issue #332: the overview row carries the same shared Deliver entry
        // and merge state as the reviews column — merged shows its PR link,
        // recorded-but-unmerged shows "awaiting merge".
        <AutoEvolveDeliverEntry item={item} />
      ) : action ? (
        <Button
          size="xs"
          variant={action.key === 'review' ? 'default' : 'secondary'}
          onClick={() => onOpenStream(action.stream)}
        >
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
  onOpenView
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  onOpenView: (view: AutoEvolveCenterView, goalsRepoId?: string) => void
}): React.JSX.Element {
  const { now, pending, rebindRuntime, renewAuthorization } = model
  // Pending strip reads the shared attention summary (#392): live decision
  // groups plus reviews; expired groups are counted separately and never
  // inflate "needs you". The first pending item follows the shared ordering.
  const attention = model.attention ?? centerAttention(snapshot, now)
  const pendingCount =
    attention.confirmableCount + attention.pendingCount + attention.reviewCount
  const hasReviews = attention.reviewCount > 0
  const firstPending =
    attention.reviews[0] ??
    attention.decisions.find((entry) => entry.state !== 'expired')?.items[0]
  const recent = recentCenterItems(snapshot.items, 8)
  const kpis = reportKpis(snapshot)
  const reports = snapshot.report?.reports ?? []
  const rebindableStops = (snapshot.stops ?? []).filter(
    (stop) => stop.rebindable === true && Boolean(stop.repo)
  )
  // renewableCenterRuns already filters to expired or start-exhausted runs, so
  // an unrelated pool-level stop (run.paused=true) must not hide the entry.
  const renewableRuns = renewableCenterRuns(snapshot.runs, now)

  return (
    <div className="flex flex-col gap-3" data-testid="auto-evolve-overview">
      {renewableRuns.map((run) => (
        <AuthorizationRenewBanner
          key={run.repo}
          run={run}
          kind={run.deadlineAt <= now ? 'expired' : 'exhausted'}
          pending={pending.has(`renew-authorization:${run.repo}`)}
          onRenewAuthorization={renewAuthorization}
        />
      ))}
      {rebindableStops.map((stop, index) => (
        <RuntimeRebindBanner
          key={`${stop.repo}-${index}`}
          stop={stop}
          pending={pending.has(`rebind-runtime:${stop.repo}`)}
          onRebindRuntime={rebindRuntime}
        />
      ))}
      {pendingCount > 0 ? (
        <div
          className={cn(
            'ae-pending flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-xs',
            !hasReviews && 'ae-pending--decision'
          )}
        >
          <span className={cn('ae-pill', hasReviews ? 'ae-pill--info' : 'ae-pill--warning')}>
            {translate(
              'auto.components.auto-evolve-center.overview.pendingBadge',
              '{{count}} need you',
              { count: pendingCount }
            )}
          </span>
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
            variant="default"
            onClick={() => onOpenView(hasReviews ? 'reviews' : 'decisions')}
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

      {snapshot.runs.map((run) => (
        <CandidateSupplyBanner
          key={`${run.repo}:${run.grantedAt}:${run.deadlineAt}`}
          run={run}
          now={now}
          onOpenGoals={() => onOpenView('goals', run.repo)}
        />
      ))}

      <section className="ae-card flex flex-col overflow-hidden">
        <header className="ae-hairline-b flex items-center justify-between px-4 py-2">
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
          <ul className="ae-rows flex flex-col">
            {recent.map((item) => (
              <RunRow key={item.id} item={item} now={now} onOpenStream={onOpenView} />
            ))}
          </ul>
        )}
      </section>

      <section className="ae-card flex flex-col gap-2 px-4 py-3">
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
                kpis.delivered,
                '[color:var(--status-success)]'
              ],
              [
                'pendingReview',
                translate(
                  'auto.components.auto-evolve-center.overview.kpiPendingReview',
                  'Awaiting review'
                ),
                kpis.pendingReview,
                '[color:var(--ae-info)]'
              ],
              [
                'avgDuration',
                translate(
                  'auto.components.auto-evolve-center.overview.kpiAvgDuration',
                  'Avg duration'
                ),
                kpis.avgDurationMs !== null ? formatCenterDuration(kpis.avgDurationMs) : '—',
                ''
              ],
              [
                'zeroTouch',
                translate(
                  'auto.components.auto-evolve-center.overview.kpiZeroTouch',
                  'Zero-touch'
                ),
                kpis.zeroTouchPercent !== null ? `${kpis.zeroTouchPercent}%` : '—',
                ''
              ]
            ] as const
          ).map(([key, label, value, valueClass]) => (
            <div
              key={key}
              className="ae-inner flex flex-col gap-0.5 rounded-md px-2.5 py-1.5"
            >
              <span className="text-[10.5px] text-muted-foreground">{label}</span>
              <span
                className={cn(
                  'text-sm font-semibold tabular-nums text-foreground',
                  valueClass
                )}
              >
                {value}
              </span>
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
          <div className="scrollbar-sleek ae-inner flex max-h-56 flex-col gap-2 overflow-y-auto rounded-md p-2.5">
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
