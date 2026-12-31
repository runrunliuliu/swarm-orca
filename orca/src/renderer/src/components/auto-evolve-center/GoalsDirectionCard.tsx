import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveGoalsDirection } from '../../../../shared/auto-evolve-center-types'
import { AutoEvolveMarkdown } from './AutoEvolveMarkdown'
import { formatCenterAge } from './auto-evolve-center-model'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

/** Mirrors MAX_SUMMARY_CHARS in swarm/auto_evolve_goals_planner.py. */
const MAX_SUMMARY_CHARS = 4000
/** Read-only summaries longer than this collapse behind an expander (#794). */
const SUMMARY_COLLAPSE_CHARS = 240
const VISIBLE_DOC_CHIPS = 3

function compactDocLabel(path: string): string {
  const segments = path.split('/').filter((segment) => segment.length > 0)
  return segments.slice(-2).join('/') || path
}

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
  const [summaryExpanded, setSummaryExpanded] = useState(false)
  const [docsExpanded, setDocsExpanded] = useState(false)
  const saving = pending.has(`goals-direction-save:${repo}`)

  useEffect(() => {
    if (!editing) {
      return
    }
    setDocPathsText((direction?.docPaths ?? []).join('\n'))
    setSummaryText(direction?.summary ?? '')
  }, [editing, direction])

  const summary = direction?.summary ?? ''
  const summaryCollapsible = summary.length > SUMMARY_COLLAPSE_CHARS
  const docPaths = direction?.docPaths ?? []
  const summaryOverLimit = summaryText.trim().length > MAX_SUMMARY_CHARS
  const visibleDocPaths = docsExpanded ? docPaths : docPaths.slice(0, VISIBLE_DOC_CHIPS)

  const save = async (): Promise<void> => {
    if (!saveGoalDirection || saving || summaryOverLimit) {
      return
    }
    const paths = docPathsText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    const ok = await saveGoalDirection(repo, paths, summaryText.trim())
    if (ok) {
      setEditing(false)
    }
  }

  return (
    <section className="ae-card flex flex-col gap-2 px-4 py-3" data-testid="ae-goals-direction">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-xs font-semibold text-foreground">
          {translate(
            'auto.components.auto-evolve-center.goalsDirection.title',
            'Project direction (Direction / North Star)'
          )}
        </h3>
        <span className="text-[11px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.goalsDirection.updated',
            'Last update: {{age}}',
            { age: direction?.updatedAt ? formatCenterAge(direction.updatedAt, now) : '—' }
          )}
        </span>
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
                disabled={saving || !saveGoalDirection || summaryOverLimit}
              >
                {saving
                  ? translate('auto.components.auto-evolve-center.goals.saving', 'Saving…')
                  : translate(
                      'auto.components.auto-evolve-center.goalsDirection.save',
                      'Save direction'
                    )}
              </Button>
            </>
          ) : (
            <Button type="button" size="xs" variant="ghost" onClick={() => setEditing(true)}>
              {translate(
                'auto.components.auto-evolve-center.goalsDirection.edit',
                'Edit direction'
              )}
            </Button>
          )}
        </span>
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
              rows={10}
              className="resize-y rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 py-1.5 text-[11.5px] text-foreground/90"
            />
            <span
              className={cn(
                'self-end text-[10.5px] tabular-nums',
                summaryOverLimit ? 'text-destructive' : 'text-muted-foreground'
              )}
            >
              {translate(
                'auto.components.auto-evolve-center.goalsDirection.charCount',
                '{{total}} / {{max}}',
                {
                  total: summaryText.length.toLocaleString(),
                  max: MAX_SUMMARY_CHARS.toLocaleString()
                }
              )}
            </span>
            {summaryOverLimit ? (
              <span className="text-[10.5px] text-destructive">
                {translate(
                  'auto.components.auto-evolve-center.goalsDirection.summaryTooLong',
                  'Summary exceeds the {{max}}-character limit.',
                  { max: MAX_SUMMARY_CHARS.toLocaleString() }
                )}
              </span>
            ) : null}
          </label>
          <p className="text-[11px] leading-snug text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.goalsDirection.cacheHint',
              'Stored independently in goals-direction.json: editing the direction never bumps goals.vN and never clears issue judgement caches.'
            )}
          </p>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
            <span>
              {translate(
                'auto.components.auto-evolve-center.goalsDirection.autoRead',
                'Auto-read docs:'
              )}
            </span>
            {docPaths.length > 0 ? (
              <>
                {visibleDocPaths.map((path) => (
                  <span
                    key={path}
                    className="ae-pill ae-pill--neutral ae-pill--xs font-mono"
                    title={path}
                  >
                    {compactDocLabel(path)}
                  </span>
                ))}
                {docPaths.length > VISIBLE_DOC_CHIPS ? (
                  <button
                    type="button"
                    className="ae-pill ae-pill--neutral ae-pill--xs cursor-pointer"
                    onClick={() => setDocsExpanded((value) => !value)}
                  >
                    {docsExpanded
                      ? translate(
                          'auto.components.auto-evolve-center.goalsDirection.collapseSummary',
                          'Collapse'
                        )
                      : translate(
                          'auto.components.auto-evolve-center.goalsDirection.moreDocs',
                          '+{{total}} more',
                          { total: docPaths.length - VISIBLE_DOC_CHIPS }
                        )}
                  </button>
                ) : null}
              </>
            ) : (
              <span className="ae-pill ae-pill--neutral ae-pill--xs">
                {translate(
                  'auto.components.auto-evolve-center.goalsDirection.noDocs',
                  'none configured'
                )}
              </span>
            )}
          </div>
          {summary ? (
            <div
              className={cn(
                'ae-direction-summary rounded-md bg-[var(--ae-surface-inner)] px-3 py-2',
                summaryCollapsible && !summaryExpanded && 'ae-direction-summary--collapsed'
              )}
              data-testid="ae-goals-direction-summary"
            >
              <AutoEvolveMarkdown markdown={summary} breaks testId="ae-goals-direction-markdown" />
            </div>
          ) : (
            <p className="rounded-md bg-[var(--ae-surface-inner)] px-3 py-2 text-[12.5px] leading-snug text-foreground/85">
              {translate(
                'auto.components.auto-evolve-center.goalsDirection.empty',
                'No project direction recorded yet; the Goals planner falls back to issue titles and labels.'
              )}
            </p>
          )}
          {summaryCollapsible ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="self-start"
              onClick={() => setSummaryExpanded((value) => !value)}
            >
              {summaryExpanded
                ? translate(
                    'auto.components.auto-evolve-center.goalsDirection.collapseSummary',
                    'Collapse'
                  )
                : translate(
                    'auto.components.auto-evolve-center.goalsDirection.expandSummary',
                    'Expand full text ({{total}} chars)',
                    { total: summary.length.toLocaleString() }
                  )}
            </Button>
          ) : null}
        </>
      )}
    </section>
  )
}
