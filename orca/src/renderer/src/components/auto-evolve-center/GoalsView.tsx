import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveGoal,
  AutoEvolveGoalsProject
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import {
  goalHitCounts,
  goalPriorityPillClass,
  goalVersionLabel,
  goalsProjectLabel
} from './auto-evolve-goals-model'
import { sameAutoEvolveRepo } from './auto-evolve-goals-index'
import { GoalsEditor } from './GoalsEditor'
import { GoalsRankingTable } from './GoalsRankingTable'

function goalRowValid(goal: AutoEvolveGoal): boolean {
  const hasMatch = goal.match.labels.length + goal.match.keywords.length > 0
  return (
    goal.id.trim().length > 0 &&
    goal.title.trim().length > 0 &&
    hasMatch &&
    (!goal.deferred || (goal.reason ?? '').trim().length > 0)
  )
}

function GoalListPanel({
  project,
  editing,
  draft,
  onDraftChange
}: {
  project: AutoEvolveGoalsProject
  editing: boolean
  draft: AutoEvolveGoal[]
  onDraftChange: (goals: AutoEvolveGoal[]) => void
}): React.JSX.Element {
  const goals = editing ? draft : (project.current?.goals ?? [])
  const hits = useMemo(() => goalHitCounts(project.comparison), [project.comparison])
  if (editing) {
    return <GoalsEditor goals={draft} onChange={onDraftChange} />
  }
  if (goals.length === 0) {
    return (
      <p className="px-1 py-2 text-[11.5px] text-muted-foreground">
        {translate('auto.components.auto-evolve-center.goals.empty', 'No goals configured yet.')}
      </p>
    )
  }
  return (
    <ul className="ae-rows flex flex-col">
      {goals.map((goal) => (
        <li
          key={goal.id}
          className={`flex items-start gap-3 px-1 py-2.5 ${
            goal.deferred ? 'ae-goal-row--deferred' : ''
          }`}
        >
          <span
            className={`ae-pill ${goal.deferred ? 'ae-pill--warning' : goalPriorityPillClass(goal.priority)}`}
          >
            {goal.deferred
              ? translate('auto.components.auto-evolve-center.goals.deferredTag', 'Deferred')
              : goal.priority}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-medium leading-snug text-foreground/90">
              {goal.title}
            </div>
            <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.goals.matchHint',
                'Labels: {{labels}} · Keywords: {{keywords}}',
                {
                  labels: goal.match.labels.join(', ') || '—',
                  keywords: goal.match.keywords.join(', ') || '—'
                }
              )}
            </div>
            {goal.deferred && goal.reason ? (
              <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                {goal.reason}
              </div>
            ) : null}
            {goal.metrics.length > 0 ? (
              <div className="mt-0.5 text-[10.5px] text-muted-foreground/80">
                {translate(
                  'auto.components.auto-evolve-center.goals.metricsValue',
                  'Metrics: {{metrics}}',
                  { metrics: goal.metrics.join(', ') }
                )}
              </div>
            ) : null}
          </div>
          <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground">
            {translate('auto.components.auto-evolve-center.goals.hitCount', '{{count}} matched', {
              count: hits.get(goal.id) ?? 0
            })}
          </span>
        </li>
      ))}
    </ul>
  )
}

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
  focusRepoId
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  focusRepoId?: string
}): React.JSX.Element {
  const projects = snapshot.goals ?? []
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<AutoEvolveGoal[]>([])
  const [draftRepo, setDraftRepo] = useState<string | null>(null)
  const [consumedFocusRepoId, setConsumedFocusRepoId] = useState<string | null>(null)
  const { pending, saveGoals } = model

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
    }
  }, [editing, draftRepo, project])

  const comparison = project?.comparison ?? null
  const counts = comparison?.counts
  const currentVersion = project?.current?.version ?? null
  const draftValid = draft.every(goalRowValid)
  const saving = project ? pending.has(`goals-save:${project.repo}`) : false

  const startEditing = (): void => {
    if (!project) {
      return
    }
    setDraft((project.current?.goals ?? []).map((goal) => ({ ...goal })))
    setDraftRepo(project.repo)
    setEditing(true)
  }

  const save = async (): Promise<void> => {
    if (!project || !draftValid || saving || draftRepo !== project.repo) {
      return
    }
    // AE-G3: a goals edit must not silently drop the version's authoritative
    // switch; the dedicated control lands with the Goals UI states (AE-G4).
    const ok = await saveGoals(project.repo, draft, project.current?.authoritative === true)
    if (ok) {
      setEditing(false)
      setDraftRepo(null)
    }
  }

  if (projects.length === 0) {
    return (
      <div className="ae-card flex flex-col gap-1 px-4 py-6 text-center">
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
      <div className="ae-card flex flex-wrap items-center gap-2 px-3.5 py-2.5">
        <select
          value={project?.repo ?? ''}
          onChange={(event) => {
            setSelectedRepo(event.target.value)
            setEditing(false)
            setDraft([])
            setDraftRepo(null)
          }}
          className="h-7 rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 font-mono text-[11.5px] text-foreground/90"
          aria-label={translate('auto.components.auto-evolve-center.goals.project', 'Project')}
        >
          {projects.map((entry) => (
            <option key={entry.repo} value={entry.repo}>
              {goalsProjectLabel(entry)}
            </option>
          ))}
        </select>
        <span className="ae-pill ae-pill--success ae-pill--xs">
          {goalVersionLabel(currentVersion)}
        </span>
        {comparison?.snapshotPath ? (
          <span className="text-[10.5px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.goals.snapshotNote',
              'Snapshot {{path}} · budget & admission identical to baseline',
              { path: comparison.snapshotPath }
            )}
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-1.5">
          {editing ? (
            <>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setEditing(false)}
                disabled={saving}
              >
                {translate('auto.components.auto-evolve-center.goals.cancel', 'Cancel')}
              </Button>
              <Button
                type="button"
                size="xs"
                onClick={() => void save()}
                disabled={!draftValid || saving}
              >
                {saving
                  ? translate('auto.components.auto-evolve-center.goals.saving', 'Saving…')
                  : translate(
                      'auto.components.auto-evolve-center.goals.saveAs',
                      'Save as {{version}}',
                      { version: goalVersionLabel((currentVersion ?? 0) + 1) }
                    )}
              </Button>
            </>
          ) : (
            <Button type="button" size="xs" variant="ghost" onClick={startEditing}>
              {translate('auto.components.auto-evolve-center.goals.edit', 'Edit goals')}
            </Button>
          )}
        </span>
      </div>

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
            <GoalListPanel
              project={project}
              editing={editing}
              draft={draft}
              onDraftChange={setDraft}
            />
          </section>

          <section className="ae-card flex min-h-0 flex-1 flex-col gap-1 px-4 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                {translate(
                  'auto.components.auto-evolve-center.goals.compareTitle',
                  'Read-only snapshot · baseline vs goal ranking'
                )}
              </h3>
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
                {translate(
                  'auto.components.auto-evolve-center.goals.compareSub',
                  'Same queue for real dispatch · only admitted rows reorder'
                )}
              </span>
            </div>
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
