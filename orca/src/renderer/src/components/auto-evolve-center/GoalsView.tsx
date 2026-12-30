import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveGoal,
  AutoEvolveGoalsProject
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import {
  authoritativeFallback,
  goalVersionLabel,
  goalsMode,
  goalsModePillClass,
  goalsProjectLabel,
  rankingFallbackReason,
  type AutoEvolveGoalsMode
} from './auto-evolve-goals-model'
import { sameAutoEvolveRepo } from './auto-evolve-goals-index'
import { goalRowValid, GoalListPanel } from './GoalsListPanel'
import { GoalsRankingTable } from './GoalsRankingTable'

function goalsModeLabel(mode: AutoEvolveGoalsMode): string {
  switch (mode) {
    case 'invalid':
      return translate('auto.components.auto-evolve-center.goals.modeInvalid', 'Invalid')
    case 'observe':
      return translate('auto.components.auto-evolve-center.goals.modeObserve', 'Observe')
    case 'authoritative':
      return translate(
        'auto.components.auto-evolve-center.goals.modeAuthoritative',
        'Authoritative'
      )
    case 'authoritative-fallback':
      return translate(
        'auto.components.auto-evolve-center.goals.modeFallback',
        'Authoritative · fallback'
      )
    default:
      return translate(
        'auto.components.auto-evolve-center.goals.modeUnconfigured',
        'Not configured'
      )
  }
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
  const [draftAuthoritative, setDraftAuthoritative] = useState(false)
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
      setDraftAuthoritative(false)
    }
  }, [editing, draftRepo, project])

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
  const saving = project ? pending.has(`goals-save:${project.repo}`) : false

  const startEditing = (): void => {
    if (!project) {
      return
    }
    setDraft((project.current?.goals ?? []).map((goal) => ({ ...goal })))
    setDraftRepo(project.repo)
    setDraftAuthoritative(project.current?.authoritative === true)
    setEditing(true)
  }

  const save = async (): Promise<void> => {
    if (!project || !draftValid || saving || draftRepo !== project.repo) {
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
        {project ? (
          <span
            className={`ae-pill ${goalsModePillClass(mode)} ae-pill--xs`}
            data-testid="ae-goals-mode"
          >
            {goalsModeLabel(mode)}
          </span>
        ) : null}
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
              <label
                className="flex items-center gap-1.5 text-[11px] text-muted-foreground"
                title={translate(
                  'auto.components.auto-evolve-center.goals.authoritativeHint',
                  'When on, the agent ranking picks the launch recommendation for this version; when off the ranking is comparison-only.'
                )}
              >
                <input
                  type="checkbox"
                  checked={draftAuthoritative}
                  onChange={(event) => setDraftAuthoritative(event.target.checked)}
                />
                {translate(
                  'auto.components.auto-evolve-center.goals.authoritative',
                  'Authoritative'
                )}
              </label>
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
