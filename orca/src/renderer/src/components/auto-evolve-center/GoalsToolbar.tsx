import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveGoalsProject } from '../../../../shared/auto-evolve-center-types'
import {
  goalVersionLabel,
  goalsModePillClass,
  goalsProjectLabel,
  type AutoEvolveGoalsMode
} from './auto-evolve-goals-model'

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

/** Goals view toolbar: project picker, version/mode pills, snapshot note and
 *  the edit/save/cancel actions (including the proposal-draft save label). */
export function GoalsToolbar({
  projects,
  project,
  mode,
  currentVersion,
  snapshotPath,
  editing,
  draftAuthoritative,
  draftValid,
  saving,
  proposalBaseVersion,
  evaluateRunning = false,
  evaluatePending = false,
  evaluateNote = null,
  onEvaluate,
  onSelectRepo,
  onStartEdit,
  onCancelEdit,
  onSave,
  onToggleAuthoritative
}: {
  projects: AutoEvolveGoalsProject[]
  project: AutoEvolveGoalsProject | null
  mode: AutoEvolveGoalsMode
  currentVersion: number | null
  snapshotPath?: string | null
  editing: boolean
  draftAuthoritative: boolean
  draftValid: boolean
  saving: boolean
  proposalBaseVersion: number | null
  /** Issue #784: manual re-evaluation state from `goalProposals[].evaluate`. */
  evaluateRunning?: boolean
  evaluatePending?: boolean
  evaluateNote?: string | null
  onEvaluate?: () => void
  onSelectRepo: (repo: string) => void
  onStartEdit: () => void
  onCancelEdit: () => void
  onSave: () => void
  onToggleAuthoritative: (checked: boolean) => void
}): React.JSX.Element {
  return (
    <div className="ae-card flex flex-wrap items-center gap-2 px-3.5 py-2.5">
      <select
        value={project?.repo ?? ''}
        onChange={(event) => onSelectRepo(event.target.value)}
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
      {snapshotPath ? (
        <span className="text-[10.5px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.goals.snapshotNote',
            'Snapshot {{path}} · budget & admission identical to baseline',
            { path: snapshotPath }
          )}
        </span>
      ) : null}
      <span className="ml-auto flex items-center gap-1.5">
        {evaluateNote ? (
          <span
            className="max-w-64 truncate text-[10.5px] text-muted-foreground"
            data-testid="ae-goals-evaluate-note"
          >
            {evaluateNote}
          </span>
        ) : null}
        {onEvaluate ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onEvaluate}
            disabled={evaluateRunning || evaluatePending}
            title={
              evaluateNote ??
              translate(
                'auto.components.auto-evolve-center.goals.evaluateHint',
                'Run the read-only Goals planner once for this project.'
              )
            }
            data-testid="ae-goals-evaluate"
          >
            {evaluateRunning || evaluatePending
              ? translate(
                  'auto.components.auto-evolve-center.goals.evaluating',
                  'Evaluating…'
                )
              : translate(
                  'auto.components.auto-evolve-center.goals.evaluate',
                  'Re-evaluate goals'
                )}
          </Button>
        ) : null}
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
                onChange={(event) => onToggleAuthoritative(event.target.checked)}
              />
              {translate('auto.components.auto-evolve-center.goals.authoritative', 'Authoritative')}
            </label>
            <Button type="button" size="xs" variant="ghost" onClick={onCancelEdit} disabled={saving}>
              {translate('auto.components.auto-evolve-center.goals.cancel', 'Cancel')}
            </Button>
            <Button type="button" size="xs" onClick={onSave} disabled={!draftValid || saving}>
              {saving
                ? translate('auto.components.auto-evolve-center.goals.saving', 'Saving…')
                : proposalBaseVersion !== null
                  ? translate(
                      'auto.components.auto-evolve-center.goals.proposalSave',
                      'Apply proposal as {{version}}',
                      {
                        version: goalVersionLabel(proposalBaseVersion + 1)
                      }
                    )
                  : translate(
                      'auto.components.auto-evolve-center.goals.saveAs',
                      'Save as {{version}}',
                      { version: goalVersionLabel((currentVersion ?? 0) + 1) }
                    )}
            </Button>
          </>
        ) : (
          <Button type="button" size="xs" variant="ghost" onClick={onStartEdit}>
            {translate('auto.components.auto-evolve-center.goals.edit', 'Edit goals')}
          </Button>
        )}
      </span>
    </div>
  )
}
