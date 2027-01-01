import React from 'react'
import type { RunCatalogueRow } from '@/lib/runs-wire-types'
import type { RuntimeMentoredPair } from '@/lib/mentor-pair-persistence'
import { summarizeMailboxCheckpoints } from '@/lib/run-mailbox-messages'
import { RunBoardPanel, type BoardInspectCall, type BoardObservation } from './RunBoardPanel'
import { boardStatusChipClass, boardStatusLabel } from './board-status-label'
import { RunWorkersPanel, type WorkerListCall } from './RunWorkersPanel'
import { RunMessagesPanel } from './RunMessagesPanel'
import type { RunMailboxState } from './use-run-mailbox'
import type { MentoredPairDirectoryKind } from './use-mentored-pair-directory'
import { InfoHint } from './InfoHint'
import { translate } from '@/i18n/i18n'

/**
 * The selected Run in the detail pane (design §2 of `docs/design/runs-page-ui.md`).
 *
 * The heading states the objective, ID and creation time the catalogue carried. Mentored Runs get a
 * read-only Messages stream parsed from the same `orchestration.inbox` mailbox the pair protocol
 * already writes; Board and Workers remain explicit tabs and keep their own honest empty states.
 *
 * Per-Run stop is not drawn: §4.3 teardown belongs to the Run's lifecycle owner, so this pane says
 * so and leaves the stop route where it belongs — the selected trial, not a Run control that would
 * have to impersonate an owner.
 */
export type RunDetailTab = 'messages' | 'board' | 'workers'

export function RunDetailPane({
  run,
  hostLabel,
  tab,
  onSelectTab,
  observation,
  mailbox,
  pair,
  pairListKind,
  onRefreshMailbox,
  callBoardInspect,
  callWorkerList,
  subscribeBoardRevision,
  onObservation,
  openTerminal
}: {
  run: RunCatalogueRow
  hostLabel: string
  tab: RunDetailTab
  onSelectTab: (tab: RunDetailTab) => void
  /** The Board observation of *this* Run, or `null` when it has not been observed. */
  observation: BoardObservation | null
  mailbox: RunMailboxState
  pair: RuntimeMentoredPair | null
  pairListKind: MentoredPairDirectoryKind
  onRefreshMailbox: () => Promise<void>
  callBoardInspect: BoardInspectCall
  callWorkerList: WorkerListCall
  subscribeBoardRevision: (runId: string, listener: () => void) => () => void
  onObservation: (observation: BoardObservation) => void
  openTerminal: (handle: string) => void
}): React.JSX.Element {
  const [workerCount, setWorkerCount] = React.useState<number | null>(null)
  const progress = React.useMemo(
    () => summarizeMailboxCheckpoints(mailbox.messages, pair, run.id),
    [mailbox.messages, pair, run.id]
  )

  React.useEffect(() => {
    let active = true
    setWorkerCount(null)
    void callWorkerList({ run: run.id, limit: 1 })
      .then((page) => {
        if (active) {
          setWorkerCount(page.page?.total ?? page.workers.length)
        }
      })
      .catch(() => {
        if (active) {
          setWorkerCount(null)
        }
      })
    return () => {
      active = false
    }
  }, [callWorkerList, run.id])

  const messageCountLabel =
    mailbox.observedAt || mailbox.status === 'ready' ? String(mailbox.messages.length) : '—'
  const mailboxObserved = mailbox.observedAt !== null || mailbox.status === 'ready'
  const mailboxMeta = mailboxObserved
    ? translate(
        'components.runs.detail.mailboxMeta',
        '{{value0}} mailbox messages · {{value1}}/{{value2}} checkpoints',
        {
          value0: String(mailbox.messages.length),
          value1: String(progress.passed),
          value2: String(progress.total)
        }
      )
    : mailbox.status === 'error'
      ? translate('components.runs.detail.mailboxFailed', 'Mailbox read failed')
      : pair
        ? translate('components.runs.detail.mailboxLoading', 'Mailbox reading…')
        : translate('components.runs.detail.noMailbox', 'No mailbox observation yet')

  const tabLabel = (value: RunDetailTab): string => {
    if (value === 'messages') {
      return `${translate('components.runs.detail.messages', 'Messages')} (${messageCountLabel})`
    }
    if (value === 'workers') {
      return `${translate('components.runs.detail.workers', 'Workers')} (${workerCount ?? '—'})`
    }
    return observation?.presentation === 'disabled'
      ? translate('components.runs.detail.boardOff', 'Board (OFF)')
      : translate('components.runs.detail.board', 'Board')
  }

  return (
    <div className="space-y-3" data-runs-detail={run.id}>
      <div className="rounded-md border border-border/60 bg-muted/20 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold">
            {run.objective?.trim() || run.id}
          </h2>
          {pair ? (
            <span
              className="shrink-0 rounded border border-ai-action-accent/40 bg-ai-action-accent/10 px-1.5 py-0.5 text-[10.5px] font-medium text-ai-action-accent"
              data-run-pair-badge={pair.status}
            >
              {pair.status === 'active' ? 'Mentored pair · active' : 'Mentored pair · released'}
            </span>
          ) : null}
        </div>
        <p className="truncate font-mono text-[11px] text-muted-foreground">
          {run.id} ·{' '}
          {translate('components.runs.detail.created', 'created {{value0}}', {
            value0: run.created_at ?? '—'
          })}
          {pair ? ` · ${pair.worktreeId}` : ''}
        </p>
        <p className="mt-0.5 truncate text-[10.5px] text-muted-foreground" data-run-mailbox-meta="">
          {mailboxMeta}
          {mailbox.observedAt
            ? ` · ${translate('components.runs.detail.observedAt', 'observed {{value0}}', {
                value0: mailbox.observedAt.slice(11, 19)
              })}`
            : ''}
        </p>
        <p className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
          <span data-run-stop-unavailable="">
            {translate(
              'components.runs.detail.stopUnavailableShort',
              'Per-Run stop is unavailable.'
            )}
          </span>
          <InfoHint
            label={translate('components.runs.detail.stopAbout', 'About stopping a Run')}
            text={translate(
              'components.runs.detail.stopNote',
              'Per-Run stop is unavailable: a Run is stopped by its lifecycle owner. Trial controls remain in the trial view.'
            )}
          />
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label={translate('components.runs.detail.tabs', 'Run detail')}
          className="flex gap-0.5 rounded-md border border-input bg-input/30 p-0.5"
        >
          {(['messages', 'board', 'workers'] as const).map((value) => (
            <button
              key={value}
              id={`runs-tab-${value}`}
              type="button"
              role="tab"
              aria-selected={tab === value}
              aria-controls={`runs-panel-${value}`}
              className={`h-7 rounded-[5px] px-3 text-[12.5px] ${
                tab === value
                  ? 'bg-muted font-medium text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
              onClick={() => onSelectTab(value)}
              data-runs-tab={value}
            >
              {tabLabel(value)}
            </button>
          ))}
        </div>
        {observation ? (
          <span
            className={`rounded-md border px-1.5 py-0.5 text-[11px] ${boardStatusChipClass(observation)}`}
            data-runs-run-board-state={observation.presentation}
          >
            {boardStatusLabel(observation)}
          </span>
        ) : null}
      </div>

      <div
        role="tabpanel"
        id={`runs-panel-${tab}`}
        aria-labelledby={`runs-tab-${tab}`}
        data-runs-tabpanel={tab}
      >
        {tab === 'messages' ? (
          <RunMessagesPanel
            key={`${hostLabel}:${run.id}:messages`}
            runId={run.id}
            mailbox={mailbox}
            pair={pair}
            pairListKind={pairListKind}
            onRefresh={onRefreshMailbox}
            openTerminal={openTerminal}
          />
        ) : tab === 'board' ? (
          <RunBoardPanel
            key={`${hostLabel}:${run.id}:board`}
            runId={run.id}
            callInspect={callBoardInspect}
            subscribeToRevision={subscribeBoardRevision}
            onObservation={onObservation}
          />
        ) : (
          <RunWorkersPanel
            key={`${hostLabel}:${run.id}:workers`}
            runId={run.id}
            callList={callWorkerList}
            onOpenTerminal={openTerminal}
          />
        )}
      </div>
    </div>
  )
}
