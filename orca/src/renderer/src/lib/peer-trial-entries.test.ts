import { describe, expect, it } from 'vitest'
import type { PeerTrialSummary } from '../../../shared/peer-trial'
import type { PeerLaunchReceiptRecord } from '../../../shared/peer-launch-receipts'
import { entryFromSummary, mergePeerTrialEntries } from './peer-trial-entries'

const receipt: PeerLaunchReceiptRecord = {
  launchId: 'launch-local',
  planSha256: 'a'.repeat(64),
  trialId: 'trial-local',
  workingDir: '/srv/trial-local',
  archiveDir: '/srv/trial-local-archive',
  peers: 3,
  runs: 1,
  worktrees: 3,
  workerLimit: 2,
  boardEnabled: true,
  evaluator: 'mls-bench',
  acceptedAt: '2026-01-02T00:00:00Z',
  profileId: 'public-fixture'
}

function summary(overrides: Partial<PeerTrialSummary> = {}): PeerTrialSummary {
  return {
    launchId: 'launch-host',
    planSha256: 'b'.repeat(64),
    trialId: 'trial-host',
    state: 'accepted',
    counts: {
      peers: 2,
      runs: 1,
      worktrees: 2,
      workerLimit: 2,
      controllerLimit: 1,
      controllerCapacity: 1
    },
    boardEnabled: false,
    evaluator: null,
    createdAt: '2026-01-03T00:00:00Z',
    updatedAt: '2026-01-03T00:00:00Z',
    ...overrides
  }
}

describe('peer trial entries', () => {
  it('maps a host summary without inventing a host path', () => {
    expect(entryFromSummary(summary())).toMatchObject({
      launchId: 'launch-host',
      trialId: 'trial-host',
      peers: 2,
      recordedAt: '2026-01-03T00:00:00Z',
      workingDir: null,
      archiveDir: null,
      source: 'host_list'
    })
  })

  it('merges both authorities newest first', () => {
    const entries = mergePeerTrialEntries([receipt], [summary()])
    expect(entries.map((entry) => entry.launchId)).toEqual(['launch-host', 'launch-local'])
  })

  it('deduplicates by launchId and keeps the local receipt that knows the directories', () => {
    const entries = mergePeerTrialEntries(
      [receipt],
      [summary({ launchId: 'launch-local', trialId: 'trial-local' })]
    )
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      source: 'local_receipt',
      workingDir: '/srv/trial-local',
      archiveDir: '/srv/trial-local-archive'
    })
  })

  it('orders deterministically when the timestamps tie or are absent', () => {
    const entries = mergePeerTrialEntries(
      [],
      [
        summary({ launchId: 'launch-b', createdAt: '' }),
        summary({ launchId: 'launch-a', createdAt: '' })
      ]
    )
    expect(entries.map((entry) => entry.launchId)).toEqual(['launch-a', 'launch-b'])
  })
})
