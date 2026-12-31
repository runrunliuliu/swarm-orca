import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveGoalsDirection } from '../../../../shared/auto-evolve-center-types'
import { formatCenterAge } from './auto-evolve-center-model'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

/** Issue #770 (design-20): the independent project direction anchor. Stored in
 *  `goals-direction.json`; saving it never bumps `goals.vN` and never clears
 *  judgement caches — the card says so inline. */
export function GoalsDirectionCard({
  direction,
  repo,
  now,
  model
}: {
  direction: AutoEvolveGoalsDirection | undefined
  repo: string
  now: number
  model: AutoEvolveCenterModel
}): React.JSX.Element {
  const { pending, saveGoalDirection } = model
  const [editing, setEditing] = useState(false)
  const [docPathsText, setDocPathsText] = useState('')
  const [summaryText, setSummaryText] = useState('')
  const saving = pending.has(`goals-direction-save:${repo}`)

  useEffect(() => {
    if (!editing) {
      return
    }
    setDocPathsText((direction?.docPaths ?? []).join('\n'))
    setSummaryText(direction?.summary ?? '')
  }, [editing, direction])

  const save = async (): Promise<void> => {
    if (!saveGoalDirection || saving) {
      return
    }
    const docPaths = docPathsText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    const ok = await saveGoalDirection(repo, docPaths, summaryText.trim())
    if (ok) {
      setEditing(false)
    }
  }

  return (
    <section className="ae-card flex flex-col gap-2 px-4 py-3" data-testid="ae-goals-direction">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">
          {translate(
            'auto.components.auto-evolve-center.goalsDirection.title',
            'Project direction (Direction / North Star)'
          )}
        </h3>
        {editing ? (
          <span className="flex items-center gap-1.5">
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
              disabled={saving || !saveGoalDirection}
            >
              {saving
                ? translate('auto.components.auto-evolve-center.goals.saving', 'Saving…')
                : translate('auto.components.auto-evolve-center.goalsDirection.save', 'Save direction')}
            </Button>
          </span>
        ) : (
          <Button type="button" size="xs" variant="ghost" onClick={() => setEditing(true)}>
            {translate('auto.components.auto-evolve-center.goalsDirection.edit', 'Edit direction')}
          </Button>
        )}
      </div>
      {editing ? (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.goalsDirection.docPaths',
              'Direction documents (one path per line)'
            )}
            <textarea
              value={docPathsText}
              onChange={(event) => setDocPathsText(event.target.value)}
              rows={3}
              className="rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 py-1.5 font-mono text-[11px] text-foreground/90"
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.goalsDirection.summary',
              'Direction summary'
            )}
            <textarea
              value={summaryText}
              onChange={(event) => setSummaryText(event.target.value)}
              rows={4}
              className="rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 py-1.5 text-[11.5px] text-foreground/90"
            />
          </label>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
            <span>{translate('auto.components.auto-evolve-center.goalsDirection.autoRead', 'Auto-read docs:')}</span>
            {(direction?.docPaths ?? []).length > 0 ? (
              direction?.docPaths.map((path) => (
                <span key={path} className="ae-pill ae-pill--neutral ae-pill--xs font-mono">
                  {path}
                </span>
              ))
            ) : (
              <span className="ae-pill ae-pill--neutral ae-pill--xs">
                {translate('auto.components.auto-evolve-center.goalsDirection.noDocs', 'none configured')}
              </span>
            )}
            <span className="ml-auto">
              {translate(
                'auto.components.auto-evolve-center.goalsDirection.updated',
                'Last update: {{age}}',
                { age: direction?.updatedAt ? formatCenterAge(direction.updatedAt, now) : '—' }
              )}
            </span>
          </div>
          <p className="rounded-md bg-[var(--ae-surface-inner)] px-3 py-2 text-[12.5px] leading-snug text-foreground/85">
            {direction?.summary ||
              translate(
                'auto.components.auto-evolve-center.goalsDirection.empty',
                'No project direction recorded yet; the Goals planner falls back to issue titles and labels.'
              )}
          </p>
          <p className="text-[11px] leading-snug text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.goalsDirection.cacheHint',
              'Stored independently in goals-direction.json: editing the direction never bumps goals.vN and never clears issue judgement caches.'
            )}
          </p>
        </>
      )}
    </section>
  )
}
