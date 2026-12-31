import { useEffect, useState } from 'react'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveGoal,
  AutoEvolveGoalProposal,
  AutoEvolveGoalsProject
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { GoalsDirectionCard } from './GoalsDirectionCard'
import { GoalsPendingJudgeBar } from './GoalsPendingJudgeBar'
import { GoalsProposalBanner } from './GoalsProposalBanner'
import { GoalsToolbar } from './GoalsToolbar'
import { useGoalsProposalDraft, type GoalsProposalDraft } from './use-goals-proposal-draft'
import {
  authoritativeFallback,
  goalVersionLabel,
  goalsMode,
  rankingFallbackReason,
  type AutoEvolveGoalsMode
} from './auto-evolve-goals-model'
import { sameAutoEvolveRepo } from './auto-evolve-goals-index'
import { goalRowValid, GoalListPanel } from './GoalsListPanel'
import { GoalsRankingTable } from './GoalsRankingTable'

export type { GoalsProposalDraft } from './use-goals-proposal-draft'

function ComparisonNotice({ project }: { project: AutoEvolveGoalsProject }): React.JSX.Element {
  const comparison = project.comparison
  const status = comparison?.status ?? project.status
  const message =
    status === 'invalid'
      ? translate(
          'auto.components.auto-evolve-center.goals.invalid',
          'Goals config failed to parse ({{error}}); baseline ranking applies.',
          { error: comparison?.error ?? project.error ?? 'unknown' }
        )
      : status === 'empty'
        ? translate(
            'auto.components.auto-evolve-center.goals.statusEmpty',
            'Goals {{version}} has no entries; baseline ranking applies.',
            { version: goalVersionLabel(comparison?.version) }
          )
        : translate(
            'auto.components.auto-evolve-center.goals.unconfigured',
            'No goals configured for this project; baseline ranking applies.'
          )
  return <p className="px-1 py-3 text-[11.5px] text-muted-foreground">{message}</p>
}

/** AE-14 Goals view (design 05): per-project goal list, read-only baseline-vs-
 *  goal ranking comparison, and a versioned editor that appends a new goals
 *  version. Goals only reorder already-admitted candidates for display. */
export function GoalsView({
  model,
  snapshot,
  focusRepoId,
  proposalDraft = null,
  onConsumeProposalDraft,
  onOpenDecisions
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  focusRepoId?: string
  proposalDraft?: GoalsProposalDraft | null
  onConsumeProposalDraft?: () => void
  onOpenDecisions?: () => void
}): React.JSX.Element {
  const projects = snapshot.goals ?? []
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<AutoEvolveGoal[]>([])
  const [draftRepo, setDraftRepo] = useState<string | null>(null)
  const [draftAuthoritative, setDraftAuthoritative] = useState(false)
  const [consumedFocusRepoId, setConsumedFocusRepoId] = useState<string | null>(null)
  const { pending, saveGoals, decideGoalProposal } = model

  // A new deep-link focus request supersedes an explicit dropdown selection.
  const freshFocusRepoId =
    focusRepoId && focusRepoId !== consumedFocusRepoId ? focusRepoId : null
  const focused = freshFocusRepoId
    ? projects.find((entry) => sameAutoEvolveRepo(entry.repo, freshFocusRepoId))
    : undefined
  const selected = selectedRepo
    ? projects.find((entry) => sameAutoEvolveRepo(entry.repo, selectedRepo))
    : undefined
  const project = projects.length === 0 ? null : (focused ?? selected ?? projects[0])

  const { draftProposal, setDraftProposal, startProposalEdit } = useGoalsProposalDraft({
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
  })

  useEffect(() => {
    if (freshFocusRepoId) {
      setConsumedFocusRepoId(freshFocusRepoId)
    }
  }, [freshFocusRepoId])

  useEffect(() => {
    if (project && selectedRepo !== project.repo) {
      setSelectedRepo(project.repo)
    }
  }, [project, selectedRepo])

  // A draft belongs to the project it was started from: switching project
  // discards it instead of saving project A's goals into project B.
  useEffect(() => {
    if (editing && draftRepo !== (project?.repo ?? null)) {
      setEditing(false)
      setDraft([])
      setDraftRepo(null)
      setDraftAuthoritative(false)
      setDraftProposal(null)
    }
  }, [editing, draftRepo, project, setDraftProposal])

  const comparison = project?.comparison ?? null
  const mode: AutoEvolveGoalsMode = project ? goalsMode(project) : 'unconfigured'
  const counts = comparison?.counts
  const currentVersion = project?.current?.version ?? null
  const compareTitle =
    mode === 'observe'
      ? translate(
          'auto.components.auto-evolve-center.goals.compareTitleObserve',
          'Observation · agent ranking vs rule baseline'
        )
      : mode === 'authoritative' || mode === 'authoritative-fallback'
        ? translate(
            'auto.components.auto-evolve-center.goals.compareTitleAuthoritative',
            'Authoritative · agent ranking vs rule baseline'
          )
        : translate(
            'auto.components.auto-evolve-center.goals.compareTitle',
            'Read-only snapshot · baseline vs goal ranking'
          )
  const compareSub =
    mode === 'observe'
      ? translate(
          'auto.components.auto-evolve-center.goals.compareSubObserve',
          'Comparison only — this ranking does not drive launch · only admitted rows reorder'
        )
      : mode === 'authoritative' && comparison?.rankingSource === 'agent'
        ? translate(
            'auto.components.auto-evolve-center.goals.compareSubAuthoritative',
            'Agent ranking drives the launch pick for this version · only admitted rows reorder'
          )
        : mode === 'authoritative-fallback'
          ? translate(
              'auto.components.auto-evolve-center.goals.compareSubFallback',
              'This round fell back to the rule baseline: {{reason}}',
              { reason: rankingFallbackReason(comparison?.rankingReason) }
            )
          : translate(
              'auto.components.auto-evolve-center.goals.compareSub',
              'Same queue for real dispatch · only admitted rows reorder'
            )
  const draftValid = draft.every(goalRowValid)
  const proposalDecidePending =
    draftProposal !== null &&
    project !== null &&
    pending.has(`goals-proposal-decide:${project.repo}:${draftProposal.id}`)
  const saving = project
    ? pending.has(`goals-save:${project.repo}`) || proposalDecidePending
    : false
  const proposalEntry = project
    ? (snapshot.goalProposals ?? []).find((entry) => sameAutoEvolveRepo(entry.repo, project.repo))
    : undefined
  const pendingProposal = proposalEntry?.pending ?? null
  // Issue #784: manual re-evaluation state; the button stays disabled while
  // the backend reports a run in flight (or this click is still pending).
  const evaluateState = proposalEntry?.evaluate ?? null
  const evaluateRunning = evaluateState?.running === true
  const evaluatePending = project
    ? pending.has(`goals-proposal-evaluate:${project.repo}`)
    : false
  const evaluateNote = !project
    ? null
    : evaluateRunning || evaluatePending
      ? translate(
          'auto.components.auto-evolve-center.goals.evaluatingNote',
          'Planner is running; the result lands on the next snapshot.'
        )
      : evaluateState?.lastResult === 'error'
        ? translate(
            'auto.components.auto-evolve-center.goals.evaluateFailed',
            'Last evaluation failed: {{error}}',
            { error: evaluateState.lastError ?? 'unknown' }
          )
        : evaluateState?.lastResult === 'proposed'
          ? translate(
              'auto.components.auto-evolve-center.goals.evaluateProposed',
              'Last evaluation drafted a proposal — review it in Decisions.'
            )
          : evaluateState?.lastResult
            ? translate(
                'auto.components.auto-evolve-center.goals.evaluateDone',
                'Last evaluation: {{result}}',
                { result: evaluateState.lastResult }
              )
            : null
  const direction = project
    ? (snapshot.goalDirections ?? []).find((entry) => sameAutoEvolveRepo(entry.repo, project.repo))
    : undefined
  // Issue #770 (design-20): the amber "pending collect judge" strip shows only
  // when no proposal banner is up — the two states are mutually exclusive.
  const comparisonVersion = comparison?.version ?? null
  const snapshotAt = comparison?.snapshotAt ?? null
  // Only the proposal that produced the current goals version may hold the
  // amber strip — older accepted proposals must not retrigger it.
  const adoptedEntries = (proposalEntry?.history ?? []).filter(
    (entry) =>
      (entry.decisionMode === 'authoritative' || entry.decisionMode === 'observe') &&
      currentVersion !== null &&
      entry.appliedVersion === currentVersion
  )
  const lastAppliedAt = Math.max(0, ...adoptedEntries.map((entry) => entry.decidedAt ?? 0))
  const adoptedProposal = adoptedEntries.reduce<AutoEvolveGoalProposal | null>(
    (latest, entry) =>
      latest === null || (entry.decidedAt ?? 0) > (latest.decidedAt ?? 0) ? entry : latest,
    null
  )
  const versionAhead =
    currentVersion !== null && comparisonVersion !== null && currentVersion !== comparisonVersion
  const decidedAfterSnapshot =
    lastAppliedAt > 0 && (snapshotAt === null || lastAppliedAt > snapshotAt)
  const showPendingJudge =
    !pendingProposal && currentVersion !== null && (versionAhead || decidedAfterSnapshot)

  const startEditing = (): void => {
    if (!project) {
      return
    }
    setDraft((project.current?.goals ?? []).map((goal) => ({ ...goal })))
    setDraftRepo(project.repo)
    setDraftAuthoritative(project.current?.authoritative === true)
    setDraftProposal(null)
    setEditing(true)
  }

  const save = async (): Promise<void> => {
    if (!project || !draftValid || saving || draftRepo !== project.repo) {
      return
    }
    if (draftProposal) {
      // Issue #770: an edited proposal draft decides through the proposal
      // action with editedGoals so the optimistic baseVersion lock applies.
      const baseVersion = draftProposal.baseVersion ?? project.current?.version ?? null
      if (baseVersion === null || baseVersion < 1 || !decideGoalProposal) {
        return
      }
      const ok = await decideGoalProposal(
        project.repo,
        draftProposal.id,
        baseVersion,
        draftAuthoritative ? 'authoritative' : 'observe',
        draft
      )
      if (ok) {
        setEditing(false)
        setDraftRepo(null)
        setDraftAuthoritative(false)
        setDraftProposal(null)
      }
      return
    }
    // AE-G4: the per-version authoritative switch is an explicit save input —
    // observe stays the default and flipping it appends a new version.
    const ok = await saveGoals(project.repo, draft, draftAuthoritative)
    if (ok) {
      setEditing(false)
      setDraftRepo(null)
      setDraftAuthoritative(false)
    }
  }

  if (projects.length === 0) {
    return (
      <div
        className="ae-card flex flex-col gap-1 px-4 py-6 text-center"
        data-testid="auto-evolve-goals"
      >
        <p className="text-[12.5px] font-medium text-foreground/90">
          {translate(
            'auto.components.auto-evolve-center.goals.noProjects',
            'No Auto Evolve projects'
          )}
        </p>
        <p className="text-[11.5px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.goals.noProjectsHint',
            'Authorize a project for Auto Evolve first; goals are configured per project.'
          )}
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4" data-testid="auto-evolve-goals">
      <GoalsToolbar
        projects={projects}
        project={project}
        mode={mode}
        currentVersion={currentVersion}
        snapshotPath={comparison?.snapshotPath}
        editing={editing}
        draftAuthoritative={draftAuthoritative}
        draftValid={draftValid}
        saving={saving}
        proposalBaseVersion={
          draftProposal ? (draftProposal.baseVersion ?? currentVersion ?? 0) : null
        }
        evaluateRunning={evaluateRunning}
        evaluatePending={evaluatePending}
        evaluateNote={evaluateNote}
        onEvaluate={
          project && model.evaluateGoals
            ? () => void model.evaluateGoals?.(project.repo)
            : undefined
        }
        onSelectRepo={(repo) => {
          setSelectedRepo(repo)
          setEditing(false)
          setDraft([])
          setDraftRepo(null)
        }}
        onStartEdit={startEditing}
        onCancelEdit={() => setEditing(false)}
        onSave={() => void save()}
        onToggleAuthoritative={setDraftAuthoritative}
      />

      {project && pendingProposal ? (
        <GoalsProposalBanner
          proposal={pendingProposal}
          currentVersion={currentVersion}
          onReview={onOpenDecisions}
          onEdit={startProposalEdit}
        />
      ) : null}

      {project ? (
        <GoalsDirectionCard
          direction={direction}
          repo={project.repo}
          now={model.now}
          model={model}
        />
      ) : null}

      {project ? (
        <>
          <section className="ae-card flex flex-col gap-1 px-4 py-3">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                {translate(
                  'auto.components.auto-evolve-center.goals.panelTitle',
                  'Project goals & deferred rules'
                )}
              </h3>
              <span className="text-[10.5px] text-muted-foreground">
                {editing
                  ? translate(
                      'auto.components.auto-evolve-center.goals.editingHint',
                      'Editing draft — save appends a new version'
                    )
                  : translate(
                      'auto.components.auto-evolve-center.goals.panelSub',
                      'Per-project · versioned · never widens admission'
                    )}
              </span>
            </div>
            {showPendingJudge && currentVersion !== null ? (
              <GoalsPendingJudgeBar
                currentVersion={currentVersion}
                comparisonVersion={comparisonVersion}
                preview={adoptedProposal?.expectedImpact ?? null}
              />
            ) : null}
            <GoalListPanel
              project={project}
              editing={editing}
              draft={draft}
              onDraftChange={setDraft}
            />
          </section>

          <section className="ae-card flex min-h-0 flex-1 flex-col gap-1 px-4 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">{compareTitle}</h3>
              <span className="flex items-center gap-2 text-[10.5px] text-muted-foreground">
                {counts ? (
                  <>
                    <span className="text-status-success">
                      {translate(
                        'auto.components.auto-evolve-center.goals.statAdmitted',
                        'admitted {{count}}',
                        { count: counts.admitted }
                      )}
                    </span>
                    <span className="text-[var(--ae-info)]">
                      {translate(
                        'auto.components.auto-evolve-center.goals.statHeadChanged',
                        'head changed {{count}}',
                        { count: counts.headChanged }
                      )}
                    </span>
                    <span>
                      {translate(
                        'auto.components.auto-evolve-center.goals.statDeferred',
                        'deferred hits {{count}}',
                        { count: counts.deferredHits }
                      )}
                    </span>
                  </>
                ) : null}
                {compareSub}
              </span>
            </div>
            {authoritativeFallback(comparison) ? (
              <p className="px-1 text-[11px] leading-snug text-status-warning">
                {translate(
                  'auto.components.auto-evolve-center.goals.fallbackNotice',
                  'Ranking degraded to the rule baseline this round ({{reason}}).',
                  { reason: rankingFallbackReason(comparison?.rankingReason) }
                )}
              </p>
            ) : null}
            {comparison && comparison.status === 'active' && comparison.ranking ? (
              <GoalsRankingTable project={project} />
            ) : (
              <ComparisonNotice project={project} />
            )}
          </section>
        </>
      ) : null}
    </div>
  )
}
