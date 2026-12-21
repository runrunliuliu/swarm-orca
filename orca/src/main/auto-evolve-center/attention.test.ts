import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutoEvolveCenterSnapshot } from '../../shared/auto-evolve-center-types'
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

function decisionItem(overrides: {
  id?: string
  key?: string
  issue?: number
  validUntil?: number
  question?: string
} = {}) {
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
          { repo: 'id:repo-1', project: 'acme/app', scope: 'pool', target: 'p1', code: 'pool_cooldown' },
          { repo: 'id:repo-1', project: 'acme/app', scope: 'pool', target: 'p2', code: 'window_below_reserve' },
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

  it('snoozes locally without changing deadline, restores valid snoozes across restart, and cancels on resolve/expire/version-change', () => {
    let now = BASE_TIME
    const storagePath = makeStoragePath()
    const sent: SystemNotificationPayload[] = []
    const coordinator1 = new AutoEvolveAttentionCoordinator({
      now: () => now,
      storagePath,
      scheduleTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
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
      scheduleTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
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
