import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveGoal,
  AutoEvolveGoalProposal,
  AutoEvolveGoalsProject
} from '../../../../shared/auto-evolve-center-types'
import { sameAutoEvolveRepo } from './auto-evolve-goals-index'

/** Issue #770: a proposal draft handed over from the Decisions stream or the
 *  pending-proposal banner; the editor saves it through `goals-proposal-decide`
 *  with `editedGoals` so the proposal lifecycle stays consistent. */
export type GoalsProposalDraft = {
  repo: string
  proposalId: string
  baseVersion: number | null
  goals: AutoEvolveGoal[]
}

type ProposalRef = { id: string; baseVersion: number | null } | null

/** Owns the proposal-draft half of the Goals editor: loading a handed-over
 *  draft once, exiting the editor when the proposal is decided elsewhere, and
 *  `startProposalEdit` for the pending-proposal banner. */
export function useGoalsProposalDraft({
  project,
  proposalDraft,
  onConsumeProposalDraft,
  snapshot,
  editing,
  draftRepo,
  setDraft,
  setDraftRepo,
  setDraftAuthoritative,
  setEditing
}: {
  project: AutoEvolveGoalsProject | null
  proposalDraft: GoalsProposalDraft | null
  onConsumeProposalDraft?: () => void
  snapshot: AutoEvolveCenterSnapshot
  editing: boolean
  draftRepo: string | null
  setDraft: Dispatch<SetStateAction<AutoEvolveGoal[]>>
  setDraftRepo: Dispatch<SetStateAction<string | null>>
  setDraftAuthoritative: Dispatch<SetStateAction<boolean>>
  setEditing: Dispatch<SetStateAction<boolean>>
}): {
  draftProposal: ProposalRef
  setDraftProposal: Dispatch<SetStateAction<ProposalRef>>
  startProposalEdit: (proposal: AutoEvolveGoalProposal) => void
} {
  const [draftProposal, setDraftProposalState] = useState<ProposalRef>(null)

  // A proposal draft handed over from the Decisions stream or the
  // pending-proposal banner loads into the editor once, for its own project.
  useEffect(() => {
    if (!proposalDraft || !project || !sameAutoEvolveRepo(proposalDraft.repo, project.repo)) {
      return
    }
    setDraft((proposalDraft.goals ?? []).map((goal) => ({ ...goal })))
    setDraftRepo(project.repo)
    setDraftAuthoritative(project.current?.authoritative === true)
    setDraftProposalState({
      id: proposalDraft.proposalId,
      baseVersion: proposalDraft.baseVersion ?? project.current?.version ?? null
    })
    setEditing(true)
    onConsumeProposalDraft?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- consume-once handoff; parent clears the prop
  }, [proposalDraft, project?.repo])

  // A proposal draft exits the editor once its proposal is no longer pending
  // (decided here or elsewhere); a plain goals edit is untouched.
  useEffect(() => {
    if (!editing || !draftProposal || !project || draftRepo !== project.repo) {
      return
    }
    const stillPending = (snapshot.goalProposals ?? []).some(
      (entry) =>
        sameAutoEvolveRepo(entry.repo, project.repo) && entry.pending?.id === draftProposal.id
    )
    if (!stillPending) {
      setEditing(false)
      setDraft([])
      setDraftRepo(null)
      setDraftAuthoritative(false)
      setDraftProposalState(null)
    }
  }, [
    editing,
    draftProposal,
    project,
    draftRepo,
    snapshot,
    setDraft,
    setDraftRepo,
    setDraftAuthoritative,
    setEditing
  ])

  const startProposalEdit = (proposal: AutoEvolveGoalProposal): void => {
    if (!project) {
      return
    }
    setDraft((proposal.draftGoals ?? []).map((goal) => ({ ...goal })))
    setDraftRepo(project.repo)
    setDraftAuthoritative(project.current?.authoritative === true)
    setDraftProposalState({
      id: proposal.id,
      baseVersion: proposal.baseVersion ?? project.current?.version ?? null
    })
    setEditing(true)
  }

  return { draftProposal, setDraftProposal: setDraftProposalState, startProposalEdit }
}
