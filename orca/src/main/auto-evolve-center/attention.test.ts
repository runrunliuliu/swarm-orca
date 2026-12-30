import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveStop
} from '../../shared/auto-evolve-center-types'
import {
  AUTO_EVOLVE_ATTENTION_FILENAME,
  AutoEvolveAttentionCoordinator,
  type SystemNotificationPayload
} from './attention'

const BASE_TIME = 1_750_000_000_000

function makeSnapshot(overrides: Partial<AutoEvolveCenterSnapshot> = {}): AutoEvolveCenterSnapshot {
  return {
    runs: [],
    stops: [],
    items: [],
    policies: [],
    ...overrides
  }
}

function decisionItem(
  overrides: {
    id?: string
    key?: string
    issue?: number
    validUntil?: number
    question?: string
  } = {}
) {
  return {
    id: overrides.id ?? 'item-1',
    repo: 'id:repo-1',
    project: 'acme/app',
    issue: overrides.issue ?? 42,
    title: 'Sensitive internal title with secret token=xyz',
    state: 'NeedsDecision',
    kind: 'decision' as const,
    reason: 'decision_requested',
    head: 'a'.repeat(40),
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    decision: {
      key: overrides.key ?? 'dec-key-1',
      question: overrides.question ?? 'Secret internal prompt detail?',
      options: ['a', 'b'],
      validUntil: overrides.validUntil ?? BASE_TIME + 60 * 60_000,
      type: 'design',
      impact: 'medium',
      recommended: 'a',
      comparison: {},
      consequence: '',
      evidence: '',
      rollback: '',
      reversibility: 'reversible'
    }
  }
}

function reviewItem(id: string, issue: number) {
  return {
    id,
    repo: 'id:repo-1',
    project: 'acme/app',
    issue,
    title: `Review #${issue}`,
    state: 'ReadyForReview',
    kind: 'review' as const,
    reason: 'verification_passed',
    head: 'b'.repeat(40),
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true
  }
}

function deliveryItem(
  overrides: {
    id?: string
    issue?: number
    taskKey?: string
    humanNeeded?: boolean
    attention?: string | null
    requestKey?: string
    stageAt?: number
    stage?: string
    bucket?: string
  } = {}
) {
  return {
    id: overrides.id ?? 'item-d1',
    repo: 'id:repo-1',
    project: 'acme/app',
    issue: overrides.issue ?? 77,
    taskKey: overrides.taskKey ?? 'task-1',
    title: 'Delivery #77',
    state: 'Accepted',
    kind: 'delivery' as const,
    reason: 'accepted_pending_delivery',
    head: 'c'.repeat(40),
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    deliveryQueue: {
      requestKey: overrides.requestKey ?? 'req-1',
      stage: overrides.stage ?? 'blocked',
      bucket: overrides.bucket ?? 'blocked',
      stageAt: overrides.stageAt ?? BASE_TIME,
      humanNeeded: overrides.humanNeeded ?? true,
      attention: overrides.attention === undefined ? 'delivery_model_mismatch' : overrides.attention,
      operations: []
    }
  }
}

function poolStop(overrides: Partial<AutoEvolveStop> = {}): AutoEvolveStop {
  return {
    repo: 'id:repo-1',
    project: 'acme/app',
    scope: 'pool',
    target: 'pool-a',
    code: 'pool_cooldown',
    reason: 'cooldown active',
    triggeredAt: BASE_TIME + 1_000,
    poolAdmitted: true,
    poolObservedAt: BASE_TIME + 2_000,
    ...overrides
  }
}

const tempDirs: string[] = []
function makeStoragePath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-attention-'))
  tempDirs.push(dir)
  return path.join(dir, AUTO_EVOLVE_ATTENTION_FILENAME)
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('AutoEvolveAttentionCoordinator', () => {
  it('suppresses historical notifications on first load and deduplicates across two windows', () => {
    let now = BASE_TIME
    const sent: SystemNotificationPayload[] = []
    const coordinator = new AutoEvolveAttentionCoordinator({
      now: () => now,
      deliverSystemNotification: (payload) => {
        sent.push(payload)
        return { delivered: true }
      }
    })

    // First load has an existing decision: appears in alerts, but no OS notification flood.
    const initial = coordinator.ingestSnapshot(makeSnapshot({ items: [decisionItem()] }))
    expect(initial.alerts).toHaveLength(1)
    expect(sent).toHaveLength(0)

    // A new blocking decision arrives; two windows both ingest the same snapshot.
    const nextSnap = makeSnapshot({
      items: [decisionItem(), decisionItem({ id: 'item-2', key: 'dec-key-2', issue: 43 })]
    })
    coordinator.ingestSnapshot(nextSnap)
    coordinator.ingestSnapshot(nextSnap)

    expect(sent).toHaveLength(1)
    expect(sent[0].target).toEqual({
      view: 'decisions',
      repo: 'id:repo-1',
      issue: 43,
      decisionKey: 'dec-key-2'
    })
    // Privacy: OS notification hides raw title/question content.
    expect(sent[0].body).not.toContain('secret token')
    expect(sent[0].body).not.toContain('Secret internal prompt')
    coordinator.dispose()
  })

  it('does not pop up for normal quota waits, alerts on circuit-break stops, and aggregates reviews', () => {
    let now = BASE_TIME
    const sent: SystemNotificationPayload[] = []
    const coordinator = new AutoEvolveAttentionCoordinator({
      now: () => now,
      deliverSystemNotification: (payload) => {
        sent.push(payload)
        return { delivered: true }
      }
    })

    // First load empty baseline.
    coordinator.ingestSnapshot(makeSnapshot())

    // Normal quota-wait stops produce zero alerts and zero notifications.
    const quotaState = coordinator.ingestSnapshot(
      makeSnapshot({
        stops: [
          {
            repo: 'id:repo-1',
            project: 'acme/app',
            scope: 'pool',
            target: 'p1',
            code: 'pool_cooldown'
          },
          {
            repo: 'id:repo-1',
            project: 'acme/app',
            scope: 'pool',
            target: 'p2',
            code: 'window_below_reserve'
          },
          { repo: 'id:repo-1', project: 'acme/app', scope: 'global', code: 'user_pause' }
        ]
      })
    )
    expect(quotaState.alerts).toHaveLength(0)
    expect(sent).toHaveLength(0)

    // Circuit break + 3 reviews -> 1 circuit_break + 1 aggregated review_batch.
    const nextState = coordinator.ingestSnapshot(
      makeSnapshot({
        stops: [
          {
            repo: 'id:repo-1',
            project: 'acme/app',
            scope: 'global',
            code: 'consecutive_failures',
            triggeredAt: now
          }
        ],
        items: [reviewItem('r1', 10), reviewItem('r2', 11), reviewItem('r3', 12)]
      })
    )
    expect(nextState.alerts.map((a) => a.kind).sort()).toEqual(['circuit_break', 'review_batch'])
    expect(nextState.alerts.find((a) => a.kind === 'review_batch')?.count).toBe(3)
    expect(sent).toHaveLength(2)
    coordinator.dispose()
  })

  it('notifies once per admitted pool resume state and again after admission loss', () => {
    const sent: SystemNotificationPayload[] = []
    const coordinator = new AutoEvolveAttentionCoordinator({
      now: () => BASE_TIME,
      deliverSystemNotification: (payload) => {
        sent.push(payload)
        return { delivered: true }
      }
    })

    coordinator.ingestSnapshot(makeSnapshot())
    const cooldown = poolStop()
    const held = poolStop({
      code: 'pool_held',
      reason: 'quota held',
      triggeredAt: BASE_TIME + 1_500,
      poolObservedAt: BASE_TIME + 2_500
    })
    const admitted = makeSnapshot({ stops: [cooldown, held] })
    const first = coordinator.ingestSnapshot(admitted)
    expect(first.alerts).toHaveLength(1)
    expect(first.alerts[0].kind).toBe('pool_resume')
    expect(first.alerts[0].target).toEqual({
      view: 'activity',
      repo: 'id:repo-1',
      poolId: 'pool-a'
    })
    expect(sent).toHaveLength(1)
    expect(sent[0].title).toBe('Auto Evolve: Pool resume ready')

    // Representative churn (order/reason/poolObservedAt) must not re-notify while continuously admitted.
    coordinator.ingestSnapshot(makeSnapshot({ stops: [held, cooldown] }))
    coordinator.ingestSnapshot(
      makeSnapshot({
        stops: [
          poolStop({ reason: 'cooldown refreshed', poolObservedAt: BASE_TIME + 9_000 }),
          poolStop({
            code: 'pool_held',
            reason: 'held refreshed',
            triggeredAt: BASE_TIME + 1_600,
            poolObservedAt: BASE_TIME + 2_600
          })
        ]
      })
    )
    expect(sent).toHaveLength(1)

    const notAdmitted = coordinator.ingestSnapshot(
      makeSnapshot({
        stops: [
          poolStop({ poolAdmitted: false }),
          poolStop({ code: 'pool_held', poolAdmitted: false, triggeredAt: BASE_TIME + 1_500 })
        ]
      })
    )
    expect(notAdmitted.alerts).toHaveLength(0)
    expect(sent).toHaveLength(1)

    const removed = coordinator.ingestSnapshot(makeSnapshot())
    expect(removed.alerts).toHaveLength(0)
    expect(sent).toHaveLength(1)

    const readmitted = coordinator.ingestSnapshot(admitted)
    expect(readmitted.alerts).toHaveLength(1)
    expect(sent).toHaveLength(2)
    coordinator.dispose()
  })

  it('keeps one combined guardrail+resume candidate when an admitted pool is also circuit-broken', () => {
    const sent: SystemNotificationPayload[] = []
    const coordinator = new AutoEvolveAttentionCoordinator({
      now: () => BASE_TIME,
      deliverSystemNotification: (payload) => {
        sent.push(payload)
        return { delivered: true }
      }
    })

    coordinator.ingestSnapshot(makeSnapshot())
    const guardrail = poolStop({
      code: 'consecutive_failures',
      reason: 'guardrail reason',
      poolAdmitted: false,
      poolObservedAt: null
    })
    const paused = coordinator.ingestSnapshot(makeSnapshot({ stops: [guardrail] }))
    expect(paused.alerts).toHaveLength(1)
    expect(paused.alerts[0].kind).toBe('circuit_break')
    expect(paused.alerts[0].target.poolId).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(sent[0].title).toBe('Auto Evolve: Guardrail stop triggered')

    // Same unchanged guardrail code flips admitted: one combined row/notification, no duplicate.
    const admitted = makeSnapshot({
      stops: [
        { ...guardrail, poolAdmitted: true, poolObservedAt: BASE_TIME + 5_000 },
        poolStop({ code: 'window_below_reserve', poolObservedAt: BASE_TIME + 5_000 })
      ]
    })
    const ready = coordinator.ingestSnapshot(admitted)
    expect(ready.alerts).toHaveLength(1)
    expect(ready.alerts[0].kind).toBe('circuit_break')
    expect(ready.alerts[0].target).toEqual({
      view: 'activity',
      repo: 'id:repo-1',
      poolId: 'pool-a'
    })
    expect(sent).toHaveLength(2)
    expect(sent[1].title).toBe('Auto Evolve: Guardrail pool resume ready')
    expect(sent[1].body).toContain('guardrail-stopped pool')

    coordinator.ingestSnapshot(
      makeSnapshot({
        stops: [
          { ...guardrail, poolAdmitted: true, poolObservedAt: BASE_TIME + 8_000 },
          poolStop({ code: 'window_below_reserve', poolObservedAt: BASE_TIME + 8_000 })
        ]
      })
    )
    expect(sent).toHaveLength(2)

    coordinator.ingestSnapshot(makeSnapshot({ stops: [guardrail] }))
    expect(sent).toHaveLength(2)
    const readmitted = coordinator.ingestSnapshot(admitted)
    expect(readmitted.alerts).toHaveLength(1)
    expect(sent).toHaveLength(3)
    coordinator.dispose()
  })

  it('combines a non-admitted guardrail stop with an admitted quota stop for the same pool', () => {
    const sent: SystemNotificationPayload[] = []
    const coordinator = new AutoEvolveAttentionCoordinator({
      now: () => BASE_TIME,
      deliverSystemNotification: (payload) => {
        sent.push(payload)
        return { delivered: true }
      }
    })

    coordinator.ingestSnapshot(makeSnapshot())
    const state = coordinator.ingestSnapshot(
      makeSnapshot({
        stops: [
          poolStop({
            code: 'consecutive_failures',
            reason: 'guardrail hold',
            poolAdmitted: false,
            poolObservedAt: null
          }),
          poolStop({
            code: 'pool_held',
            reason: 'quota held',
            triggeredAt: BASE_TIME + 3_000,
            poolObservedAt: BASE_TIME + 4_000
          })
        ]
      })
    )

    expect(state.alerts).toHaveLength(1)
    expect(state.alerts[0].kind).toBe('circuit_break')
    expect(state.alerts[0].target).toEqual({
      view: 'activity',
      repo: 'id:repo-1',
      poolId: 'pool-a'
    })
    expect(sent).toHaveLength(1)
    expect(sent[0].title).toBe('Auto Evolve: Guardrail pool resume ready')
    coordinator.dispose()
  })

  it('snoozes locally without changing deadline, restores valid snoozes across restart, and cancels on resolve/expire/version-change', () => {
    let now = BASE_TIME
    const storagePath = makeStoragePath()
    const sent: SystemNotificationPayload[] = []
    const coordinator1 = new AutoEvolveAttentionCoordinator({
      now: () => now,
      storagePath,
      scheduleTimer: () => setTimeout(() => {}, 0),
      clearScheduledTimer: vi.fn(),
      deliverSystemNotification: (payload) => {
        sent.push(payload)
        return { delivered: true }
      }
    })

    const originalDeadline = BASE_TIME + 45 * 60_000
    const snap = makeSnapshot({ items: [decisionItem({ validUntil: originalDeadline })] })
    coordinator1.ingestSnapshot(snap)

    const snoozed = coordinator1.snooze('decision:dec-key-1', 10 * 60_000)
    expect(snoozed.alerts).toHaveLength(0)
    expect(snoozed.snoozed).toHaveLength(1)
    expect(snoozed.snoozed[0].deadlineAt).toBe(originalDeadline)
    expect(snoozed.snoozed[0].snoozedUntil).toBe(BASE_TIME + 10 * 60_000)
    coordinator1.dispose()

    // Restart before snooze is due: snooze stays active.
    now = BASE_TIME + 5 * 60_000
    const coordinator2 = new AutoEvolveAttentionCoordinator({
      now: () => now,
      storagePath,
      scheduleTimer: () => setTimeout(() => {}, 0),
      clearScheduledTimer: vi.fn(),
      deliverSystemNotification: (payload) => {
        sent.push(payload)
        return { delivered: true }
      }
    })
    const restored = coordinator2.ingestSnapshot(snap)
    expect(restored.snoozed).toHaveLength(1)
    expect(restored.alerts).toHaveLength(0)

    // Advance past snoozedUntil: reminder fires as snooze_due.
    now = BASE_TIME + 10 * 60_000 + 1
    const due = coordinator2.tick()
    expect(due.alerts).toHaveLength(1)
    expect(due.alerts[0].phase).toBe('snooze_due')
    expect(sent).toHaveLength(1)

    // Snooze again, then version changes -> old snooze cancelled and new alert shown.
    coordinator2.snooze('decision:dec-key-1', 10 * 60_000)
    const versionChanged = coordinator2.ingestSnapshot(
      makeSnapshot({
        items: [decisionItem({ id: 'item-1-v2', validUntil: originalDeadline })]
      })
    )
    expect(versionChanged.snoozed).toHaveLength(0)
    expect(versionChanged.alerts).toHaveLength(1)

    // Resolved -> alert removed.
    const resolved = coordinator2.ingestSnapshot(makeSnapshot())
    expect(resolved.alerts).toHaveLength(0)
    expect(resolved.snoozed).toHaveLength(0)

    // Expired -> alert removed.
    coordinator2.ingestSnapshot(snap)
    now = originalDeadline + 1000
    const expired = coordinator2.ingestSnapshot(snap)
    expect(expired.alerts).toHaveLength(0)
    coordinator2.dispose()
  })

  it('alerts once per human-needed delivery block and stays silent on transient blocks', () => {
    let now = BASE_TIME
    const sent: SystemNotificationPayload[] = []
    const coordinator = new AutoEvolveAttentionCoordinator({
      now: () => now,
      deliverSystemNotification: (payload) => {
        sent.push(payload)
        return { delivered: true }
      }
    })

    coordinator.ingestSnapshot(makeSnapshot())

    // A transient backoff block (humanNeeded false) never alerts.
    const transient = coordinator.ingestSnapshot(
      makeSnapshot({
        items: [
          deliveryItem({
            humanNeeded: false,
            attention: null,
            stage: 'blocked',
            bucket: 'blocked'
          })
        ]
      })
    )
    expect(transient.alerts).toHaveLength(0)
    expect(sent).toHaveLength(0)

    // A human-needed block alerts once and dedupes across repeated ingests.
    const blocked = makeSnapshot({ items: [deliveryItem()] })
    const first = coordinator.ingestSnapshot(blocked)
    expect(first.alerts).toHaveLength(1)
    expect(first.alerts[0].kind).toBe('delivery_blocked')
    expect(first.alerts[0].source).toBe('delivery')
    expect(first.alerts[0].target).toEqual({
      view: 'reviews',
      repo: 'id:repo-1',
      issue: 77,
      itemId: 'item-d1'
    })
    coordinator.ingestSnapshot(blocked)
    expect(sent).toHaveLength(1)
    expect(sent[0].title).toBe('Auto Evolve: Delivery needs attention')
    expect(sent[0].body).not.toContain('delivery_model_mismatch')

    // A new requestKey is a new block version and re-alerts.
    const nextRequest = coordinator.ingestSnapshot(
      makeSnapshot({
        items: [deliveryItem({ requestKey: 'req-2', stageAt: BASE_TIME + 5_000 })]
      })
    )
    expect(nextRequest.alerts).toHaveLength(1)
    expect(sent).toHaveLength(2)

    // Resolved queue (no humanNeeded) clears the alert.
    const resolved = coordinator.ingestSnapshot(
      makeSnapshot({
        items: [
          deliveryItem({
            requestKey: 'req-2',
            stage: 'running',
            bucket: 'executing',
            humanNeeded: false,
            attention: null
          })
        ]
      })
    )
    expect(resolved.alerts).toHaveLength(0)
    coordinator.dispose()
  })

  it('tracks permission denial while keeping in-app alerts usable and respects user notification toggle', () => {
    let now = BASE_TIME
    let notificationsEnabled = true
    const deliver = vi.fn(() => ({ delivered: false, permissionBlocked: true }))
    const coordinator = new AutoEvolveAttentionCoordinator({
      now: () => now,
      isNotificationsEnabled: () => notificationsEnabled,
      deliverSystemNotification: deliver
    })

    coordinator.ingestSnapshot(makeSnapshot())
    const state = coordinator.ingestSnapshot(makeSnapshot({ items: [decisionItem()] }))
    expect(state.alerts).toHaveLength(1)
    expect(coordinator.getState().permissionBlocked).toBe(true)
    expect(deliver).toHaveBeenCalledTimes(1)

    // User disables notifications: no OS delivery, in-app alert still surfaces.
    notificationsEnabled = false
    const state2 = coordinator.ingestSnapshot(
      makeSnapshot({
        items: [decisionItem(), decisionItem({ id: 'item-2', key: 'dec-key-2', issue: 44 })]
      })
    )
    expect(state2.alerts).toHaveLength(2)
    expect(deliver).toHaveBeenCalledTimes(1)
    coordinator.dispose()
  })
})
