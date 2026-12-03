import React from 'react'
import type { PeerTrialStatusResult } from '../../../../shared/peer-trial'
import type { PeerLaunchReceiptRecord } from '../../../../shared/peer-launch-receipts'
import {
  formatObservedAt,
  peerTrialHeadline,
  plannedCount,
  type PeerTrialTone
} from '@/lib/peer-runs-projection'
import { translate } from '@/i18n/i18n'

/**
 * One trial's header: the bridge/Runner projection, the plan's counts, and the one stop route the
 * UI is allowed to use (D6, #141; M0 §8).
 *
 * The three authorities are shown as three facts with their own source and observation time — the
 * launch record, the observed scheduler process and the Runner journal. `Stop trial` calls
 * `peerStop`, which only *accepts*: the label stays `stop requested` until `peerStatus` reports
 * quiescence, and a missing journal is `unknown`, never `stopped`.
 */

export type PeerTrialStatusCall = (launchId: string) => Promise<PeerTrialStatusResult>
export type PeerTrialStopCall = (
  launchId: string,
  reason: string
) => Promise<{ ok: true } | { ok: false; message: string }>

const POLL_INTERVAL_MS = 5_000

/**
 * A launch record lives in one execution host's database, so observing it from a *different* host is
 * `peer_launch_not_found` — not an empty trial. Name that instead of showing a raw code.
 */
function readFailureText(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && typeof Reflect.get(error, 'code') === 'string'
      ? (Reflect.get(error, 'code') as string)
      : null
  if (code === 'peer_launch_not_found') {
    return translate(
      'components.runs.trial.notOnThisHost',
      'this launch is not recorded on the selected execution host'
    )
  }
  return error instanceof Error ? error.message : String(error)
}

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
  callStatus,
  callStop
}: {
  receipt: PeerLaunchReceiptRecord
  callStatus: PeerTrialStatusCall
  callStop: PeerTrialStopCall
}): React.JSX.Element {
  const [status, setStatus] = React.useState<PeerTrialStatusResult | null>(null)
  const [failure, setFailure] = React.useState<string | null>(null)
  const [asking, setAsking] = React.useState(false)
  const [reason, setReason] = React.useState('')
  const [stopping, setStopping] = React.useState(false)
  const [stopMessage, setStopMessage] = React.useState<string | null>(null)
  const load = React.useCallback(async () => {
    try {
      const next = await callStatus(receipt.launchId)
      setStatus(next)
      setFailure(null)
    } catch (error) {
      // Keep the last projection and say it is stale; never reinterpret a transport loss as state.
      setFailure(readFailureText(error))
    }
  }, [callStatus, receipt.launchId])

  React.useEffect(() => {
    setStatus(null)
    setFailure(null)
    setStopMessage(null)
    void load()
    const timer = window.setInterval(() => void load(), POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [load])

  const headline = status ? peerTrialHeadline(status) : null
  const toneClass = headline ? TONE_CLASS[headline.tone] : TONE_CLASS.unknown
  const counts = status?.counts ?? null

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
      await load()
    } finally {
      setStopping(false)
    }
  }, [callStop, load, reason, receipt.launchId, stopping])

  return (
    <section
      className={`space-y-2 rounded-md border px-3 py-2 ${toneClass}`}
      data-peer-trial-panel={receipt.launchId}
      data-peer-trial-tone={headline?.tone ?? 'unknown'}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-[13px] font-semibold">
          {headline
            ? headline.label
            : translate('components.runs.trial.unknown', 'Trial state unknown')}
        </span>
        <span className="text-[12px]">{receipt.trialId}</span>
        <span className="text-[11.5px] opacity-80">
          {receipt.boardEnabled
            ? translate('components.runs.trial.boardOn', 'Board ON')
            : translate('components.runs.trial.boardOff', 'Board OFF')}
        </span>
        <span className="ml-auto text-[11px] opacity-80">
          {translate('components.runs.trial.launchId', 'launch {{value0}}', {
            value0: receipt.launchId
          })}
        </span>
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

      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11.5px] md:grid-cols-4">
        {[
          [translate('components.runs.trial.peers', 'Peers'), plannedCount(counts, 'peers')],
          [translate('components.runs.trial.runs', 'Runs'), plannedCount(counts, 'runs')],
          [
            translate('components.runs.trial.worktrees', 'Worktrees'),
            plannedCount(counts, 'worktrees')
          ],
          [
            translate('components.runs.trial.workerLimit', 'Workers ≤'),
            plannedCount(counts, 'workerLimit')
          ],
          [
            translate('components.runs.trial.controllers', 'Controllers'),
            plannedCount(counts, 'controllerCapacity')
          ],
          [
            translate('components.runs.trial.controllerLimit', 'Controller limit'),
            plannedCount(counts, 'controllerLimit')
          ]
        ].map(([label, value]) => (
          <div key={String(label)} className="flex items-baseline justify-between gap-2">
            <dt className="opacity-75">{label}</dt>
            <dd className="tabular-nums">
              {value === null ? translate('components.runs.trial.unknownValue', 'unknown') : value}
            </dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-wrap items-baseline gap-x-3 text-[11px] opacity-80">
        <span>
          {translate('components.runs.trial.scheduler', 'scheduler {{value0}}', {
            value0: status?.projection.scheduler.state ?? 'unknown'
          })}{' '}
          · {formatObservedAt(status?.projection.scheduler.observedAt)}
        </span>
        <span>
          {translate('components.runs.trial.journal', 'journal {{value0}}', {
            value0: status?.projection.trial.source ?? 'unknown'
          })}{' '}
          · {formatObservedAt(status?.projection.trial.observedAt)}
        </span>
        <span>
          {translate('components.runs.trial.evaluator', 'evaluator {{value0}}', {
            value0:
              receipt.evaluator ?? translate('components.runs.trial.noEvaluator', 'none configured')
          })}
        </span>
        <span className="truncate" title={receipt.workingDir}>
          {translate('components.runs.trial.workingDir', 'working {{value0}}', {
            value0: receipt.workingDir
          })}
        </span>
        <span className="truncate" title={receipt.archiveDir}>
          {translate('components.runs.trial.archiveDir', 'archive {{value0}}', {
            value0: receipt.archiveDir
          })}
        </span>
      </div>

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
        <span className="text-[11px] opacity-80">
          {translate(
            'components.runs.trial.stopScope',
            'This stops the trial through its supervised scheduler. It never impersonates the Run owner.'
          )}
        </span>
      </div>
      {stopMessage ? (
        <p className="text-[12px]" data-peer-trial-stop-message="">
          {stopMessage}
        </p>
      ) : null}
    </section>
  )
}
