import React from 'react'
import type { RuntimeMentoredPair } from '@/lib/mentor-pair-persistence'
import type {
  MailboxCheckpointName,
  MailboxCheckpointProgress,
  MailboxCheckpointStatus
} from '@/lib/run-mailbox-messages'
import type { MentoredPairDirectoryKind } from './use-mentored-pair-directory'
import { translate } from '@/i18n/i18n'

export const MAILBOX_CHECKPOINT_LABELS: Record<MailboxCheckpointName, string> = {
  'plan-gate': 'Plan Gate',
  milestone: 'Milestone',
  'stuck-scope': 'Stuck Scope',
  'pre-delivery': 'Pre-Delivery'
}

function checkpointStatusClass(status: MailboxCheckpointStatus): string {
  if (status === 'go') {
    return 'text-status-success'
  }
  if (status === 'revise' || status === 'pending') {
    return 'text-status-warning'
  }
  if (status === 'stop' || status === 'escalate') {
    return 'text-destructive'
  }
  return 'text-muted-foreground'
}

function statusLabel(status: MailboxCheckpointStatus): string {
  if (status === 'not-triggered') {
    return translate('components.runs.messages.notTriggered', 'not triggered')
  }
  if (status === 'pending') {
    return translate('components.runs.messages.pending', 'pending')
  }
  return status.toUpperCase()
}

function PairEndpoint({
  label,
  role,
  agent,
  model,
  handle,
  status,
  onOpenTerminal
}: {
  label: string
  role: string
  agent: string
  model: string | null
  handle: string
  status: 'active' | 'released'
  onOpenTerminal: (handle: string) => void
}): React.JSX.Element {
  return (
    <div className="rounded-md border border-border/60 px-2 py-1.5" data-pair-endpoint={role}>
      <div className="flex items-center gap-1.5">
        <span className="text-[11.5px] font-medium">{label}</span>
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground">{role}</span>
        <span
          className={`ml-auto rounded border px-1 text-[10px] ${
            status === 'active'
              ? 'border-status-success-border bg-status-success-background text-status-success'
              : 'border-border/60 text-muted-foreground'
          }`}
        >
          {status}
        </span>
      </div>
      <p className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground" title={handle}>
        {handle}
      </p>
      <p className="truncate text-[10.5px] text-muted-foreground">
        {agent}
        {model ? ` · ${model}` : ''}
      </p>
      <button
        type="button"
        className="mt-1 h-6 rounded border border-border/60 px-1.5 text-[10.5px] hover:bg-muted/40"
        onClick={() => onOpenTerminal(handle)}
      >
        {translate('components.runs.messages.openPane', 'Open pane ↗')}
      </button>
    </div>
  )
}

export function RunPairCheckpointsDrawer({
  progress,
  pair,
  pairListKind,
  onCollapse,
  openTerminal
}: {
  progress: MailboxCheckpointProgress
  pair: RuntimeMentoredPair | null
  pairListKind: MentoredPairDirectoryKind
  onCollapse: () => void
  openTerminal: (handle: string) => void
}): React.JSX.Element {
  return (
    <aside
      className="w-full shrink-0 space-y-2 rounded-md border border-border/60 bg-muted/20 p-2 @[46rem]/runs-page:w-[280px]"
      aria-label={translate('components.runs.messages.pairDrawer', 'Pair and checkpoints')}
      data-pair-checkpoints-drawer=""
    >
      <div className="flex items-center gap-2">
        <h3 className="text-[12px] font-semibold">
          {translate('components.runs.messages.pairTitle', 'Pair & Checkpoints')}
        </h3>
        <button
          type="button"
          className="ml-auto h-6 rounded border border-border/60 px-1.5 text-[10.5px] text-muted-foreground hover:bg-muted/40"
          onClick={onCollapse}
          data-pair-drawer-collapse=""
        >
          {translate('components.runs.messages.collapse', 'Collapse')}
        </button>
      </div>
      <p className="text-[11px] text-muted-foreground" data-pair-progress="">
        {translate(
          'components.runs.messages.progress',
          '{{value0}}/{{value1}} checkpoints passed',
          {
            value0: String(progress.passed),
            value1: String(progress.total)
          }
        )}
        {progress.reviseCount > 0
          ? ` · ${translate('components.runs.messages.revises', '{{value0}} revise', {
              value0: String(progress.reviseCount)
            })}`
          : ''}
      </p>
      <ul className="space-y-1" data-checkpoint-summary="">
        {progress.summaries.map((summary) => (
          <li
            key={summary.name}
            className="flex items-center gap-1.5 rounded border border-border/50 bg-background/60 px-1.5 py-1 text-[11px]"
            data-checkpoint-status={summary.name}
          >
            <span className="w-4 shrink-0 tabular-nums text-muted-foreground">
              {summary.ordinal}
            </span>
            <span className="min-w-0 flex-1 truncate">
              {MAILBOX_CHECKPOINT_LABELS[summary.name]}
            </span>
            <span
              className={`shrink-0 text-[10px] font-medium ${checkpointStatusClass(summary.status)}`}
            >
              {statusLabel(summary.status)}
              {summary.rounds > 0 ? ` · ${summary.rounds}` : ''}
            </span>
          </li>
        ))}
      </ul>
      {pair ? (
        <div className="space-y-1.5" data-pair-endpoints="">
          <PairEndpoint
            label={translate('components.runs.messages.worker', 'Worker (Single Writer)')}
            role="worker"
            agent={pair.workerAgent}
            model={null}
            handle={pair.worker.handle}
            status={pair.status}
            onOpenTerminal={openTerminal}
          />
          <PairEndpoint
            label={translate('components.runs.messages.mentor', 'Mentor (Read-Only)')}
            role="mentor"
            agent={pair.mentorAgent}
            model={pair.mentorModel}
            handle={pair.mentor.handle}
            status={pair.status}
            onOpenTerminal={openTerminal}
          />
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">
          {pairListKind === 'ok'
            ? translate(
                'components.runs.messages.noPair',
                'No mentored pair is recorded for this Run.'
              )
            : pairListKind === 'unsupported'
              ? translate(
                  'components.runs.messages.pairUnsupported',
                  'This host does not report mentored-pair records.'
                )
              : pairListKind === 'unavailable'
                ? translate(
                    'components.runs.messages.pairUnavailable',
                    'Mentored-pair records are unavailable on this host.'
                  )
                : translate(
                    'components.runs.messages.pairLoading',
                    'Mentored-pair records are still loading.'
                  )}
        </p>
      )}
      <p
        className="border-t border-border/60 pt-1.5 text-[10.5px] leading-4 text-muted-foreground"
        data-protocol-truth=""
      >
        {translate(
          'components.runs.messages.protocolTruth',
          'Protocol truth: checkpoints are mailbox messages parsed read-only. Verdicts carry no delivery authority.'
        )}
      </p>
    </aside>
  )
}
