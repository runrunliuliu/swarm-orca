import React from 'react'
import type { RuntimeMentoredPair } from '@/lib/mentor-pair-persistence'
import {
  mailboxMessageViews,
  summarizeMailboxCheckpoints,
  type MailboxCheckpointName,
  type MailboxMessageView
} from '@/lib/run-mailbox-messages'
import type { RunMailboxState } from './use-run-mailbox'
import type { MentoredPairDirectoryKind } from './use-mentored-pair-directory'
import { MAILBOX_CHECKPOINT_LABELS, RunPairCheckpointsDrawer } from './run-pair-checkpoints-drawer'
import { translate } from '@/i18n/i18n'

function verdictBadgeClass(verdict: NonNullable<MailboxMessageView['verdict']>): string {
  if (verdict === 'go') {
    return 'border-status-success-border bg-status-success-background text-status-success'
  }
  if (verdict === 'revise') {
    return 'border-status-warning-border bg-status-warning-background text-status-warning'
  }
  return 'border-destructive/40 bg-destructive/10 text-destructive'
}

function roleAvatarClass(role: MailboxMessageView['role']): string {
  if (role === 'worker') {
    return 'border-usage-input/40 bg-usage-input/10 text-usage-input'
  }
  if (role === 'mentor') {
    return 'border-ai-action-accent/40 bg-ai-action-accent/10 text-ai-action-accent'
  }
  return 'border-border/60 bg-muted/40 text-muted-foreground'
}

function roleAvatarLabel(role: MailboxMessageView['role']): string {
  if (role === 'worker') {
    return 'WK'
  }
  if (role === 'mentor') {
    return 'MT'
  }
  if (role === 'run') {
    return 'RN'
  }
  return '·'
}

function messageCardClass(view: MailboxMessageView): string {
  const base = 'rounded-md border px-2.5 py-2'
  if (view.releaseNotice) {
    return `${base} border-dashed border-border/60 bg-muted/20`
  }
  if (view.verdict === 'go') {
    return `${base} border-status-success-border bg-status-success-background`
  }
  if (view.verdict === 'revise') {
    return `${base} border-status-warning-border bg-status-warning-background`
  }
  if (view.verdict === 'stop' || view.verdict === 'escalate') {
    return `${base} border-destructive/40 bg-destructive/5`
  }
  return `${base} border-border/60 bg-card/60`
}

function MailboxMessageCard({
  view,
  open,
  onTogglePayload
}: {
  view: MailboxMessageView
  open: boolean
  onTogglePayload: () => void
}): React.JSX.Element {
  const { message } = view
  if (view.releaseNotice) {
    return (
      <li
        className={messageCardClass(view)}
        data-mailbox-message={message.id}
        data-mailbox-role={view.role}
        data-mailbox-release=""
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 rounded border border-border/60 px-1 py-px text-[10px] text-muted-foreground">
            release
          </span>
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground">
            {view.headline}
          </span>
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
            {message.createdAt || '—'}
          </span>
        </div>
      </li>
    )
  }
  return (
    <li
      className={messageCardClass(view)}
      data-mailbox-message={message.id}
      data-mailbox-role={view.role}
      data-mailbox-checkpoint={view.checkpoint ?? ''}
      data-mailbox-verdict={view.verdict ?? ''}
    >
      <div className="flex min-w-0 items-start gap-2">
        <span
          className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold ${roleAvatarClass(view.role)}`}
          aria-hidden="true"
        >
          {roleAvatarLabel(view.role)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
            <span className="text-[12px] font-medium">{view.authorLabel}</span>
            <span className="text-[10.5px] text-muted-foreground">→ {view.recipientLabel}</span>
            <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">
              {message.createdAt || '—'}
            </span>
          </div>
          <p className="mt-0.5 text-[12.5px] leading-5">{view.headline}</p>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {view.checkpoint ? (
              <span className="rounded border border-border/60 px-1 py-px text-[10px] text-muted-foreground">
                {MAILBOX_CHECKPOINT_LABELS[view.checkpoint]}
                {view.round !== null ? ` · round ${view.round}` : ''}
              </span>
            ) : null}
            {view.verdict ? (
              <span
                className={`rounded border px-1 py-px text-[10px] font-semibold ${verdictBadgeClass(view.verdict)}`}
                data-mailbox-verdict-badge={view.verdict}
              >
                VERDICT {view.verdict.toUpperCase()}
              </span>
            ) : null}
          </div>
          {!view.collapsePayload && view.detailRest ? (
            <pre className="mt-1.5 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border border-border/50 bg-muted/30 p-2 font-mono text-[10.5px] leading-4 text-muted-foreground scrollbar-sleek">
              {view.detailRest}
            </pre>
          ) : null}
          {view.collapsePayload || open ? (
            <div className="mt-1.5">
              {view.collapsePayload ? (
                <button
                  type="button"
                  className="h-6 rounded border border-border/60 px-1.5 text-[10.5px] text-muted-foreground hover:bg-muted/40"
                  aria-expanded={open}
                  onClick={onTogglePayload}
                  data-mailbox-payload-toggle={message.id}
                >
                  {open
                    ? translate('components.runs.messages.hidePayload', '▾ Hide payload')
                    : translate(
                        'components.runs.messages.showPayload',
                        '▸ Show payload ({{value0}} B)',
                        {
                          value0: String(view.payloadBytes)
                        }
                      )}
                </button>
              ) : null}
              {open || !view.collapsePayload ? (
                <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border border-border/50 bg-muted/30 p-2 font-mono text-[10.5px] leading-4 text-muted-foreground scrollbar-sleek">
                  {view.payload}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </li>
  )
}

export function RunMessagesPanel({
  runId,
  mailbox,
  pair,
  pairListKind,
  onRefresh,
  openTerminal
}: {
  runId: string
  mailbox: RunMailboxState
  pair: RuntimeMentoredPair | null
  pairListKind: MentoredPairDirectoryKind
  onRefresh: () => Promise<void>
  openTerminal: (handle: string) => void
}): React.JSX.Element {
  const [openPayloads, setOpenPayloads] = React.useState<ReadonlySet<string>>(new Set())
  const [drawerOpen, setDrawerOpen] = React.useState(true)
  const views = React.useMemo(
    () => mailboxMessageViews(mailbox.messages, pair, runId),
    [mailbox.messages, pair, runId]
  )
  const progress = React.useMemo(
    () => summarizeMailboxCheckpoints(mailbox.messages, pair, runId),
    [mailbox.messages, pair, runId]
  )
  const showDrawer =
    pair !== null || progress.summaries.some((summary) => summary.status !== 'not-triggered')

  const togglePayload = (id: string): void => {
    setOpenPayloads((current) => {
      const next = new Set(current)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  let previousCheckpoint: MailboxCheckpointName | null = null

  return (
    <div className="flex flex-col gap-3" data-run-messages-panel={runId}>
      <div className="flex flex-col gap-3 @[46rem]/runs-page:flex-row">
        <section
          className="min-w-0 flex-1 space-y-2"
          aria-label={translate('components.runs.messages.stream', 'Mailbox stream')}
        >
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
              {translate('components.runs.messages.title', 'Mailbox stream')}
            </h3>
            <span className="text-[11px] text-muted-foreground">
              {mailbox.status === 'loading' && mailbox.messages.length === 0
                ? translate('components.runs.messages.loading', 'reading orchestration.inbox…')
                : translate('components.runs.messages.count', '{{value0}} messages', {
                    value0: String(mailbox.messages.length)
                  })}
            </span>
            {mailbox.observedAt ? (
              <span className="text-[10.5px] text-muted-foreground">
                {translate('components.runs.messages.observed', 'observed {{value0}}', {
                  value0: mailbox.observedAt.slice(11, 19)
                })}
              </span>
            ) : null}
            <button
              type="button"
              className="ml-auto h-6 rounded-md border border-border/60 px-1.5 text-[11px] hover:bg-muted/40"
              onClick={() => void onRefresh()}
              data-mailbox-refresh=""
            >
              {translate('components.runs.messages.refresh', 'Refresh')}
            </button>
          </div>
          {mailbox.status === 'error' ? (
            <p
              className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive"
              data-mailbox-error=""
            >
              {translate(
                'components.runs.messages.failed',
                'Could not read the mailbox ({{value0}}).',
                {
                  value0: mailbox.error ?? 'unknown'
                }
              )}
              {mailbox.stale
                ? ` ${translate('components.runs.messages.stale', 'Rows below are the last reply and may be stale.')}`
                : ''}
            </p>
          ) : null}
          {views.length === 0 && mailbox.status !== 'loading' ? (
            <p
              className="rounded-md border border-border/60 bg-muted/20 px-3 py-4 text-[12px] text-muted-foreground"
              data-mailbox-empty=""
            >
              {pair
                ? translate(
                    'components.runs.messages.emptyPair',
                    'No mailbox messages are recorded for this pair Run yet. The pair record below is the durable fact.'
                  )
                : translate(
                    'components.runs.messages.empty',
                    'No mailbox messages are recorded for this Run.'
                  )}
            </p>
          ) : (
            <ol className="space-y-2" data-mailbox-stream="">
              {views.map((view) => {
                const divider =
                  view.checkpoint && view.checkpoint !== previousCheckpoint ? view.checkpoint : null
                previousCheckpoint = view.checkpoint ?? previousCheckpoint
                return (
                  <React.Fragment key={view.message.id}>
                    {divider ? (
                      <li
                        className="flex items-center gap-2 pt-1 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground"
                        data-mailbox-checkpoint-divider={divider}
                      >
                        <span className="h-px flex-1 bg-border/60" />
                        {translate(
                          'components.runs.messages.checkpointDivider',
                          'Checkpoint {{value0}} · {{value1}}',
                          {
                            value0: String(
                              progress.summaries.find((summary) => summary.name === divider)
                                ?.ordinal ?? ''
                            ),
                            value1: MAILBOX_CHECKPOINT_LABELS[divider]
                          }
                        )}
                        <span className="h-px flex-1 bg-border/60" />
                      </li>
                    ) : null}
                    <MailboxMessageCard
                      view={view}
                      open={openPayloads.has(view.message.id)}
                      onTogglePayload={() => togglePayload(view.message.id)}
                    />
                  </React.Fragment>
                )
              })}
            </ol>
          )}
        </section>

        {showDrawer && drawerOpen ? (
          <RunPairCheckpointsDrawer
            progress={progress}
            pair={pair}
            pairListKind={pairListKind}
            onCollapse={() => setDrawerOpen(false)}
            openTerminal={openTerminal}
          />
        ) : showDrawer ? (
          <button
            type="button"
            className="h-7 self-start rounded-md border border-border/60 px-2 text-[11px] text-muted-foreground hover:bg-muted/40"
            onClick={() => setDrawerOpen(true)}
            data-pair-drawer-open=""
          >
            {translate('components.runs.messages.pairInfo', 'Pair & Checkpoints')}
          </button>
        ) : null}
      </div>
      <footer
        className="border-t border-border/60 pt-2 text-[10.5px] leading-4 text-muted-foreground"
        data-readonly-footer=""
      >
        {translate(
          'components.runs.messages.readonlyFooter',
          'Read-only observation surface · Source: native mailbox (orchestration.inbox) · Mentor holds zero write authority'
        )}
      </footer>
    </div>
  )
}
