import React from 'react'
import type { PeerTrialStatusResult } from '../../../shared/peer-trial'
import { translate } from '@/i18n/i18n'

/**
 * One poll for one launch, shared by the trial header and the Overview (D6/D7).
 *
 * Two panels showing the same trial must not keep two projections: the projection is authoritative
 * for both, a failed read keeps the last one *and says it may be stale*, and a launch recorded on a
 * different execution host is named as such instead of looking like an empty trial.
 *
 * A projection belongs to a **subject**: the launch id *and* the call that read it (the call is
 * bound to the selected execution host). The state keeps that subject and is only returned for the
 * one currently rendered, so a reply for trial A can never be drawn under trial B — not even on the
 * first frame after the switch, before an effect has run. A stale reply is also refused when it
 * lands, by the generation token below.
 */

export type PeerTrialStatusCall = (launchId: string) => Promise<PeerTrialStatusResult>

export type PeerTrialStatusState = {
  status: PeerTrialStatusResult | null
  failure: string | null
  reload: () => Promise<void>
}

const POLL_INTERVAL_MS = 5_000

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

/** The projection and the exact subject it was read for. */
type StatusEntry = {
  launchId: string
  callStatus: PeerTrialStatusCall
  status: PeerTrialStatusResult | null
  failure: string | null
}

export function usePeerTrialStatus(
  launchId: string,
  callStatus: PeerTrialStatusCall,
  pollIntervalMs = POLL_INTERVAL_MS
): PeerTrialStatusState {
  const [entry, setEntry] = React.useState<StatusEntry | null>(null)
  // One token per subject: a reply that belonged to a previous launch/host is never applied.
  const generation = React.useRef(0)
  // The subject this hook instance is currently rendered for. A callback retained by an older render
  // (a `reload` handed to a Stop flow, for instance) can be invoked *after* the switch; it must not
  // take the new subject's token and then write the old subject's answer over it.
  const subject = React.useRef<{ launchId: string; callStatus: PeerTrialStatusCall } | null>(null)

  const load = React.useCallback(async () => {
    const token = generation.current
    const stillMine = (): boolean =>
      generation.current === token &&
      subject.current?.launchId === launchId &&
      subject.current?.callStatus === callStatus
    try {
      const next = await callStatus(launchId)
      if (!stillMine()) {
        return
      }
      setEntry({ launchId, callStatus, status: next, failure: null })
    } catch (error) {
      if (!stillMine()) {
        return
      }
      const failure = readFailureText(error)
      // Keep the last projection of *this* subject and say it is stale; never reinterpret a
      // transport loss as state, and never attach it to another launch's projection.
      setEntry((current) =>
        current && current.launchId === launchId && current.callStatus === callStatus
          ? { ...current, failure }
          : { launchId, callStatus, status: null, failure }
      )
    }
  }, [callStatus, launchId])

  React.useEffect(() => {
    generation.current += 1
    subject.current = { launchId, callStatus }
    setEntry({ launchId, callStatus, status: null, failure: null })
    if (!launchId) {
      return
    }
    void load()
    const timer = window.setInterval(() => void load(), pollIntervalMs)
    return () => window.clearInterval(timer)
  }, [callStatus, launchId, load, pollIntervalMs])

  // Render-time subject check, not an effect: switching launch/host must not expose the previous
  // projection for even one frame.
  const current =
    entry && entry.launchId === launchId && entry.callStatus === callStatus ? entry : null
  return { status: current?.status ?? null, failure: current?.failure ?? null, reload: load }
}
