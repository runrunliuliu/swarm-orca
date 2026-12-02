import React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import { TaskWorkbenchSectionHeading } from './task-workbench-section-heading'
import type {
  TaskWorkbenchRetrospectiveFinding,
  TaskWorkbenchRetrospectiveRow,
  TaskWorkbenchRetrospectiveState,
  TaskWorkbenchRetrospectiveView,
  TaskWorkbenchRetrospectiveWaste,
  TaskWorkbenchView
} from './task-workbench-view'

/**
 * The fifth workbench face: what `issue-retrospective` found (README §7.14.1,
 * §7.14.3–§7.14.4; issue #124).
 *
 * Why its own face instead of rows in the facts strip: one task can carry N
 * attempts (the index appends, a retry never overwrites), a row opens a third
 * level, and the six states each need their own sentence — a strip of single
 * facts cannot say that (§7.14.1).
 *
 * What this file must not do: read `report.md`, recompute a digest, jump into a
 * transcript, or offer any action. `not_applied: true` is enforced upstream, so
 * a proposal here is read-only text; there is no Apply, no "create issue" and no
 * edit action anywhere in this face (§7.14.4, §7.14.7).
 *
 * An absent figure stays absent: a row with no `completeness.gaps` list prints a
 * word, not `0 gaps`, and an untimed cost (`kind: coverage` / `authority`) prints
 * `impact` + `basis` with no seconds at all — the false zero §7.14.3 forbids.
 */

const keys = (key: string): string => `auto.components.TaskWorkbenchRetrospective.${key}`

/** A figure nobody measured is a dash, never `0` (README §7.5, §7.14.3). */
const ABSENT = '—'

const SURFACE =
  'flex flex-col divide-y divide-border/50 overflow-hidden rounded-lg bg-card/40 ring-1 ring-inset ring-border/60'

/** Every state but `archived` prints a word; `archived` speaks through the main
 *  process' answer sentence and the attempt rows themselves. */
const STATE_WORD: Record<
  Exclude<TaskWorkbenchRetrospectiveState, 'archived'>,
  { key: string; fallback: string }
> = {
  unknown: { key: 'notRun', fallback: 'Not run' },
  unverified: { key: 'unverified', fallback: 'Unverified' },
  none: { key: 'none', fallback: 'none' },
  disabled: { key: 'disabled', fallback: 'Not enabled' },
  remote: { key: 'remote', fallback: 'Remote host' }
}

function unknownWord(): string {
  return translate(keys('unknown'), 'unknown')
}

/** The main process' sentence is printed verbatim (`none` builds its own from the
 *  declaration, because the word above already says `none`). */
function stateSentence(retrospective: TaskWorkbenchRetrospectiveView): string | null {
  if (retrospective.state === 'none') {
    const reason = retrospective.noneReasons.at(-1)
    return reason === undefined ? null : `(${reason})`
  }
  return retrospective.answer.trim().length === 0 ? null : retrospective.answer
}

function StateLine({
  retrospective
}: {
  retrospective: TaskWorkbenchRetrospectiveView
}): React.JSX.Element {
  const word = retrospective.state === 'archived' ? null : STATE_WORD[retrospective.state]
  const sentence = stateSentence(retrospective)
  return (
    <p
      data-testid="task-workbench-retrospective-state"
      data-wb-state={retrospective.state}
      className="flex min-w-0 flex-wrap items-baseline gap-x-2 px-3 py-2 text-[12px]"
    >
      {word === null ? null : (
        <span className="shrink-0 font-medium">{translate(keys(word.key), word.fallback)}</span>
      )}
      {sentence === null ? null : <span className="min-w-0 text-muted-foreground">{sentence}</span>}
    </p>
  )
}

function RowFact({
  testId,
  label,
  value,
  state
}: {
  testId: string
  label: string
  value: string
  state: string
}): React.JSX.Element {
  return (
    <span data-testid={testId} data-wb-value={state} className="flex shrink-0 items-baseline gap-1">
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums">{value}</span>
    </span>
  )
}

function AttemptRow({ row }: { row: TaskWorkbenchRetrospectiveRow }): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const verified = row.state === 'ok'
  // A `partial` row states gaps without findings, and the gaps' own text lives in
  // the detail (§7.14.3), so the control cannot be gated on findings alone.
  const canOpen = verified && (row.findings.length > 0 || row.gaps.length > 0)
  return (
    <div
      data-testid="task-workbench-retrospective-row"
      data-wb-row-state={row.state}
      data-wb-line={row.key}
      className="flex flex-col gap-1 px-3 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-[12px]">
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {row.generatedAt ?? row.recordedAt ?? ABSENT}
        </span>
        {row.attempt === null ? null : (
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {row.attempt}
          </span>
        )}
        {verified ? (
          <>
            <RowFact
              testId="task-workbench-retrospective-row-verdict"
              label={translate(keys('verdict'), 'verdict')}
              value={row.verdict ?? unknownWord()}
              state={row.verdict ?? 'unknown'}
            />
            <RowFact
              testId="task-workbench-retrospective-row-findings-count"
              label={translate(keys('findings'), 'findings')}
              value={row.findingsCount === null ? unknownWord() : String(row.findingsCount)}
              state={row.findingsCount === null ? 'unknown' : String(row.findingsCount)}
            />
            {row.highestSeverity === null ? null : (
              <RowFact
                testId="task-workbench-retrospective-row-severity"
                label={translate(keys('severity'), 'severity')}
                value={row.highestSeverity}
                state={row.highestSeverity}
              />
            )}
            {/* `partial` never prints without its gap count (§7.14.3): the verdict
                alone would be a second, softer claim than the report made. */}
            {row.gapsCount === null ? null : (
              <RowFact
                testId="task-workbench-retrospective-gaps"
                label={translate(keys('gaps'), 'gaps')}
                value={String(row.gapsCount)}
                state={String(row.gapsCount)}
              />
            )}
          </>
        ) : (
          <span className="min-w-0 flex-1 text-muted-foreground">
            {translate(keys('unverified'), 'Unverified')} · {row.state}
            {row.reasons.length === 0 ? '' : ` · ${row.reasons.join('; ')}`}
          </span>
        )}
      </div>

      {canOpen ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          data-testid="task-workbench-retrospective-detail-toggle"
          className="w-fit shrink-0"
        >
          <span className="text-muted-foreground">{translate(keys('detail'), 'Detail')}</span>
          <ChevronDown
            aria-hidden="true"
            className={cn('size-3.5 transition-transform', open && 'rotate-180')}
          />
        </Button>
      ) : null}

      {canOpen && open ? (
        <div data-testid="task-workbench-retrospective-detail" className="flex flex-col gap-2">
          {row.gaps.length === 0 ? null : (
            <div
              data-testid="task-workbench-retrospective-detail-gaps"
              className="min-w-0 text-[12px]"
            >
              <span className="text-muted-foreground">{translate(keys('gaps'), 'gaps')}</span>
              <ul className="flex flex-col">
                {row.gaps.map((gap) => (
                  <li
                    key={gap}
                    data-testid="task-workbench-retrospective-detail-gap"
                    className="min-w-0 break-all text-muted-foreground"
                  >
                    {gap}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {row.findings.map((finding, index) => (
            <Finding key={`${row.key}:${String(index)}`} finding={finding} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function Waste({ waste }: { waste: TaskWorkbenchRetrospectiveWaste }): React.JSX.Element {
  if (waste.kind === 'impact') {
    return (
      <p
        data-testid="task-workbench-retrospective-finding-waste"
        data-wb-waste-kind="impact"
        className="flex min-w-0 flex-col gap-0.5 text-[12px]"
      >
        <span>
          <span className="text-muted-foreground">{translate(keys('impact'), 'Impact')}: </span>
          {waste.impact}
        </span>
        <span>
          <span className="text-muted-foreground">{translate(keys('basis'), 'Basis')}: </span>
          {waste.basis}
        </span>
      </p>
    )
  }
  return (
    <p
      data-testid="task-workbench-retrospective-finding-waste"
      data-wb-waste-kind="time"
      data-wb-turns={waste.turns === null ? 'unknown' : String(waste.turns)}
      data-wb-wall-seconds={waste.wallSeconds === null ? 'unknown' : String(waste.wallSeconds)}
      className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12px]"
    >
      <span className="text-muted-foreground">{translate(keys('waste'), 'Waste')}</span>
      <span>
        {translate(keys('turns'), 'turns')}: {waste.turns === null ? ABSENT : String(waste.turns)}
      </span>
      <span>
        {translate(keys('wallSeconds'), 'wall')}:{' '}
        {waste.wallSeconds === null ? ABSENT : `${String(waste.wallSeconds)} s`}
      </span>
    </p>
  )
}

function Finding({ finding }: { finding: TaskWorkbenchRetrospectiveFinding }): React.JSX.Element {
  return (
    <div
      data-testid="task-workbench-retrospective-finding"
      data-wb-severity={finding.severity}
      data-wb-dimension={finding.dimension}
      data-wb-category={finding.category}
      className="flex flex-col gap-1 py-1 pl-3"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-[12px]">
        <span
          data-testid="task-workbench-retrospective-finding-severity"
          data-wb-value={finding.severity}
          title={translate(keys('severity'), 'severity')}
          className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] text-muted-foreground ring-1 ring-inset ring-border/60"
        >
          {finding.severity}
        </span>
        <span
          data-testid="task-workbench-retrospective-finding-dimension"
          data-wb-value={finding.dimension}
          title={translate(keys('dimension'), 'dimension')}
          className="shrink-0 text-[11px] text-muted-foreground"
        >
          {finding.dimension}
        </span>
        <span
          data-testid="task-workbench-retrospective-finding-category"
          data-wb-value={finding.category}
          title={translate(keys('category'), 'category')}
          className="shrink-0 text-[11px] text-muted-foreground"
        >
          {finding.category}
        </span>
        <span data-testid="task-workbench-retrospective-finding-title" className="min-w-0 flex-1">
          {finding.title}
        </span>
      </div>
      <p className="min-w-0 text-[12px]">
        <span className="text-muted-foreground">
          {translate(keys('rootCause'), 'Root cause')}:{' '}
        </span>
        <span data-testid="task-workbench-retrospective-finding-root-cause">
          {finding.rootCause}
        </span>
      </p>
      {finding.waste === null ? null : <Waste waste={finding.waste} />}
      {finding.proposal === null ? null : (
        <div
          data-testid="task-workbench-retrospective-finding-proposal"
          className="flex min-w-0 flex-col gap-0.5 text-[12px]"
        >
          <span>
            <span className="text-muted-foreground">
              {translate(keys('targetPath'), 'Target')}:{' '}
            </span>
            {finding.proposal.targetPath}
          </span>
          <span>
            <span className="text-muted-foreground">
              {translate(keys('changeSummary'), 'Change')}:{' '}
            </span>
            {finding.proposal.changeSummary}
          </span>
          <span>
            <span className="text-muted-foreground">
              {translate(keys('verificationMetric'), 'Verification')}:{' '}
            </span>
            {finding.proposal.verificationMetric}
          </span>
        </div>
      )}
      {finding.evidencePointers.length === 0 ? null : (
        <div
          data-testid="task-workbench-retrospective-finding-evidence"
          className="min-w-0 text-[12px]"
        >
          <span className="text-muted-foreground">{translate(keys('evidence'), 'Evidence')}</span>
          <ul className="flex flex-col">
            {finding.evidencePointers.map((pointer) => (
              <li key={pointer} className="min-w-0 break-all text-muted-foreground">
                {pointer}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/**
 * Mounted by the panel after the facts strip; it returns `null` when the view
 * carries no retrospective data at all, so a fixture built before the channel
 * renders exactly as it did (§7.14.6).
 */
export function TaskWorkbenchRetrospective({
  view
}: {
  view: TaskWorkbenchView
}): React.JSX.Element | null {
  useTranslation()
  const retrospective = view.retrospective
  if (retrospective === undefined) {
    return null
  }
  // The attempt count only prints when there is one: `0 attempts` above an
  // unreadable index would be a measured zero nobody measured.
  // Why `Attempts <n>` instead of `<n> attempts`: one attempt rendered as
  // `1 attempts`, and a count phrase with the number first stays correct for
  // every plural form in all six catalogs without duplicating the copy.
  const count =
    retrospective.rows.length === 0
      ? undefined
      : translate(keys('attempts'), 'Attempts {{value0}}', {
          value0: String(retrospective.rows.length)
        })
  return (
    <section
      data-testid="task-workbench-retrospective"
      data-wb-state={retrospective.state}
      className="flex flex-col gap-2"
    >
      <TaskWorkbenchSectionHeading
        label={translate(keys('title'), 'Retrospective')}
        count={count}
      />
      <div className={SURFACE}>
        <StateLine retrospective={retrospective} />
        {retrospective.rows.map((row) => (
          <AttemptRow key={row.key} row={row} />
        ))}
        {retrospective.skippedLines.length === 0 ? null : (
          <p
            data-testid="task-workbench-retrospective-skipped"
            className="min-w-0 px-3 py-2 text-[12px] text-muted-foreground"
          >
            {translate(keys('skipped'), 'Skipped index line(s)')}:{' '}
            {retrospective.skippedLines.join(', ')}
          </p>
        )}
        {retrospective.tailIncomplete ? (
          <p
            data-testid="task-workbench-retrospective-tail-incomplete"
            className="min-w-0 px-3 py-2 text-[12px] text-muted-foreground"
          >
            {translate(
              keys('tailIncomplete'),
              'The index tail is incomplete, so a later attempt may be missing.'
            )}
          </p>
        ) : null}
      </div>
    </section>
  )
}
