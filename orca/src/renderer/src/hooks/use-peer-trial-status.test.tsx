// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import {
  usePeerTrialStatus,
  type PeerTrialStatusCall
} from './use-peer-trial-status'
import type { PeerTrialStatusResult } from '../../../shared/peer-trial'

/**
 * The projection poll must belong to one subject. A reply for trial A that lands after the pane
 * switched to trial B must not be drawn under B — the Board tab reads `members[].runId` from this
 * projection, so a leaked answer would send an inspection to A's Run from B's page.
 */

const POLL_NEVER = 24 * 60 * 60 * 1000

function projection(launchId: string): PeerTrialStatusResult {
  return {
    schemaVersion: 1,
    launchId,
    state: 'running',
    planSha256: 'a'.repeat(64),
    projection: {
      launch: { state: 'accepted', source: 'native_bridge', observedAt: '2026-01-01T00:00:00Z' },
      scheduler: { state: 'running', source: 'native_process', observedAt: '2026-01-01T00:00:00Z' },
      stop: { state: 'none', source: 'native_bridge', observedAt: null },
      trial: { state: 'running', source: 'runner_journal', observedAt: '2026-01-01T00:00:00Z' }
    },
    counts: {
      peers: 1,
      runs: 1,
      worktrees: 1,
      workerLimit: 1,
      controllerLimit: 1,
      controllerCapacity: 1,
      source: 'plan',
      observedAt: '2026-01-01T00:00:00Z'
    },
    gaps: []
  }
}

function Harness({
  launchId,
  callStatus
}: {
  launchId: string
  callStatus: PeerTrialStatusCall
}): React.JSX.Element {
  const state = usePeerTrialStatus(launchId, callStatus, POLL_NEVER)
  return (
    <div
      data-status={state.status?.launchId ?? 'none'}
      data-failure={state.failure ?? ''}
    />
  )
}

let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.innerHTML = ''
})

describe('usePeerTrialStatus', () => {
  it('never draws a previous launch’s projection under the current one', async () => {
    const pending = new Map<string, (value: PeerTrialStatusResult) => void>()
    const callStatus: PeerTrialStatusCall = (launchId) =>
      new Promise((resolve) => pending.set(launchId, resolve))

    const container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const render = async (launchId: string): Promise<void> => {
      await act(async () => {
        root?.render(<Harness launchId={launchId} callStatus={callStatus} />)
      })
    }
    const shown = (): string =>
      container.firstElementChild?.getAttribute('data-status') ?? 'missing'

    await render('launch-a')
    await act(async () => {
      pending.get('launch-a')?.(projection('launch-a'))
    })
    expect(shown()).toBe('launch-a')

    // The switch renders before B has answered: A's projection must already be gone.
    await render('launch-b')
    expect(shown()).toBe('none')

    // A's late reply is refused; B's own reply is the only one that may land.
    await act(async () => {
      pending.get('launch-a')?.(projection('launch-a'))
    })
    expect(shown()).toBe('none')
    await act(async () => {
      pending.get('launch-b')?.(projection('launch-b'))
    })
    expect(shown()).toBe('launch-b')
  })

  it('does not attach a late failure to the new launch', async () => {
    const pending = new Map<string, { resolve: () => void; reject: (e: Error) => void }>()
    const callStatus: PeerTrialStatusCall = (launchId) =>
      new Promise((resolve, reject) => pending.set(launchId, { resolve: () => resolve(projection(launchId)), reject }))

    const container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(<Harness launchId="launch-a" callStatus={callStatus} />)
    })
    await act(async () => {
      root?.render(<Harness launchId="launch-b" callStatus={callStatus} />)
    })
    await act(async () => {
      pending.get('launch-a')?.reject(new Error('socket closed'))
    })
    const failure = container.firstElementChild?.getAttribute('data-failure')
    expect(failure).toBe('')
  })
})
