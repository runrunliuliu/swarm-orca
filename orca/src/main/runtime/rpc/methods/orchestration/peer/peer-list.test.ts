import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RpcContext } from '../../../core'
import { OrchestrationDb } from '../../../../orchestration/db'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import type { PeerTrialPlanV1 } from '../../../../../../shared/peer-trial'
import { peerTrialPlanSha256 } from '../../../../../../shared/peer-trial-plan-hash'
import { runPeerList } from './peer-list-method'
import {
  PEER_BEARER_SECRET,
  peerPlanFixture,
  peerWorkspaceFixture,
  type PeerWorkspaceFixture
} from './peer-bridge.test-fixture'

type Harness = {
  ctx: RpcContext
  db: OrchestrationDb
  workspace: PeerWorkspaceFixture
}

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

function harness(): Harness {
  const workspace = peerWorkspaceFixture()
  const db = new OrchestrationDb(':memory:')
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handler reads only the orchestration database from this context.
  const ctx = { runtime: { getOrchestrationDb: () => db } } as unknown as RpcContext
  cleanups.push(() => {
    db.close()
    workspace.cleanup()
  })
  return { ctx, db, workspace }
}

async function refusalOf(run: () => Promise<unknown>): Promise<{ code: string }> {
  try {
    await run()
  } catch (error) {
    if (error instanceof OrchestrationError) {
      return { code: error.code }
    }
    throw error
  }
  throw new Error('expected a refusal, got a result')
}

/**
 * `orchestration.peerList` (issue #174): a host catalogue, not a trial projection. These cases pin
 * the page ordering, the empty answer, the refusal envelopes and the rule that no host path or
 * credential crosses the wire.
 */
describe('peer list', () => {
  let h: Harness

  beforeEach(() => {
    h = harness()
  })

  function storedLaunch(
    idempotencyKey: string,
    trialId: string,
    overrides: Partial<PeerTrialPlanV1> = {}
  ): string {
    const plan = peerPlanFixture({ trialId, ...overrides })
    const stored = h.db.createPeerTrialLaunch({
      idempotencyKey,
      planSha256: peerTrialPlanSha256(plan),
      plan,
      workingDir: h.workspace.workingDir,
      archiveDir: h.workspace.archiveDir,
      authorizationRefs: h.workspace.refs
    })
    return stored.record.launchId
  }

  function setCreatedAt(launchId: string, createdAt: string): void {
    h.db.db
      .prepare('UPDATE peer_trial_launches SET created_at = ? WHERE launch_id = ?')
      .run(createdAt, launchId)
  }

  it('reports an empty host catalogue as an empty page, not as an error', async () => {
    const result = await runPeerList({ schemaVersion: 1 }, h.ctx)
    expect(result).toEqual({ schemaVersion: 1, launches: [], nextCursor: null })
  })

  it('pages launches newest first and continues from the cursor it returned', async () => {
    const first = storedLaunch('idem-list-0001', 'trial-one')
    const second = storedLaunch('idem-list-0002', 'trial-two')
    const third = storedLaunch('idem-list-0003', 'trial-three', {
      board: { enabled: true },
      evaluator: { adapter: 'mls-bench', version: 1, configSha256: '1'.repeat(64) }
    })
    setCreatedAt(first, '2026-01-01T00:00:00.000Z')
    setCreatedAt(second, '2026-01-02T00:00:00.000Z')
    setCreatedAt(third, '2026-01-03T00:00:00.000Z')

    const page = await runPeerList({ schemaVersion: 1, limit: 2 }, h.ctx)
    expect(page.launches.map((launch) => launch.launchId)).toEqual([third, second])
    expect(page.launches[0]).toMatchObject({
      trialId: 'trial-three',
      state: 'launching',
      counts: { peers: 3, runs: 2, worktrees: 3, workerLimit: 2 },
      boardEnabled: true,
      evaluator: 'mls-bench'
    })
    expect(page.nextCursor).not.toBeNull()

    const next = await runPeerList(
      { schemaVersion: 1, limit: 2, cursor: page.nextCursor as string },
      h.ctx
    )
    expect(next.launches.map((launch) => launch.launchId)).toEqual([first])
    expect(next.nextCursor).toBeNull()
  })

  it('carries no host path or credential in a summary', async () => {
    storedLaunch('idem-list-0004', 'trial-safe')
    const result = await runPeerList({ schemaVersion: 1 }, h.ctx)
    const wire = JSON.stringify(result)
    expect(wire).not.toContain(h.workspace.workingDir)
    expect(wire).not.toContain(h.workspace.archiveDir)
    expect(wire).not.toContain(PEER_BEARER_SECRET)
    expect(wire).not.toContain(h.workspace.bearerFile)
    expect(wire).not.toContain('authorizationRefs')
  })

  it('refuses an unknown schema version, an unknown member and a bad cursor', async () => {
    await expect(refusalOf(() => runPeerList({ schemaVersion: 2 }, h.ctx))).resolves.toMatchObject({
      code: CODES.schemaUnsupported
    })
    await expect(
      refusalOf(() => runPeerList({ schemaVersion: 1, path: '/srv/private' }, h.ctx))
    ).resolves.toMatchObject({ code: CODES.schemaUnsupported })
    await expect(
      refusalOf(() => runPeerList({ schemaVersion: 1, cursor: 'not-a-cursor' }, h.ctx))
    ).resolves.toMatchObject({ code: 'cursor_invalid' })
  })
})
