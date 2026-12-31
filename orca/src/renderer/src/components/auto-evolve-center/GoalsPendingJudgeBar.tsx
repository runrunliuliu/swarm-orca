import { translate } from '@/i18n/i18n'
import type { AutoEvolveGoalProposalExpectedImpact } from '../../../../shared/auto-evolve-center-types'
import { goalPriorityPillClass, goalVersionLabel } from './auto-evolve-goals-model'
import { impactDeltaLabel } from './GoalsProposalCard'

/** Issue #770 (design-20): amber strip shown after a goals version is adopted
 *  but before the next collect judge re-annotates the ranking. Mutually
 *  exclusive with the pending-proposal banner — the caller decides. While the
 *  strip is up, the adopted proposal's virtual rerank preview stays visible
 *  underneath so the operator can see what the judge will re-check. */
export function GoalsPendingJudgeBar({
  currentVersion,
  comparisonVersion,
  preview = null
}: {
  currentVersion: number
  comparisonVersion: number | null
  preview?: AutoEvolveGoalProposalExpectedImpact | null
}): React.JSX.Element {
  const topItems = (preview?.topItems ?? []).slice(0, 3)
  return (
    <div data-testid="ae-goals-pending-judge">
      <div className="ae-pending-judge">
        <span>
          {translate(
            'auto.components.auto-evolve-center.goals.pendingJudge',
            'Adopted {{version}} — waiting for the next collect judge to re-annotate (the current rerank is the proposal preview, not a zero-hit failure).',
            { version: goalVersionLabel(currentVersion) }
          )}
        </span>
        <span className="font-mono ae-pending-judge__snapshot">
          {translate(
            'auto.components.auto-evolve-center.goals.pendingJudgeSnapshot',
            'snapshot: {{from}} → pending {{to}}',
            {
              from: goalVersionLabel(comparisonVersion),
              to: goalVersionLabel(currentVersion)
            }
          )}
        </span>
      </div>
      {topItems.length > 0 ? (
        <div className="ae-impact ae-pending-judge__preview">
          <div className="ae-impact__head">
            <span>
              {translate(
                'auto.components.auto-evolve-center.goalsProposal.impactTitle',
                'Expected rerank preview'
              )}
            </span>
            <span className="ae-impact__note">
              {preview?.disclaimer ??
                translate(
                  'auto.components.auto-evolve-center.goalsProposal.impactNote',
                  'Virtual proposal preview · the next collect judge re-checks after adoption'
                )}
            </span>
          </div>
          {topItems.map((item, index) => (
            <div key={item.issue} className="ae-impact__row">
              <span className="ae-rank-num">{item.goalRank ?? index + 1}</span>
              <span className="font-mono ae-impact__issue">#{item.issue}</span>
              <span className="ae-impact__title">{item.title ?? `#${item.issue}`}</span>
              <span className="ae-impact__delta">
                {impactDeltaLabel(item)}
                {item.primaryGoal ? (
                  <span
                    className={`ae-pill ${goalPriorityPillClass(item.primaryGoal.priority)} ae-pill--xs`}
                  >
                    {item.primaryGoal.priority}
                  </span>
                ) : null}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
