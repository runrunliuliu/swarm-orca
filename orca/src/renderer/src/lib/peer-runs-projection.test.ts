import { describe, expect, it } from 'vitest'
import type { PeerTrialStatusResult } from '../../../shared/peer-trial'
import {
  BOARD_FAILURE_COPY,
  boardFailureKind,
  formatObservedAt,
  peerTrialHeadline,
  peerTrialPhase,
  peerTrialTone,
  perRunStopAvailability,
  plannedCount,
  workerDotState,
  workerTerminalLink
} from './peer-runs-projection'

function status(overrides: Partial<PeerTrialStatusResult> = {}): PeerTrialStatusResult {
  return {
    schemaVersion: 1,
    launchId: 'launch-1',
    state: 'running',
    planSha256: 'a'.repeat(64),
    projection: {
      launch: { state: 'accepted', source: 'native_bridge', observedAt: '2026-01-01T00:00:00Z' },
      scheduler: { state: 'running', source: 'native_process', observedAt: '2026-01-01T00:01:00Z' },
      stop: { state: 'none', source: 'native_bridge', observedAt: null },
      trial: {
        state: 'running',
        source: 'runner_journal',
        observedAt: '2026-01-01T00:01:00Z'
      }
    },
    counts: {
      peers: 4,
      runs: 1,
      worktrees: 4,
      workerLimit: 4,
      controllerLimit: 2,
      controllerCapacity: 1,
      source: 'plan',
      observedAt: '2026-01-01T00:00:00Z'
    },
    gaps: [],
    ...overrides
  }
}

describe('peer trial phase projection', () => {
  it('maps the Runner states it knows and keeps anything else unknown', () => {
    expect(peerTrialPhase('prepared')).toBe('preparing')
    expect(peerTrialPhase('provisioning')).toBe('preparing')
    expect(peerTrialPhase('running')).toBe('running')
    expect(peerTrialPhase('stopping')).toBe('stopping')
    expect(peerTrialPhase('quiescent')).toBe('settling')
    expect(peerTrialPhase('archived')).toBe('finished')
    expect(peerTrialPhase('launch_failed')).toBe('failed')
    expect(peerTrialPhase('a-state-from-the-future')).toBe('unknown')
    expect(peerTrialPhase(null)).toBe('unknown')
  })

  it('never reports a dead scheduler as a finished trial', () => {
    const headline = peerTrialHeadline(
      status({
        state: 'unknown',
        projection: {
          ...status().projection,
          scheduler: {
            state: 'exited',
            source: 'native_process',
            observedAt: '2026-01-01T00:02:00Z'
          },
          trial: { state: 'unknown', source: 'unknown', observedAt: null }
        },
        gaps: [
          {
            code: 'scheduler_not_running',
            detail:
              'the supervised scheduler exited; a trial with no journal state is not reported finished'
          }
        ]
      })
    )
    expect(headline.phase).toBe('unknown')
    expect(headline.tone).toBe('unknown')
    expect(headline.detail).toContain('not a finished trial')
    expect(headline.label).not.toContain('Archived')
  })

  it('separates an accepted stop from a settled one', () => {
    const stopping = peerTrialHeadline(
      status({
        state: 'stopping',
        projection: {
          ...status().projection,
          stop: { state: 'requested', source: 'native_bridge', observedAt: '2026-01-01T00:03:00Z' }
        }
      })
    )
    expect(stopping.label.startsWith('Stop requested')).toBe(true)
    expect(stopping.tone).toBe('pending')
    expect(stopping.detail).toContain('quiescence still has to be observed')
  })

  it('reports no gap only when the projection reported none', () => {
    expect(peerTrialHeadline(status()).detail).toBe('No reported gap.')
  })

  it('keeps the finished tone distinct from failed', () => {
    expect(peerTrialTone('finished')).toBe('stopped')
    expect(peerTrialTone('failed')).toBe('failed')
  })
})

describe('worker rows', () => {
  const stage = (activity: 'working' | 'done') => ({
    worker: 'running',
    dispatch: 'dispatched',
    detail: null,
    activity
  })
  const live = {
    liveness: { verdict: 'live' as const, observedAt: 1, source: 'agent_status' as const },
    stage: stage('working'),
    outcome: 'in_progress' as const
  }

  it('uses the canonical glyph vocabulary and never infers an exit', () => {
    expect(workerDotState(live)).toBe('working')
    expect(
      workerDotState({
        liveness: { verdict: 'unverifiable', reason: 'host_unavailable' },
        stage: stage('working'),
        outcome: 'in_progress'
      })
    ).toBe('unverifiable')
    // An exited Worker with no outcome is unverifiable, not done: the process fact is all we have.
    expect(
      workerDotState({
        liveness: { verdict: 'exited', source: 'worker_stop' },
        stage: stage('done'),
        outcome: 'finished_unverified'
      })
    ).toBe('unverifiable')
    expect(
      workerDotState({
        liveness: { verdict: 'exited', source: 'worker_stop' },
        stage: stage('done'),
        outcome: 'succeeded'
      })
    ).toBe('done')
  })

  it('offers a terminal link only when the row carries a handle', () => {
    expect(workerTerminalLink({ agentTerminalHandle: 't-1' })).toEqual({ handle: 't-1' })
    expect(workerTerminalLink({ agentTerminalHandle: '  ' })).toBeNull()
    expect(workerTerminalLink({ agentTerminalHandle: null })).toBeNull()
  })
})

describe('stop and counters', () => {
  it('offers no per-Run stop and says where that authority lives', () => {
    const stop = perRunStopAvailability()
    expect(stop.enabled).toBe(false)
    expect(stop.reason).toContain('stop the trial')
  })

  it('reports a missing planned count as unknown rather than zero', () => {
    expect(plannedCount({ peers: 0 }, 'peers')).toBe(0)
    expect(plannedCount(undefined, 'workerLimit')).toBeNull()
    expect(
      plannedCount(
        { workerLimit: undefined } as unknown as Partial<PeerTrialStatusResult['counts']>,
        'workerLimit'
      )
    ).toBeNull()
  })

  it('formats only timestamps the host reported', () => {
    expect(formatObservedAt(null)).toBe('not reported')
    expect(formatObservedAt('2026-01-01T00:00:00.000Z')).toBe('2026-01-01 00:00:00Z')
  })
})

describe('board failure states', () => {
  it('distinguishes a disabled Board from an empty one', () => {
    expect(boardFailureKind({ code: 'board_disabled' })).toBe('board_disabled')
    expect(BOARD_FAILURE_COPY.board_disabled).toContain('not an empty Board')
  })

  it('distinguishes a stale snapshot, quota and revocation by the bridge code', () => {
    expect(boardFailureKind({ code: 'board_snapshot_stale' })).toBe('board_snapshot_stale')
    expect(boardFailureKind({ code: 'board_quota_exceeded' })).toBe('board_quota_exceeded')
    expect(boardFailureKind({ code: 'board_member_revoked' })).toBe('board_member_revoked')
  })

  it('reads a missing capability as unavailable, not as an error with data', () => {
    expect(boardFailureKind({ code: 'method_not_found' })).toBe('unavailable')
    expect(boardFailureKind({ code: 'capability_missing' })).toBe('unavailable')
    expect(boardFailureKind(new Error('boom'))).toBe('error')
  })
})
