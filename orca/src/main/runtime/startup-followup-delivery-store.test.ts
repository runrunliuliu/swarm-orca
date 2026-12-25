import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StartupFollowupDeliveryStore } from './startup-followup-delivery-store'
import { StartupFollowupDeliveryRecords } from './startup-followup-delivery'
import type {
  StartupFollowupDeliveryOutcome,
  StartupFollowupDeliveryRecord
} from './startup-followup-delivery'

const dirs: string[] = []

function userDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'startup-followup-store-'))
  dirs.push(dir)
  return dir
}

function finishedRecord(
  handle: string,
  outcome: StartupFollowupDeliveryOutcome = 'readiness_timeout'
): StartupFollowupDeliveryRecord {
  const records = new StartupFollowupDeliveryRecords()
  const record = records.begin({
    deliveryId: `delivery-${handle}`,
    handle,
    expectedProcess: 'devin',
    now: 1000
  })
  record.waits.push({ attempt: 1, startedAt: 1000, finishedAt: 2000, result: 'timeout' })
  records.finish(record, outcome)
  return record
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('StartupFollowupDeliveryStore', () => {
  it('returns the finished record after a restart (new store instance, same dir)', () => {
    const dir = userDataDir()
    const meta = { runtimeId: 'runtime-old', appVersion: '1.2.3' }
    new StartupFollowupDeliveryStore(dir, meta).record(finishedRecord('handle-1'))

    const restarted = new StartupFollowupDeliveryStore(dir, {
      runtimeId: 'runtime-new',
      appVersion: '1.2.4'
    })
    const record = restarted.latestForHandle('handle-1')

    expect(record).not.toBeNull()
    expect(record?.outcome).toBe('readiness_timeout')
    expect(record?.waits[0].result).toBe('timeout')
    expect(record?.runtimeId).toBe('runtime-old')
    expect(record?.appVersion).toBe('1.2.3')
    expect(record?.recordedAt).toBeTypeOf('number')
    expect(restarted.forDelivery('delivery-handle-1')?.handle).toBe('handle-1')
  })

  it('returns the latest record per handle and null for unknown handles', () => {
    const dir = userDataDir()
    const store = new StartupFollowupDeliveryStore(dir, {
      runtimeId: 'runtime-1',
      appVersion: '1.0.0'
    })
    store.record(finishedRecord('handle-1', 'readiness_timeout'))
    store.record(finishedRecord('handle-2', 'write_rejected'))
    store.record(finishedRecord('handle-1', 'input_accepted'))

    expect(store.latestForHandle('handle-1')?.outcome).toBe('input_accepted')
    expect(store.latestForHandle('handle-2')?.outcome).toBe('write_rejected')
    expect(store.latestForHandle('handle-unknown')).toBeNull()
  })

  it('never persists prompt text — records carry metadata only', () => {
    const dir = userDataDir()
    const store = new StartupFollowupDeliveryStore(dir, {
      runtimeId: 'runtime-1',
      appVersion: '1.0.0'
    })
    store.record(finishedRecord('handle-1'))

    const raw = readFileSync(join(dir, 'startup-followup-deliveries.json'), 'utf8')
    expect(raw).not.toContain('prompt')
    expect(raw).toContain('readiness_timeout')
  })

  it('tolerates a missing store file', () => {
    const dir = userDataDir()
    const store = new StartupFollowupDeliveryStore(dir, {
      runtimeId: 'runtime-1',
      appVersion: '1.0.0'
    })
    expect(store.latestForHandle('handle-1')).toBeNull()
    store.record(finishedRecord('handle-1'))
    expect(store.latestForHandle('handle-1')?.outcome).toBe('readiness_timeout')
  })
})
