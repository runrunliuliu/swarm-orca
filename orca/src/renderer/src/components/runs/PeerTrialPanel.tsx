import React from 'react'
import type { PeerTrialStatusResult } from '../../../../shared/peer-trial'
import type { PeerTrialEntry } from '@/lib/peer-trial-entries'
import {
  formatObservedAt,
  peerTrialHeadline,
  plannedCount,
  type PeerTrialTone
} from '@/lib/peer-runs-projection'
import { InfoHint } from './InfoHint'
import { translate } from '@/i18n/i18n'

/**
 * One trial's header: the bridge/Runner projection, the plan's counts, and the one stop route the
 * UI is allowed to use (D6, #141; M0 §8).
 *
 * The three authorities are shown as three facts with their own source and observation time — the
 * launch record, the observed scheduler process and the Runner journal. `Stop trial` calls
 * `peerStop`, which only *accepts*: the label stays `stop requested` until `peerStatus` reports
 * quiescence, and a missing journal is `unknown`, never `stopped`.
 *
 * The header keeps only live state and the plan's counts. The identifiers, host paths and the
 * scheduler/journal/evaluator observations are diagnostics: they live in the collapsed
 * `Details & diagnostics` disclosure, and the static note about what `Stop trial` does is a tooltip
 * on the control (#204, design §2.2).
 */

export type PeerTrialStopCall = (
  launchId: string,
  reason: string
) => Promise<{ ok: true } | { ok: false; message: string }>

// Theme tokens only: a tone is an existing status/neutral role, not a new palette entry.
const TONE_CLASS: Record<PeerTrialTone, string> = {
  live: 'border-status-success-border bg-status-success-background text-status-success',
  pending: 'border-status-warning-border bg-status-warning-background text-status-warning',
  stopped: 'border-border/60 bg-muted/30 text-muted-foreground',
  failed: 'border-destructive/40 bg-destructive/5 text-destructive',
  unknown: 'border-status-warning-border bg-status-warning-background text-status-warning'
}

export function PeerTrialPanel({
  receipt,
  status,
  failure,
  reload,
  callStop
}: {
  receipt: PeerTrialEntry
  status: PeerTrialStatusResult | null
  failure: string | null
  reload: () => Promise<void>
  callStop: PeerTrialStopCall
}): React.JSX.Element {
  const [asking, setAsking] = React.useState(false)
  const [reason, setReason] = React.useState('')
  const [stopping, setStopping] = React.useState(false)
  const [stopMessage, setStopMessage] = React.useState<string | null>(null)

  const headline = status ? peerTrialHeadline(status) : null
  const toneClass = headline ? TONE_CLASS[headline.tone] : TONE_CLASS.unknown
  const counts = status?.counts ?? null
  const unknown = translate('components.runs.trial.unknownValue', 'unknown')

  const submitStop = React.useCallback(async () => {
    if (stopping) {
      return
    }
    setStopping(true)
    try {
      const result = await callStop(receipt.launchId, reason)
      if (!result.ok) {
        setStopMessage(result.message)
        return
      }
      setStopMessage(
        translate(
          'components.runs.trial.stopAccepted',
          'Stop accepted. The trial is stopping; quiescence has to be observed here, not assumed.'
        )
      )
      setAsking(false)
      setReason('')
      await reload()
    } finally {
      setStopping(false)
    }
  }, [callStop, reload, reason, receipt.launchId, stopping])

  // Label over value, so the numbers scan as a column block instead of stretching across the pane
  // with dead space between each label and its figure.
  const countText = (key: keyof NonNullable<PeerTrialStatusResult['counts']>): string => {
    const value = plannedCount(counts, key)
    return value === null ? unknown : String(value)
  }
  const cells: [string, string][] = [
    [translate('components.runs.trial.peers', 'Peers'), countText('peers')],
    [translate('components.runs.trial.runs', 'Runs'), countText('runs')],
    [translate('components.runs.trial.worktrees', 'Worktrees'), countText('worktrees')],
    [translate('components.runs.trial.workers', 'Workers'), `≤ ${countText('workerLimit')}`],
    [translate('components.runs.trial.controllers', 'Controllers'), countText('controllerCapacity')],
    [
      translate('components.runs.trial.controllerLimit', 'Controller limit'),
      countText('controllerLimit')
    ]
  ]

  return (
    <section
      className={`space-y-2 rounded-md border px-3 py-2 ${toneClass}`}
      data-peer-trial-panel={receipt.launchId}
      data-peer-trial-tone={headline?.tone ?? 'unknown'}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[13px] font-semibold">
          {headline
            ? headline.label
            : translate('components.runs.trial.unknown', 'Trial state unknown')}
        </span>
        <span className="min-w-0 truncate text-[12px]">{receipt.trialId}</span>
        <span
          className="shrink-0 rounded border border-border/60 px-1 text-[10.5px]"
          title={translate(
            'components.runs.trial.boardConfiguration',
            'Recorded launch configuration, not current Board access.'
          )}
        >
          {receipt.boardEnabled
            ? translate('components.runs.trial.boardOn', 'Board ON')
            : translate('components.runs.trial.boardOff', 'Board OFF')}
        </span>
        <InfoHint
          label={translate('components.runs.trial.boardConfigurationAbout', 'About the Board badge')}
          text={translate(
            'components.runs.trial.boardConfiguration',
            'Recorded launch configuration, not current Board access.'
          )}
        />
      </div>

      <p className="text-[12px] text-foreground/80" data-peer-trial-detail="">
        {headline?.detail ??
          translate('components.runs.trial.loading', 'Reading the trial projection…')}
      </p>
      {failure ? (
        <p className="text-[12px] text-destructive">
          {translate(
            'components.runs.trial.stale',
            'The host did not answer ({{value0}}). What is shown is the last projection and may be stale.',
            { value0: failure }
          )}
        </p>
      ) : null}

      {/* The tiles wrap against the panel's own width, not the viewport's: this header is drawn in
          the Runs detail pane, which is routinely narrower than `md`. */}
      <div className="@container/peer-counts min-w-0">
        <dl
          className="grid grid-cols-3 gap-1.5 @[34rem]/peer-counts:grid-cols-6"
          data-peer-trial-counts=""
        >
          {cells.map(([label, value]) => (
            <div
              key={label}
              className="min-w-0 rounded-md border border-border/50 bg-background/40 px-1.5 py-1"
            >
              <dt className="truncate text-[10px] uppercase tracking-wide opacity-70">{label}</dt>
              <dd className="text-[12px] tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </div>

      <details
        className="rounded-md border border-border/50 bg-background/40 px-2 py-1 text-[11px]"
        data-peer-trial-details=""
      >
        <summary className="cursor-pointer select-none opacity-80">
          {translate('components.runs.trial.details', 'Details & diagnostics')}
        </summary>
        <dl className="mt-1 grid gap-x-4 gap-y-0.5 @[34rem]/peer-counts:grid-cols-2">
          <div className="flex min-w-0 gap-1">
            <dt className="shrink-0 opacity-70">
              {translate('components.runs.trial.launchLabel', 'launch')}
            </dt>
            <dd className="min-w-0 break-all font-mono">{receipt.launchId}</dd>
          </div>
          <div className="flex min-w-0 gap-1">
            <dt className="shrink-0 opacity-70">
              {translate('components.runs.trial.planShaLabel', 'plan')}
            </dt>
            <dd className="min-w-0 break-all font-mono">{receipt.planSha256}</dd>
          </div>
          <div className="min-w-0">
            <dd className="break-words">
              {translate('components.runs.trial.scheduler', 'scheduler {{value0}}', {
                value0: status?.projection.scheduler.state ?? 'unknown'
              })}{' '}
              · {formatObservedAt(status?.projection.scheduler.observedAt)}
            </dd>
          </div>
          <div className="min-w-0">
            <dd className="break-words">
              {translate('components.runs.trial.journal', 'journal {{value0}}', {
                value0: status?.projection.trial.source ?? 'unknown'
              })}{' '}
              · {formatObservedAt(status?.projection.trial.observedAt)}
            </dd>
          </div>
          <div className="min-w-0">
            <dd className="break-words">
              {translate('components.runs.trial.evaluator', 'evaluator {{value0}}', {
                value0:
                  receipt.evaluator ??
                  translate('components.runs.trial.noEvaluator', 'none configured')
              })}
            </dd>
          </div>
          <div className="min-w-0">
            <dd className="break-words" title={receipt.workingDir ?? undefined}>
              {receipt.workingDir
                ? translate('components.runs.trial.workingDir', 'working {{value0}}', {
                    value0: receipt.workingDir
                  })
                : translate(
                    'components.runs.trial.workingDirHostList',
                    'working directory not reported by a host listing'
                  )}
            </dd>
          </div>
          <div className="min-w-0">
            <dd className="break-words" title={receipt.archiveDir ?? undefined}>
              {receipt.archiveDir
                ? translate('components.runs.trial.archiveDir', 'archive {{value0}}', {
                    value0: receipt.archiveDir
                  })
                : translate(
                    'components.runs.trial.archiveDirHostList',
                    'archive directory not reported by a host listing'
                  )}
            </dd>
          </div>
        </dl>
      </details>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {!asking ? (
          <button
            type="button"
            className="h-7 rounded-md border border-destructive/50 px-2 text-[12px] text-destructive hover:bg-destructive/10"
            onClick={() => setAsking(true)}
            data-peer-trial-stop="request"
          >
            {translate('components.runs.trial.stop', 'Stop trial')}
          </button>
        ) : (
          <>
            <input
              aria-label={translate(
                'components.runs.trial.stopReason',
                'Reason for stopping this trial'
              )}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder={translate(
                'components.runs.trial.stopReason',
                'Reason for stopping this trial'
              )}
              className="h-7 min-w-0 flex-1 rounded-md border border-input bg-input/30 px-2 text-[12px] outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
            />
            <button
              type="button"
              disabled={stopping || reason.trim().length === 0}
              className="h-7 rounded-md bg-destructive px-2 text-[12px] text-destructive-foreground disabled:opacity-50"
              onClick={() => void submitStop()}
              data-peer-trial-stop="confirm"
            >
              {translate('components.runs.trial.stopConfirm', 'Request stop')}
            </button>
            <button
              type="button"
              className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
              onClick={() => {
                setAsking(false)
                setReason('')
              }}
            >
              {translate('components.runs.trial.stopCancel', 'Cancel')}
            </button>
          </>
        )}
        <InfoHint
          label={translate('components.runs.trial.stopAbout', 'About stopping this trial')}
          text={translate(
            'components.runs.trial.stopScope',
            'This stops the trial through its supervised scheduler. It never impersonates the Run owner.'
          )}
        />
      </div>
      {stopMessage ? (
        <p className="text-[12px]" data-peer-trial-stop-message="">
          {stopMessage}
        </p>
      ) : null}
    </section>
  )
}
