import { describe, expect, it } from 'vitest'
import type { AutoEvolveCenterSnapshot, AutoEvolveTickEvent } from '../../../../shared/auto-evolve-center-types'
import { aggregateHeartbeat, gradeTickEvent, summarizeHealth } from './tick-activity-health'

const NOW = 1_800_000_000_000

function tick(overrides: Partial<AutoEvolveTickEvent>): AutoEvolveTickEvent {
  return {
    id: 't',
    repo: 'id:repo-1',
    project: 'example/project',
    at: NOW - 60_000,
    mode: 'execute',
    action: 'no_launch',
    kind: 'tick',
    reason: 'concurrency_full',
    detail: {},
    ...overrides
  }
}

describe('tick-activity-health', () => {
  it('grades reconcile-only ticks carrying errors as errors and keeps them blocked', () => {
    const event = tick({
      action: 'reconciled',
      reason: 'reconcile_only',
      detail: { reconciled: [{ attemptId: 'attempt-9', error: 'runtime_identity_mismatch' }] }
    })
    expect(gradeTickEvent(event)).toBe('error')
    expect(gradeTickEvent(tick({ action: 'reconciled', reason: 'reconcile_only' }))).toBe('info')
  })

  it('uses the worst project heartbeat so a healthy project never masks a stalled one', () => {
    const ticks = [
      tick({ id: 'a1', repo: 'id:repo-a', at: NOW - 120_000 }),
      tick({ id: 'a2', repo: 'id:repo-a', at: NOW - 60_000 }),
      tick({ id: 'b1', repo: 'id:repo-b', at: NOW - 3_600_000 })
    ]
    const projects = [
      {
        repo: 'id:repo-a',
        schedulerPresent: true,
        lastTickAt: NOW - 60_000,
        heldSlots: 0,
        activeClaims: 0
      },
      {
        repo: 'id:repo-b',
        schedulerPresent: true,
        lastTickAt: NOW - 3_600_000,
        heldSlots: 0,
        activeClaims: 0
      }
    ]
    const heartbeat = aggregateHeartbeat(projects, ticks, NOW)
    expect(heartbeat.status).toBe('stale')
    const snapshot = {
      runs: [],
      items: [],
      policies: [],
      health: { generatedAt: NOW, projects },
      ticks
    } as AutoEvolveCenterSnapshot
    expect(summarizeHealth(snapshot, NOW)?.level).toBe('action')
  })
})
