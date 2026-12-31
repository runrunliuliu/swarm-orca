import { useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterView } from './auto-evolve-center-tabs'
import {
  formatCenterAge,
  formatCenterDuration,
  formatCenterRemaining,
  itemProject,
  renewableCenterRuns,
  reportKpis
} from './auto-evolve-center-model'
import { centerAttention } from './auto-evolve-attention-model'
import { goalVersionLabel } from './auto-evolve-goals-model'
import { MorningReportMarkdown, NeedsYouRow } from './CenterOverviewRows'
import { CenterOverviewRecentRuns } from './CenterOverviewRecentRuns'
import { CenterMorningCockpit } from './CenterMorningCockpit'
import {
  aggregateMorningCockpit,
  cockpitFailureRate,
  cockpitLeadSummary,
  cockpitZeroTouchRate
} from './auto-evolve-morning-cockpit'
import { CandidateSupplyBanner } from './CandidateSupplyBanner'
import { RuntimeRebindBanner } from './RuntimeRebindConfirm'
import { AuthorizationRenewBanner } from './AuthorizationRenewConfirm'
import { DecisionDetailSheet, type DecisionDrawerTarget } from './DecisionDetailSheet'
import { ReviewDetailSheet } from './ReviewDetailSheet'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { ProjectBadge } from './ProjectBadge'
import { sameAutoEvolveProjectRepo } from './auto-evolve-project-filter'


/**
 * Overview view (#718, #758, design-14): pending-work section that opens each
 * decision/review in place, structured recent runs & deliveries (in-flight +
 * recent history with filter pills and 4-column alignment), and an expandable
 * Markdown morning-report bar. The metrics band lives above the main+rail grid.
 */
export function CenterOverview({
  model,
  snapshot,
  detailSnapshot,
  onOpenView,
  showProjectBadges = false
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  /** Unfiltered snapshot for decision details; list data stays `snapshot`. */
  detailSnapshot?: AutoEvolveCenterSnapshot
  onOpenView: (view: AutoEvolveCenterView, goalsRepoId?: string) => void
  showProjectBadges?: boolean
}): React.JSX.Element {
  const { now, pending, rebindRuntime, renewAuthorization } = model
  const attention = model.attention ?? centerAttention(snapshot, now)
  const liveDecisions = attention.decisions.filter((entry) => entry.state !== 'expired')
  const pendingCount =
    attention.confirmableCount +
    attention.pendingCount +
    attention.reviewCount +
    attention.goalProposals.length
  const [decisionTarget, setDecisionTarget] = useState<DecisionDrawerTarget | null>(null)
  const [reviewTarget, setReviewTarget] = useState<AutoEvolveItem | null>(null)
  // The needs-you row button that opened the sheet; sheets restore focus to it
  // on close because Radix has no Trigger to return to.
  const openerRef = useRef<HTMLElement | null>(null)
  const [reportOpen, setReportOpen] = useState(false)

  // Items already listed in needs-you never repeat in the recent list.
  const pendingIds = new Set<string>()
  for (const entry of liveDecisions) {
    for (const item of entry.group.items) {
      pendingIds.add(item.id)
    }
  }
  for (const item of attention.reviews) {
    pendingIds.add(item.id)
  }
  const nonPendingItems = snapshot.items.filter((item) => !pendingIds.has(item.id))
  const kpis = reportKpis(snapshot)
  const reports = snapshot.report?.reports ?? []
  // #783: the collapsed bar prefers the structured cockpit summary; older
  // backends without `cockpit` keep the snapshot-derived KPI fallback.
  const cockpit = aggregateMorningCockpit(reports)
  const stoppedRepos = new Set(
    (snapshot.stops ?? []).map((stop) => stop.repo).filter((repo) => repo !== '')
  )
  const rebindableStops = (snapshot.stops ?? []).filter(
    (stop) => stop.rebindable === true && Boolean(stop.repo)
  )
  // renewableCenterRuns already filters to expired or start-exhausted runs, so
  // an unrelated pool-level stop (run.paused=true) must not hide the entry.
  const renewableRuns = renewableCenterRuns(snapshot.runs, now)
  const projectBadgeForRepo = (repo: string, items: readonly AutoEvolveItem[]) => {
    const item = items.find((candidate) => sameAutoEvolveProjectRepo(candidate.repo, repo))
    return (
      <ProjectBadge
        key={repo}
        repo={repo}
        project={item ? itemProject(item) : undefined}
        compact
      />
    )
  }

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

      {snapshot.runs.map((run) => (
        <CandidateSupplyBanner
          key={`${run.repo}:${run.grantedAt}:${run.deadlineAt}`}
          run={run}
          now={now}
          onOpenGoals={() => onOpenView('goals', run.repo)}
        />
      ))}

      {pendingCount > 0 ? (
        <section
          className="ae-card flex flex-col overflow-hidden"
          data-testid="auto-evolve-needs-you"
        >
          <header className="ae-hairline-b flex flex-wrap items-center justify-between gap-2 px-4 py-2">
            <h3 className="flex items-center gap-2 text-xs font-semibold text-foreground">
              {translate('auto.components.auto-evolve-center.needsYou.title', 'Needs you')}
              <span className="ae-pill ae-pill--xs ae-pill--warning">{pendingCount}</span>
            </h3>
            <span className="flex items-center gap-1 text-[11px]">
              {attention.reviewCount > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => onOpenView('reviews')}
                >
                  {translate(
                    'auto.components.auto-evolve-center.needsYou.openReviews',
                    'Reviews ({{count}})',
                    { count: attention.reviewCount }
                  )}
                </Button>
              ) : null}
              {liveDecisions.length > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => onOpenView('decisions')}
                >
                  {translate(
                    'auto.components.auto-evolve-center.needsYou.openDecisions',
                    'Decisions ({{count}})',
                    { count: liveDecisions.length }
                  )}
                </Button>
              ) : null}
            </span>
          </header>
          <ul className="ae-rows flex flex-col">
            {liveDecisions.map((entry) => (
              <NeedsYouRow
                key={entry.key}
                kind="decision"
                testId="needs-you-decision"
                title={entry.question}
                leading={
                  showProjectBadges || entry.repos.length > 1
                    ? entry.repos.map((repo) => projectBadgeForRepo(repo, entry.group.items))
                    : null
                }
                sub={translate(
                  'auto.components.auto-evolve-center.needsYou.decisionSub',
                  '{{tasks}} tasks · valid {{time}} · {{repos}}',
                  {
                    tasks: entry.blockedTasks,
                    time: formatCenterRemaining(Math.max(0, entry.validUntil - now)),
                    repos: entry.repos.join(', ') || '—'
                  }
                )}
                actionLabel={translate(
                  'auto.components.auto-evolve-center.overview.action.decide',
                  'Decide'
                )}
                onOpen={(opener) => {
                  openerRef.current = opener
                  setDecisionTarget({
                    group: entry.group,
                    ids: entry.group.items.map((item) => item.id),
                    initialChoice: null
                  })
                }}
              />
            ))}
            {attention.goalProposals.map(({ repo, project, proposal }) => (
              <NeedsYouRow
                key={`proposal:${repo}:${proposal.id}`}
                kind="proposal"
                testId="needs-you-goals-proposal"
                title={
                  proposal.summary ||
                  translate(
                    'auto.components.auto-evolve-center.goalsProposal.title',
                    'Goals evolution proposal for {{project}}',
                    { project: project ?? repo }
                  )
                }
                leading={
                  showProjectBadges ? (
                    <ProjectBadge repo={repo} project={project} compact />
                  ) : null
                }
                sub={[
                  project ?? repo,
                  `${goalVersionLabel(proposal.baseVersion ?? null)} → ${goalVersionLabel(proposal.targetVersion ?? null)}`
                ].join(' · ')}
                actionLabel={translate(
                  'auto.components.auto-evolve-center.overview.action.decide',
                  'Decide'
                )}
                onOpen={() => onOpenView('decisions')}
              />
            ))}
            {attention.reviews.map((item) => {
              const activityAt = item.activityAt ?? item.startedAt ?? null
              return (
                <NeedsYouRow
                  key={item.id}
                  kind="review"
                  testId="needs-you-review"
                  title={item.title}
                  leading={
                    showProjectBadges ? (
                      <ProjectBadge repo={item.repo} project={item.project} compact />
                    ) : null
                  }
                  issue={item.issue}
                  sub={[
                    itemProject(item),
                    activityAt !== null ? formatCenterAge(activityAt, now) : null
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  actionLabel={translate(
                    'auto.components.auto-evolve-center.overview.action.review',
                    'Review'
                  )}
                  onOpen={(opener) => {
                    openerRef.current = opener
                    setReviewTarget(item)
                  }}
                />
              )
            })}
          </ul>
        </section>
      ) : null}

      <CenterOverviewRecentRuns
        items={nonPendingItems}
        now={now}
        pendingCount={pendingCount}
        onOpenView={onOpenView}
        showProjectBadges={showProjectBadges}
      />

      {snapshot.report ? (
        <section className="ae-card flex flex-col overflow-hidden">
          <button
            type="button"
            className="flex w-full items-center gap-2 px-4 py-2 text-left"
            aria-expanded={reportOpen}
            onClick={() => setReportOpen((open) => !open)}
            data-testid="auto-evolve-report-bar"
          >
            {reportOpen ? (
              <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
            ) : (
              <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
            )}
            <h3 className="text-xs font-semibold text-foreground">
              {translate('auto.components.auto-evolve-center.overview.report', 'Morning report')}
            </h3>
            <span className="min-w-0 flex-1 truncate text-[11px] tabular-nums text-muted-foreground">
              {cockpit ? (
                translate(
                  'auto.components.auto-evolve-center.cockpit.collapsedSummary',
                  'Throughput {{throughput}}/24h (7d avg {{avg}}) · failure {{failure}} · first-pass {{touch}} · P50 {{lead}}',
                  {
                    throughput: cockpit.day.delivered,
                    avg: (cockpit.week.delivered / 7).toFixed(1),
                    failure: (() => {
                      const rate = cockpitFailureRate(cockpit.day)
                      return rate === null
                        ? '—'
                        : `${Math.round(rate * 100)}% (${cockpit.day.failed}/${cockpit.day.ended})`
                    })(),
                    touch: (() => {
                      const rate = cockpitZeroTouchRate(cockpit.day).rate
                      return rate === null ? '—' : `${Math.round(rate * 100)}%`
                    })(),
                    lead: (() => {
                      const p50 = cockpitLeadSummary(cockpit.day.leadTimes).p50Ms
                      return p50 === null ? '—' : formatCenterDuration(p50)
                    })()
                  }
                )
              ) : (
                <>
                  {translate('auto.components.auto-evolve-center.metrics.delivered', 'Delivered')}:{' '}
                  {kpis.delivered} ·{' '}
                  {translate(
                    'auto.components.auto-evolve-center.overview.kpiPendingReview',
                    'Awaiting review'
                  )}
                  : {kpis.pendingReview}
                  {kpis.avgDurationMs !== null
                    ? ` · ${translate('auto.components.auto-evolve-center.overview.kpiAvgDuration', 'Avg duration')}: ${formatCenterDuration(kpis.avgDurationMs)}`
                    : ''}
                  {kpis.zeroTouchPercent !== null
                    ? ` · ${translate('auto.components.auto-evolve-center.overview.kpiZeroTouch', 'Zero-touch')}: ${kpis.zeroTouchPercent}%`
                    : ''}
                </>
              )}
            </span>
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.overview.generatedAgo',
                'generated {{age}}',
                { age: formatCenterAge(snapshot.report.generatedAt, now) }
              )}
            </span>
          </button>
          {reportOpen ? (
            <div className="flex flex-col gap-3 border-t border-[var(--ae-line)] px-4 py-3">
              <CenterMorningCockpit
                reports={reports}
                onOpenView={onOpenView}
                stoppedRepos={stoppedRepos}
                showProjectBadges={showProjectBadges}
              />
              <div className="scrollbar-sleek flex max-h-64 flex-col gap-3 overflow-y-auto">
                {reports.map((report, index) => (
                  <div key={report.repo || index} className="flex flex-col gap-1.5">
                    {reports.length > 1 ? (
                      <span className="text-[10.5px] font-medium text-muted-foreground">
                        {report.project || report.repo}
                      </span>
                    ) : null}
                    <MorningReportMarkdown markdown={report.markdown} />
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <DecisionDetailSheet
        target={decisionTarget}
        model={model}
        snapshot={detailSnapshot ?? snapshot}
        focusReturnRef={openerRef}
        onClose={() => setDecisionTarget(null)}
      />
      <ReviewDetailSheet
        item={reviewTarget}
        model={model}
        focusReturnRef={openerRef}
        onClose={() => setReviewTarget(null)}
      />
    </div>
  )
}
