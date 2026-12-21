import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveRun } from '../../../../shared/auto-evolve-center-types'
import { candidateReasonLabel } from './auto-evolve-center-labels'
import { formatCenterTimestamp } from './auto-evolve-center-model'

export function CandidateSupplyBanner({
  run,
  now,
  onOpenGoals
}: {
  run: AutoEvolveRun
  now: number
  onOpenGoals: () => void
}): React.JSX.Element | null {
  const supply = run.candidateSupply
  const grantedAt = run.grantedAt ?? 0
  if (
    !supply ||
    run.paused ||
    now < grantedAt ||
    now >= run.deadlineAt ||
    run.startsUsed >= run.maxStarts ||
    run.heldSlots !== 0 ||
    !run.availablePoolCount ||
    supply.launchable !== 0 ||
    supply.authorized === 0 ||
    supply.excluded + supply.waiting !== supply.authorized ||
    supply.reasons.length === 0 ||
    supply.planAt < grantedAt ||
    supply.planAt > now ||
    now > (run.planExpiresAt ?? supply.planAt)
  ) {
    return null
  }
  const needsAcceptance = supply.reasons.some((reason) => reason.code === 'acceptance_missing')

  return (
    <section
      className="ae-pending ae-pending--decision flex flex-col gap-2 px-3 py-2 text-xs"
      data-testid="auto-evolve-candidate-supply"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-foreground">
          {translate(
            'auto.components.auto-evolve-center.candidates.emptyTitle',
            '{{project}} has no eligible issues',
            { project: run.project || run.repo }
          )}
        </h3>
        <span className="text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.candidates.observed',
            'Plan checked at {{time}}',
            { time: formatCenterTimestamp(supply.planAt) }
          )}
        </span>
      </div>
      <ul className="flex flex-col gap-1">
        {supply.reasons.slice(0, 3).map((reason) => (
          <li key={reason.code} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-medium text-foreground">{candidateReasonLabel(reason)}</span>
            {reason.issues.map(({ issue, title, url }) => {
              const label = `#${issue} ${title}`
              return /^https?:\/\//i.test(url) ? (
                <a
                  key={issue}
                  className="ae-issue-link break-words"
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {label}
                </a>
              ) : (
                <span key={issue} className="break-words text-muted-foreground">
                  {label}
                </span>
              )
            })}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground">
          {needsAcceptance
            ? translate(
                'auto.components.auto-evolve-center.candidates.addAcceptance',
                'Add acceptance criteria to an issue you want Auto Evolve to pick up.'
              )
            : translate(
                'auto.components.auto-evolve-center.candidates.reviewFilters',
                'Review the affected issues and resolve their admission blockers.'
              )}
        </p>
        <Button size="xs" variant="outline" onClick={onOpenGoals}>
          {translate(
            'auto.components.auto-evolve-center.candidates.openGoals',
            'View candidates in Goals'
          )}
        </Button>
      </div>
    </section>
  )
}
