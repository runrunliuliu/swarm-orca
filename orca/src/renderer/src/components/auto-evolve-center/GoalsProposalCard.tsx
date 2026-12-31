import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveGoal,
  AutoEvolveGoalProposal,
  AutoEvolveGoalProposalChangeEntry,
  AutoEvolveGoalsProject
} from '../../../../shared/auto-evolve-center-types'
import { formatCenterAge } from './auto-evolve-center-model'
import {
  goalPriorityPillClass,
  goalVersionLabel
} from './auto-evolve-goals-model'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { ProjectBadge } from './ProjectBadge'

const MAX_ACTIVE_GOALS = 5

type ProposalGoalRef = { title: string; priority: AutoEvolveGoal['priority']; deferred: boolean }

function proposalGoalLookup(
  project: AutoEvolveGoalsProject | undefined,
  proposal: AutoEvolveGoalProposal
): Map<string, ProposalGoalRef> {
  const lookup = new Map<string, ProposalGoalRef>()
  for (const goal of project?.current?.goals ?? []) {
    lookup.set(goal.id, { title: goal.title, priority: goal.priority, deferred: goal.deferred })
  }
  // draftGoals is the proposed end state: it wins for kept/updated/added ids.
  for (const goal of proposal.draftGoals ?? []) {
    lookup.set(goal.id, { title: goal.title, priority: goal.priority, deferred: goal.deferred })
  }
  return lookup
}

const CHANGE_KINDS = [
  ['archive', 'suggestArchive'],
  ['keep', 'suggestKeep'],
  ['update', 'suggestUpdate'],
  ['defer', 'suggestDefer'],
  ['add', 'suggestAdd']
] as const
type ChangeKind = (typeof CHANGE_KINDS)[number][0]

function changeTagClass(kind: ChangeKind): string {
  switch (kind) {
    case 'add':
      return 'ae-diff-tag--add'
    case 'archive':
      return 'ae-diff-tag--archive'
    case 'update':
      return 'ae-diff-tag--update'
    case 'defer':
      return 'ae-diff-tag--defer'
    default:
      return 'ae-diff-tag--keep'
  }
}

function changeRowClass(kind: ChangeKind): string {
  if (kind === 'add') {
    return 'ae-diff-row--add'
  }
  if (kind === 'archive') {
    return 'ae-diff-row--archive'
  }
  return ''
}

function changeTagLabel(kind: ChangeKind): string {
  switch (kind) {
    case 'archive':
      return translate('auto.components.auto-evolve-center.goalsProposal.tagArchive', 'Suggested archive')
    case 'keep':
      return translate('auto.components.auto-evolve-center.goalsProposal.tagKeep', 'Keep ID')
    case 'update':
      return translate('auto.components.auto-evolve-center.goalsProposal.tagUpdate', 'Suggested update')
    case 'defer':
      return translate('auto.components.auto-evolve-center.goalsProposal.tagDefer', 'Suggested defer')
    default:
      return translate('auto.components.auto-evolve-center.goalsProposal.tagAdd', 'Suggested add')
  }
}

export function impactDeltaLabel(item: {
  headChange?: 'promoted' | 'demoted' | 'same' | null
  baselineRank?: number | null
  goalRank?: number | null
  reason?: string | null
}): string {
  const parts: string[] = []
  if (item.headChange === 'promoted') {
    parts.push('↑')
  } else if (item.headChange === 'demoted') {
    parts.push('↓')
  } else if (item.headChange === 'same') {
    parts.push('→')
  }
  if (
    typeof item.baselineRank === 'number' &&
    typeof item.goalRank === 'number' &&
    item.baselineRank !== item.goalRank
  ) {
    parts.push(`#${item.baselineRank}→#${item.goalRank}`)
  }
  if (item.reason) {
    parts.push(item.reason)
  }
  return parts.join(' ')
}

/** Issue #770 (design-19): repo-level Goals evolution proposal card for the
 *  Decisions stream. Decide actions are repo-level config — allowed while the
 *  project is paused or its authorization expired; `baseVersion` is the
 *  optimistic lock the backend re-verifies. */
export function GoalsProposalCard({
  proposal,
  repo,
  project,
  goalsProject,
  model,
  onEditInGoals
}: {
  proposal: AutoEvolveGoalProposal
  repo: string
  project?: string | null
  goalsProject?: AutoEvolveGoalsProject
  model: AutoEvolveCenterModel
  onEditInGoals?: (proposal: AutoEvolveGoalProposal) => void
}): React.JSX.Element {
  const { now, pending, decideGoalProposal } = model
  const lookup = proposalGoalLookup(goalsProject, proposal)
  const changes = proposal.changes ?? {}
  const baseVersion = proposal.baseVersion ?? goalsProject?.current?.version ?? null
  const targetVersion = proposal.targetVersion ?? (baseVersion !== null ? baseVersion + 1 : null)
  const activeCount = (proposal.draftGoals ?? []).filter((goal) => !goal.deferred).length
  const docWarnings = proposal.docWarnings ?? []
  const pendingKey = `goals-proposal-decide:${repo}:${proposal.id}`
  const busy = pending.has(pendingKey)
  // The optimistic lock is baseVersion: once goals.vN has moved past it the
  // backend would reject the decide, so the card disables instead of failing.
  const currentVersion = goalsProject?.current?.version ?? null
  const versionConflict =
    proposal.baseVersion != null &&
    currentVersion != null &&
    proposal.baseVersion !== currentVersion
  const canDecide =
    decideGoalProposal !== undefined &&
    baseVersion !== null &&
    baseVersion >= 1 &&
    !versionConflict &&
    !busy &&
    !model.stale

  const decide = (mode: 'authoritative' | 'observe' | 'dismiss'): void => {
    if (!canDecide || baseVersion === null) {
      return
    }
    void decideGoalProposal?.(repo, proposal.id, baseVersion, mode)
  }

  const evidenceChips = (entry: AutoEvolveGoalProposalChangeEntry): React.JSX.Element | null => {
    const issueChips = (entry.evidenceIssues ?? []).map((issue) => (
      <span key={`i${issue}`} className="ae-ev-chip">
        #{issue}
      </span>
    ))
    const poolChips = (entry.evidencePoolIds ?? []).map((poolId) => (
      <span key={`p${poolId}`} className="ae-ev-chip ae-ev-chip--future">
        {poolId}
      </span>
    ))
    const matchChips = (proposal.proposedMatches ?? [])
      .filter((match) => match.goalId === entry.id)
      .map((match) => (
        <span key={`m${match.issue}`} className="ae-ev-chip">
          #{match.issue}
        </span>
      ))
    if (issueChips.length + poolChips.length + matchChips.length === 0) {
      return null
    }
    return <span className="ae-ev-chips">{[...issueChips, ...matchChips, ...poolChips]}</span>
  }

  const impact = proposal.expectedImpact
  const topItems = (impact?.topItems ?? []).slice(0, 3)
  const triggerReasons = proposal.trigger?.reasons ?? []

  return (
    <article className="ae-proposal" data-testid="ae-goals-proposal-card">
      <div className="ae-proposal__head">
        <ProjectBadge repo={repo} project={project} compact />
        <span className="ae-pill ae-pill--info ae-pill--xs">
          {translate('auto.components.auto-evolve-center.goalsProposal.type', 'Goals proposal')}
        </span>
        <span className="ae-pill ae-pill--neutral ae-pill--xs font-mono">
          {goalVersionLabel(baseVersion)} → {goalVersionLabel(targetVersion)}
        </span>
        {triggerReasons.map((reason) => (
          <span key={reason} className="ae-pill ae-pill--warning ae-pill--xs">
            {reason}
          </span>
        ))}
        <span className="ae-proposal__meta">
          {translate(
            'auto.components.auto-evolve-center.goalsProposal.meta',
            'based on {{base}} · generated {{age}} · rollback available',
            {
              base: goalVersionLabel(baseVersion),
              age: proposal.createdAt ? formatCenterAge(proposal.createdAt, now) : '—'
            }
          )}
        </span>
      </div>

      <h3 className="ae-proposal__title">
        {translate(
          'auto.components.auto-evolve-center.goalsProposal.title',
          'Goals evolution proposal for {{project}}',
          { project: project ?? repo }
        )}
      </h3>
      {proposal.summary ? <p className="ae-proposal__summary">{proposal.summary}</p> : null}

      <div className="ae-diff-list">
        {CHANGE_KINDS.flatMap(([kind]) =>
          (changes[kind] ?? []).map((entry) => {
            const goal = lookup.get(entry.id)
            return (
              <div
                key={`${kind}:${entry.id}`}
                className={`ae-diff-row ${changeRowClass(kind)}`}
                data-change-kind={kind}
              >
                <span className={`ae-diff-tag ${changeTagClass(kind)}`}>{changeTagLabel(kind)}</span>
                <div className="ae-diff-main">
                  <div className={`ae-diff-title ${kind === 'archive' ? 'ae-diff-title--strike' : ''}`}>
                    {goal?.title ?? entry.id}
                    <span className="font-mono ae-diff-id">id: {entry.id}</span>
                    {goal ? (
                      <span className={`ae-pill ${goalPriorityPillClass(goal.priority)} ae-pill--xs`}>
                        {goal.priority}
                      </span>
                    ) : null}
                  </div>
                  {entry.reason ? <div className="ae-diff-reason">{entry.reason}</div> : null}
                  {evidenceChips(entry)}
                </div>
              </div>
            )
          })
        )}
      </div>

      {impact && topItems.length > 0 ? (
        <div className="ae-impact">
          <div className="ae-impact__head">
            <span>
              {translate(
                'auto.components.auto-evolve-center.goalsProposal.impactTitle',
                'Expected rerank preview'
              )}
            </span>
            <span className="ae-impact__note">
              {impact.disclaimer ??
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
                  <span className={`ae-pill ${goalPriorityPillClass(item.primaryGoal.priority)} ae-pill--xs`}>
                    {item.primaryGoal.priority}
                  </span>
                ) : null}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <div className="ae-proposal__audit">
        <span>
          {translate(
            'auto.components.auto-evolve-center.goalsProposal.audit',
            'Repo-level config — decidable while paused or expired · active goals {{count}}/{{max}} · optimistic lock base = {{base}}',
            { count: activeCount, max: MAX_ACTIVE_GOALS, base: goalVersionLabel(baseVersion) }
          )}
        </span>
        {versionConflict ? (
          <span className="ae-proposal__audit-warn">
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
        {docWarnings.length > 0 ? (
          <span className="ae-proposal__audit-warn">
            {translate(
              'auto.components.auto-evolve-center.goalsProposal.docWarnings',
              '{{count}} direction doc warning(s)',
              { count: docWarnings.length }
            )}
          </span>
        ) : null}
      </div>

      <div className="ae-proposal__foot">
        <button
          type="button"
          className="ae-btn-xs ae-btn-xs--primary"
          disabled={!canDecide}
          onClick={() => decide('authoritative')}
          data-testid="ae-proposal-accept"
        >
          {targetVersion !== null
            ? translate(
                'auto.components.auto-evolve-center.goalsProposal.accept',
                'Adopt as {{version}}',
                { version: goalVersionLabel(targetVersion) }
              )
            : translate('auto.components.auto-evolve-center.goalsProposal.acceptGeneric', 'Adopt')}
        </button>
        <button
          type="button"
          className="ae-btn-xs"
          disabled={!canDecide}
          onClick={() => decide('observe')}
          data-testid="ae-proposal-observe"
        >
          {translate('auto.components.auto-evolve-center.goalsProposal.observe', 'Trial in observe mode')}
        </button>
        {onEditInGoals ? (
          <button
            type="button"
            className="ae-btn-xs"
            disabled={versionConflict}
            onClick={() => onEditInGoals(proposal)}
            data-testid="ae-proposal-edit"
          >
            {translate('auto.components.auto-evolve-center.goalsProposal.edit', 'Tweak in Goals editor…')}
          </button>
        ) : null}
        <button
          type="button"
          className="ae-btn-xs ae-proposal__dismiss"
          disabled={!canDecide}
          onClick={() => decide('dismiss')}
          data-testid="ae-proposal-dismiss"
        >
          {translate('auto.components.auto-evolve-center.goalsProposal.dismiss', 'Dismiss (no reminder)')}
        </button>
      </div>
    </article>
  )
}

