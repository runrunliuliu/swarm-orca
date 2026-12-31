import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveGoalProposal } from '../../../../shared/auto-evolve-center-types'
import { goalVersionLabel } from './auto-evolve-goals-model'

function proposalChangeCounts(proposal: AutoEvolveGoalProposal): {
  archive: number
  keep: number
  update: number
  defer: number
  add: number
} {
  const changes = proposal.changes ?? {}
  return {
    archive: changes.archive?.length ?? 0,
    keep: changes.keep?.length ?? 0,
    update: changes.update?.length ?? 0,
    defer: changes.defer?.length ?? 0,
    add: changes.add?.length ?? 0
  }
}

/** Issue #770 (design-20): blue banner shown while a Goals evolution proposal
 *  is pending — same state as the Decisions stream card, with jumps to review
 *  the diff or load the draft into the Goals editor. */
export function GoalsProposalBanner({
  proposal,
  currentVersion = null,
  onReview,
  onEdit
}: {
  proposal: AutoEvolveGoalProposal
  /** Current goals.vN; a moved version makes the proposal's baseVersion stale. */
  currentVersion?: number | null
  onReview?: () => void
  onEdit: (proposal: AutoEvolveGoalProposal) => void
}): React.JSX.Element {
  const counts = proposalChangeCounts(proposal)
  const versionConflict =
    proposal.baseVersion != null &&
    currentVersion != null &&
    proposal.baseVersion !== currentVersion
  return (
    <section className="ae-proposal-banner" data-testid="ae-goals-proposal-banner">
      <div className="ae-proposal-banner__main">
        <div className="ae-proposal-banner__title">
          <span className="ae-pill ae-pill--info ae-pill--xs">
            {translate('auto.components.auto-evolve-center.goalsBanner.badge', 'New proposal pending')}
          </span>
          <span>
            {translate(
              'auto.components.auto-evolve-center.goalsBanner.title',
              'Planner drafted {{target}} (archive {{archive}} · keep {{keep}} · add {{add}})',
              {
                target: goalVersionLabel(proposal.targetVersion),
                archive: counts.archive,
                keep: counts.keep,
                add: counts.add
              }
            )}
          </span>
        </div>
        <div className="ae-proposal-banner__sub">
          {translate(
            'auto.components.auto-evolve-center.goalsBanner.sub',
            'Same proposal state as the Decisions stream · repo-level config, decidable while paused'
          )}
          {versionConflict ? (
            <span className="ae-proposal__audit-warn">
              {' '}
              {translate(
                'auto.components.auto-evolve-center.goalsProposal.versionConflict',
                'Stale base {{base}} — goals is already {{current}}; the planner must regenerate this proposal',
                {
                  base: goalVersionLabel(proposal.baseVersion ?? null),
                  current: goalVersionLabel(currentVersion)
                }
              )}
            </span>
          ) : null}
        </div>
      </div>
      <div className="ae-proposal-banner__actions">
        {onReview ? (
          <Button type="button" size="xs" onClick={onReview}>
            {translate('auto.components.auto-evolve-center.goalsBanner.review', 'Review diff & confirm')}
          </Button>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={versionConflict}
          onClick={() => onEdit(proposal)}
        >
          {translate(
            'auto.components.auto-evolve-center.goalsBanner.loadEditor',
            'Load into editor'
          )}
        </Button>
      </div>
    </section>
  )
}
