import { useState } from 'react'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveGoalProposal
} from '../../../../shared/auto-evolve-center-types'
import { sameAutoEvolveRepo } from './auto-evolve-goals-index'
import type { GoalsProposalDraft } from './use-goals-proposal-draft'

/** Issue #770 (design-19/20): hands a Goals proposal draft from the Decisions
 *  stream to the Goals editor. Saving there decides the proposal with
 *  editedGoals under the same baseVersion lock. */
export function useGoalsProposalHandoff({
  snapshot,
  openGoals
}: {
  snapshot: AutoEvolveCenterSnapshot
  openGoals: (repo: string) => void
}): {
  goalsProposalDraft: GoalsProposalDraft | null
  consumeGoalsProposalDraft: () => void
  openProposalInGoals: (proposal: AutoEvolveGoalProposal, repo: string) => void
} {
  const [goalsProposalDraft, setGoalsProposalDraft] = useState<GoalsProposalDraft | null>(null)

  const openProposalInGoals = (proposal: AutoEvolveGoalProposal, repo: string): void => {
    const goalsProject = (snapshot.goals ?? []).find((entry) => sameAutoEvolveRepo(entry.repo, repo))
    setGoalsProposalDraft({
      repo,
      proposalId: proposal.id,
      baseVersion: proposal.baseVersion ?? goalsProject?.current?.version ?? null,
      goals: (proposal.draftGoals ?? []).map((goal) => ({ ...goal }))
    })
    openGoals(repo)
  }

  return {
    goalsProposalDraft,
    consumeGoalsProposalDraft: () => setGoalsProposalDraft(null),
    openProposalInGoals
  }
}
