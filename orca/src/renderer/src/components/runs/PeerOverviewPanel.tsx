import React from 'react'
import { AgentStateDot } from '@/components/AgentStateDot'
import type {
  PeerTrialActivityRecord,
  PeerTrialEvaluation,
  PeerTrialMemberRow,
  PeerTrialOverview
} from '../../../../shared/peer-trial'
import type { WorkerListRowWire } from '@/lib/runs-wire-types'
import { formatObservedAt, workerDotState, workerTerminalLink } from '@/lib/peer-runs-projection'
import {
  activityLabel,
  bestCandidateLabel,
  diffFileLines,
  diffTotals,
  formatScore,
  memberState,
  scoreSeries,
  submissionOutcomeLabel,
  usageLabel,
  workerForMember,
  type MemberStateCode,
  type MemberTone
} from '@/lib/peer-overview-projection'
import type { WorkerListCall } from './RunWorkersPanel'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'

/**
 * The full Overview (D7/M5, design §3.5C).
 *
 * Three regions, three authorities:
 *
 * - **worker cards** read the Runner's `members.v1.json` and join the native fleet row on
 *   `dispatchId` — the join is by identity, never by title or timing;
 * - **live activity** is a bounded tail of the Runner's own journal, not terminal text;
 * - **evaluation** is the evaluator's versioned records: public scores and the frozen preselection.
 *   A trial without a configured evaluator hides the section instead of drawing an empty plot, and a
 *   missing projection is named as absent — never as `0`.
 *
 * The panel keeps no status of its own: `overview` is whatever the last `peerStatus` said.
 */

const WORKER_PAGE_LIMIT = 50

const MEMBER_TONE_CLASS: Record<MemberTone, string> = {
  live: 'border-status-success-border bg-status-success-background/40',
  pending: 'border-status-warning-border bg-status-warning-background/40',
  stopped: 'border-border/60 bg-muted/20',
  failed: 'border-destructive/40 bg-destructive/5',
  unknown: 'border-border/60 bg-muted/20'
}

const DOT_STATE: Record<MemberTone, 'working' | 'waiting' | 'idle' | 'failed' | 'unverifiable'> = {
  live: 'working',
  pending: 'waiting',
  stopped: 'idle',
  failed: 'failed',
  unknown: 'unverifiable'
}

/** Every sentence the Overview shows is resolved here, at render time, through the catalog. */
function memberStateLabel(state: { code: MemberStateCode; phase: string | null }): string {
  switch (state.code) {
    case 'dispatched':
      return translate('components.runs.overview.state.dispatched', 'Worker dispatched')
    case 'stopped':
      return translate('components.runs.overview.state.stopped', 'Worker stopped')
    case 'start-failed':
      return translate('components.runs.overview.state.startFailed', 'Worker start failed')
    case 'unverifiable':
      return translate(
        'components.runs.overview.state.unverifiable',
        'Worker state unverifiable'
      )
    case 'controller-running':
      return translate('components.runs.overview.state.controllerRunning', 'Controller running')
    case 'controller-prepared':
      return translate('components.runs.overview.state.controllerPrepared', 'Controller prepared')
    case 'controller-quiescent':
      return translate(
        'components.runs.overview.state.controllerQuiescent',
        'Controller quiescent'
      )
    case 'controller-failed':
      return translate('components.runs.overview.state.controllerFailed', 'Controller failed')
    case 'owner-unavailable':
      return translate('components.runs.overview.state.ownerUnavailable', 'Run owner unavailable')
    case 'not-started':
      return translate('components.runs.overview.state.notStarted', 'Not started yet')
    case 'controller-phase':
      return translate('components.runs.overview.state.controllerPhase', 'Controller {{value0}}', {
        value0: state.phase ?? 'unknown'
      })
  }
}

/** A member's own gaps, in words an operator can act on; an unknown code stays its own code. */
function memberGapLabel(code: string): string {
  switch (code) {
    case 'worker_stop_unproven':
      return translate(
        'components.runs.overview.gap.workerStopUnproven',
        'the stop was not proven; the Worker may still be alive'
      )
    case 'worker_release_unproven':
      return translate(
        'components.runs.overview.gap.workerReleaseUnproven',
        'release was not proven, so the resource is retained'
      )
    case 'controller_owner_unavailable':
      return translate(
        'components.runs.overview.gap.controllerOwnerUnavailable',
        'the controller lost the identity its owner actions need'
      )
    case 'diff_summary_unavailable':
      return translate(
        'components.runs.overview.gap.diffSummaryUnavailable',
        'the worktree diff could not be read for this row'
      )
    case 'slot_log_unreadable':
      return translate(
        'components.runs.overview.gap.slotLogUnreadable',
        'the controller log could not be read for this slot'
      )
    default:
      return code
  }
}

export function PeerOverviewPanel({
  launchId,
  overview,
  statusFailure,
  callWorkerList,
  openTerminal
}: {
  launchId: string
  overview: PeerTrialOverview | null
  statusFailure: string | null
  callWorkerList: WorkerListCall
  openTerminal?: (handle: string) => void
}): React.JSX.Element {
  const memberRows = overview?.members
  const members = React.useMemo(() => memberRows ?? [], [memberRows])
  // Keyed on the projection, not on a fresh array: an unstable dependency here re-runs the fetch
  // effect on every render, and an effect that sets state then never settles.
  const runIds = React.useMemo(
    () => [...new Set((memberRows ?? []).map((member) => member.runId).filter((id): id is string => !!id))],
    [memberRows]
  )
  const [workersByRun, setWorkersByRun] = React.useState<Record<string, WorkerListRowWire[]>>({})
  const [workerFailure, setWorkerFailure] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    if (runIds.length === 0) {
      return () => {
        cancelled = true
      }
    }
    void (async () => {
      const next: Record<string, WorkerListRowWire[]> = {}
      try {
        for (const runId of runIds) {
          const page = await callWorkerList({ run: runId, limit: WORKER_PAGE_LIMIT })
          next[runId] = page.workers
        }
        if (!cancelled) {
          setWorkersByRun(next)
          setWorkerFailure(null)
        }
      } catch (error) {
        if (!cancelled) {
          // Keep the rows already read: a lost fleet read is not an exit.
          setWorkersByRun((current) => ({ ...current, ...next }))
          setWorkerFailure(error instanceof Error ? error.message : String(error))
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [callWorkerList, runIds])

  const workers = React.useMemo(
    () => Object.values(workersByRun).flat(),
    [workersByRun]
  )
  const evaluation = overview?.evaluation ?? null

  return (
    <section className="@container/peer-overview space-y-3" data-peer-overview={launchId}>
      {statusFailure ? (
        <p className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive">
          {translate(
            'components.runs.overview.stale',
            'The host did not answer ({{value0}}). This Overview is the last projection and may be stale.',
            { value0: statusFailure }
          )}
        </p>
      ) : null}

      {/* Container queries, not viewport ones: the second track is a fixed 17rem, so under a
          viewport rule a narrow detail pane resolves `1fr` to 0 and the activity rail paints over
          the members column instead of moving below it. */}
      <div className="grid grid-cols-1 gap-3 @[34rem]/peer-overview:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="space-y-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
              {translate('components.runs.overview.workers', 'Peer workers ({{value0}})', {
                value0: String(members.length)
              })}
            </h3>
            <span className="text-[11px] text-muted-foreground">
              {overview?.membersObservedAt
                ? translate('components.runs.overview.observed', 'observed {{value0}}', {
                    value0: formatObservedAt(overview.membersObservedAt)
                  })
                : translate('components.runs.overview.noProjection', 'no member projection yet')}
            </span>
            {workerFailure ? (
              <span className="text-[11px] text-destructive">
                {translate(
                  'components.runs.overview.fleetStale',
                  'Worker liveness could not be re-read: {{value0}}',
                  { value0: workerFailure }
                )}
              </span>
            ) : null}
          </div>

          {overview === null ? (
            <p className="text-[12px] text-muted-foreground">
              {translate(
                'components.runs.overview.waiting',
                'Reading the trial projection…'
              )}
            </p>
          ) : members.length === 0 ? (
            <p className="text-[12px] text-muted-foreground">
              {translate(
                'components.runs.overview.absent',
                'The Runner has not published a member projection for this trial. That is an absent projection, not a trial with no members.'
              )}
            </p>
          ) : (
            <div className="@container/peer-members min-w-0">
              <div className="grid gap-2 @[30rem]/peer-members:grid-cols-2">
                {members.map((member) => (
                  <MemberCard
                    key={member.memberId}
                    member={member}
                    worker={workerForMember(member, workers)}
                    onOpenTerminal={openTerminal}
                  />
                ))}
              </div>
            </div>
          )}

          {evaluation && evaluation.configured ? (
            <EvaluationSection evaluation={evaluation} />
          ) : null}
        </div>

        <aside className="min-w-0 space-y-1" data-peer-activity-rail="">
          <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
            {translate('components.runs.overview.activity', 'Live activity')}
          </h3>
          <ActivityRail
            records={overview?.activity?.records ?? null}
            total={overview?.activity?.totalRecords ?? 0}
            truncated={overview?.activity?.truncated ?? false}
          />
        </aside>
      </div>
    </section>
  )
}

function MemberCard({
  member,
  worker,
  onOpenTerminal
}: {
  member: PeerTrialMemberRow
  worker: WorkerListRowWire | null
  onOpenTerminal?: (handle: string) => void
}): React.JSX.Element {
  const state = memberState(member)
  const stateLabel = memberStateLabel(state)
  const handle = worker ? workerTerminalLink(worker)?.handle ?? null : null
  return (
    <article
      className={cn(
        'min-w-0 space-y-1.5 rounded-md border px-2 py-1.5 text-[12px]',
        MEMBER_TONE_CLASS[state.tone]
      )}
      data-peer-member={member.memberId}
      data-peer-member-tone={state.tone}
    >
      <div className="flex items-center gap-2">
        <AgentStateDot
          state={worker ? workerDotState(worker.projection) : DOT_STATE[state.tone]}
          size="md"
          title={stateLabel}
        />
        <span className="min-w-0 flex-1 truncate font-medium">{member.memberId}</span>
        <span className="shrink-0 text-[11px] text-muted-foreground">
          {member.group} · #{member.order}
        </span>
        {handle && onOpenTerminal ? (
          <button
            type="button"
            className="h-6 shrink-0 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40"
            onClick={() => onOpenTerminal(handle)}
            data-peer-member-terminal={member.memberId}
          >
            {translate('components.runs.overview.terminal', 'Terminal')}
          </button>
        ) : null}
      </div>

      <p className="truncate text-[11px] text-muted-foreground" data-peer-member-state="">
        {stateLabel}
        {member.runId
          ? ` · ${translate('components.runs.overview.runRef', 'run {{value0}}', {
              value0: member.runId
            })}`
          : ''}
        {member.dispatchId
          ? ` · ${translate('components.runs.overview.dispatchRef', 'dispatch {{value0}}', {
              value0: member.dispatchId
            })}`
          : ` · ${translate('components.runs.overview.noDispatch', 'no dispatch reported')}`}
      </p>

      {member.worktree ? (
        <p
          className="truncate text-[11px] text-muted-foreground"
          title={member.worktree}
          data-peer-member-worktree=""
        >
          {translate('components.runs.overview.worktree', 'worktree {{value0}}', {
            value0: member.worktree.split('/').at(-1) ?? member.worktree
          })}
        </p>
      ) : null}

      <p className="text-[11.5px] break-words" data-peer-member-diff="">
        {member.diff
          ? diffTotals(member.diff)
          : translate(
              'components.runs.overview.diffUnknown',
              'diff not read ({{value0}})',
              { value0: gapCode(member, 'diff_summary_unavailable') ?? 'unknown' }
            )}
        {member.diff ? (
          <span className="text-muted-foreground">
            {diffFileLines(member.diff).length > 0
              ? ` · ${diffFileLines(member.diff).join(' · ')}`
              : ''}
            {member.diff.truncated
              ? ` · ${translate('components.runs.overview.diffTruncated', 'more files not shown')}`
              : ''}
          </span>
        ) : null}
      </p>

      <p className="text-[11px] break-words text-muted-foreground" data-peer-member-usage="">
        {usageLabel(member.usage)}
      </p>

      {member.gaps.length > 0 ? (
        <ul className="space-y-0.5 text-[11px] text-status-warning" data-peer-member-gaps="">
          {member.gaps.map((gap) => (
            <li key={gap.code}>{memberGapLabel(gap.code)}</li>
          ))}
        </ul>
      ) : null}
    </article>
  )
}

function gapCode(member: PeerTrialMemberRow, code: string): string | null {
  return member.gaps.some((gap) => gap.code === code) ? code : null
}

function ActivityRail({
  records,
  total,
  truncated
}: {
  records: PeerTrialActivityRecord[] | null
  total: number
  truncated: boolean
}): React.JSX.Element {
  if (records === null) {
    return (
      <p className="text-[11.5px] text-muted-foreground" data-peer-activity-empty="">
        {translate(
          'components.runs.overview.activityAbsent',
          'No Runner journal has answered, so there is no activity to show.'
        )}
      </p>
    )
  }
  if (records.length === 0) {
    return (
      <p className="text-[11.5px] text-muted-foreground" data-peer-activity-empty="">
        {translate('components.runs.overview.activityNone', 'The journal has no records yet.')}
      </p>
    )
  }
  return (
    <div className="space-y-1">
      <ol className="max-h-80 space-y-1 overflow-y-auto pr-1 scrollbar-sleek">
        {records.toReversed().map((record) => (
          <li
            key={`${record.seq}-${record.event}`}
            className="rounded-md border border-border/50 px-2 py-1"
            data-peer-activity-seq={record.seq}
          >
            <div className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate text-[11.5px]">{activityLabel(record)}</span>
              <span className="shrink-0 text-[10.5px] text-muted-foreground">
                {formatObservedAt(record.observedAt)}
              </span>
            </div>
            <div className="text-[10.5px] text-muted-foreground">{record.state}</div>
          </li>
        ))}
      </ol>
      {truncated ? (
        <p className="text-[10.5px] text-muted-foreground">
          {translate(
            'components.runs.overview.activityTruncated',
            'Bounded tail of {{value1}} journal records; {{value0}} shown.',
            { value0: String(records.length), value1: String(total) }
          )}
        </p>
      ) : null}
    </div>
  )
}

function EvaluationSection({ evaluation }: { evaluation: PeerTrialEvaluation }): React.JSX.Element {
  const series = scoreSeries(evaluation)
  const bestPerMember = new Map(evaluation.perMember.map((row) => [row.memberId, row]))
  return (
    <section className="space-y-2 rounded-md border border-border/60 px-2 py-2" data-peer-evaluation="">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
          {translate('components.runs.overview.evaluation', 'Evaluation')}
        </h3>
        <span className="text-[11px] text-muted-foreground">
          {evaluation.adapter
            ? `${evaluation.adapter.adapter} v${String(evaluation.adapter.version)}`
            : translate('components.runs.overview.adapterUnknown', 'adapter not reported')}{' '}
          ·{' '}
          {evaluation.rule
            ? translate('components.runs.overview.rule', '{{value0}} is better', {
                value0: evaluation.rule.direction
              })
            : translate('components.runs.overview.ruleUnknown', 'direction not reported')}
        </span>
        <span className="ml-auto text-[11px] text-muted-foreground" data-peer-evaluation-source="">
          {evaluation.source === 'runner_projection'
            ? translate('components.runs.overview.evaluationObserved', 'observed {{value0}}', {
                value0: formatObservedAt(evaluation.observedAt)
              })
            : translate(
                'components.runs.overview.evaluationAbsent',
                'no evaluation projection written yet'
              )}
        </span>
      </div>

      {evaluation.gaps.length > 0 ? (
        <ul className="space-y-0.5 text-[11px] text-status-warning">
          {evaluation.gaps.map((gap) => (
            <li key={gap.code}>{gap.detail ?? gap.code}</li>
          ))}
        </ul>
      ) : null}

      <div
        className="rounded-md border border-border/50 bg-muted/20 px-2 py-1 text-[12px]"
        data-peer-evaluation-best=""
      >
        <span className="text-muted-foreground">
          {translate('components.runs.overview.best', 'Best candidate')} ·{' '}
        </span>
        <span className="font-medium">{bestCandidateLabel(evaluation)}</span>
        {evaluation.hidden.recorded ? (
          <span className="text-muted-foreground">
            {' · '}
            {translate(
              'components.runs.overview.hidden',
              'hidden scores recorded (audit only, never shown or used to reselect)'
            )}
          </span>
        ) : null}
      </div>

      {series.points.length === 0 ? (
        <p className="text-[11.5px] text-muted-foreground" data-peer-evaluation-empty="">
          {translate(
            'components.runs.overview.noScores',
            'No finished submission carries a public score yet. Nothing is plotted rather than plotting zeros.'
          )}
        </p>
      ) : (
        <ScorePlot evaluation={evaluation} />
      )}

      {evaluation.submissions.length > 0 ? (
        // Why a scroll container: the five-column table's min-content is wider than a narrow
        // pane, and in the single-column grid that min-content becomes the column width, so the
        // pane overflows sideways instead of the table scrolling inside it.
        <div className="min-w-0 overflow-x-auto scrollbar-sleek">
          <table className="w-full border-collapse text-[11.5px]" data-peer-submissions="">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="py-0.5 pr-2 font-medium">
                  {translate('components.runs.overview.member', 'Member')}
                </th>
                <th className="py-0.5 pr-2 font-medium">
                  {translate('components.runs.overview.submission', 'Submission')}
                </th>
                <th className="py-0.5 pr-2 font-medium">
                  {translate('components.runs.overview.outcome', 'Outcome')}
                </th>
                <th className="py-0.5 pr-2 text-right font-medium">
                  {translate('components.runs.overview.score', 'Score')}
                </th>
                <th className="py-0.5 pr-2 text-right font-medium">
                  {translate('components.runs.overview.finished', 'Finished')}
                </th>
              </tr>
            </thead>
            <tbody>
              {evaluation.submissions.map((row) => (
                <tr
                  key={row.submissionId}
                  className="border-t border-border/40"
                  data-peer-submission={row.submissionId}
                  data-peer-submission-eligible={row.eligible ? 'yes' : 'no'}
                >
                  <td className="py-0.5 pr-2">
                    {row.memberId}
                    {bestPerMember.get(row.memberId)?.submissionId === row.submissionId ? (
                      <span className="text-muted-foreground">
                        {' '}
                        · {translate('components.runs.overview.memberBest', 'member best')}
                      </span>
                    ) : null}
                  </td>
                  <td className="py-0.5 pr-2 tabular-nums">{row.submissionId}</td>
                  <td className="py-0.5 pr-2">{submissionOutcomeLabel(row)}</td>
                  <td className="py-0.5 pr-2 text-right tabular-nums">{formatScore(row.score)}</td>
                  <td className="py-0.5 pr-2 text-right tabular-nums text-muted-foreground">
                    {formatObservedAt(row.finishedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  )
}

/**
 * Score over time. The plot is a coordinate projection of the evaluator's own records: a point per
 * finished submission, ordered by finish time, normalised over the plotted range. A single point is
 * not a trend, and the caption says so instead of drawing a line.
 */
function ScorePlot({ evaluation }: { evaluation: PeerTrialEvaluation }): React.JSX.Element {
  const series = scoreSeries(evaluation)
  const polyline = series.points.map((point) => `${point.x * 100},${40 - point.y * 36}`).join(' ')
  const direction = evaluation.rule?.direction ?? series.direction
  const single = series.points.length === 1
  return (
    <figure className="space-y-0.5" data-peer-score-plot="">
      <svg
        viewBox="0 0 100 40"
        className="h-24 w-full"
        role="img"
        aria-label={translate(
          'components.runs.overview.plotLabel',
          '{{value0}} submissions scored; best {{value1}}, worst {{value2}}; {{value3}} is better',
          {
            value0: String(series.points.length),
            value1: formatScore(series.best),
            value2: formatScore(series.worst),
            value3: direction
          }
        )}
      >
        <line x1="0" y1="40" x2="100" y2="40" className="stroke-border" strokeWidth="0.3" />
        {single ? null : (
          <polyline
            points={polyline}
            fill="none"
            strokeWidth="0.6"
            className="stroke-primary"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {series.points.map((point) => (
          <circle
            key={point.submissionId}
            cx={point.x * 100}
            cy={40 - point.y * 36}
            r={point.eligible ? 1.6 : 1.1}
            className={point.eligible ? 'fill-status-success' : 'fill-muted-foreground'}
          />
        ))}
      </svg>
      <figcaption className="text-[10.5px] text-muted-foreground">
        {single
          ? translate(
              'components.runs.overview.plotSingle',
              'One finished result so far; a single point is not a trend.'
            )
          : translate(
              'components.runs.overview.plotCaption',
              'Public scores by finish time. Filled points are eligible; muted points were late or invalid.'
            )}
      </figcaption>
    </figure>
  )
}
