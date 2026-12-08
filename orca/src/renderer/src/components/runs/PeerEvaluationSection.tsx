import React from 'react'
import type { PeerTrialEvaluation } from '../../../../shared/peer-trial'
import {
  bestCandidateLabel,
  formatScore,
  scoreSeries,
  submissionOutcomeLabel
} from '@/lib/peer-overview-projection'
import { formatObservedAt } from '@/lib/peer-runs-projection'
import { translate } from '@/i18n/i18n'

/**
 * The evaluator's versioned records: public scores and the frozen preselection (D7/M5).
 *
 * A trial without a configured evaluator hides this section instead of drawing an empty plot; a
 * missing projection is named as absent, never as `0`.
 */
export function EvaluationSection({ evaluation }: { evaluation: PeerTrialEvaluation }): React.JSX.Element {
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
