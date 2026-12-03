import React from 'react'
import type { PeerTrialStatusResult } from '../../../shared/peer-trial'
import { translate } from '@/i18n/i18n'

/**
 * One poll for one launch, shared by the trial header and the Overview (D6/D7).
 *
 * Two panels showing the same trial must not keep two projections: the projection is authoritative
 * for both, a failed read keeps the last one *and says it may be stale*, and a launch recorded on a
 * different execution host is named as such instead of looking like an empty trial.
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

export function usePeerTrialStatus(
  launchId: string,
  callStatus: PeerTrialStatusCall,
  pollIntervalMs = POLL_INTERVAL_MS
): PeerTrialStatusState {
  const [status, setStatus] = React.useState<PeerTrialStatusResult | null>(null)
  const [failure, setFailure] = React.useState<string | null>(null)

  const load = React.useCallback(async () => {
    try {
      const next = await callStatus(launchId)
      setStatus(next)
      setFailure(null)
    } catch (error) {
      // Keep the last projection and say it is stale; never reinterpret a transport loss as state.
      setFailure(readFailureText(error))
    }
  }, [callStatus, launchId])

  React.useEffect(() => {
    setStatus(null)
    setFailure(null)
    if (!launchId) {
      return
    }
    void load()
    const timer = window.setInterval(() => void load(), pollIntervalMs)
    return () => window.clearInterval(timer)
  }, [launchId, load, pollIntervalMs])

  return { status, failure, reload: load }
}
